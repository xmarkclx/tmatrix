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
      description: "Ask the person once for permission to make more than 20 task edits in this run or to start, queue or stop AI runs on other tasks. Ask for the whole batch in one call. The call waits up to 10 minutes and returns approved, rejected, timeout or failed.",
      inputSchema: {
        type: "object",
        properties: {
          message: { type: "string", minLength: 1, maxLength: PERMISSION_MESSAGE_LIMIT, description: "What you will do and why, in one or two sentences." },
          edits: { type: "integer", minimum: 1, maximum: PERMISSION_EDITS_LIMIT, description: "Total task edits you need in this run." },
          ai_runs: { type: "integer", minimum: 1, maximum: PERMISSION_AI_RUNS_LIMIT, description: "Total AI runs you will start, queue or stop." }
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
