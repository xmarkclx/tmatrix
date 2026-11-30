import { describe, expect, it, vi } from "vitest";
import type { RuntimeThreadOptions } from "../src/runtime-adapter.js";
import { startStatusUpdateMcp } from "../src/status-update-mcp.js";

describe("status update MCP tool", () => {
  it("lists the tool, validates text and relays the reporter receipt", async () => {
    const post = vi.fn<NonNullable<RuntimeThreadOptions["postStatusUpdate"]>>(async () =>
      ({ status: "queued", send_after_seconds: 21, replaced_previous: true }));
    const server = await startStatusUpdateMcp(post);
    const request = async (method: string, params?: unknown) => {
      const response = await fetch(server.url, {
        method: "POST", headers: { ...server.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
      });
      return response.json();
    };
    try {
      expect(await request("tools/list")).toMatchObject({ result: { tools: [{
        name: "post_status_update",
        inputSchema: { properties: { text: { type: "string", maxLength: 2000 } }, required: ["text"] }
      }] } });
      for (const args of [{}, { text: "x".repeat(2001) }]) {
        expect(await request("tools/call", { name: "post_status_update", arguments: args }))
          .toMatchObject({ error: { code: -32602 } });
      }
      expect(await request("tools/call", { name: "post_status_update", arguments: { text: "File downloaded" } }))
        .toMatchObject({ result: { content: [{ type: "text", text: '{"status":"queued","send_after_seconds":21,"replaced_previous":true}' }], isError: false } });
      expect(await request("tools/call", { name: "post_status_update", arguments: { text: "Yes, use the mirror", reply_to_comment_id: "123" } }))
        .toMatchObject({ result: { isError: false } });
      expect(await request("tools/call", { name: "post_status_update", arguments: { text: "Bad", reply_to_comment_id: "#123" } }))
        .toMatchObject({ error: { code: -32602 } });
      expect(post.mock.calls).toEqual([["File downloaded"], ["Yes, use the mirror", "123"]]);
    } finally {
      await server.close();
    }
  });
});
