import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { TicketApi } from "../src/api-client.js";
import { startChatMcp } from "../src/chat-mcp.js";
import { CHAT_CALL_WAIT_MS, ChatSession, type ChatClock } from "../src/chat-sessions.js";
import { nullLogger } from "../src/logger.js";
import type { RuntimeThreadOptions } from "../src/runtime-adapter.js";
import { makeTicket } from "./helpers.js";

type Chat = NonNullable<TicketApi["chat"]>;
const ticket = makeTicket();

function fakeClock() {
  let now = 1_000_000;
  const clock: ChatClock = { now: () => now, sleep: async (milliseconds, signal) => { signal.throwIfAborted(); now += milliseconds; } };
  return { clock, advance: (milliseconds: number) => { now += milliseconds; } };
}

describe("ChatSession", () => {
  it("sends replies and returns the person's messages as soon as they arrive", async () => {
    const { clock } = fakeClock();
    const chat = vi.fn<Chat>()
      .mockResolvedValueOnce({ status: "sent", report: ["Opened “Checkout bug”"] })
      .mockResolvedValueOnce({ status: "waiting" })
      .mockResolvedValueOnce({ status: "messages", messages: [{ role: "person", text: "Run it.", at: "2026-12-13T00:00:00.000Z" }] });
    const session = new ChatSession({ api: { chat }, ticket, logger: nullLogger(), clock });
    expect(await session.call({ action: "reply", text: "Filed it." })).toEqual({ status: "sent", report: ["Opened “Checkout bug”"] });
    expect(await session.call({ action: "wait" })).toEqual({ status: "messages", messages: [{ role: "person", text: "Run it.", at: "2026-12-13T00:00:00.000Z" }] });
    expect(chat.mock.calls.map(call => call[1])).toEqual([{ action: "reply", text: "Filed it." }, { action: "wait" }, { action: "wait" }]);
  });

  it("returns task search results in the same call", async () => {
    const results = {
      status: "results" as const, total: 1,
      tasks: [{ id: "6f1c1f0e-2f7a-4d0e-9a51-0e7f5d3c2b10", key: "SHOP-12", title: "Checkout on Safari", project: "Shop app",
        projectId: "0b7c3d6e-6f0a-4a3b-8f45-2c1d9e8a7b60", status: "TODO", updatedAt: "2026-12-13T00:00:00.000Z", snippet: "Tapping pay does nothing." }]
    };
    const chat = vi.fn<Chat>().mockResolvedValueOnce(results).mockResolvedValueOnce({ status: "waiting" });
    const session = new ChatSession({ api: { chat }, ticket, logger: nullLogger(), clock: fakeClock().clock });
    expect(await session.call({ action: "search", query: "safari checkout", status: ["open"] })).toEqual(results);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(chat.mock.calls[0]![1]).toEqual({ action: "search", query: "safari checkout", status: ["open"] });
    expect(await session.call({ action: "search", query: "x" })).toEqual({ status: "failed", message: "Tzu Do did not return search results." });
  });

  it("answers waiting after about 40 seconds and passes an end request on", async () => {
    const { clock, advance } = fakeClock();
    const chat = vi.fn<Chat>().mockImplementation(async () => { advance(10_000); return { status: "waiting" }; });
    const session = new ChatSession({ api: { chat }, ticket, logger: nullLogger(), clock });
    expect(await session.call({ action: "wait" })).toMatchObject({ status: "waiting" });
    expect(chat.mock.calls.length).toBeLessThanOrEqual(CHAT_CALL_WAIT_MS / 10_000);
    chat.mockResolvedValueOnce({ status: "end", reason: "No messages for 10 minutes." });
    expect(await session.call({ action: "wait" })).toEqual({ status: "end", message: "No messages for 10 minutes. Finish now with your final result." });
  });

  it("reports failures without throwing and refuses calls after close", async () => {
    const chat = vi.fn<Chat>().mockRejectedValue(new Error("HTTP 409"));
    const session = new ChatSession({ api: { chat }, ticket, logger: nullLogger(), clock: fakeClock().clock });
    expect(await session.call({ action: "reply", text: "Hi" })).toEqual({ status: "failed", message: "HTTP 409" });
    session.close();
    expect(await session.call({ action: "wait" })).toEqual({ status: "failed", message: "The chat is closed for this run." });
  });
});

describe("chat MCP tool", () => {
  it("wires the chat callback in every runtime adapter directory", async () => {
    const root = fileURLToPath(new URL("../src/adapters/", import.meta.url));
    const adapters = (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory());
    for (const adapter of adapters) {
      const directory = join(root, adapter.name);
      const files = (await readdir(directory, { recursive: true })).filter(file => file.endsWith(".ts"));
      const sources = await Promise.all(files.map(file => readFile(join(directory, file), "utf8")));
      expect(sources.some(source => /\bstartChatMcp\(\s*(?:options\.)?chat\b/.test(source)), adapter.name).toBe(true);
    }
  });

  it("lists the tool, validates arguments and forwards calls", async () => {
    const call = vi.fn<NonNullable<RuntimeThreadOptions["chat"]>>().mockResolvedValue({ status: "sent", report: [] });
    const server = await startChatMcp(call);
    const request = (method: string, params?: unknown) => fetch(server.url, {
      method: "POST", headers: { ...server.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
    }).then(response => response.json());
    try {
      expect(await request("tools/list")).toMatchObject({ result: { tools: [{ name: "chat" }] } });
      expect(await request("tools/call", { name: "chat", arguments: { action: "reply", text: "Hello" } })).toMatchObject({ result: { isError: false } });
      expect(call).toHaveBeenCalledWith({ action: "reply", text: "Hello" });
      expect(await request("tools/call", { name: "chat", arguments: { action: "reply" } })).toMatchObject({ error: { message: "Invalid chat arguments" } });
      const tools = await request("tools/list") as { result: { tools: Array<{ inputSchema: { properties: { action: { enum: string[] } } } }> } };
      expect(tools.result.tools[0]!.inputSchema.properties.action.enum).toEqual(["reply", "wait", "search"]);
      expect(await request("tools/call", { name: "chat", arguments: { action: "search", query: "SHOP-12", limit: 5 } })).toMatchObject({ result: { isError: false } });
      expect(call).toHaveBeenLastCalledWith({ action: "search", query: "SHOP-12", limit: 5 });
      expect(await request("tools/call", { name: "chat", arguments: { action: "search", limit: 100 } })).toMatchObject({ error: { message: "Invalid chat arguments" } });
    } finally {
      await server.close();
    }
  });
});
