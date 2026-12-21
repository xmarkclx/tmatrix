import { startImageUploadMcp } from "../../image-upload-mcp.js";
import type { LocalMcpServer } from "../../local-mcp.js";
import { startPermissionRequestMcp } from "../../permission-request-mcp.js";
import type { AdapterContext, RuntimeThreadOptions } from "../../runtime-adapter.js";
import { startStatusUpdateMcp } from "../../status-update-mcp.js";
import { startTaskEditMcp } from "../../task-edit-mcp.js";

export function createClaudeMcp(logger: AdapterContext["logger"]) {
  const servers = new Map<string, { event: string; pending: Promise<LocalMcpServer | undefined> }>();

  function start(name: string, event: string, open: () => Promise<LocalMcpServer>): void {
    if (servers.has(name)) return;
    const pending = open().catch(() => {
      logger.warn({ event: `${event}.action_unavailable` }, "Claude Code local tool unavailable");
      return undefined;
    });
    servers.set(name, { event, pending });
  }

  return {
    async args({ postStatusUpdate, uploadImage, editTask, requestPermission, mcpServers: remote = [] }: RuntimeThreadOptions): Promise<string[]> {
      if (postStatusUpdate) start("tmatrix-status", "status_update", () => startStatusUpdateMcp(postStatusUpdate));
      if (uploadImage) start("tmatrix-upload", "image.upload", () => startImageUploadMcp(uploadImage));
      if (editTask) start("tmatrix-tasks", "task_edit", () => startTaskEditMcp(editTask));
      if (requestPermission) start("tmatrix-permission", "permission", () => startPermissionRequestMcp(requestPermission));
      const mcpServers: Record<string, { type: "http"; url: string; headers: Record<string, string> }
        | { type: "stdio"; command: string; args: string[]; env: Record<string, string> }> = {};
      await Promise.all([...servers].map(async ([name, { pending }]) => {
        const server = await pending;
        if (server) mcpServers[name] = { type: "http", url: server.url, headers: server.headers };
      }));
      for (const server of remote) {
        mcpServers[server.name] = "url" in server
          ? { type: "http", url: server.url, headers: server.headers }
          : { type: "stdio", command: server.command, args: server.args, env: server.env };
      }
      return Object.keys(mcpServers).length ? ["--mcp-config", JSON.stringify({ mcpServers })] : [];
    },
    async close(): Promise<void> {
      await Promise.all([...servers.values()].map(async ({ event, pending }) => {
        try { await (await pending)?.close(); }
        catch { logger.warn({ event: `${event}.action_shutdown_unconfirmed` }, "Claude Code local tool shutdown unconfirmed"); }
      }));
    }
  };
}
