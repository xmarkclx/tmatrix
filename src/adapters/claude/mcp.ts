import { startGoalStatusMcp } from "../../goal-status-mcp.js";
import { startImageUploadMcp } from "../../image-upload-mcp.js";
import type { LocalMcpServer } from "../../local-mcp.js";
import { startPermissionRequestMcp } from "../../permission-request-mcp.js";
import type { AdapterContext, RuntimeThreadOptions } from "../../runtime-adapter.js";
import { startStatusUpdateMcp } from "../../status-update-mcp.js";
import { startTaskEditMcp } from "../../task-edit-mcp.js";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createSecretDirectory } from "../../runtime-secrets.js";

export function createClaudeMcp(logger: AdapterContext["logger"]) {
  const servers = new Map<string, { event: string; pending: Promise<LocalMcpServer | undefined> }>();
  /** Owner-only folder for the MCP config; tokens never go on the command line. */
  let configDirectory: Promise<string> | undefined;

  function start(name: string, event: string, open: () => Promise<LocalMcpServer>): void {
    if (servers.has(name)) return;
    const pending = open().catch(() => {
      logger.warn({ event: `${event}.action_unavailable` }, "Claude Code local tool unavailable");
      return undefined;
    });
    servers.set(name, { event, pending });
  }

  return {
    async args({ postStatusUpdate, uploadImage, editTask, setGoalStatus, requestPermission, mcpServers: remote = [] }: RuntimeThreadOptions): Promise<string[]> {
      if (postStatusUpdate) start("tmatrix-status", "status_update", () => startStatusUpdateMcp(postStatusUpdate));
      if (uploadImage) start("tmatrix-upload", "image.upload", () => startImageUploadMcp(uploadImage));
      if (editTask) start("tmatrix-tasks", "task_edit", () => startTaskEditMcp(editTask));
      if (setGoalStatus) start("tmatrix-goal-status", "goal_status", () => startGoalStatusMcp(setGoalStatus));
      if (requestPermission) start("tmatrix-permission", "permission", () => startPermissionRequestMcp(requestPermission));
      const mcpServers: Record<string, { type: "http"; url: string; headers: Record<string, string> }
        | { type: "stdio"; command: string; args: string[]; env: Record<string, string> }> = {};
      for (const server of remote) {
        if (server.name.startsWith("tmatrix")) continue;
        mcpServers[server.name] = "url" in server
          ? { type: "http", url: server.url, headers: server.headers }
          : { type: "stdio", command: server.command, args: server.args, env: server.env };
      }
      // TMatrix's own tools are added last so no other entry can replace them.
      await Promise.all([...servers].map(async ([name, { pending }]) => {
        const server = await pending;
        if (server) mcpServers[name] = { type: "http", url: server.url, headers: server.headers };
      }));
      // --strict-mcp-config keeps Claude Code from adding servers from ~/.claude.json or a repository's .mcp.json.
      if (!Object.keys(mcpServers).length) return ["--strict-mcp-config"];
      const file = join(await (configDirectory ??= createSecretDirectory("claude-mcp")), "mcp.json");
      await writeFile(file, JSON.stringify({ mcpServers }), { mode: 0o600 });
      return ["--strict-mcp-config", "--mcp-config", file];
    },
    async close(): Promise<void> {
      const directory = await configDirectory?.catch(() => undefined);
      configDirectory = undefined;
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      await Promise.all([...servers.values()].map(async ({ event, pending }) => {
        try { await (await pending)?.close(); }
        catch { logger.warn({ event: `${event}.action_shutdown_unconfirmed` }, "Claude Code local tool shutdown unconfirmed"); }
      }));
    }
  };
}
