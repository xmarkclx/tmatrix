import { mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_UPLOAD_IMAGE_BYTES, readUploadImage } from "../src/helpers/read-upload-image.js";

describe("readUploadImage", () => {
  let directory: string;

  beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "tmatrix-upload-image-")); });
  afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

  it.each([
    ["89504e470d0a1a0a", "image/png", "png"],
    ["ffd8ff", "image/jpeg", "jpg"],
    ["474946383761", "image/gif", "gif"],
    ["474946383961", "image/gif", "gif"],
    ["524946460400000057454250", "image/webp", "webp"]
  ])("detects magic %s and corrects the filename", async (magic, contentType, extension) => {
    const path = join(directory, "screenshot 1.bin");
    const bytes = Buffer.from(magic, "hex");
    await writeFile(path, bytes);
    expect(await readUploadImage(path)).toEqual({ ok: true, image: {
      bytes: new Uint8Array(bytes), contentType, filename: `screenshot-1.${extension}`
    } });
  });

  it("uses the resolved basename for a symlink", async () => {
    const target = join(directory, "actual.gif");
    const alias = join(directory, "alias.png");
    await writeFile(target, "GIF89a");
    await symlink(target, alias);
    expect(await readUploadImage(alias)).toMatchObject({ ok: true, image: { filename: "actual.gif" } });
  });

  it("rejects invalid paths, missing files, directories, and empty files", async () => {
    const empty = join(directory, "empty.png");
    await writeFile(empty, "");
    for (const [path, reason] of [
      ["relative.png", "invalid_path"],
      [`${empty}\0`, "invalid_path"],
      [join(directory, "missing.png"), "not_found"],
      [directory, "not_a_file"],
      [empty, "empty"]
    ] as const) {
      expect(await readUploadImage(path)).toMatchObject({ ok: false, reason });
    }
  });

  it("accepts 10 MiB and rejects a larger file", async () => {
    const path = join(directory, "image.png");
    await writeFile(path, Buffer.from("89504e470d0a1a0a", "hex"));
    await truncate(path, MAX_UPLOAD_IMAGE_BYTES);
    const result = await readUploadImage(path);
    expect(result.ok && result.image.bytes.byteLength).toBe(10 * 1024 * 1024);
    await truncate(path, MAX_UPLOAD_IMAGE_BYTES + 1);
    expect(await readUploadImage(path)).toMatchObject({ ok: false, reason: "too_large" });
  });

  it.each(["hello", '{"key":"fixture"}', "API_KEY=synthetic-fixture", "RIFF....NOPE"])(
    "rejects non-image contents %j in a .png file", async (contents) => {
      const path = join(directory, "spoof.png");
      await writeFile(path, contents);
      expect(await readUploadImage(path)).toMatchObject({ ok: false, reason: "unsupported_type" });
    }
  );
});
