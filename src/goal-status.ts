import type { Logger } from "pino";
import type { TicketApi } from "./api-client.js";
import { httpStatus, toError } from "./errors.js";
import { redactSecrets } from "./helpers/redact-secrets.js";
import type { Ticket } from "./types.js";

export type GoalStatusResult =
  | { status: "saved"; goal_status_at: string | null }
  | { status: "unavailable"; message: string }
  | { status: "rejected"; reason: "closed" }
  | { status: "failed"; message: string };

export const GOAL_STATUS_UNAVAILABLE = "Goal Status is not available on this Tzu Do server.";

/** Rewrites the task's Goal Status for one run. Calls are sent in order so the last one the agent made wins. */
export class GoalStatusWriter {
  private readonly controller = new AbortController();
  private inputRevision: number;
  private last: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: {
    api: Pick<TicketApi, "setGoalStatus">;
    ticket: Ticket;
    logger: Logger;
    inputRevision: number;
    signal?: AbortSignal;
  }) {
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

  /** Replaces the Goal Status. Returns a receipt; never throws. */
  set(markdown: string): Promise<GoalStatusResult> {
    const next = this.last.then(() => this.send(markdown));
    this.last = next;
    return next;
  }

  private async send(markdown: string): Promise<GoalStatusResult> {
    const { ticket, api, logger } = this.options;
    const { signal } = this.controller;
    if (signal.aborted) return { status: "rejected", reason: "closed" };
    if (ticket.endpoints.goal_status === undefined || !api.setGoalStatus) return { status: "unavailable", message: GOAL_STATUS_UNAVAILABLE };
    try {
      const { goal_status_at } = await api.setGoalStatus({ ...ticket, input_revision: this.inputRevision }, markdown.trim(), signal);
      logger.info({ event: "goal_status.saved", ticket_id: ticket.ticket_id }, "Goal Status saved");
      return { status: "saved", goal_status_at };
    } catch (cause) {
      const status = httpStatus(cause);
      // The run is no longer active, so later calls cannot succeed either.
      if (status === 409) this.close();
      logger.warn({
        event: "goal_status.failed", ticket_id: ticket.ticket_id, ...(typeof status === "number" ? { status } : {})
      }, "Goal Status could not be saved");
      return { status: "failed", message: redactSecrets(toError(cause).message) };
    }
  }
}
