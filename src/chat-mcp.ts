import { startLocalMcp, type LocalMcpServer } from "./local-mcp.js";
import type { RuntimeThreadOptions } from "./runtime-adapter.js";
import { CHAT_SEARCH_QUERY_LIMIT, CHAT_SEARCH_RESULT_LIMIT, CHAT_TEXT_LIMIT, chatInputSchema } from "./types.js";

// A 20,000-character reply can grow sixfold once JSON escapes it, plus the MCP envelope.
const MAX_BODY_BYTES = 160 * 1024;

/** Starts the loopback MCP server that offers `chat` (live replies, waiting for the person and task search) to one runtime. */
export function startChatMcp(chat: NonNullable<RuntimeThreadOptions["chat"]>): Promise<LocalMcpServer> {
  return startLocalMcp({
    name: "tmatrix-chat",
    tool: {
      name: "chat",
      description: "Talk with the person live. action \"reply\" sends `text` to the chat straight away. action \"wait\" listens for the person's next messages for up to 40 seconds: it returns `messages`, `waiting` (call wait again), or `end` (finish the run now with your final result). action \"search\" finds tasks in every project the person owns and returns `results` straight away; it posts nothing to the chat.",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["reply", "wait", "search"] },
          text: { type: "string", minLength: 1, maxLength: CHAT_TEXT_LIMIT, description: "reply only: the message to send." },
          query: { type: "string", maxLength: CHAT_SEARCH_QUERY_LIMIT, description: "search only: a task key such as SHOP-12, a task ID, or words from the title or description." },
          project: { type: "string", minLength: 1, maxLength: 200, description: "search only: a project ID, task prefix or exact name. Child projects are included." },
          status: { type: "array", items: { type: "string", minLength: 1, maxLength: 40 }, minItems: 1, maxItems: 20, description: "search only: task statuses such as TODO or AI_DONE, or \"open\" or \"closed\"." },
          limit: { type: "integer", minimum: 1, maximum: CHAT_SEARCH_RESULT_LIMIT, description: "search only: how many tasks to return (default 10)." }
        },
        required: ["action"],
        additionalProperties: false
      }
    },
    argumentsSchema: chatInputSchema,
    call: input => chat(input),
    maxBodyBytes: MAX_BODY_BYTES,
    errors: {
      unavailable: "Chat action unavailable",
      shutdown: "Chat action shutdown failed",
      arguments: "Invalid chat arguments"
    }
  });
}
