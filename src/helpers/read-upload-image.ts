import { constants } from "node:fs";
import { lstat, open, readlink, realpath } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from "node:path";
import { sanitizeImage } from "./sanitize-image.js";

export const MAX_UPLOAD_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_SYMLINK_HOPS = 40;

export interface UploadImagePayload {
  bytes: Uint8Array<ArrayBuffer>;
  contentType: "image/gif" | "image/jpeg" | "image/png" | "image/webp";
  filename: string;
}

export type ReadUploadImageResult =
  | { ok: true; image: UploadImagePayload }
  | {
    ok: false;
    reason: "invalid_path" | "outside_roots" | "not_found" | "not_a_file" | "empty" | "too_large" | "unsupported_type";
    message: string;
  };

type Rejection = Extract<ReadUploadImageResult, { ok: false }>;

function isWithin(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

function errorCode(cause: unknown): unknown {
  return cause instanceof Error && "code" in cause ? cause.code : undefined;
}

/**
 * Resolves `path` one component at a time, following symlinks the way realpath
 * does, but stops as soon as a step leaves the roots. Nothing outside the roots
 * (other than the roots' own ancestors) is ever stat'ed, so an outside path
 * cannot be probed for existence, type, or permissions.
 */
async function resolveWithinRoots(path: string, roots: readonly string[]): Promise<{ path: string } | "outside" | "missing" | "loop"> {
  const allowed = (candidate: string) => roots.some(root => isWithin(candidate, root));
  const ancestor = (candidate: string) => roots.some(root => isWithin(root, candidate));
  const pending = path.split(sep);
  let current: string = sep;
  let hops = 0;
  for (let part = pending.shift(); part !== undefined; part = pending.shift()) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      current = dirname(current);
      continue;
    }
    const next = join(current, part);
    if (!allowed(next) && !ancestor(next)) return "outside";
    let info;
    try {
      info = await lstat(next);
    } catch (cause) {
      const code = errorCode(cause);
      if (code === "ENOENT" || code === "ENOTDIR") return "missing";
      throw cause;
    }
    if (info.isSymbolicLink()) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) return "loop";
      const target = await readlink(next);
      pending.unshift(...target.split(sep));
      if (isAbsolute(target)) current = sep;
      continue;
    }
    current = next;
  }
  return allowed(current) ? { path: current } : "outside";
}

async function resolveRoots(roots: readonly string[]): Promise<{ given: string; real: string }[]> {
  const resolved = await Promise.all(roots.filter(isAbsolute).map(async root => {
    try {
      return { given: resolve(root), real: await realpath(root) };
    } catch {
      return undefined;
    }
  }));
  return resolved.filter(root => root !== undefined);
}

/**
 * Reads an image from inside one of `roots` and returns it rebuilt from its
 * rendering structures only. Paths outside every root, including symlinks that
 * lead out, get one identical rejection whether or not the target exists.
 */
export async function readUploadImage(path: string, options: { roots: readonly string[] }): Promise<ReadUploadImageResult> {
  if (!isAbsolute(path) || path.includes("\0")) {
    return { ok: false, reason: "invalid_path", message: "Provide an absolute path to an image." };
  }

  const roots = await resolveRoots(options.roots);
  const outside: Rejection = {
    ok: false,
    reason: "outside_roots",
    message: roots.length === 0
      ? "Image uploads have no allowed folder in this run."
      : `Only images inside these folders can be uploaded: ${roots.map(root => root.given).join(", ")}. Copy the image into one of them first.`
  };
  const lexical = resolve(path);
  const root = roots.find(entry => isWithin(lexical, entry.given) || isWithin(lexical, entry.real));
  if (!root) return outside;
  const mapped = isWithin(lexical, root.given) ? root.real + lexical.slice(root.given.length) : lexical;

  try {
    const resolved = await resolveWithinRoots(mapped, roots.map(entry => entry.real));
    if (resolved === "outside") return outside;
    if (resolved === "missing") return { ok: false, reason: "not_found", message: "The image file was not found." };
    if (resolved === "loop") return { ok: false, reason: "invalid_path", message: "The image path could not be resolved safely." };

    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const file = await open(resolved.path, flags);
    try {
      // Linux reports the real path of the open descriptor; this closes the
      // window where a directory component is swapped for a symlink after
      // resolution. Other platforms skip the check.
      const opened = await readlink(`/proc/self/fd/${file.fd}`).catch(() => undefined);
      if (opened !== undefined && !roots.some(entry => isWithin(opened, entry.real))) return outside;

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

      const image = sanitizeImage(buffer.subarray(0, length));
      if (!image) {
        return { ok: false, reason: "unsupported_type", message: "Choose a complete, valid PNG, JPEG, GIF, or WebP image." };
      }

      const stem = basename(resolved.path, extname(resolved.path)).replace(/[^a-z0-9_-]+/gi, "-").slice(0, 120);
      return { ok: true, image: { bytes: image.bytes, contentType: image.contentType, filename: `${stem || "image"}${image.extension}` } };
    } finally {
      await file.close();
    }
  } catch (cause) {
    const code = errorCode(cause);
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
