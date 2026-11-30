import { z } from "zod";
import { startLocalMcp, type LocalMcpServer } from "./local-mcp.js";
import type { RuntimeThreadOptions } from "./runtime-adapter.js";
import { STATUS_UPDATE_TEXT_LIMIT } from "./status-updates.js";

export function startStatusUpdateMcp(post: NonNullable<RuntimeThreadOptions["postStatusUpdate"]>): Promise<LocalMcpServer> {
  return startLocalMcp({
    name: "tmatrix-status",
    tool: {
      name: "post_status_update",
      description: "Post a short, silent note to the task thread. It sends no notifications and does not change the task status. Updates are rate limited. Save the complete summary for your final structured handoff.",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string", maxLength: STATUS_UPDATE_TEXT_LIMIT } },
        required: ["text"],
        additionalProperties: false
      }
    },
    argumentsSchema: z.object({ text: z.string().max(STATUS_UPDATE_TEXT_LIMIT) }).strict(),
    call: ({ text }) => post(text),
    errors: {
      unavailable: "Status update action unavailable",
      shutdown: "Status update action shutdown failed",
      arguments: "Invalid status update arguments"
    }
  });
}
