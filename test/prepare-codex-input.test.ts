import { readFile } from "node:fs/promises";
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { prepareCodexInput } from "../src/adapters/codex/prepare-input.js";

const trustedImage =
  "/api/uploads/images/markdown-images/54/33333333-3333-4333-8333-333333333333.png";

describe("prepareCodexInput", () => {
  it("ignores remote and non-upload Markdown destinations without fetching", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const prepared = await prepareCodexInput([
      "![remote](https://images.example.test/screenshot.png)",
      "![local file](/logo.png)",
      "![link](javascript:alert(1))"
    ].join("\n"), {
      origin: "https://tasks.example.test",
      fetch
    });

    expect(prepared.input).toBeTypeOf("string");
    expect(prepared.attachedImages).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
    await prepared.cleanup();
  });

  it("skips invalid image responses without failing the text turn", async () => {
    const fetch = vi.fn(async () => new Response("not-an-image", {
      headers: { "content-type": "text/plain" }
    })) as typeof globalThis.fetch;
    const prepared = await prepareCodexInput(`![evidence](${trustedImage})`, {
      origin: "https://tasks.example.test",
      fetch
    });

    expect(prepared.input).toBeTypeOf("string");
    expect(prepared.attachedImages).toBe(0);
    expect(prepared.skippedImages).toBe(1);
    await prepared.cleanup();
  });

  it("skips a declared oversized upload before reading its body", async () => {
    const response = new Response("body", {
      headers: {
        "content-length": String(10 * 1024 * 1024 + 1),
        "content-type": "image/png"
      }
    });
    const arrayBuffer = vi.spyOn(response, "arrayBuffer");
    const fetch = vi.fn(async () => response) as typeof globalThis.fetch;
    const prepared = await prepareCodexInput(`![large](${trustedImage})`, {
      origin: "https://tasks.example.test",
      fetch
    });

    expect(prepared.attachedImages).toBe(0);
    expect(prepared.skippedImages).toBe(1);
    expect(arrayBuffer).not.toHaveBeenCalled();
    await prepared.cleanup();
  });

  const imageUrl = (index: number) =>
    `/api/uploads/images/markdown-images/54/${String(index).padStart(8, "0")}-3333-4333-8333-333333333333.png`;
  const screenshot = (width: number, height: number) =>
    sharp({ create: { width, height, channels: 3, background: "#2f6f9f" } }).png().toBuffer();
  const serve = (images: Map<string, Buffer>) => vi.fn(async (input: string | URL | Request) => {
    const bytes = images.get(new URL(String(input)).pathname)!;
    return new Response(new Uint8Array(bytes), { headers: { "content-type": "image/png" } });
  }) as typeof globalThis.fetch;
  const attachedPaths = (input: unknown) => (input as Array<{ type: string; path?: string }>)
    .filter((entry) => entry.type === "local_image").map((entry) => entry.path!);

  it("passes a normal image through byte for byte without a note", async () => {
    const original = await screenshot(800, 600);
    const text = `![normal](${imageUrl(1)})`;
    const prepared = await prepareCodexInput(text, {
      origin: "https://tasks.example.test", fetch: serve(new Map([[imageUrl(1), original]]))
    });
    try {
      expect(prepared).toMatchObject({ attachedImages: 1, skippedImages: 0, resizedImages: 0 });
      expect(prepared.input).toEqual([{ type: "text", text }, { type: "local_image", path: expect.any(String) }]);
      expect(await readFile(attachedPaths(prepared.input)[0]!)).toEqual(original);
    } finally { await prepared.cleanup(); }
  });

  it("downscales an oversized image to a 1568 px long side and tells the AI", async () => {
    const original = await screenshot(2880, 1800);
    const prepared = await prepareCodexInput(`![large](${imageUrl(1)})`, {
      origin: "https://tasks.example.test", fetch: serve(new Map([[imageUrl(1), original]]))
    });
    try {
      expect(prepared).toMatchObject({ attachedImages: 1, skippedImages: 0, resizedImages: 1 });
      const [path] = attachedPaths(prepared.input);
      expect(path).toMatch(/\.png$/);
      expect(await sharp(path).metadata()).toMatchObject({ format: "png", width: 1568, height: 980 });
      expect((prepared.input as Array<{ text?: string }>)[0]!.text).toBe([
        `![large](${imageUrl(1)})`, "", "## Image attachment notes",
        "The original images are unchanged at their links.",
        `- ${imageUrl(1)} is attached as a downscaled copy (2880x1800 to 1568x980).`
      ].join("\n"));
    } finally { await prepared.cleanup(); }
  });

  it("drops an unreadable image, names it for the AI and still attaches the rest", async () => {
    const good = await screenshot(640, 480);
    const text = `![broken](${imageUrl(1)}) ![good](${imageUrl(2)})`;
    const prepared = await prepareCodexInput(text, {
      origin: "https://tasks.example.test",
      fetch: serve(new Map([[imageUrl(1), Buffer.from("not really a png")], [imageUrl(2), good]]))
    });
    try {
      expect(prepared).toMatchObject({ attachedImages: 1, skippedImages: 1, resizedImages: 0 });
      expect(await readFile(attachedPaths(prepared.input)[0]!)).toEqual(good);
      expect((prepared.input as Array<{ text?: string }>)[0]!.text).toBe([
        text, "", "## Image attachment notes",
        "The original images are unchanged at their links.",
        `- ${imageUrl(1)} was not attached because it could not be read as a PNG, JPEG, GIF or WebP image.`
      ].join("\n"));
    } finally { await prepared.cleanup(); }
  });

  it("keeps a long thread of large images inside the per-turn limits", async () => {
    const noisy = async (width: number, height: number) => {
      const raw = Buffer.alloc(width * height * 3);
      for (let index = 0; index < raw.length; index += 1) raw[index] = (index * 2654435761) >>> 24;
      return sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer();
    };
    const large = await noisy(2576, 1441);
    const images = new Map(Array.from({ length: 22 }, (_, index) => [imageUrl(index + 1), large] as const));
    const prepared = await prepareCodexInput([...images.keys()].map((url) => `![shot](${url})`).join("\n"), {
      origin: "https://tasks.example.test", fetch: serve(images)
    });
    try {
      expect(prepared).toMatchObject({ attachedImages: 12, skippedImages: 0, resizedImages: 12 });
      let total = 0;
      for (const path of attachedPaths(prepared.input)) {
        const { width, height } = await sharp(path).metadata();
        expect(Math.max(width, height)).toBeLessThanOrEqual(1568);
        total += (await readFile(path)).length;
      }
      expect(total).toBeLessThanOrEqual(6 * 1024 * 1024);
      expect((prepared.input as Array<{ text?: string }>)[0]!.text).toContain(
        "- 10 more images are linked in the text but not attached; only the first 12 are."
      );
    } finally { await prepared.cleanup(); }
  }, 60_000);
});
