import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Input, UserInput } from "../../runtime-adapter.js";
import { fitImageForModel } from "../../helpers/fit-image.js";

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_IMAGE_INPUTS = 12;
// The strictest runtime (Claude Code) accepts 5 MB per image and 7 MB per turn.
const MAX_ATTACHED_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_ATTACHED_TOTAL_BYTES = 6 * 1024 * 1024;
const MARKDOWN_IMAGE_PATTERN = /!\[(?:\\.|[^\]])*\]\(\s*<?([^\s)>]+)/g;
const UPLOADED_IMAGE_PATH_PATTERN =
  /^\/api\/uploads\/images\/markdown-images\/\d+\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:gif|jpg|png|webp)$/i;
const EXTENSION_BY_CONTENT_TYPE = new Map([
  ["image/gif", "gif"],
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
  ["image/webp", "webp"]
]);

export interface PreparedCodexInput {
  input: Input;
  attachedImages: number;
  skippedImages: number;
  resizedImages: number;
  cleanup(): Promise<void>;
}

interface PrepareCodexInputOptions {
  origin: string;
  fetch: typeof globalThis.fetch;
  signal?: AbortSignal;
}

/** Downloads trusted Tzu Do Markdown images for one Codex turn. */
export async function prepareCodexInput(
  text: string,
  options: PrepareCodexInputOptions
): Promise<PreparedCodexInput> {
  const origin = new URL(options.origin).origin;
  const trusted = [...text.matchAll(MARKDOWN_IMAGE_PATTERN)]
    .flatMap((match) => match[1] ? [match[1]] : [])
    .map((candidate) => {
      try {
        const url = new URL(candidate, origin);
        return url.origin === origin &&
          !url.search &&
          !url.hash &&
          UPLOADED_IMAGE_PATH_PATTERN.test(url.pathname)
          ? url
          : null;
      } catch {
        return null;
      }
    })
    .filter((url): url is URL => url !== null)
    .filter((url, index, all) =>
      all.findIndex((candidate) => candidate.href === url.href) === index
    );
  const urls = trusted.slice(0, MAX_IMAGE_INPUTS);

  if (urls.length === 0) return emptyPreparedInput(text);

  const directory = await mkdtemp(join(tmpdir(), "tzu-do-codex-images-"));
  const images: UserInput[] = [];
  const notes: string[] = [];
  const maxBytes = Math.min(MAX_ATTACHED_IMAGE_BYTES, Math.floor(MAX_ATTACHED_TOTAL_BYTES / urls.length));
  let skippedImages = 0;
  let resizedImages = 0;
  const skip = (url: URL, reason: string) => {
    skippedImages += 1;
    notes.push(`- ${url.pathname} was not attached because ${reason}.`);
  };

  for (const [index, url] of urls.entries()) {
    try {
      const response = await options.fetch(url, {
        redirect: "error",
        ...(options.signal ? { signal: options.signal } : {})
      });
      const contentType = response.headers.get("content-type")
        ?.split(";", 1)[0]
        ?.trim()
        .toLowerCase();
      const extension = contentType
        ? EXTENSION_BY_CONTENT_TYPE.get(contentType)
        : undefined;
      const contentLength = Number(response.headers.get("content-length"));
      if (!response.ok || !extension) {
        skip(url, "it could not be downloaded as a PNG, JPEG, GIF or WebP image");
        continue;
      }
      if (Number.isFinite(contentLength) && contentLength > MAX_IMAGE_BYTES) {
        skip(url, "it is larger than 10 MB");
        continue;
      }

      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) {
        skip(url, bytes.length === 0 ? "it is empty" : "it is larger than 10 MB");
        continue;
      }

      const fitted = await fitImageForModel(bytes, maxBytes);
      if (fitted.kind === "skipped") {
        skip(url, fitted.reason);
        continue;
      }
      if (fitted.kind === "resized") {
        resizedImages += 1;
        notes.push(
          `- ${url.pathname} is attached as a downscaled copy ` +
          `(${fitted.from.width}x${fitted.from.height} to ${fitted.to.width}x${fitted.to.height}).`
        );
      }
      const path = join(directory, `image-${index + 1}.${fitted.kind === "resized" ? fitted.extension : extension}`);
      await writeFile(path, fitted.kind === "resized" ? fitted.bytes : bytes, { mode: 0o600 });
      images.push({ type: "local_image", path });
    } catch (cause) {
      if (options.signal?.aborted) {
        await rm(directory, { recursive: true, force: true });
        throw cause;
      }
      skip(url, "it could not be downloaded");
    }
  }

  if (trusted.length > urls.length) {
    notes.push(`- ${trusted.length - urls.length} more images are linked in the text but not attached; only the first ${MAX_IMAGE_INPUTS} are.`);
  }
  const annotated = notes.length === 0 ? text : [
    text, "", "## Image attachment notes",
    "The original images are unchanged at their links.", ...notes
  ].join("\n");

  const attachedImages = images.length;
  if (attachedImages === 0) {
    await rm(directory, { recursive: true, force: true });
    return {
      ...emptyPreparedInput(annotated),
      skippedImages
    };
  }

  return {
    input: [{ type: "text", text: annotated }, ...images],
    attachedImages,
    skippedImages,
    resizedImages,
    cleanup: () => rm(directory, { recursive: true, force: true })
  };
}

/** Avoids array input and temporary files when a turn has no usable images. */
function emptyPreparedInput(text: string): PreparedCodexInput {
  return {
    input: text,
    attachedImages: 0,
    skippedImages: 0,
    resizedImages: 0,
    cleanup: async () => undefined
  };
}
