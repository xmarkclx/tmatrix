import { startLocalMcp, type LocalMcpServer } from "./local-mcp.js";
import type { RuntimeThreadOptions } from "./runtime-adapter.js";
import { TASK_ACTION_PERSONALITY_LIMIT, TASK_ACTION_TARGETS_LIMIT, TASK_ACTION_TEXT_LIMIT, TASK_ACTION_TITLE_LIMIT, TASK_ACTION_TYPES, taskActionInputSchema } from "./types.js";

// 20,000 characters of description can take several bytes each once JSON-escaped.
// A 20,000-character text can grow sixfold when JSON escapes control characters, plus the other fields and the MCP envelope.
const MAX_BODY_BYTES = 160 * 1024;
const reference = { type: "string", minLength: 1, maxLength: 200 };

/** Starts the loopback MCP server that offers `edit_task` to one runtime. */
export function startTaskEditMcp(edit: NonNullable<RuntimeThreadOptions["editTask"]>): Promise<LocalMcpServer> {
  return startLocalMcp({
    name: "tmatrix-tasks",
    tool: {
      name: "edit_task",
      description: "Edit or create another task in this workspace using TMatrix's authenticated session. Every edit is logged, shown to the person, and reversible. `queue_ai` starts an AI run on the target task; send it without asking first, because Tzu Do starts the run when the person lets task AIs start runs on their own and otherwise returns `permission_required`. `cancel_ai` stops the target task's AI run and needs the person's permission first. `queue_ai` can carry an `instruction` and continues a task that already has an AI reply. `update_fields` can set the task's AI Personality. `move_task` moves existing tasks, with their subtasks, under another task or to another project; list every task in `targets` to move them in one call, and read the result for each one. A moved task keeps its ID, comments and AI work; moving to another project gives it a new label there. Deleting tasks is not available.",
      inputSchema: {
        type: "object",
        properties: {
          type: { type: "string", enum: [...TASK_ACTION_TYPES] },
          target: { ...reference, description: "Task ID or display label such as RENEW-39. Required for every type except create_task; move_task can use targets instead." },
          targets: { type: "array", items: reference, minItems: 1, maxItems: TASK_ACTION_TARGETS_LIMIT, description: "move_task only: every task to move, as IDs or display labels, in the order to add them to the destination." },
          top_level: { type: "boolean", description: "move_task only: true takes the tasks out from under their parent, to the top level of their project (or of `project`)." },
          text: { type: "string", maxLength: TASK_ACTION_TEXT_LIMIT, description: "Description text (append_description, replace_description, create_task) or comment text (add_comment)." },
          title: { type: "string", minLength: 1, maxLength: TASK_ACTION_TITLE_LIMIT, description: "Required for create_task; optional for update_fields." },
          project: { ...reference, description: "create_task and move_task: project ID or task prefix such as RENEW. Optional when parent is set. move_task with only a project puts the tasks at its top level." },
          parent: { ...reference, description: "create_task and move_task: parent task ID or display label. A moved task joins the parent's project." },
          status: { ...reference, description: "update_fields or create_task. One of PLANNING, TODO, IN_PROGRESS, WAITING, BLOCKED, HUMAN, FOR_TESTING, DONE, ARCHIVED, DELEGATED, DOCUMENTATION, GROUP." },
          priority: { ...reference, description: "update_fields or create_task. One of none, low, normal, high, urgent." },
          tags: { type: "array", items: reference, maxItems: 50, description: "update_fields or create_task." },
          personality: { type: "string", minLength: 1, maxLength: TASK_ACTION_PERSONALITY_LIMIT, description: "update_fields only: the AI Personality to set on the target task, as a personality ID (FAST, NORMAL, HIGH or a UUID) or its exact name. Only the person's own personalities work. update_fields needs at least one of title, status, priority, tags or personality." },
          instruction: { type: "string", minLength: 1, maxLength: TASK_ACTION_TEXT_LIMIT, description: "queue_ai only: an instruction for the target task's AI. Tzu Do posts it on that task as a comment labelled as written by AI, then queues the run in that task's conversation. Required when the target task already has an AI reply; optional otherwise. Refused when this run was itself started by an AI-written instruction." }
        },
        required: ["type"],
        additionalProperties: false
      }
    },
    argumentsSchema: taskActionInputSchema,
    call: action => edit(action),
    errors: {
      unavailable: "Task edit action unavailable",
      shutdown: "Task edit action shutdown failed",
      arguments: "Invalid task edit arguments"
    },
    maxBodyBytes: MAX_BODY_BYTES
  });
}
