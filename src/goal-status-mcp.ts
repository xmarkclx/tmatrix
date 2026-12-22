import { z } from "zod";
import { startLocalMcp, type LocalMcpServer } from "./local-mcp.js";
import type { RuntimeThreadOptions } from "./runtime-adapter.js";
import { GOAL_STATUS_MARKDOWN_LIMIT } from "./types.js";

// 1,000 characters can grow sixfold when JSON escapes control characters, plus the MCP envelope.
const MAX_BODY_BYTES = 16 * 1024;

/** Starts the loopback MCP server that offers `set_goal_status` to one runtime. */
export function startGoalStatusMcp(set: NonNullable<RuntimeThreadOptions["setGoalStatus"]>): Promise<LocalMcpServer> {
  return startLocalMcp({
    name: "tmatrix-goal-status",
    tool: {
      name: "set_goal_status",
      description: "Rewrite this task's Goal Status: a short plain Markdown summary (under 1,000 characters) of where the work stands, such as **Done:** … **Now:** … **Next:** … **Waiting on:** …. Each call replaces the previous status. Call it at each milestone and once before your final result.",
      inputSchema: {
        type: "object",
        properties: {
          markdown: { type: "string", maxLength: GOAL_STATUS_MARKDOWN_LIMIT, description: "The complete new Goal Status. An empty string clears it." }
        },
        required: ["markdown"],
        additionalProperties: false
      }
    },
    argumentsSchema: z.object({ markdown: z.string().max(GOAL_STATUS_MARKDOWN_LIMIT) }).strict(),
    call: ({ markdown }) => set(markdown),
    errors: {
      unavailable: "Goal Status action unavailable",
      shutdown: "Goal Status action shutdown failed",
      arguments: "Invalid Goal Status arguments"
    },
    maxBodyBytes: MAX_BODY_BYTES
  });
}
