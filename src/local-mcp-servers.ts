import { readFile } from "node:fs/promises";
import { z } from "zod";
import { MCP_SERVER_NAME, type McpServer, type RemoteMcpServer } from "./types.js";

/**
 * Local MCP servers the person opted into, read from Claude Code's user config
 * (`mcpServers` in ~/.claude.json). Only names on the TMatrix settings allowlist
 * (`local_mcp_servers` in config.json) are passed to agent sessions, so other
 * servers configured on the machine stay out. Both files are read for every
 * ticket, so edits apply to the next task without restarting the engine.
 */
export interface LocalMcpSources {
  /** TMatrix settings file holding the `local_mcp_servers` allowlist. */
  settingsFile: string;
  /** Claude Code user config holding the server definitions. */
  definitionsFile: string;
  /** Values for `${VAR}` and `${VAR:-default}` references in definitions. */
  environment: Record<string, string | undefined>;
}

export interface LocalMcpSelection {
  servers: McpServer[];
  /** Allowlisted names that were not passed on, with a reason. Never holds values. */
  skipped: { name: string; reason: "not_found" | "unsupported" | "reserved" }[];
}

const allowlistSchema = z.object({ local_mcp_servers: z.array(z.string().regex(MCP_SERVER_NAME)).max(16).optional() });
const stringRecord = z.record(z.string(), z.string()).optional();
const definitionSchema = z.union([
  z.object({ type: z.enum(["http", "streamable-http"]).optional(), url: z.url({ protocol: /^https?$/ }), headers: stringRecord }),
  z.object({ type: z.literal("stdio").optional(), command: z.string().min(1), args: z.array(z.string()).optional(), env: stringRecord })
]);

export async function readLocalMcpServers(sources: LocalMcpSources): Promise<LocalMcpSelection> {
  const allowed = allowlistSchema.parse(await readJson(sources.settingsFile) ?? {}).local_mcp_servers ?? [];
  if (allowed.length === 0) return { servers: [], skipped: [] };
  const definitions = z.object({ mcpServers: z.record(z.string(), z.unknown()).optional() }).passthrough()
    .parse(await readJson(sources.definitionsFile) ?? {}).mcpServers ?? {};
  const selection: LocalMcpSelection = { servers: [], skipped: [] };
  for (const name of new Set(allowed)) {
    if (name.startsWith("tmatrix")) { selection.skipped.push({ name, reason: "reserved" }); continue; }
    if (!Object.hasOwn(definitions, name)) { selection.skipped.push({ name, reason: "not_found" }); continue; }
    const parsed = definitionSchema.safeParse(expand(definitions[name], sources.environment));
    if (!parsed.success) { selection.skipped.push({ name, reason: "unsupported" }); continue; }
    const server = parsed.data;
    selection.servers.push("url" in server
      ? { name, url: server.url, headers: server.headers ?? {} }
      : { name, command: server.command, args: server.args ?? [], env: server.env ?? {} });
  }
  return selection;
}

/** The ticket's servers win a name clash, so Tzu Do's tools are never replaced by a local server. */
export function mergeMcpServers(local: readonly McpServer[], ticket: readonly RemoteMcpServer[] = []): McpServer[] {
  const taken = new Set(ticket.map(server => server.name));
  return [...local.filter(server => !taken.has(server.name)), ...ticket];
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Claude Code expands `${VAR}` and `${VAR:-default}`; Codex and Antigravity do not, so expand before handing over. */
function expand(value: unknown, environment: LocalMcpSources["environment"]): unknown {
  if (typeof value === "string") {
    return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_match, key: string, fallback?: string) =>
      environment[key] ?? fallback ?? "");
  }
  if (Array.isArray(value)) return value.map(entry => expand(entry, environment));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, expand(entry, environment)]));
  }
  return value;
}
