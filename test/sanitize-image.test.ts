import { describe, expect, it } from "vitest";
import { sanitizeImage } from "../src/helpers/sanitize-image.js";
import { GIF, JPEG, PNG, PRIVATE_KEY, WEBP_LOSSLESS, WEBP_LOSSY, pngChunk, pngWith, riffChunk, webp } from "./fixtures/images.js";

const key = Buffer.from(PRIVATE_KEY);
const hex = (value: string) => Buffer.from(value.replace(/\s+/g, ""), "hex");

function sanitized(bytes: Buffer) {
  const result = sanitizeImage(bytes);
  return result && { ...result, bytes: Buffer.from(result.bytes).toString("hex") };
}

describe("sanitizeImage", () => {
  it.each([
    ["PNG", PNG, "image/png", ".png"],
    ["JPEG", JPEG, "image/jpeg", ".jpg"],
    ["GIF", GIF, "image/gif", ".gif"],
    ["lossless WebP", WEBP_LOSSLESS, "image/webp", ".webp"],
    ["lossy WebP", WEBP_LOSSY, "image/webp", ".webp"]
  ])("returns a clean %s unchanged", (_name, bytes, contentType, extension) => {
    expect(sanitized(bytes)).toEqual({ bytes: bytes.toString("hex"), contentType, extension });
  });

  it.each([
    ["PNG", Buffer.concat([PNG.subarray(0, 8), key])],
    ["JPEG", Buffer.concat([hex("ffd8ff"), key])],
    ["GIF", Buffer.concat([Buffer.from("GIF89a"), key])],
    ["WebP", Buffer.concat([Buffer.from("RIFF"), hex("00010000"), Buffer.from("WEBP"), key])],
    ["PNG with only IHDR", Buffer.concat([PNG.subarray(0, 33), key])],
    ["JPEG with only a JFIF header", Buffer.concat([JPEG.subarray(0, 20), key])],
    ["GIF with only a screen descriptor", Buffer.concat([GIF.subarray(0, 25), key])],
    ["WebP with only an unknown chunk", webp(riffChunk("ZZZZ", key))]
  ])("rejects a %s signature followed by a private key", (_name, bytes) => {
    expect(sanitizeImage(bytes)).toBeUndefined();
  });

  it("strips PNG text, EXIF and time chunks and bytes after IEND", () => {
    const dirty = Buffer.concat([
      pngWith(pngChunk("tEXt", `Comment\0${PRIVATE_KEY}`), pngChunk("eXIf", key), pngChunk("tIME", hex("07ea0c16000000"))),
      key
    ]);
    expect(sanitized(dirty)?.bytes).toBe(PNG.toString("hex"));
  });

  it("keeps PNG rendering chunks such as pHYs", () => {
    const withPhys = pngWith(pngChunk("pHYs", hex("00000b1300000b1301")));
    expect(sanitized(withPhys)?.bytes).toBe(withPhys.toString("hex"));
  });

  it.each([
    ["a bad CRC", Buffer.concat([PNG.subarray(0, 29), hex("00000000"), PNG.subarray(33)])],
    ["an unknown critical chunk", pngWith(pngChunk("ABCD", key))],
    ["no IEND", PNG.subarray(0, 57)],
    ["IDAT before IHDR", Buffer.concat([PNG.subarray(0, 8), PNG.subarray(33, 57), PNG.subarray(8, 33), PNG.subarray(57)])]
  ])("rejects a PNG with %s", (_name, bytes) => {
    expect(sanitizeImage(bytes)).toBeUndefined();
  });

  it("strips JPEG EXIF, comments, the JFIF thumbnail and bytes after EOI", () => {
    const thumbnailApp0 = hex("ffe0 0013 4a46494600 0101 00 0001 0001 0101 aabbcc");
    const exif = Buffer.concat([hex("ffe1"), Buffer.from([0, key.length + 8]), Buffer.from("Exif\0\0"), key]);
    const comment = Buffer.concat([hex("fffe"), Buffer.from([0, key.length + 2]), key]);
    const dirty = Buffer.concat([JPEG.subarray(0, 2), thumbnailApp0, exif, comment, JPEG.subarray(20), key]);
    expect(sanitized(dirty)?.bytes).toBe(JPEG.toString("hex"));
  });

  it("keeps stuffed bytes and restart markers inside JPEG entropy data", () => {
    const scan = JPEG.length - 3;
    const withRestart = Buffer.concat([JPEG.subarray(0, scan), hex("2bff00ffd02b"), JPEG.subarray(scan + 1)]);
    expect(sanitized(withRestart)?.bytes).toBe(withRestart.toString("hex"));
  });

  it.each([
    ["no EOI", JPEG.subarray(0, JPEG.length - 2)],
    ["no SOS", Buffer.concat([JPEG.subarray(0, JPEG.length - 13), hex("ffd9")])],
    ["an unknown marker", Buffer.concat([JPEG.subarray(0, 2), hex("ff01"), JPEG.subarray(2)])]
  ])("rejects a JPEG with %s", (_name, bytes) => {
    expect(sanitizeImage(bytes)).toBeUndefined();
  });

  it("strips GIF comments, foreign application blocks and bytes after the trailer, keeping the loop count", () => {
    const comment = Buffer.concat([hex("21fe"), Buffer.from([key.length]), key, hex("00")]);
    const xmp = Buffer.concat([hex("21ff0b"), Buffer.from("XMP DataXMP"), Buffer.from([key.length]), key, hex("00")]);
    const loop = Buffer.concat([hex("21ff0b"), Buffer.from("NETSCAPE2.0"), hex("03010000")]);
    const dirtyLoop = Buffer.concat([loop, Buffer.from([key.length]), key, hex("00")]);
    const dirty = Buffer.concat([GIF.subarray(0, 25), comment, xmp, dirtyLoop, GIF.subarray(25), key]);
    expect(sanitized(dirty)?.bytes).toBe(Buffer.concat([GIF.subarray(0, 25), loop, hex("00"), GIF.subarray(25)]).toString("hex"));
  });

  it.each([
    ["no trailer", GIF.subarray(0, GIF.length - 1)],
    ["no image", Buffer.concat([GIF.subarray(0, 25), hex("3b")])],
    ["a truncated sub-block", Buffer.concat([GIF.subarray(0, 36), hex("ff01")])]
  ])("rejects a GIF with %s", (_name, bytes) => {
    expect(sanitizeImage(bytes)).toBeUndefined();
  });

  it("drops WebP EXIF and XMP chunks, clears their VP8X flags and rewrites the RIFF size", () => {
    const vp8l = WEBP_LOSSLESS.subarray(12);
    const dirty = Buffer.concat([
      webp(riffChunk("VP8X", hex("0c000000 000000 000000")), vp8l, riffChunk("EXIF", key), riffChunk("XMP ", key)),
      key
    ]);
    expect(sanitized(dirty)?.bytes).toBe(webp(riffChunk("VP8X", hex("00000000 000000 000000")), vp8l).toString("hex"));
  });

  it("drops bytes after the RIFF size and unknown chunks after a simple WebP image", () => {
    const dirty = Buffer.concat([webp(WEBP_LOSSY.subarray(12), riffChunk("ZZZZ", key)), key]);
    expect(sanitized(dirty)?.bytes).toBe(WEBP_LOSSY.toString("hex"));
  });

  it.each([
    ["a RIFF size past the end", Buffer.concat([WEBP_LOSSY.subarray(0, 4), hex("ff000000"), WEBP_LOSSY.subarray(8)])],
    ["a truncated chunk", webp(WEBP_LOSSY.subarray(12, 40))],
    ["a VP8X with no image", webp(riffChunk("VP8X", hex("00000000 000000 000000")), riffChunk("EXIF", key))],
    ["a VP8 chunk without a keyframe start code", webp(riffChunk("VP8 ", key))]
  ])("rejects a WebP with %s", (_name, bytes) => {
    expect(sanitizeImage(bytes)).toBeUndefined();
  });
});
