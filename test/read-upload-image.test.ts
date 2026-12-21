import { chmod, mkdir, mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_UPLOAD_IMAGE_BYTES, readUploadImage } from "../src/helpers/read-upload-image.js";
import { GIF, JPEG, PNG, PRIVATE_KEY, WEBP_LOSSLESS, pngChunk, pngWith } from "./fixtures/images.js";

describe("readUploadImage", () => {
  let base: string;
  let root: string;
  let artifacts: string;
  let outside: string;
  let read: (path: string) => ReturnType<typeof readUploadImage>;
  let outsideRejection: object;

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), "tmatrix-upload-image-"));
    root = join(base, "work");
    artifacts = join(base, "artifacts");
    outside = join(base, "outside");
    await Promise.all([mkdir(root), mkdir(artifacts), mkdir(outside)]);
    read = path => readUploadImage(path, { roots: [root, artifacts] });
    outsideRejection = {
      ok: false,
      reason: "outside_roots",
      message: `Only images inside these folders can be uploaded: ${root}, ${artifacts}. Copy the image into one of them first.`
    };
  });
  afterEach(async () => {
    await chmod(join(outside, "locked.png"), 0o600).catch(() => undefined);
    await rm(base, { recursive: true, force: true });
  });

  it.each([
    [PNG, "image/png", "png"],
    [JPEG, "image/jpeg", "jpg"],
    [GIF, "image/gif", "gif"],
    [WEBP_LOSSLESS, "image/webp", "webp"]
  ])("uploads a %s image from inside a root and corrects the filename", async (bytes, contentType, extension) => {
    const path = join(root, "screenshot 1.bin");
    await writeFile(path, bytes);
    expect(await read(path)).toEqual({ ok: true, image: { bytes: new Uint8Array(bytes), contentType, filename: `screenshot-1.${extension}` } });
  });

  it("uploads from the artifact directory and through a symlinked root path", async () => {
    const path = join(artifacts, "chart.png");
    await writeFile(path, PNG);
    const alias = join(base, "alias");
    await symlink(artifacts, alias);
    expect(await read(path)).toMatchObject({ ok: true, image: { filename: "chart.png" } });
    expect(await readUploadImage(join(alias, "chart.png"), { roots: [alias] })).toMatchObject({ ok: true, image: { filename: "chart.png" } });
  });

  it("follows a symlink that stays inside the roots and names the file after its target", async () => {
    await writeFile(join(artifacts, "actual.gif"), GIF);
    await symlink(join(artifacts, "actual.gif"), join(root, "alias.png"));
    expect(await read(join(root, "alias.png"))).toMatchObject({ ok: true, image: { filename: "actual.gif", contentType: "image/gif" } });
  });

  it("uploads the sanitized bytes, not the file as stored", async () => {
    const path = join(root, "tagged.png");
    await writeFile(path, Buffer.concat([pngWith(pngChunk("tEXt", `Comment\0${PRIVATE_KEY}`)), Buffer.from(PRIVATE_KEY)]));
    expect(await read(path)).toEqual({ ok: true, image: { bytes: new Uint8Array(PNG), contentType: "image/png", filename: "tagged.png" } });
  });

  it("gives one identical rejection for every path outside the roots, existing or not", async () => {
    await writeFile(join(outside, "photo.png"), PNG);
    await writeFile(join(outside, "locked.png"), PNG);
    await chmod(join(outside, "locked.png"), 0o000);
    for (const [name, target] of [
      ["to-photo", join(outside, "photo.png")],
      ["to-missing", join(outside, "missing.png")],
      ["to-dir", outside],
      ["to-locked", join(outside, "locked.png")],
      ["relative-escape", "../outside/photo.png"],
      ["to-root-parent", ".."]
    ]) await symlink(target!, join(root, name!));
    await symlink(outside, join(root, "outside-dir"));

    const probes = [
      join(outside, "photo.png"),
      join(outside, "missing.png"),
      join(outside, "missing-dir", "missing.png"),
      outside,
      join(outside, "locked.png"),
      join(root, "..", "outside", "photo.png"),
      join(root, "to-photo"),
      join(root, "to-missing"),
      join(root, "to-dir"),
      join(root, "to-locked"),
      join(root, "relative-escape"),
      join(root, "to-root-parent"),
      join(root, "outside-dir", "photo.png"),
      join(root, "outside-dir", "missing.png"),
      "/etc/passwd",
      "/nonexistent/secret.png"
    ];
    for (const path of probes) expect(await read(path), path).toEqual(outsideRejection);
  });

  it("rejects everything when no root exists", async () => {
    await writeFile(join(root, "image.png"), PNG);
    expect(await readUploadImage(join(root, "image.png"), { roots: [join(base, "gone")] })).toEqual({
      ok: false, reason: "outside_roots", message: "Image uploads have no allowed folder in this run."
    });
  });

  it("rejects invalid paths, missing files, directories, and empty files inside the roots", async () => {
    const empty = join(root, "empty.png");
    await writeFile(empty, "");
    for (const [path, reason] of [
      ["relative.png", "invalid_path"],
      [`${empty}\0`, "invalid_path"],
      [join(root, "missing.png"), "not_found"],
      [join(root, "missing", "image.png"), "not_found"],
      [artifacts, "not_a_file"],
      [empty, "empty"]
    ] as const) {
      expect(await read(path)).toMatchObject({ ok: false, reason });
    }
  });

  it("accepts 10 MiB and rejects a larger file", async () => {
    const path = join(root, "image.png");
    const padding = "a".repeat(MAX_UPLOAD_IMAGE_BYTES - PNG.length - 12);
    await writeFile(path, pngWith(pngChunk("zzZz", padding)));
    expect(await read(path)).toEqual({ ok: true, image: { bytes: new Uint8Array(PNG), contentType: "image/png", filename: "image.png" } });
    await truncate(path, MAX_UPLOAD_IMAGE_BYTES + 1);
    expect(await read(path)).toMatchObject({ ok: false, reason: "too_large" });
  });

  it.each([
    "hello",
    '{"key":"fixture"}',
    "RIFF....NOPE",
    `\x89PNG\r\n\x1a\n${PRIVATE_KEY}`,
    `\xff\xd8\xff${PRIVATE_KEY}`,
    `GIF89a${PRIVATE_KEY}`
  ])("rejects non-image contents %j", async (contents) => {
    const path = join(root, "spoof.png");
    await writeFile(path, Buffer.from(contents, "latin1"));
    expect(await read(path)).toEqual({
      ok: false, reason: "unsupported_type", message: "Choose a complete, valid PNG, JPEG, GIF, or WebP image."
    });
  });
});
