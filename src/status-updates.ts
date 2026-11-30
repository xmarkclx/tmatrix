import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import type { TicketApi } from "./api-client.js";
import { errorContext, WorkerError } from "./errors.js";
import type { Metrics } from "./metrics.js";
import type { StatusUpdate, Ticket } from "./types.js";

export const STATUS_UPDATE_SPACING_MS = 30_000;
export const MAX_STATUS_UPDATES_PER_RUN = 20;
export const STATUS_UPDATE_TEXT_LIMIT = 2_000;
const FINAL_STATUS_WAIT_MS = 2_000;

export type StatusUpdateResult =
  | { status: "posted" }
  | { status: "queued"; send_after_seconds: number; replaced_previous: boolean }
  | { status: "rejected"; reason: "limit" | "empty" | "closed" }
  | { status: "failed" };

type PendingUpdate = { update: StatusUpdate; source: "tool" | "reply" };
type Clock = { now(): number; setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout };

export class StatusUpdateReporter {
  private readonly clock: Clock;
  private readonly controller = new AbortController();
  private readonly signal: AbortSignal;
  private inputRevision: number;
  private sent = 0;
  private limited = false;
  private closed = false;
  private nextPostAt = -Infinity;
  private pending: PendingUpdate | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private inFlight: Promise<StatusUpdateResult> | undefined;
  private closing: Promise<void> | undefined;

  constructor(private readonly options: {
    api: Pick<TicketApi, "reportStatusUpdate">;
    ticket: Ticket;
    logger: Logger;
    metrics: Metrics;
    inputRevision: number;
    signal?: AbortSignal;
    clock?: Clock;
  }) {
    this.clock = options.clock ?? { now: Date.now, setTimeout, clearTimeout };
    this.inputRevision = options.inputRevision;
    this.signal = options.signal ? AbortSignal.any([options.signal, this.controller.signal]) : this.controller.signal;
    options.signal?.addEventListener("abort", this.stop, { once: true });
    if (this.signal.aborted) this.stop();
  }

  setInputRevision(revision: number): void {
    this.inputRevision = revision;
  }

  async post(text: string, source: PendingUpdate["source"]): Promise<StatusUpdateResult> {
    if (this.closed || this.signal.aborted) return { status: "rejected", reason: "closed" };
    if (this.limited || this.sent >= MAX_STATUS_UPDATES_PER_RUN) {
      this.options.metrics.increment("status_update_dropped");
      return { status: "rejected", reason: "limit" };
    }

    const trimmed = text.trim();
    if (!trimmed) return { status: "rejected", reason: "empty" };
    const bounded = trimmed.length <= STATUS_UPDATE_TEXT_LIMIT ? trimmed
      : trimmed.slice(0, STATUS_UPDATE_TEXT_LIMIT - 1).replace(/[\uD800-\uDBFF]$/, "").trimEnd() + "…";
    const now = this.clock.now();
    const next = { source, update: { id: randomUUID(), occurred_at: new Date(now).toISOString(), text: bounded } };
    const replaced = this.pending !== undefined;
    this.dropPending();

    if (!this.inFlight && now >= this.nextPostAt) return this.send(next);
    this.pending = next;
    this.schedule();
    return { status: "queued", send_after_seconds: Math.ceil(Math.max(0, this.nextPostAt - now) / 1000), replaced_previous: replaced };
  }

  close(): Promise<void> {
    this.stop();
    return this.closing ??= this.waitForPost();
  }

  private stop = (): void => {
    this.closed = true;
    this.options.signal?.removeEventListener("abort", this.stop);
    this.dropPending();
  };

  private dropPending(): void {
    this.clock.clearTimeout(this.timer);
    this.timer = undefined;
    if (this.pending) this.options.metrics.increment("status_update_dropped");
    this.pending = undefined;
  }

  private schedule(): void {
    if (!this.pending || this.inFlight) return;
    if (this.closed || this.limited || this.sent >= MAX_STATUS_UPDATES_PER_RUN) {
      this.dropPending();
      return;
    }
    this.timer = this.clock.setTimeout(() => {
      const pending = this.pending;
      this.timer = undefined;
      this.pending = undefined;
      if (pending) void this.send(pending);
    }, Math.max(0, this.nextPostAt - this.clock.now()));
  }

  private send({ update, source }: PendingUpdate): Promise<StatusUpdateResult> {
    this.nextPostAt = this.clock.now() + STATUS_UPDATE_SPACING_MS;
    const send = async (): Promise<StatusUpdateResult> => {
      try {
        this.signal.throwIfAborted();
        await this.options.api.reportStatusUpdate({ ...this.options.ticket, input_revision: this.inputRevision }, update, this.signal);
        this.sent += 1;
        this.options.metrics.increment("status_update_sent");
        return { status: "posted" };
      } catch (cause) {
        const status = cause instanceof WorkerError && cause.code === "HTTP_STATUS_ERROR" ? cause.details.status : undefined;
        if (status === 409) this.stop();
        if (status === 429) this.limited = true;
        this.options.metrics.increment("status_update_failed");
        this.options.logger.error({
          event: "status_update.report_failed", source, update_id: update.id,
          ...errorContext(new WorkerError({
            message: "Status update could not be reported",
            code: "STATUS_UPDATE_REPORT_FAILED",
            stage: "http.status_update",
            details: typeof status === "number" ? { status } : {}
          }))
        }, "Worker status update could not be reported");
        return { status: "failed" };
      } finally {
        // A retry can succeed late in the request, so space updates from settlement.
        this.nextPostAt = this.clock.now() + STATUS_UPDATE_SPACING_MS;
        this.inFlight = undefined;
        this.schedule();
      }
    };
    return this.inFlight = Promise.resolve().then(send);
  }

  private async waitForPost(): Promise<void> {
    if (!this.inFlight) return;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.inFlight,
        new Promise<void>(resolve => {
          timeout = this.clock.setTimeout(() => {
            this.controller.abort(new Error("Final status update delivery budget exceeded"));
            resolve();
          }, FINAL_STATUS_WAIT_MS);
        })
      ]);
    } finally {
      this.clock.clearTimeout(timeout);
    }
  }
}
