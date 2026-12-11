import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { startPermissionRequestMcp } from "../src/permission-request-mcp.js";
import type { RuntimeThreadOptions } from "../src/runtime-adapter.js";

describe("permission request MCP tool", () => {
  it("wires the permission callback in every runtime adapter directory", async () => {
    const root = fileURLToPath(new URL("../src/adapters/", import.meta.url));
    const adapters = (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory());
    expect(adapters.map(entry => entry.name)).toEqual(expect.arrayContaining(["claude", "codex", "gemini"]));
    for (const adapter of adapters) {
      const directory = join(root, adapter.name);
      const files = (await readdir(directory, { recursive: true })).filter(file => file.endsWith(".ts"));
      const sources = await Promise.all(files.map(file => readFile(join(directory, file), "utf8")));
      expect(sources.some(source => /\bstartPermissionRequestMcp\(\s*(?:options\.)?requestPermission\b/.test(source)), adapter.name)
        .toBe(true);
    }
  });

  it("requires local authorization, lists the tool, validates arguments, and returns the decision", async () => {
    const timeout = { status: "timeout", message: "No answer within 10 minutes. Finish the rest of the work without it and ask in your final handoff." } as const;
    const ask = vi.fn<NonNullable<RuntimeThreadOptions["requestPermission"]>>()
      .mockResolvedValueOnce({ status: "approved" }).mockResolvedValueOnce({ status: "rejected" }).mockResolvedValueOnce(timeout);
    const server = await startPermissionRequestMcp(ask);
    const request = (method: string, params?: unknown, authorized = true) => fetch(server.url, {
      method: "POST", headers: { ...(authorized ? server.headers : {}), "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
    });
    const call = async (args: unknown) => {
      const response = await request("tools/call", { name: "request_permission", arguments: args });
      expect(response.status).toBe(200);
      return response.json();
    };
    try {
      expect((await request("tools/list", undefined, false)).status).toBe(403);
      expect(await (await request("initialize", { protocolVersion: "2025-06-18" })).json()).toMatchObject({
        result: { serverInfo: { name: "tmatrix-permission" } }
      });
      expect(await (await request("tools/list")).json()).toMatchObject({ result: { tools: [{
        name: "request_permission",
        inputSchema: {
          type: "object",
          properties: {
            message: { type: "string", minLength: 1, maxLength: 1000 },
            edits: { type: "integer", minimum: 1, maximum: 1000 },
            ai_runs: { type: "integer", minimum: 1, maximum: 500 }
          },
          required: ["message"], additionalProperties: false
        }
      }] } });
      for (const args of [
        {}, { edits: 30 }, { message: "", edits: 30 }, { message: "x".repeat(1001), edits: 30 }, { message: "Why", edits: 0 },
        { message: "Why", edits: 1001 }, { message: "Why", edits: 1.5 }, { message: "Why", ai_runs: 501 },
        { message: "Why", edits: 30, id: "f6a7a3a2-52d0-4c3b-9c0f-6f3a3a1d2b10" }
      ]) {
        expect(await call(args)).toMatchObject({ error: { code: -32602, message: "Invalid permission request arguments" } });
      }
      const inputs = [
        { message: "Queue 30 renewal tasks.", edits: 30, ai_runs: 30 }, { message: "Edit 1000 tasks.", edits: 1000 },
        { message: "Stop 500 runs.", ai_runs: 500 }
      ];
      const receipts = [{ status: "approved" }, { status: "rejected" }, timeout];
      for (const [index, input] of inputs.entries()) {
        expect(await call(input)).toMatchObject({
          result: { content: [{ type: "text", text: JSON.stringify(receipts[index]) }], isError: false }
        });
      }
      expect(ask.mock.calls).toEqual(inputs.map(input => [input]));
    } finally {
      await server.close();
    }
  });
});
