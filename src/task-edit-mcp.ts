import { startLocalMcp, type LocalMcpServer } from "./local-mcp.js";
import type { RuntimeThreadOptions } from "./runtime-adapter.js";
import { TASK_ACTION_TEXT_LIMIT, TASK_ACTION_TITLE_LIMIT, TASK_ACTION_TYPES, taskActionInputSchema } from "./types.js";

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
      description: "Edit or create another task in this workspace using TMatrix's authenticated session. Every edit is logged, shown to the person, and reversible. `queue_ai` and `cancel_ai` start or stop AI runs on the target task and need the person's permission first. Deleting and moving tasks is not available.",
      inputSchema: {
        type: "object",
        properties: {
          type: { type: "string", enum: [...TASK_ACTION_TYPES] },
          target: { ...reference, description: "Task ID or display label such as RENEW-39. Required for every type except create_task." },
          text: { type: "string", maxLength: TASK_ACTION_TEXT_LIMIT, description: "Description text (append_description, replace_description, create_task) or comment text (add_comment)." },
          title: { type: "string", minLength: 1, maxLength: TASK_ACTION_TITLE_LIMIT, description: "Required for create_task; optional for update_fields." },
          project: { ...reference, description: "create_task only: project ID or task prefix such as RENEW. Optional when parent is set." },
          parent: { ...reference, description: "create_task only: parent task ID or display label." },
          status: { ...reference, description: "update_fields or create_task. One of PLANNING, TODO, IN_PROGRESS, WAITING, BLOCKED, HUMAN, FOR_TESTING, DONE, ARCHIVED, DELEGATED, DOCUMENTATION, GROUP." },
          priority: { ...reference, description: "update_fields or create_task. One of none, low, normal, high, urgent." },
          tags: { type: "array", items: reference, maxItems: 50, description: "update_fields or create_task." }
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
