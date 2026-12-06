import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { basename, extname, isAbsolute } from "node:path";

export const MAX_UPLOAD_IMAGE_BYTES = 10 * 1024 * 1024;

export interface UploadImagePayload {
  bytes: Uint8Array<ArrayBuffer>;
  contentType: "image/gif" | "image/jpeg" | "image/png" | "image/webp";
  filename: string;
}

export type ReadUploadImageResult =
  | { ok: true; image: UploadImagePayload }
  | { ok: false; reason: "invalid_path" | "not_found" | "not_a_file" | "empty" | "too_large" | "unsupported_type"; message: string };

const formats = [
  { contentType: "image/png", extension: ".png", signature: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  { contentType: "image/jpeg", extension: ".jpg", signature: Buffer.from([0xff, 0xd8, 0xff]) },
  { contentType: "image/gif", extension: ".gif", signature: Buffer.from("GIF87a") },
  { contentType: "image/gif", extension: ".gif", signature: Buffer.from("GIF89a") },
  { contentType: "image/webp", extension: ".webp", signature: Buffer.from("RIFF"), suffix: Buffer.from("WEBP") }
] as const;

export async function readUploadImage(path: string): Promise<ReadUploadImageResult> {
  if (!isAbsolute(path) || path.includes("\0")) {
    return { ok: false, reason: "invalid_path", message: "Provide an absolute path to an image." };
  }

  try {
    const resolved = await realpath(path);
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const file = await open(resolved, flags);
    try {
      const info = await file.stat();
      if (!info.isFile()) return { ok: false, reason: "not_a_file", message: "The image path must point to a regular file." };
      if (info.size === 0) return { ok: false, reason: "empty", message: "The image file is empty." };
      if (info.size > MAX_UPLOAD_IMAGE_BYTES) return { ok: false, reason: "too_large", message: "The image exceeds 10 MiB." };

      const buffer = new Uint8Array(MAX_UPLOAD_IMAGE_BYTES + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length === 0) return { ok: false, reason: "empty", message: "The image file is empty." };
      if (length > MAX_UPLOAD_IMAGE_BYTES) return { ok: false, reason: "too_large", message: "The image exceeds 10 MiB." };

      const header = Buffer.from(buffer.subarray(0, Math.min(length, 12)));
      const format = formats.find(entry => header.subarray(0, entry.signature.length).equals(entry.signature)
        && (!("suffix" in entry) || header.subarray(8, 12).equals(entry.suffix)));
      if (!format) {
        return { ok: false, reason: "unsupported_type", message: "Choose a PNG, JPEG, GIF, or WebP image." };
      }

      const stem = basename(resolved, extname(resolved)).replace(/[^a-z0-9_-]+/gi, "-").slice(0, 120);
      return { ok: true, image: {
        bytes: buffer.slice(0, length),
        contentType: format.contentType,
        filename: `${stem || "image"}${format.extension}`
      } };
    } finally {
      await file.close();
    }
  } catch (cause) {
    const code = cause instanceof Error && "code" in cause ? cause.code : undefined;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { ok: false, reason: "not_found", message: "The image file was not found." };
    }
    if (code === "EISDIR") {
      return { ok: false, reason: "not_a_file", message: "The image path must point to a regular file." };
    }
    if (code === "ELOOP") {
      return { ok: false, reason: "invalid_path", message: "The image path could not be resolved safely." };
    }
    throw new Error("The image file could not be read.", { cause });
  }
}
