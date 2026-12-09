import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import type { TicketApi } from "./api-client.js";
import { toError, WorkerError } from "./errors.js";
import { redactSecrets } from "./helpers/redact-secrets.js";
import type { TaskActionInput, TaskActionResponse, Ticket } from "./types.js";

export type TaskEditResult =
  | TaskActionResponse
  | { status: "rejected"; reason: "closed" }
  | { status: "failed"; message: string };

const TEXT_ACTIONS: ReadonlySet<TaskActionInput["type"]> = new Set(["append_description", "replace_description", "add_comment"]);

/** Names the first field an action needs but lacks, so the agent can fix the call without a server round trip. */
export function missingTaskActionField(action: TaskActionInput): "target" | "text" | "title" | undefined {
  if (action.type === "create_task") return action.title === undefined ? "title" : undefined;
  if (action.target === undefined) return "target";
  if (TEXT_ACTIONS.has(action.type) && !action.text?.trim()) return "text";
  return undefined;
}

/** Sends the agent's edits of other tasks to Tzu Do for one run. Tzu Do enforces limits and permissions. */
export class TaskEditor {
  private readonly controller = new AbortController();
  private inputRevision: number;

  constructor(private readonly options: {
    api: Pick<TicketApi, "applyTaskAction">;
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

  /** Applies one edit. Returns the server's answer, or a `failed` or `rejected` receipt; never throws. */
  async edit(input: TaskActionInput): Promise<TaskEditResult> {
    const { ticket, api, logger } = this.options;
    const { signal } = this.controller;
    if (signal.aborted) return { status: "rejected", reason: "closed" };
    const missing = missingTaskActionField(input);
    if (missing) return { status: "failed", message: `\`${missing}\` is required for ${input.type}.` };

    const action = { ...input, id: randomUUID() };
    try {
      if (!api.applyTaskAction) throw new Error("Task edits are unavailable.");
      const result = await api.applyTaskAction({ ...ticket, input_revision: this.inputRevision }, action, signal);
      logger.info({
        event: "task_edit.answered", ticket_id: ticket.ticket_id, action_id: action.id, action_type: action.type, status: result.status
      }, "Task edit answered");
      return result;
    } catch (cause) {
      const status = cause instanceof WorkerError && cause.code === "HTTP_STATUS_ERROR" ? cause.details.status : undefined;
      // The run no longer owns the ticket, so later edits cannot succeed either.
      if (status === 409) this.close();
      logger.warn({
        event: "task_edit.failed", ticket_id: ticket.ticket_id, action_id: action.id, action_type: action.type,
        ...(typeof status === "number" ? { status } : {})
      }, "Task edit failed");
      return { status: "failed", message: redactSecrets(toError(cause).message) };
    }
  }
}
