import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { Logger } from "pino";
import type { TicketApi } from "./api-client.js";
import { toError, WorkerError } from "./errors.js";
import { redactSecrets } from "./helpers/redact-secrets.js";
import type { PermissionRequestInput, PermissionStatus, Ticket } from "./types.js";

export const PERMISSION_POLL_MS = 5_000;
export const PERMISSION_WAIT_MS = 10 * 60_000;
const WITHOUT_IT = "Finish the rest of the work without it and ask in your final handoff.";

export type PermissionResult =
  | { status: "approved" }
  | { status: "rejected" }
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

/** Asks the person for a batch permission and polls with short requests until they decide or ten minutes pass. */
export class PermissionRequester {
  private readonly controller = new AbortController();
  private readonly clock: PermissionClock;
  private inputRevision: number;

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

  /** Posts one request and waits for the decision. Returns a receipt; never throws. */
  async request(input: PermissionRequestInput): Promise<PermissionResult> {
    const { api, logger } = this.options;
    const { signal } = this.controller;
    const closed: PermissionResult = { status: "failed", message: "Permission requests are closed for this run." };
    if (signal.aborted) return closed;
    if (input.edits === undefined && input.ai_runs === undefined) {
      return { status: "failed", message: "Set `edits`, `ai_runs`, or both." };
    }

    const request = { ...input, id: randomUUID() };
    const log = { ticket_id: this.options.ticket.ticket_id, request_id: request.id };
    try {
      if (!api.requestPermission || !api.permissionStatus) throw new Error("Permission requests are unavailable.");
      const deadline = this.clock.now() + PERMISSION_WAIT_MS;
      const posted = await api.requestPermission(this.ticket(), request, signal);
      let status: PermissionStatus = posted.status;
      while (status === "pending" && this.clock.now() + PERMISSION_POLL_MS <= deadline) {
        await this.clock.sleep(PERMISSION_POLL_MS, signal);
        try {
          status = await api.permissionStatus(this.ticket(), posted.request_id, signal);
        } catch (cause) {
          // A dropped poll is not an answer; keep waiting unless the server refused the request itself.
          if (signal.aborted || refused(cause)) throw cause;
          logger.warn({ event: "permission.status_unavailable", ...log }, "Permission status check failed; retrying");
        }
      }
      logger.info({ event: "permission.answered", ...log, status }, "Permission request answered");
      if (status === "approved" || status === "rejected") return { status };
      return status === "pending"
        ? { status: "timeout", message: `No answer within 10 minutes. ${WITHOUT_IT}` }
        : { status: "timeout", message: `The request expired without an answer. ${WITHOUT_IT}` };
    } catch (cause) {
      if (httpStatus(cause) === 409) this.close();
      logger.warn({ event: "permission.request_failed", ...log }, "Permission request failed");
      return signal.aborted && httpStatus(cause) === undefined ? closed
        : { status: "failed", message: redactSecrets(toError(cause).message) };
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
