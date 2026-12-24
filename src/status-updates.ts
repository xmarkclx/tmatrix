import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import type { TicketApi } from "./api-client.js";
import { errorContext, WorkerError } from "./errors.js";
import { redactSecrets } from "./helpers/redact-secrets.js";
import type { Metrics } from "./metrics.js";
import type { StatusUpdate, Ticket } from "./types.js";

export const STATUS_UPDATE_SPACING_MS = 30_000;
export const MAX_STATUS_UPDATES_PER_RUN = 20;
export const STATUS_UPDATE_TEXT_LIMIT = 20_000;
const FINAL_STATUS_WAIT_MS = 2_000;
/** Answers to people wait in order instead of replacing each other; this bounds that queue. */
export const MAX_QUEUED_ANSWERS = 5;
const MAX_QUEUED_COMMENTARY = 100;

export type StatusUpdateResult =
  | { status: "posted" }
  | { status: "queued"; send_after_seconds: number; replaced_previous: boolean }
  | { status: "rejected"; reason: "limit" | "empty" | "closed" | "queue_full" }
  | { status: "failed" };

type PendingUpdate = StatusUpdate & Required<Pick<StatusUpdate, "source">>;
type Clock = { now(): number; setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout };

export class StatusUpdateReporter {
  private readonly clock: Clock;
  private readonly controller = new AbortController();
  private readonly signal: AbortSignal;
  private inputRevision: number;
  private sent = 0;
  private commentaryLimited = false;
  private closed = false;
  private nextPostAt = -Infinity;
  /** The newest progress note waiting for the spacing window; a newer one replaces it. */
  private pending: PendingUpdate | undefined;
  /** Answers to a person's comment, sent oldest first before any progress note. */
  private answers: PendingUpdate[] = [];
  private commentary: PendingUpdate[] = [];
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

  /**
   * Posts or queues one status update. `replyToCommentId` threads it under the
   * person's comment it answers; such answers queue in order instead of being
   * replaced by a later update.
   */
  async post(text: string, source: PendingUpdate["source"], replyToCommentId?: string): Promise<StatusUpdateResult> {
    if (this.closed || this.signal.aborted) return { status: "rejected", reason: "closed" };
    if (source === "commentary" ? this.commentaryLimited : this.sent >= MAX_STATUS_UPDATES_PER_RUN) {
      this.options.metrics.increment("status_update_dropped");
      return { status: "rejected", reason: "limit" };
    }

    const trimmed = text.trim();
    if (!trimmed) return { status: "rejected", reason: "empty" };
    const redacted = redactSecrets(trimmed);
    const bounded = redacted.length <= STATUS_UPDATE_TEXT_LIMIT ? redacted
      : redacted.slice(0, STATUS_UPDATE_TEXT_LIMIT - 1).replace(/[\uD800-\uDBFF]$/, "").trimEnd() + "…";
    const now = this.clock.now();
    const next: PendingUpdate = {
      id: randomUUID(), occurred_at: new Date(now).toISOString(), text: bounded, source,
      ...(replyToCommentId === undefined ? {} : { reply_to_comment_id: replyToCommentId })
    };
    if (source === "commentary") {
      if (!this.inFlight && this.answers.length === 0) return this.send(next);
      if (this.commentary.length >= MAX_QUEUED_COMMENTARY) {
        this.commentary.shift();
        this.options.metrics.increment("status_update_dropped");
      }
      this.commentary.push(next);
      const sendAfter = this.answers.length ? this.secondsUntilSent(now, this.answers.length - 1) : 0;
      return { status: "queued", send_after_seconds: sendAfter, replaced_previous: false };
    }
    const idle = !this.inFlight && now >= this.nextPostAt && this.answers.length === 0;
    if (replyToCommentId !== undefined) {
      if (idle && !this.pending) return this.send(next);
      if (this.answers.length >= MAX_QUEUED_ANSWERS) return { status: "rejected", reason: "queue_full" };
      this.answers.push(next);
      this.schedule();
      return { status: "queued", send_after_seconds: this.secondsUntilSent(now, this.answers.length - 1), replaced_previous: false };
    }
    const replaced = this.pending !== undefined;
    if (replaced) this.options.metrics.increment("status_update_dropped");
    this.pending = undefined;
    if (idle) return this.send(next);
    this.pending = next;
    this.schedule();
    return { status: "queued", send_after_seconds: this.secondsUntilSent(now, this.answers.length), replaced_previous: replaced };
  }

  close(): Promise<void> {
    this.stop();
    return this.closing ??= this.waitForPost();
  }

  private stop = (): void => {
    this.closed = true;
    this.options.signal?.removeEventListener("abort", this.stop);
    this.dropPending();
    this.dropCommentary();
  };

  /** Estimates when the update behind `ahead` queued updates is sent. */
  private secondsUntilSent(now: number, ahead: number): number {
    return Math.ceil((Math.max(0, this.nextPostAt - now) + ahead * STATUS_UPDATE_SPACING_MS) / 1000);
  }

  private dropPending(): void {
    this.clock.clearTimeout(this.timer);
    this.timer = undefined;
    const dropped = this.answers.length + (this.pending ? 1 : 0);
    for (let index = 0; index < dropped; index += 1) this.options.metrics.increment("status_update_dropped");
    this.pending = undefined;
    this.answers = [];
  }

  private dropCommentary(): void {
    for (const _ of this.commentary) this.options.metrics.increment("status_update_dropped");
    this.commentary = [];
  }

  private schedule(): void {
    if (this.inFlight || this.closed) return;
    if (this.sent >= MAX_STATUS_UPDATES_PER_RUN && (this.pending || this.answers.length > 0)) this.dropPending();
    if (this.answers.length === 0) {
      const next = this.commentary.shift();
      if (next) {
        void this.send(next);
        return;
      }
    }
    if ((!this.pending && this.answers.length === 0) || this.timer) return;
    this.timer = this.clock.setTimeout(() => {
      this.timer = undefined;
      const next = this.answers.shift() ?? this.pending;
      if (next === this.pending) this.pending = undefined;
      if (next) void this.send(next);
    }, Math.max(0, this.nextPostAt - this.clock.now()));
  }

  private send(update: PendingUpdate): Promise<StatusUpdateResult> {
    const { source } = update;
    // Each send owns the timer; schedule() arms the next one after this request settles.
    this.clock.clearTimeout(this.timer);
    this.timer = undefined;
    if (source !== "commentary") this.nextPostAt = this.clock.now() + STATUS_UPDATE_SPACING_MS;
    const send = async (): Promise<StatusUpdateResult> => {
      try {
        this.signal.throwIfAborted();
        await this.options.api.reportStatusUpdate({ ...this.options.ticket, input_revision: this.inputRevision }, update, this.signal);
        if (source !== "commentary") this.sent += 1;
        this.options.metrics.increment("status_update_sent");
        return { status: "posted" };
      } catch (cause) {
        const status = cause instanceof WorkerError && cause.code === "HTTP_STATUS_ERROR" ? cause.details.status : undefined;
        if (status === 409) this.stop();
        if (status === 429) {
          this.commentaryLimited = true;
          this.dropCommentary();
        }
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
        if (source !== "commentary") this.nextPostAt = this.clock.now() + STATUS_UPDATE_SPACING_MS;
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
