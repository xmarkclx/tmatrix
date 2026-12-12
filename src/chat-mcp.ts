import { startLocalMcp, type LocalMcpServer } from "./local-mcp.js";
import type { RuntimeThreadOptions } from "./runtime-adapter.js";
import { CHAT_TEXT_LIMIT, chatInputSchema } from "./types.js";

// A 20,000-character reply can grow sixfold once JSON escapes it, plus the MCP envelope.
const MAX_BODY_BYTES = 160 * 1024;

/** Starts the loopback MCP server that offers `chat` (live replies and waiting for the person) to one runtime. */
export function startChatMcp(chat: NonNullable<RuntimeThreadOptions["chat"]>): Promise<LocalMcpServer> {
  return startLocalMcp({
    name: "tmatrix-chat",
    tool: {
      name: "chat",
      description: "Talk with the person live. action \"reply\" sends `text` to the chat straight away. action \"wait\" listens for the person's next messages for up to 40 seconds: it returns `messages`, `waiting` (call wait again), or `end` (finish the run now with your final result).",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["reply", "wait"] },
          text: { type: "string", minLength: 1, maxLength: CHAT_TEXT_LIMIT, description: "reply only: the message to send." }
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
