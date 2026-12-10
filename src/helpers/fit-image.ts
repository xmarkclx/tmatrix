export const MODEL_IMAGE_LONG_SIDE = 1568;
const FALLBACK_LONG_SIDE = 1024;
const MAX_INPUT_PIXELS = 100_000_000;

export type ImageExtension = "gif" | "jpg" | "png" | "webp";

export type FittedImage =
  | { kind: "unchanged" }
  | {
    kind: "resized";
    bytes: Buffer;
    extension: ImageExtension;
    from: { width: number; height: number };
    to: { width: number; height: number };
  }
  | { kind: "skipped"; reason: string };

const EXTENSION_BY_FORMAT = new Map<string, ImageExtension>([
  ["gif", "gif"], ["jpeg", "jpg"], ["png", "png"], ["webp", "webp"]
]);

type Sharp = typeof import("sharp").default;
let sharpModule: Promise<Sharp | undefined> | undefined;

/** The native codec is optional at runtime: a host without it still runs text turns. */
function loadSharp(): Promise<Sharp | undefined> {
  return sharpModule ??= import("sharp").then((module) => module.default, () => undefined);
}

/**
 * Makes one image safe for a model: at most MODEL_IMAGE_LONG_SIDE pixels on
 * its long side and at most maxBytes. Images already inside both limits pass
 * through byte for byte.
 */
export async function fitImageForModel(bytes: Buffer, maxBytes: number): Promise<FittedImage> {
  const sharp = await loadSharp();
  if (!sharp) {
    return bytes.length <= maxBytes
      ? { kind: "unchanged" }
      : { kind: "skipped", reason: "it is too large and this worker cannot resize images" };
  }

  const open = () => sharp(bytes, { failOn: "error", limitInputPixels: MAX_INPUT_PIXELS });
  let from: { width: number; height: number };
  let format: ImageExtension | undefined;
  let hasAlpha: boolean;
  try {
    const metadata = await open().metadata();
    const rotated = (metadata.orientation ?? 1) >= 5;
    from = rotated
      ? { width: metadata.height, height: metadata.width }
      : { width: metadata.width, height: metadata.height };
    format = EXTENSION_BY_FORMAT.get(metadata.format);
    hasAlpha = metadata.hasAlpha;
    if (!format || !from.width || !from.height) throw new Error("Unsupported image");
    // Decoding proves the pixel data is readable, not just the header.
    await open().stats();
  } catch {
    return { kind: "skipped", reason: "it could not be read as a PNG, JPEG, GIF or WebP image" };
  }

  if (Math.max(from.width, from.height) <= MODEL_IMAGE_LONG_SIDE && bytes.length <= maxBytes) {
    return { kind: "unchanged" };
  }

  // Lossless first so screenshots keep sharp text; JPEG only when bytes still do not fit.
  const lossless: ImageExtension = format === "gif" ? "png" : format;
  const attempts: Array<{ extension: ImageExtension; longSide: number; quality: number }> = [
    { extension: lossless, longSide: MODEL_IMAGE_LONG_SIDE, quality: 85 },
    { extension: "jpg", longSide: MODEL_IMAGE_LONG_SIDE, quality: 80 },
    { extension: "jpg", longSide: FALLBACK_LONG_SIDE, quality: 60 }
  ];
  try {
    for (const attempt of attempts) {
      const resized = open().rotate().resize({
        width: attempt.longSide, height: attempt.longSide, fit: "inside", withoutEnlargement: true
      });
      const encoded = attempt.extension === "png" ? resized.png({ compressionLevel: 9 })
        : attempt.extension === "webp" ? resized.webp({ quality: attempt.quality })
        : (hasAlpha ? resized.flatten({ background: "#ffffff" }) : resized)
          .jpeg({ quality: attempt.quality, mozjpeg: true });
      const { data, info } = await encoded.toBuffer({ resolveWithObject: true });
      if (data.length <= maxBytes) {
        return {
          kind: "resized", bytes: data, extension: attempt.extension,
          from, to: { width: info.width, height: info.height }
        };
      }
    }
  } catch {
    return { kind: "skipped", reason: "it could not be converted to a smaller image" };
  }
  return { kind: "skipped", reason: "it is still too large after downscaling" };
}
