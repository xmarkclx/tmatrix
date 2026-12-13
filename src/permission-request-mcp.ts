import { startLocalMcp, type LocalMcpServer } from "./local-mcp.js";
import type { RuntimeThreadOptions } from "./runtime-adapter.js";
import {
  PERMISSION_AI_RUNS_LIMIT, PERMISSION_EDITS_LIMIT, PERMISSION_MESSAGE_LIMIT, permissionRequestInputSchema
} from "./types.js";

/** Starts the loopback MCP server that offers `request_permission` to one runtime. */
export function startPermissionRequestMcp(request: NonNullable<RuntimeThreadOptions["requestPermission"]>): Promise<LocalMcpServer> {
  return startLocalMcp({
    name: "tmatrix-permission",
    tool: {
      name: "request_permission",
      description: "Ask the person once for permission to make more than 20 task edits in this run, to stop AI runs on other tasks, or to start AI runs that `edit_task` refused with `permission_required`. Do not ask before sending `queue_ai`. Ask for the whole batch at once. A call waits up to 45 seconds and returns approved, rejected, pending, timeout or failed. While it returns pending, call it again with the same arguments to keep waiting on the same request, up to 10 minutes in total.",
      inputSchema: {
        type: "object",
        properties: {
          message: { type: "string", minLength: 1, maxLength: PERMISSION_MESSAGE_LIMIT, description: "What you will do and why, in one or two sentences." },
          edits: { type: "integer", minimum: 1, maximum: PERMISSION_EDITS_LIMIT, description: "How many task edits you need beyond the 20 free ones in this run. Creating a task counts as an edit." },
          ai_runs: { type: "integer", minimum: 1, maximum: PERMISSION_AI_RUNS_LIMIT, description: "How many AI runs you will stop on other tasks, plus how many `queue_ai` starts returned `permission_required`." }
        },
        required: ["message"],
        additionalProperties: false
      }
    },
    argumentsSchema: permissionRequestInputSchema,
    call: input => request(input),
    errors: {
      unavailable: "Permission request action unavailable",
      shutdown: "Permission request action shutdown failed",
      arguments: "Invalid permission request arguments"
    }
  });
}
