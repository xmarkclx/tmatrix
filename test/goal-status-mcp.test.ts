import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { ApiClient } from "../src/api-client.js";
import { startGoalStatusMcp } from "../src/goal-status-mcp.js";
import { GoalStatusWriter } from "../src/goal-status.js";
import { nullLogger } from "../src/logger.js";
import { Metrics } from "../src/metrics.js";
import type { RuntimeThreadOptions } from "../src/runtime-adapter.js";
import { makeConfig, makeTicket } from "./helpers.js";

const goalStatusUrl = "https://tasks.example.test/api/v1/ai/tickets/T-1001/goal-status";

async function call(set: NonNullable<RuntimeThreadOptions["setGoalStatus"]>, run: (request: (method: string, params?: unknown) => Promise<unknown>) => Promise<void>) {
  const server = await startGoalStatusMcp(set);
  const request = async (method: string, params?: unknown) => {
    const response = await fetch(server.url, {
      method: "POST", headers: { ...server.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
    });
    return response.json();
  };
  try { await run(request); } finally { await server.close(); }
}

const toolText = (value: unknown) => ({ result: { content: [{ type: "text", text: JSON.stringify(value) }], isError: false } });

describe("set_goal_status MCP tool", () => {
  it("wires the Goal Status callback to the MCP server in every runtime adapter", async () => {
    const root = fileURLToPath(new URL("../src/adapters/", import.meta.url));
    const adapters = (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory());
    expect(adapters.length).toBeGreaterThan(0);
    for (const adapter of adapters) {
      const directory = join(root, adapter.name);
      const files = (await readdir(directory, { recursive: true })).filter(file => file.endsWith(".ts"));
      const sources = await Promise.all(files.map(file => readFile(join(directory, file), "utf8")));
      expect(sources.some(source => /\bstartGoalStatusMcp\(\s*(?:options\.)?setGoalStatus\b/.test(source)), adapter.name).toBe(true);
    }
  });

  it("forwards the markdown with the ticket envelope to the goal_status endpoint", async () => {
    const fetchApi = vi.fn<typeof globalThis.fetch>()
      .mockImplementation(async () => Response.json({ success: true, goal_status_at: "2026-12-23T10:00:00.000Z" }));
    const api = new ApiClient({ config: makeConfig(), logger: nullLogger(), metrics: new Metrics(), fetch: fetchApi });
    const ticket = makeTicket({ input_revision: 4 });
    ticket.endpoints.goal_status = `POST ${goalStatusUrl}`;
    const writer = new GoalStatusWriter({ api, ticket, logger: nullLogger(), inputRevision: 4 });
    const markdown = "**Done:** schema\n**Now:** API\n**Next:** UI\n**Waiting on:** nothing";

    await call(value => writer.set(value), async request => {
      expect(await request("tools/list")).toMatchObject({ result: { tools: [{
        name: "set_goal_status",
        inputSchema: { properties: { markdown: { type: "string", maxLength: 1000 } }, required: ["markdown"] }
      }] } });
      for (const args of [{}, { markdown: "x".repeat(1001) }, { markdown: "ok", extra: true }]) {
        expect(await request("tools/call", { name: "set_goal_status", arguments: args })).toMatchObject({ error: { code: -32602 } });
      }
      expect(await request("tools/call", { name: "set_goal_status", arguments: { markdown } }))
        .toMatchObject(toolText({ status: "saved", goal_status_at: "2026-12-23T10:00:00.000Z" }));
      writer.setInputRevision(5);
      expect(await request("tools/call", { name: "set_goal_status", arguments: { markdown: "" } }))
        .toMatchObject(toolText({ status: "saved", goal_status_at: "2026-12-23T10:00:00.000Z" }));
    });

    const envelope = { ticket_id: "T-1001", worker_id: "w-1001", instance_id: "test-instance", swarm_id: "test-swarm" };
    expect(fetchApi.mock.calls.map(([url, init]) => [url, init?.method, JSON.parse(String(init?.body))])).toEqual([
      [goalStatusUrl, "POST", { ...envelope, input_revision: 4, goal_status: { markdown } }],
      [goalStatusUrl, "POST", { ...envelope, input_revision: 5, goal_status: { markdown: "" } }]
    ]);
  });

  it("answers that Goal Status is not available when the server sent no goal_status endpoint", async () => {
    const setGoalStatus = vi.fn();
    const writer = new GoalStatusWriter({ api: { setGoalStatus }, ticket: makeTicket(), logger: nullLogger(), inputRevision: 1 });
    await call(markdown => writer.set(markdown), async request => {
      expect(await request("tools/call", { name: "set_goal_status", arguments: { markdown: "**Now:** testing" } }))
        .toMatchObject(toolText({ status: "unavailable", message: "Goal Status is not available on this Tzu Do server." }));
    });
    expect(setGoalStatus).not.toHaveBeenCalled();
  });

  it("surfaces a server error as a failed tool result and stops after the run ends", async () => {
    const fetchApi = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 400 }))
      .mockResolvedValueOnce(new Response(null, { status: 409 }));
    const api = new ApiClient({ config: makeConfig(), logger: nullLogger(), metrics: new Metrics(), fetch: fetchApi, sleep: async () => undefined });
    const ticket = makeTicket();
    ticket.endpoints.goal_status = `POST ${goalStatusUrl}`;
    const writer = new GoalStatusWriter({ api, ticket, logger: nullLogger(), inputRevision: 1 });
    await call(markdown => writer.set(markdown), async request => {
      const set = () => request("tools/call", { name: "set_goal_status", arguments: { markdown: "**Now:** testing" } });
      expect(await set()).toMatchObject(toolText({ status: "failed", message: "API returned HTTP 400 for goal_status" }));
      expect(await set()).toMatchObject(toolText({ status: "failed", message: "API returned HTTP 409 for goal_status" }));
      expect(await set()).toMatchObject(toolText({ status: "rejected", reason: "closed" }));
    });
    expect(fetchApi).toHaveBeenCalledTimes(2);
  });
});
