import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { RuntimeThreadOptions } from "../src/runtime-adapter.js";
import { startTaskEditMcp } from "../src/task-edit-mcp.js";

describe("task edit MCP tool", () => {
  it("wires the edit callback in every runtime adapter directory", async () => {
    const root = fileURLToPath(new URL("../src/adapters/", import.meta.url));
    const adapters = (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory());
    expect(adapters.map(entry => entry.name)).toEqual(expect.arrayContaining(["claude", "codex", "gemini"]));
    for (const adapter of adapters) {
      const directory = join(root, adapter.name);
      const files = (await readdir(directory, { recursive: true })).filter(file => file.endsWith(".ts"));
      const sources = await Promise.all(files.map(file => readFile(join(directory, file), "utf8")));
      expect(sources.some(source => /\bstartTaskEditMcp\(\s*(?:options\.)?editTask\b/.test(source)), adapter.name).toBe(true);
    }
  });

  it("requires local authorization, lists the tool, validates arguments, and returns receipts", async () => {
    const applied = { status: "applied", task_id: "task-39", task_label: "RENEW-39", edits_used: 1, edits_free_limit: 20 } as const;
    const edit = vi.fn<NonNullable<RuntimeThreadOptions["editTask"]>>()
      .mockResolvedValueOnce(applied)
      .mockResolvedValueOnce({ status: "permission_required", reason: "ai_run", message: "Ask the person first." })
      .mockResolvedValueOnce({ status: "rejected", reason: "closed" })
      .mockResolvedValueOnce(applied);
    const server = await startTaskEditMcp(edit);
    const request = (method: string, params?: unknown, authorized = true) => fetch(server.url, {
      method: "POST", headers: { ...(authorized ? server.headers : {}), "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
    });
    const call = async (args: unknown) => {
      const response = await request("tools/call", { name: "edit_task", arguments: args });
      expect(response.status).toBe(200);
      return response.json();
    };
    try {
      expect((await request("tools/list", undefined, false)).status).toBe(403);
      expect(await (await request("initialize", { protocolVersion: "2025-06-18" })).json()).toMatchObject({
        result: { serverInfo: { name: "tmatrix-tasks" } }
      });
      expect(await (await request("tools/list")).json()).toMatchObject({ result: { tools: [{
        name: "edit_task",
        inputSchema: {
          type: "object",
          properties: {
            type: { type: "string", enum: [
              "append_description", "replace_description", "add_comment", "update_fields", "create_task", "queue_ai", "cancel_ai"
            ] },
            target: { type: "string", minLength: 1, maxLength: 200 },
            text: { type: "string", maxLength: 20000 },
            title: { type: "string", minLength: 1, maxLength: 500 },
            project: { type: "string" }, parent: { type: "string" }, status: { type: "string" }, priority: { type: "string" },
            tags: { type: "array", items: { type: "string" } },
            personality: { type: "string", minLength: 1, maxLength: 80 },
            instruction: { type: "string", minLength: 1, maxLength: 20000 }
          },
          required: ["type"], additionalProperties: false
        }
      }] } });
      for (const args of [
        {}, { type: "delete_task", target: "RENEW-39" }, { type: "add_comment", target: "RENEW-39", text: "x".repeat(20_001) },
        { type: "create_task", title: "x".repeat(501) }, { type: "update_fields", target: "RENEW-39", tags: "renewal" },
        { type: "update_fields", target: "RENEW-39", personality: "" }, { type: "update_fields", target: "RENEW-39", personality: "x".repeat(81) },
        { type: "queue_ai", target: "RENEW-40", instruction: "" }, { type: "queue_ai", target: "RENEW-40", instruction: "x".repeat(20_001) },
        { type: "add_comment", target: "RENEW-39", text: "Note", id: "f6a7a3a2-52d0-4c3b-9c0f-6f3a3a1d2b10" }
      ]) {
        expect(await call(args)).toMatchObject({ error: { code: -32602, message: "Invalid task edit arguments" } });
      }
      // Three bytes per character: far past the default 8,192-byte body limit.
      const description = "界".repeat(20_000);
      const actions = [
        { type: "replace_description", target: "RENEW-39", text: description },
        { type: "queue_ai", target: "0d9c7a52-7c1e-4f0e-9a44-1c5b8a2f6e11", instruction: "Rerun with the new copy." },
        { type: "create_task", title: "Follow up", parent: "RENEW-39", status: "todo", priority: "high", tags: ["renewal"] },
        { type: "update_fields", target: "RENEW-39", personality: "HIGH" }
      ];
      const receipts = [
        applied,
        { status: "permission_required", reason: "ai_run", message: "Ask the person first." },
        { status: "rejected", reason: "closed" },
        applied
      ];
      for (const [index, action] of actions.entries()) {
        expect(await call(action)).toMatchObject({
          result: { content: [{ type: "text", text: JSON.stringify(receipts[index]) }], isError: false }
        });
      }
      expect(edit.mock.calls).toEqual(actions.map(action => [action]));
      // Control characters take six bytes each once JSON escapes them: the largest body a valid text can produce.
      edit.mockResolvedValueOnce(applied);
      const escaped = { type: "add_comment", target: "RENEW-39", text: "\u0001".repeat(20_000) };
      expect(await call(escaped)).toMatchObject({ result: { content: [{ type: "text", text: JSON.stringify(applied) }], isError: false } });
      expect(edit.mock.calls.at(-1)).toEqual([escaped]);
      const oversized = await request("tools/call", { name: "edit_task", arguments: { type: "add_comment", target: "x".repeat(200_000) } });
      expect(oversized.status).toBe(413);
    } finally {
      await server.close();
    }
  });
});
