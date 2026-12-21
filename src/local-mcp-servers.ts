import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isIP } from "node:net";
import { z } from "zod";
import { MCP_SERVER_NAME, type McpServer, type RemoteMcpServer } from "./types.js";

/**
 * Local MCP servers the person opted into, read from Claude Code's user config
 * (`mcpServers` in ~/.claude.json). Only names on the TMatrix settings allowlist
 * (`local_mcp_servers` in config.json) are passed to agent sessions, so other
 * servers configured on the machine stay out. Both files are read for every
 * ticket, so edits apply to the next task without restarting the engine.
 *
 * `tmatrix mcp allow` also stores a hash of each definition. A definition that
 * changed since then (for example, edited by an agent) is skipped until the
 * person allows it again, so an agent cannot turn one run into a lasting command.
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
  skipped: { name: string; reason: "not_found" | "unsupported" | "reserved" | "unpinned" | "changed" }[];
}

const allowlistSchema = z.object({
  local_mcp_servers: z.array(z.string().regex(MCP_SERVER_NAME)).max(16).optional(),
  local_mcp_server_pins: z.record(z.string(), z.string()).optional()
});
const stringRecord = z.record(z.string(), z.string()).optional();
/** Plain HTTP only reaches this machine; anything remote must use https. */
const localMcpUrl = z.url({ protocol: /^https?$/ }).refine(value => {
  const url = new URL(value);
  if (url.protocol === "https:") return true;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "::1" || (isIP(host) === 4 && host.startsWith("127."));
}, "Remote MCP servers must use https");
const definitionSchema = z.union([
  z.object({ type: z.enum(["http", "streamable-http"]).optional(), url: localMcpUrl, headers: stringRecord }),
  z.object({ type: z.literal("stdio").optional(), command: z.string().min(1), args: z.array(z.string()).optional(), env: stringRecord })
]);

export async function readLocalMcpServers(sources: LocalMcpSources): Promise<LocalMcpSelection> {
  const settings = allowlistSchema.parse(await readJson(sources.settingsFile) ?? {});
  const allowed = settings.local_mcp_servers ?? [];
  const pins = settings.local_mcp_server_pins ?? {};
  if (allowed.length === 0) return { servers: [], skipped: [] };
  const definitions = z.object({ mcpServers: z.record(z.string(), z.unknown()).optional() }).passthrough()
    .parse(await readJson(sources.definitionsFile) ?? {}).mcpServers ?? {};
  const selection: LocalMcpSelection = { servers: [], skipped: [] };
  for (const name of new Set(allowed)) {
    if (name.startsWith("tmatrix")) { selection.skipped.push({ name, reason: "reserved" }); continue; }
    if (!Object.hasOwn(definitions, name)) { selection.skipped.push({ name, reason: "not_found" }); continue; }
    if (!Object.hasOwn(pins, name)) { selection.skipped.push({ name, reason: "unpinned" }); continue; }
    if (pins[name] !== mcpDefinitionPin(definitions[name])) { selection.skipped.push({ name, reason: "changed" }); continue; }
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

/** Matches `tmatrix mcp allow`: SHA-256 of the definition as compact JSON with sorted keys. */
export function mcpDefinitionPin(definition: unknown): string {
  return `sha256:${createHash("sha256").update(canonicalJson(definition)).digest("hex")}`;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Claude Code's user config also stores project history, so allow a generous size. */
const MAX_CONFIG_BYTES = 32 * 1024 * 1024;

/**
 * Reads a config file only if it is a regular file (not a symlink) owned by this
 * user and writable by no one else, so another account cannot plant servers.
 */
async function readJson(path: string): Promise<unknown> {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error(`${path} is not a regular file`);
    if (typeof process.getuid === "function" && info.uid !== process.getuid()) throw new Error(`${path} is not owned by this user`);
    if (info.mode & 0o022) throw new Error(`${path} is writable by other users`);
    if (info.size > MAX_CONFIG_BYTES) throw new Error(`${path} is too large`);
    return JSON.parse(await file.readFile("utf8"));
  } finally {
    await file.close();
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
