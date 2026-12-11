import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { startImageUploadMcp } from "../src/image-upload-mcp.js";
import type { RuntimeThreadOptions } from "../src/runtime-adapter.js";

describe("image upload MCP tool", () => {
  it("wires the upload callback in every runtime adapter directory", async () => {
    const root = fileURLToPath(new URL("../src/adapters/", import.meta.url));
    const adapters = (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory());
    expect(adapters.map(entry => entry.name)).toEqual(expect.arrayContaining(["claude", "codex", "gemini"]));
    for (const adapter of adapters) {
      const directory = join(root, adapter.name);
      const files = (await readdir(directory, { recursive: true })).filter(file => file.endsWith(".ts"));
      const sources = await Promise.all(files.map(file => readFile(join(directory, file), "utf8")));
      expect(sources.some(source => /\bstartImageUploadMcp\(/.test(source)), adapter.name).toBe(true);
    }
  });

  it("requires local authorization, lists the tool, validates arguments, and returns receipts", async () => {
    const url = "https://cdn.example/media/image.gif?size=full";
    const upload = vi.fn<NonNullable<RuntimeThreadOptions["uploadImage"]>>()
      .mockResolvedValueOnce({ status: "uploaded", url })
      .mockResolvedValueOnce({ status: "rejected", reason: "invalid_path", message: "Provide an absolute path." })
      .mockResolvedValueOnce({ status: "failed", message: "Upload interrupted." });
    const server = await startImageUploadMcp(upload);
    const request = (method: string, params?: unknown, authorized = true) => fetch(server.url, {
      method: "POST", headers: { ...(authorized ? server.headers : {}), "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
    });
    const call = async (args: unknown) => {
      const response = await request("tools/call", { name: "upload_image", arguments: args });
      expect(response.status).toBe(200);
      return response.json();
    };
    try {
      expect((await request("tools/list", undefined, false)).status).toBe(403);
      expect(await (await request("initialize", { protocolVersion: "2025-06-18" })).json()).toMatchObject({
        result: { serverInfo: { name: "tmatrix-image-upload" } }
      });
      expect(await (await request("tools/list")).json()).toMatchObject({ result: { tools: [{
        name: "upload_image",
        description: "Upload a local PNG, JPEG, GIF, or WebP image (up to 10 MB) to this ticket source using TMatrix's authenticated session. Pass an absolute path and embed the returned Markdown url as ![Useful alt text](url).",
        inputSchema: {
          type: "object", properties: { path: { type: "string", minLength: 1, maxLength: 4096 } },
          required: ["path"], additionalProperties: false
        }
      }] } });
      for (const args of [{}, { path: "" }, { path: 1 }, { path: "x".repeat(4097) }, { path: "/image.gif", extra: true }]) {
        expect(await call(args)).toMatchObject({ error: { code: -32602 } });
      }
      for (const [path, receipt] of [
        ["/image.gif", { status: "uploaded", url }],
        ["image.gif", { status: "rejected", reason: "invalid_path", message: "Provide an absolute path." }],
        ["/another.gif", { status: "failed", message: "Upload interrupted." }]
      ] as const) {
        expect(await call({ path })).toMatchObject({
          result: { content: [{ type: "text", text: JSON.stringify(receipt) }], isError: false }
        });
      }
      expect(upload.mock.calls).toEqual([["/image.gif"], ["image.gif"], ["/another.gif"]]);
    } finally {
      await server.close();
    }
  });
});
