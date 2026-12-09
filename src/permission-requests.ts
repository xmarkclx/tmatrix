import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { Logger } from "pino";
import type { TicketApi } from "./api-client.js";
import { toError, WorkerError } from "./errors.js";
import { redactSecrets } from "./helpers/redact-secrets.js";
import type { PermissionRequestInput, PermissionStatus, Ticket } from "./types.js";

export const PERMISSION_POLL_MS = 5_000;
export const PERMISSION_WAIT_MS = 10 * 60_000;
/**
 * Longest one tool call waits before answering `pending`. Agent runtimes cut off
 * tool calls that stay silent for about a minute, so the ten-minute wait is
 * spread over several short calls instead of one long one.
 */
export const PERMISSION_CALL_WAIT_MS = 45_000;
/** Extra time one call's in-flight request may take past its wait before it is abandoned. */
const PERMISSION_CALL_GRACE_MS = 10_000;
const WITHOUT_IT = "Finish the rest of the work without it and ask in your final handoff.";
const KEEP_WAITING = "No answer yet. Call request_permission again with the same arguments to keep waiting, up to 10 minutes in total. The person is asked only once.";

export type PermissionResult =
  | { status: "approved" }
  | { status: "rejected" }
  | { status: "pending"; message: string }
  | { status: "timeout"; message: string }
  | { status: "failed"; message: string };

export interface PermissionClock {
  now(): number;
  /** Resolves after `milliseconds`; rejects when `signal` aborts. */
  sleep(milliseconds: number, signal: AbortSignal): Promise<void>;
}

const systemClock: PermissionClock = {
  now: () => Date.now(),
  sleep: async (milliseconds, signal) => { await sleep(milliseconds, undefined, { signal }); }
};

/**
 * Asks the person for a batch permission and checks for the answer with short
 * requests. One call waits up to 45 seconds; while the answer is still pending,
 * the next call keeps waiting on the same request until ten minutes have passed
 * since it was first asked.
 */
export class PermissionRequester {
  private readonly controller = new AbortController();
  private readonly clock: PermissionClock;
  private inputRevision: number;
  /** The request still waiting for an answer, so a repeated call continues it instead of asking again. */
  private waiting: { requestId: string; deadline: number } | undefined;

  constructor(private readonly options: {
    api: Pick<TicketApi, "requestPermission" | "permissionStatus">;
    ticket: Ticket;
    logger: Logger;
    inputRevision: number;
    signal?: AbortSignal;
    clock?: PermissionClock;
  }) {
    this.clock = options.clock ?? systemClock;
    this.inputRevision = options.inputRevision;
    options.signal?.addEventListener("abort", this.close, { once: true });
    if (options.signal?.aborted) this.close();
  }

  setInputRevision(revision: number): void {
    this.inputRevision = revision;
  }

  close = (): void => {
    this.options.signal?.removeEventListener("abort", this.close);
    this.controller.abort();
  };

  /** Posts one request, or continues the one still waiting, and reports the decision so far. Never throws. */
  async request(input: PermissionRequestInput): Promise<PermissionResult> {
    const { api, logger } = this.options;
    const run = this.controller.signal;
    const closed: PermissionResult = { status: "failed", message: "Permission requests are closed for this run." };
    if (run.aborted) return closed;
    if (input.edits === undefined && input.ai_runs === undefined) {
      return { status: "failed", message: "Set `edits`, `ai_runs`, or both." };
    }

    // One slow request must not hold the tool call open past what the agent runtime allows.
    const call = new AbortController();
    const timer = setTimeout(() => call.abort(), PERMISSION_CALL_WAIT_MS + PERMISSION_CALL_GRACE_MS);
    timer.unref();
    const signal = AbortSignal.any([run, call.signal]);
    const log = { ticket_id: this.options.ticket.ticket_id, request_id: this.waiting?.requestId };
    try {
      if (!api.requestPermission || !api.permissionStatus) throw new Error("Permission requests are unavailable.");
      const callEnd = this.clock.now() + PERMISSION_CALL_WAIT_MS;
      let status: PermissionStatus = "pending";
      if (!this.waiting) {
        const deadline = this.clock.now() + PERMISSION_WAIT_MS;
        const posted = await api.requestPermission(this.ticket(), { ...input, id: randomUUID() }, signal);
        this.waiting = { requestId: posted.request_id, deadline };
        log.request_id = posted.request_id;
        status = posted.status;
      }
      const { requestId, deadline } = this.waiting;
      while (status === "pending" && this.clock.now() + PERMISSION_POLL_MS <= Math.min(deadline, callEnd)) {
        await this.clock.sleep(PERMISSION_POLL_MS, signal);
        try {
          status = await api.permissionStatus(this.ticket(), requestId, signal);
        } catch (cause) {
          // A dropped poll is not an answer; keep waiting unless the server refused the request itself.
          if (signal.aborted || refused(cause)) throw cause;
          logger.warn({ event: "permission.status_unavailable", ...log }, "Permission status check failed; retrying");
        }
      }
      if (status === "pending" && this.clock.now() + PERMISSION_POLL_MS <= deadline) {
        return { status: "pending", message: KEEP_WAITING };
      }
      this.waiting = undefined;
      logger.info({ event: "permission.answered", ...log, status }, "Permission request answered");
      if (status === "approved" || status === "rejected") return { status };
      return status === "pending"
        ? { status: "timeout", message: `No answer within 10 minutes. ${WITHOUT_IT}` }
        : { status: "timeout", message: `The request expired without an answer. ${WITHOUT_IT}` };
    } catch (cause) {
      // Only this call ran out of time: the request itself is still open, so the agent can call again.
      if (call.signal.aborted && !run.aborted && this.waiting) return { status: "pending", message: KEEP_WAITING };
      this.waiting = undefined;
      if (httpStatus(cause) === 409) this.close();
      logger.warn({ event: "permission.request_failed", ...log }, "Permission request failed");
      return run.aborted && httpStatus(cause) === undefined ? closed
        : { status: "failed", message: redactSecrets(toError(cause).message) };
    } finally {
      clearTimeout(timer);
    }
  }

  private ticket(): Ticket {
    return { ...this.options.ticket, input_revision: this.inputRevision };
  }
}

function refused(cause: unknown): boolean {
  const status = httpStatus(cause);
  return typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

function httpStatus(cause: unknown): unknown {
  return cause instanceof WorkerError && cause.code === "HTTP_STATUS_ERROR" ? cause.details.status : undefined;
}
