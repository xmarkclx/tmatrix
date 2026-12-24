import { z } from "zod";
import { externalIdSchema } from "./identity-transport.js";
import { startLocalMcp, type LocalMcpServer } from "./local-mcp.js";
import type { RuntimeThreadOptions } from "./runtime-adapter.js";
import { STATUS_UPDATE_TEXT_LIMIT } from "./status-updates.js";

// Room for the longest update with every character JSON-escaped.
const MAX_BODY_BYTES = 160 * 1024;

export function startStatusUpdateMcp(post: NonNullable<RuntimeThreadOptions["postStatusUpdate"]>): Promise<LocalMcpServer> {
  return startLocalMcp({
    name: "tmatrix-status",
    maxBodyBytes: MAX_BODY_BYTES,
    tool: {
      name: "post_status_update",
      description: "Post a short, silent note to the task thread. It sends no notifications and does not change the task status. Set reply_to_comment_id to a person's comment ID (from \"Human instruction #ID\") to answer that comment in a thread while you keep working. Updates are rate limited. Save the complete summary for your final structured handoff.",
      inputSchema: {
        type: "object",
        properties: {
          text: { type: "string", maxLength: STATUS_UPDATE_TEXT_LIMIT },
          reply_to_comment_id: { type: "string", description: "Exact ID of the person's comment this answers. Omit for progress notes." }
        },
        required: ["text"],
        additionalProperties: false
      }
    },
    argumentsSchema: z.object({
      text: z.string().max(STATUS_UPDATE_TEXT_LIMIT),
      reply_to_comment_id: z.string().refine(value => externalIdSchema.safeParse(value).success, "Invalid comment ID").optional()
    }).strict(),
    call: ({ text, reply_to_comment_id }) => reply_to_comment_id === undefined ? post(text) : post(text, reply_to_comment_id),
    errors: {
      unavailable: "Status update action unavailable",
      shutdown: "Status update action shutdown failed",
      arguments: "Invalid status update arguments"
    }
  });
}
