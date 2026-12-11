import { z } from "zod";
import { startLocalMcp, type LocalMcpServer } from "./local-mcp.js";
import type { RuntimeThreadOptions } from "./runtime-adapter.js";

const PATH_LIMIT = 4096;

export function startImageUploadMcp(upload: NonNullable<RuntimeThreadOptions["uploadImage"]>): Promise<LocalMcpServer> {
  return startLocalMcp({
    name: "tmatrix-image-upload",
    tool: {
      name: "upload_image",
      description: "Upload a local PNG, JPEG, GIF, or WebP image (up to 10 MB) to this ticket source using TMatrix's authenticated session. Pass an absolute path and embed the returned Markdown url as ![Useful alt text](url).",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string", minLength: 1, maxLength: PATH_LIMIT } },
        required: ["path"],
        additionalProperties: false
      }
    },
    argumentsSchema: z.object({ path: z.string().min(1).max(PATH_LIMIT) }).strict(),
    call: ({ path }) => upload(path),
    errors: {
      unavailable: "Image upload action unavailable",
      shutdown: "Image upload action shutdown failed",
      arguments: "Invalid image upload arguments"
    }
  });
}
