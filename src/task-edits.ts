import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import type { TicketApi } from "./api-client.js";
import { toError, WorkerError } from "./errors.js";
import { redactSecrets } from "./helpers/redact-secrets.js";
import type { TaskAction, TaskActionInput, TaskActionResponse, Ticket } from "./types.js";

type SingleTaskEditResult =
  | TaskActionResponse
  | { status: "rejected"; reason: "closed" }
  | { status: "failed"; message: string };

/** What happened to one task of a `move_task` call. */
export interface TaskMoveResult {
  target: string;
  status: "applied" | "blocked" | "failed";
  /** The task's label after the move. Moving to another project changes it. */
  task_label?: string | null;
  /** Where it moved from and to, or why it did not move. */
  message?: string;
}

export type TaskEditResult = SingleTaskEditResult | { status: "moved"; results: TaskMoveResult[] };

const TEXT_ACTIONS: ReadonlySet<TaskActionInput["type"]> = new Set(["append_description", "replace_description", "add_comment"]);

/** Names the first field an action needs but lacks, so the agent can fix the call without a server round trip. */
export function missingTaskActionField(action: TaskActionInput): "target" | "text" | "title" | "parent, project or top_level" | undefined {
  if (action.type === "create_task") return action.title === undefined ? "title" : undefined;
  if (action.type === "move_task") {
    if (action.target === undefined && action.targets === undefined) return "target";
    return action.parent === undefined && action.project === undefined && !action.top_level ? "parent, project or top_level" : undefined;
  }
  if (action.target === undefined) return "target";
  if (TEXT_ACTIONS.has(action.type) && !action.text?.trim()) return "text";
  return undefined;
}

/** Turns the answer for one moved task into its row of the `move_task` result. */
function describeMove(target: string, result: SingleTaskEditResult): TaskMoveResult {
  switch (result.status) {
    case "applied":
      return { target, status: "applied", task_label: result.task_label, ...(result.message ? { message: result.message } : {}) };
    case "rejected":
      return { target, status: "failed", message: "This AI run has ended, so the task was not moved." };
    case "failed":
      return { target, status: "failed", message: result.message };
    default:
      return { target, status: "blocked", message: result.message };
  }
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

  /**
   * Applies one edit, or for `move_task` one move for each listed task. Returns the server's answer,
   * a per-task list for moves, or a `failed` or `rejected` receipt; never throws.
   */
  async edit(input: TaskActionInput): Promise<TaskEditResult> {
    if (this.controller.signal.aborted) return { status: "rejected", reason: "closed" };
    const missing = missingTaskActionField(input);
    if (missing) return { status: "failed", message: `\`${missing}\` is required for ${input.type}.` };
    if (input.targets && input.type !== "move_task") return { status: "failed", message: "`targets` is only for move_task." };

    const { targets, top_level: topLevel, ...fields } = input;
    const action = { ...fields, ...(topLevel ? { top_level: true as const } : {}) };
    if (input.type !== "move_task") return this.send(action);

    // One at a time and in order, so the tasks land in the order they were listed and each gets its own log entry.
    const results: TaskMoveResult[] = [];
    for (const target of new Set(targets ?? [input.target!])) {
      results.push(describeMove(target, await this.send({ ...action, target })));
    }
    return { status: "moved", results };
  }

  private async send(fields: Omit<TaskAction, "id">): Promise<SingleTaskEditResult> {
    const { ticket, api, logger } = this.options;
    const { signal } = this.controller;
    if (signal.aborted) return { status: "rejected", reason: "closed" };
    const action = { ...fields, id: randomUUID() };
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
