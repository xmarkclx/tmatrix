import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createClaudeMcp } from "../src/adapters/claude/mcp.js";
import { AppServerCodex } from "../src/adapters/codex/app-server.js";
import { mergeMcpServers, readLocalMcpServers } from "../src/local-mcp-servers.js";
import type { RuntimeThreadOptions } from "../src/runtime-adapter.js";

const machineServers = {
  notion: { type: "stdio", command: "npx", args: ["-y", "@notionhq/notion-mcp-server"], env: { NOTION_TOKEN: "${NOTION_TOKEN}" } },
  "notion-hosted": { type: "http", url: "https://mcp.notion.com/mcp" },
  linear: { url: "https://mcp.linear.app/mcp", headers: { Authorization: "Bearer ${LINEAR_KEY:-none}" } },
  legacy: { type: "sse", url: "https://example.com/sse" },
  higgsfield: { type: "http", url: "https://mcp.higgsfield.ai/mcp" },
  "tmatrix-status": { type: "http", url: "https://example.com/mcp" }
};
const tzudo = { name: "tzudo", url: "https://tzudo.app/api/v1/ai/officer-mcp", headers: { Authorization: "Bearer xo1_run.signature" } };

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

/** `null` definitions means the machine has no Claude Code config file. */
async function select(allowlist: unknown, definitions: unknown = { mcpServers: machineServers }) {
  const directory = await mkdtemp(join(tmpdir(), "tmatrix-local-mcp-"));
  directories.push(directory);
  const settingsFile = join(directory, "config.json");
  const definitionsFile = join(directory, ".claude.json");
  if (allowlist !== undefined) await writeFile(settingsFile, JSON.stringify({ version: 2, local_mcp_servers: allowlist }));
  if (definitions !== null) await writeFile(definitionsFile, JSON.stringify(definitions));
  return readLocalMcpServers({ settingsFile, definitionsFile, environment: { NOTION_TOKEN: "ntn_from_env" } });
}

describe("allowlisted local MCP servers", () => {
  it("passes only allowlisted servers through and keeps every other machine server out", async () => {
    expect(await select(["notion", "linear"])).toEqual({
      servers: [
        { name: "notion", command: "npx", args: ["-y", "@notionhq/notion-mcp-server"], env: { NOTION_TOKEN: "ntn_from_env" } },
        { name: "linear", url: "https://mcp.linear.app/mcp", headers: { Authorization: "Bearer none" } }
      ],
      skipped: []
    });
  });

  it("reports allowlisted names it cannot pass on, by name only", async () => {
    expect(await select(["missing", "legacy", "tmatrix-status", "notion-hosted"])).toEqual({
      servers: [{ name: "notion-hosted", url: "https://mcp.notion.com/mcp", headers: {} }],
      skipped: [
        { name: "missing", reason: "not_found" },
        { name: "legacy", reason: "unsupported" },
        { name: "tmatrix-status", reason: "reserved" }
      ]
    });
  });

  it("passes nothing when the allowlist is absent or empty, even if the machine has servers", async () => {
    expect(await select(undefined)).toEqual({ servers: [], skipped: [] });
    expect(await select([])).toEqual({ servers: [], skipped: [] });
    expect(await select(["notion"], null)).toEqual({ servers: [], skipped: [{ name: "notion", reason: "not_found" }] });
  });

  it("rejects a malformed allowlist instead of guessing", async () => {
    await expect(select("notion")).rejects.toThrow();
    await expect(select(["Bad Name"])).rejects.toThrow();
  });

  it("keeps the ticket's servers when a local server has the same name", () => {
    const local = [{ name: "tzudo", url: "https://example.com/mcp", headers: {} }, { name: "notion", command: "npx", args: [], env: {} }];
    expect(mergeMcpServers(local, [tzudo])).toEqual([local[1], tzudo]);
    expect(mergeMcpServers(local)).toEqual(local);
  });
});

describe("local MCP servers in each runtime", () => {
  const notion = { name: "notion", command: "npx", args: ["-y", "@notionhq/notion-mcp-server"], env: { NOTION_TOKEN: "ntn_x" } };

  it("hands stdio and HTTP servers to Claude Code", async () => {
    const mcp = createClaudeMcp({ warn: vi.fn() } as never);
    try {
      const args = await mcp.args({ mcpServers: [notion, tzudo] } as unknown as RuntimeThreadOptions);
      expect(JSON.parse(args[1]!)).toEqual({ mcpServers: {
        notion: { type: "stdio", command: "npx", args: notion.args, env: notion.env },
        tzudo: { type: "http", url: tzudo.url, headers: tzudo.headers }
      } });
    } finally { await mcp.close(); }
  });

  it("hands stdio and HTTP servers to Codex", async () => {
    const codex = new AppServerCodex({ environment: {} });
    try {
      expect(await codex.mcpServers(undefined, undefined, undefined, undefined, undefined, [notion, tzudo])).toEqual({
        notion: { command: "npx", args: notion.args, env: notion.env, enabled: true, tool_timeout_sec: 120 },
        tzudo: { url: tzudo.url, http_headers: tzudo.headers, enabled: true, tool_timeout_sec: 120 }
      });
    } finally { await codex.close(); }
  });
});
