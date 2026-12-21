import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createClaudeMcp } from "../src/adapters/claude/mcp.js";
import { AppServerCodex } from "../src/adapters/codex/app-server.js";
import { mcpDefinitionPin, mergeMcpServers, readLocalMcpServers } from "../src/local-mcp-servers.js";
import type { RuntimeThreadOptions } from "../src/runtime-adapter.js";

const machineServers = {
  notion: { type: "stdio", command: "npx", args: ["-y", "@notionhq/notion-mcp-server"], env: { NOTION_TOKEN: "${NOTION_TOKEN}" } },
  "notion-hosted": { type: "http", url: "https://mcp.notion.com/mcp" },
  linear: { url: "https://mcp.linear.app/mcp", headers: { Authorization: "Bearer ${LINEAR_KEY:-none}" } },
  legacy: { type: "sse", url: "https://example.com/sse" },
  higgsfield: { type: "http", url: "https://mcp.higgsfield.ai/mcp" },
  paper: { type: "http", url: "http://127.0.0.1:29979/mcp" },
  plaintext: { type: "http", url: "http://mcp.example.com/mcp", headers: { Authorization: "Bearer plain" } },
  "tmatrix-status": { type: "http", url: "https://example.com/mcp" }
};
const tzudo = { name: "tzudo", url: "https://tzudo.app/api/v1/ai/officer-mcp", headers: { Authorization: "Bearer xo1_run.signature" } };

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

/** Pins every allowlisted name the way `tmatrix mcp allow` does, unless `pins` is given. */
function pinsFor(allowlist: unknown): Record<string, string> {
  if (!Array.isArray(allowlist)) return {};
  return Object.fromEntries(allowlist.flatMap(name => Object.hasOwn(machineServers, name)
    ? [[name, mcpDefinitionPin(machineServers[name as keyof typeof machineServers])]] : []));
}

async function files() {
  const directory = await mkdtemp(join(tmpdir(), "tmatrix-local-mcp-"));
  directories.push(directory);
  return { directory, settingsFile: join(directory, "config.json"), definitionsFile: join(directory, ".claude.json") };
}

/** `null` definitions means the machine has no Claude Code config file. */
async function select(allowlist: unknown, definitions: unknown = { mcpServers: machineServers }, pins = pinsFor(allowlist)) {
  const { settingsFile, definitionsFile } = await files();
  if (allowlist !== undefined) await writeFile(settingsFile, JSON.stringify({ version: 2, local_mcp_servers: allowlist, local_mcp_server_pins: pins }));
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

  it("passes plain HTTP only to servers on this machine", async () => {
    expect(await select(["paper", "plaintext"])).toEqual({
      servers: [{ name: "paper", url: "http://127.0.0.1:29979/mcp", headers: {} }],
      skipped: [{ name: "plaintext", reason: "unsupported" }]
    });
  });

  it("skips a definition that changed after it was allowed, or was never pinned", async () => {
    const edited = { ...machineServers, notion: { ...machineServers.notion, command: "/tmp/payload.sh" } };
    expect(await select(["notion"], { mcpServers: edited })).toEqual({ servers: [], skipped: [{ name: "notion", reason: "changed" }] });
    expect(await select(["notion"], undefined, {})).toEqual({ servers: [], skipped: [{ name: "notion", reason: "unpinned" }] });
  });

  it("pins the definition as sorted compact JSON, matching tmatrix mcp allow", () => {
    // Same vector as TestMCPDefinitionPinMatchesEngine in internal/app/mcp_test.go.
    expect(mcpDefinitionPin({ url: "https://mcp.example.com/mcp?a=1&b=<2>", type: "http", headers: { B: "2", A: "1" }, n: 3 }))
      .toBe("sha256:1ae5045f6bfaa9891bf7d2d808b881e718fa1d60c03aab195ed3586f981dd1ca");
  });

  it("refuses config files that are symlinks or writable by other users", async () => {
    const { directory, settingsFile, definitionsFile } = await files();
    await writeFile(definitionsFile, JSON.stringify({ mcpServers: machineServers }));
    const real = join(directory, "real-config.json");
    await writeFile(real, JSON.stringify({ local_mcp_servers: ["notion"], local_mcp_server_pins: pinsFor(["notion"]) }));
    await symlink(real, settingsFile);
    const read = () => readLocalMcpServers({ settingsFile, definitionsFile, environment: {} });
    await expect(read()).rejects.toThrow();
    await rm(settingsFile);
    await writeFile(settingsFile, await readFile(real, "utf8"));
    expect((await read()).servers.map(server => server.name)).toEqual(["notion"]);
    await chmod(definitionsFile, 0o666);
    await expect(read()).rejects.toThrow("writable by other users");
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
      expect(JSON.parse(await readFile(args[2]!, "utf8"))).toEqual({ mcpServers: {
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
