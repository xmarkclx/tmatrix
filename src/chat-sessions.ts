import { setTimeout as sleep } from "node:timers/promises";
import type { Logger } from "pino";
import type { TicketApi } from "./api-client.js";
import { toError } from "./errors.js";
import { redactSecrets } from "./helpers/redact-secrets.js";
import type { ChatInput, ChatResponse, Ticket } from "./types.js";

/**
 * Longest one `wait` call stays open before answering "waiting". Agent runtimes
 * cut off tool calls that stay silent for about a minute, so a long wait is
 * spread over several calls.
 */
export const CHAT_CALL_WAIT_MS = 40_000;
/** Pause between server checks when the server answers "waiting" early. */
export const CHAT_RETRY_MS = 1_000;

export type ChatResult =
  | { status: "sent"; report: string[] }
  | Extract<ChatResponse, { status: "results" }>
  | { status: "messages"; messages: Array<{ role: string; text: string; at: string }> }
  | { status: "waiting"; message: string }
  | { status: "end"; message: string }
  | { status: "failed"; message: string };

const KEEP_WAITING = "No new messages yet. Call chat with action \"wait\" again to keep listening.";

export interface ChatClock {
  now(): number;
  sleep(milliseconds: number, signal: AbortSignal): Promise<void>;
}

const systemClock: ChatClock = {
  now: () => Date.now(),
  sleep: async (milliseconds, signal) => { await sleep(milliseconds, undefined, { signal }); }
};

/**
 * Carries one live chat between the agent and the person. `reply` posts the
 * agent's message; `search` returns matching tasks from Tzu Do straight away; `wait` asks Tzu Do for new messages (Tzu Do itself holds each
 * request open briefly) and keeps asking for up to 40 seconds before answering
 * "waiting", so the agent stays warm without one very long tool call.
 */
export class ChatSession {
  private readonly controller = new AbortController();
  private readonly clock: ChatClock;

  constructor(private readonly options: {
    api: Pick<TicketApi, "chat">;
    ticket: Ticket;
    logger: Logger;
    signal?: AbortSignal;
    clock?: ChatClock;
  }) {
    this.clock = options.clock ?? systemClock;
    options.signal?.addEventListener("abort", this.close, { once: true });
    if (options.signal?.aborted) this.close();
  }

  close = (): void => {
    this.options.signal?.removeEventListener("abort", this.close);
    this.controller.abort();
  };

  /** Sends a reply, waits for messages or searches tasks. Never throws. */
  async call(input: ChatInput): Promise<ChatResult> {
    const { api, ticket, logger } = this.options;
    const signal = this.controller.signal;
    if (signal.aborted) return { status: "failed", message: "The chat is closed for this run." };
    if (!api.chat) return { status: "failed", message: "Chat is unavailable." };
    try {
      if (input.action === "reply") {
        const sent = await api.chat(ticket, input, signal);
        return sent.status === "sent" ? sent : { status: "failed", message: "Tzu Do did not confirm the reply." };
      }
      if (input.action === "search") {
        const found = await api.chat(ticket, input, signal);
        return found.status === "results" ? found : { status: "failed", message: "Tzu Do did not return search results." };
      }
      const end = this.clock.now() + CHAT_CALL_WAIT_MS;
      for (;;) {
        const answer = await api.chat(ticket, input, signal);
        if (answer.status === "messages") return answer;
        if (answer.status === "end") return { status: "end", message: `${answer.reason} Finish now with your final result.` };
        if (this.clock.now() + CHAT_RETRY_MS >= end) return { status: "waiting", message: KEEP_WAITING };
        await this.clock.sleep(CHAT_RETRY_MS, signal);
      }
    } catch (cause) {
      logger.warn({ event: "chat.request_failed", ticket_id: ticket.ticket_id, action: input.action }, "Chat request failed");
      return { status: "failed", message: redactSecrets(toError(cause).message) };
    }
  }
}
