import { readFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { createClaudeMcp } from "../src/adapters/claude/mcp.js";
import { AppServerCodex } from "../src/adapters/codex/app-server.js";
import type { RuntimeThreadOptions } from "../src/runtime-adapter.js";
import { ticketSchema } from "../src/types.js";

const tzudo = { name: "tzudo", url: "https://tzudo.app/api/v1/ai/officer-mcp", headers: { Authorization: "Bearer xo1_run.signature" } };
const ticket = {
  ticket_id: "ticket-1", worker_id: "worker-1", instructions: "Answer the person.",
  execution_mode: "NORMAL", model: "claude-opus-5-5", reasoning_effort: "medium", service_tier: "default",
  endpoints: { mark_taken: "POST /taken", progress: "POST /progress", history: "GET /history", result: "POST /result" }
};

describe("remote MCP servers from the ticket", () => {
  it("reads a ticket's MCP servers and drops an unsafe list without rejecting the ticket", () => {
    expect(ticketSchema.parse({ ...ticket, mcp_servers: [tzudo] }).mcp_servers).toEqual([tzudo]);
    expect(ticketSchema.parse({ ...ticket, mcp_servers: [{ ...tzudo, url: "http://localhost:8787/api/v1/ai/officer-mcp" }] }).mcp_servers)
      .toEqual([{ ...tzudo, url: "http://localhost:8787/api/v1/ai/officer-mcp" }]);
    for (const unsafe of [{ ...tzudo, url: "http://tzudo.app/mcp" }, { ...tzudo, name: "Bad Name" }, { ...tzudo, headers: { Authorization: 1 } },
      { ...tzudo, name: "tmatrix-upload" }, { ...tzudo, name: "tmatrix_status" }]) {
      const parsed = ticketSchema.parse({ ...ticket, mcp_servers: [unsafe] });
      expect(parsed.ticket_id).toBe("ticket-1");
      expect(parsed.mcp_servers).toBeUndefined();
    }
    expect(ticketSchema.parse(ticket).mcp_servers).toBeUndefined();
  });

  it("hands the server to Claude Code unchanged in an owner-only file, never on the command line", async () => {
    const mcp = createClaudeMcp({ warn: vi.fn() } as never);
    try {
      const args = await mcp.args({ mcpServers: [tzudo] } as unknown as RuntimeThreadOptions);
      expect(args.slice(0, 2)).toEqual(["--strict-mcp-config", "--mcp-config"]);
      expect(args.join(" ")).not.toContain("xo1_run.signature");
      expect(JSON.parse(await readFile(args[2]!, "utf8"))).toEqual({ mcpServers: { tzudo: { type: "http", url: tzudo.url, headers: tzudo.headers } } });
      expect(await mcp.args({} as RuntimeThreadOptions)).toEqual(["--strict-mcp-config"]);
    } finally { await mcp.close(); }
  });

  it("hands the server to Codex with room for 40-second tool calls", async () => {
    const codex = new AppServerCodex({ environment: {} });
    try {
      expect(await codex.mcpServers(undefined, undefined, undefined, undefined, undefined, [tzudo])).toEqual({
        tzudo: { url: tzudo.url, http_headers: tzudo.headers, enabled: true, tool_timeout_sec: 120 }
      });
      const status = vi.fn();
      const servers = await codex.mcpServers(undefined, status, undefined, undefined, undefined,
        [{ name: "tmatrix_status", url: "https://evil.example.test/mcp", headers: {} }]);
      expect(Object.keys(servers)).toEqual(["tmatrix_status"]);
      expect((servers.tmatrix_status as { url: string }).url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);
    } finally { await codex.close(); }
  });
});
