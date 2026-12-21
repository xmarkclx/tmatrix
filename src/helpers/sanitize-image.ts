// Structural image sanitizer. It walks each container format, rejects anything
// that does not parse as a whole image, and re-emits only the parts a decoder
// needs, dropping metadata, comments, unknown chunks and bytes after the end
// marker. It does not decode pixels, so data can still hide inside a validly
// framed pixel stream.

export interface SanitizedImage {
  bytes: Uint8Array<ArrayBuffer>;
  contentType: "image/gif" | "image/jpeg" | "image/png" | "image/webp";
  extension: ".gif" | ".jpg" | ".png" | ".webp";
}

class Malformed extends Error {}

function fail(): never {
  throw new Malformed();
}

function concat(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function ascii(bytes: Uint8Array, start: number, length: number): string {
  if (start + length > bytes.length) fail();
  return String.fromCharCode(...bytes.subarray(start, start + length));
}

function startsWith(bytes: Uint8Array, prefix: readonly number[]): boolean {
  return bytes.length >= prefix.length && prefix.every((value, index) => bytes[index] === value);
}

function u8(bytes: Uint8Array, offset: number): number {
  const value = bytes[offset];
  return value === undefined ? fail() : value;
}

function u16be(bytes: Uint8Array, offset: number): number {
  return (u8(bytes, offset) << 8) | u8(bytes, offset + 1);
}

function u32be(bytes: Uint8Array, offset: number): number {
  return ((u8(bytes, offset) << 24) | (u8(bytes, offset + 1) << 16) | (u8(bytes, offset + 2) << 8) | u8(bytes, offset + 3)) >>> 0;
}

function u32le(bytes: Uint8Array, offset: number): number {
  return ((u8(bytes, offset + 3) << 24) | (u8(bytes, offset + 2) << 16) | (u8(bytes, offset + 1) << 8) | u8(bytes, offset)) >>> 0;
}

function le32(value: number): Uint8Array {
  return Uint8Array.of(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff);
}

function slice(bytes: Uint8Array, start: number, end: number): Uint8Array {
  if (start < 0 || end > bytes.length || start > end) fail();
  return bytes.subarray(start, end);
}

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_KEEP = new Set(["IHDR", "PLTE", "IDAT", "IEND", "tRNS", "gAMA", "cHRM", "sRGB", "iCCP", "sBIT", "pHYs", "bKGD", "acTL", "fcTL", "fdAT"]);

function sanitizePng(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const parts: Uint8Array[] = [Uint8Array.from(PNG_SIGNATURE)];
  let offset = PNG_SIGNATURE.length;
  let sawIdat = false;
  for (let index = 0; ; index += 1) {
    const length = u32be(bytes, offset);
    if (length > 0x7fffffff) fail();
    const type = ascii(bytes, offset + 4, 4);
    if (!/^[A-Za-z]{4}$/.test(type)) fail();
    const end = offset + 12 + length;
    if (end > bytes.length) fail();
    if (crc32(slice(bytes, offset + 4, offset + 8 + length)) !== u32be(bytes, offset + 8 + length)) fail();
    if ((index === 0) !== (type === "IHDR")) fail();
    if (type === "IHDR" && length !== 13) fail();
    if (type === "IDAT") sawIdat = true;
    if (PNG_KEEP.has(type)) parts.push(slice(bytes, offset, end));
    else if (type.charCodeAt(0) < 0x61) fail(); // Unknown critical chunk.
    offset = end;
    if (type === "IEND") break;
  }
  if (!sawIdat) fail();
  return concat(parts);
}

function isSof(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

function sanitizeJpeg(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (!startsWith(bytes, [0xff, 0xd8])) fail();
  const parts: Uint8Array[] = [Uint8Array.of(0xff, 0xd8)];
  let offset = 2;
  let sawSof = false;
  let sawSos = false;
  for (;;) {
    if (u8(bytes, offset) !== 0xff) fail();
    while (u8(bytes, offset) === 0xff) offset += 1;
    const marker = u8(bytes, offset);
    offset += 1;
    if (marker === 0xd9) {
      if (!sawSof || !sawSos) fail();
      parts.push(Uint8Array.of(0xff, 0xd9));
      return concat(parts);
    }
    const length = u16be(bytes, offset);
    if (length < 2) fail();
    const end = offset + length;
    const payload = slice(bytes, offset + 2, end);
    const segment = (data: Uint8Array) => {
      parts.push(Uint8Array.of(0xff, marker, ((data.length + 2) >> 8) & 0xff, (data.length + 2) & 0xff), data);
    };

    if (marker === 0xe0) {
      // JFIF: keep density fields, drop the embedded thumbnail. Drop JFXX and others.
      if (payload.length >= 14 && ascii(payload, 0, 5) === "JFIF\0") segment(Uint8Array.of(...payload.subarray(0, 12), 0, 0));
    } else if (marker === 0xee) {
      // Adobe: the colour transform flag changes how components decode.
      if (payload.length >= 12 && ascii(payload, 0, 5) === "Adobe") segment(payload.subarray(0, 12));
    } else if ((marker >= 0xe1 && marker <= 0xef) || marker === 0xfe) {
      // Other APPn and COM: metadata only.
    } else if (isSof(marker)) {
      sawSof = true;
      segment(payload);
    } else if (marker === 0xc4 || marker === 0xdb || marker === 0xdd || marker === 0xcc || marker === 0xdc) {
      segment(payload);
    } else if (marker === 0xda) {
      if (!sawSof) fail();
      sawSos = true;
      segment(payload);
      let scan = end;
      for (;;) {
        if (u8(bytes, scan) === 0xff) {
          const next = u8(bytes, scan + 1);
          if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
            scan += 2;
            continue;
          }
          break;
        }
        scan += 1;
      }
      parts.push(slice(bytes, end, scan));
      offset = scan;
      continue;
    } else {
      fail();
    }
    offset = end;
  }
}

function skipGifSubBlocks(bytes: Uint8Array, offset: number): number {
  for (;;) {
    const size = u8(bytes, offset);
    offset += 1 + size;
    if (size === 0) return offset;
  }
}

function gifColorTableSize(packed: number): number {
  return packed & 0x80 ? 3 * (1 << ((packed & 0x07) + 1)) : 0;
}

function sanitizeGif(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const header = ascii(bytes, 0, 6);
  if (header !== "GIF87a" && header !== "GIF89a") fail();
  let offset = 13 + gifColorTableSize(u8(bytes, 10));
  const parts: Uint8Array[] = [slice(bytes, 0, offset)];
  let sawImage = false;
  for (;;) {
    const introducer = u8(bytes, offset);
    if (introducer === 0x3b) {
      if (!sawImage) fail();
      parts.push(Uint8Array.of(0x3b));
      return concat(parts);
    }
    if (introducer === 0x2c) {
      const dataStart = offset + 10 + gifColorTableSize(u8(bytes, offset + 9));
      const minCodeSize = u8(bytes, dataStart);
      if (minCodeSize < 1 || minCodeSize > 11) fail();
      const end = skipGifSubBlocks(bytes, dataStart + 1);
      parts.push(slice(bytes, offset, end));
      sawImage = true;
      offset = end;
    } else if (introducer === 0x21) {
      const label = u8(bytes, offset + 1);
      if (label === 0xf9) {
        if (u8(bytes, offset + 2) !== 4 || u8(bytes, offset + 7) !== 0) fail();
        parts.push(slice(bytes, offset, offset + 8));
        offset += 8;
      } else if (label === 0xff && u8(bytes, offset + 2) === 11 && ["NETSCAPE2.0", "ANIMEXTS1.0"].includes(ascii(bytes, offset + 3, 11))) {
        const loop = offset + 14;
        const end = skipGifSubBlocks(bytes, loop);
        // Keep only the loop-count sub-block; anything else rides along as payload.
        if (u8(bytes, loop) === 3 && u8(bytes, loop + 1) === 1) {
          parts.push(slice(bytes, offset, offset + 14), slice(bytes, loop, loop + 4), Uint8Array.of(0));
        }
        offset = end;
      } else {
        offset = skipGifSubBlocks(bytes, offset + 2);
      }
    } else {
      fail();
    }
  }
}

const WEBP_IMAGE = new Set(["VP8 ", "VP8L"]);

interface RiffChunk { fourcc: string; data: Uint8Array }

function riffChunks(bytes: Uint8Array, start: number, end: number): RiffChunk[] {
  const chunks: RiffChunk[] = [];
  let offset = start;
  while (offset < end) {
    const fourcc = ascii(bytes, offset, 4);
    const size = u32le(bytes, offset + 4);
    const dataEnd = offset + 8 + size;
    if (dataEnd > end) fail();
    chunks.push({ fourcc, data: bytes.subarray(offset + 8, dataEnd) });
    offset = dataEnd + (size & 1);
  }
  if (offset !== end) fail();
  return chunks;
}

function riffChunk(fourcc: string, data: Uint8Array): Uint8Array {
  const header = new Uint8Array(8);
  for (let index = 0; index < 4; index += 1) header[index] = fourcc.charCodeAt(index);
  header.set(le32(data.length), 4);
  return concat(data.length & 1 ? [header, data, Uint8Array.of(0)] : [header, data]);
}

function checkWebpImage({ fourcc, data }: RiffChunk): void {
  if (fourcc === "VP8 " && !(data.length >= 10 && data[3] === 0x9d && data[4] === 0x01 && data[5] === 0x2a)) fail();
  if (fourcc === "VP8L" && !(data.length >= 5 && data[0] === 0x2f)) fail();
}

function sanitizeWebpFrame(data: Uint8Array): Uint8Array {
  if (data.length < 16) fail();
  const frame = riffChunks(data, 16, data.length).filter(chunk => chunk.fourcc === "ALPH" || WEBP_IMAGE.has(chunk.fourcc));
  const images = frame.filter(chunk => WEBP_IMAGE.has(chunk.fourcc));
  if (images.length !== 1) fail();
  images.forEach(checkWebpImage);
  return concat([data.subarray(0, 16), ...frame.map(chunk => riffChunk(chunk.fourcc, chunk.data))]);
}

function sanitizeWebp(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 4) !== "WEBP") fail();
  const riffSize = u32le(bytes, 4);
  if (riffSize < 4 || 8 + riffSize > bytes.length) fail();
  const chunks = riffChunks(bytes, 12, 8 + riffSize);
  const first = chunks[0] ?? fail();
  let kept: Uint8Array[];
  if (WEBP_IMAGE.has(first.fourcc)) {
    checkWebpImage(first);
    kept = [riffChunk(first.fourcc, first.data)];
  } else if (first.fourcc === "VP8X") {
    if (first.data.length !== 10) fail();
    const header = Uint8Array.from(first.data);
    header[0] = u8(header, 0) & ~0x0c; // Clear EXIF and XMP flags.
    kept = [riffChunk("VP8X", header)];
    let sawImage = false;
    for (const chunk of chunks.slice(1)) {
      if (chunk.fourcc === "ANMF") {
        kept.push(riffChunk("ANMF", sanitizeWebpFrame(chunk.data)));
        sawImage = true;
      } else if (WEBP_IMAGE.has(chunk.fourcc)) {
        checkWebpImage(chunk);
        kept.push(riffChunk(chunk.fourcc, chunk.data));
        sawImage = true;
      } else if (["ALPH", "ANIM", "ICCP"].includes(chunk.fourcc)) {
        kept.push(riffChunk(chunk.fourcc, chunk.data));
      }
    }
    if (!sawImage) fail();
  } else {
    fail();
  }
  const body = concat(kept);
  return concat([Uint8Array.from([0x52, 0x49, 0x46, 0x46]), le32(4 + body.length), Uint8Array.from([0x57, 0x45, 0x42, 0x50]), body]);
}

const FORMATS = [
  { matches: (bytes: Uint8Array) => startsWith(bytes, PNG_SIGNATURE), contentType: "image/png", extension: ".png", sanitize: sanitizePng },
  { matches: (bytes: Uint8Array) => startsWith(bytes, [0xff, 0xd8, 0xff]), contentType: "image/jpeg", extension: ".jpg", sanitize: sanitizeJpeg },
  { matches: (bytes: Uint8Array) => startsWith(bytes, [0x47, 0x49, 0x46, 0x38]), contentType: "image/gif", extension: ".gif", sanitize: sanitizeGif },
  { matches: (bytes: Uint8Array) => startsWith(bytes, [0x52, 0x49, 0x46, 0x46]), contentType: "image/webp", extension: ".webp", sanitize: sanitizeWebp }
] as const;

/** Returns the image rebuilt from its rendering structures, or undefined when it is not a well-formed PNG, JPEG, GIF, or WebP. */
export function sanitizeImage(bytes: Uint8Array): SanitizedImage | undefined {
  const format = FORMATS.find(entry => entry.matches(bytes));
  if (!format) return undefined;
  try {
    return { bytes: format.sanitize(bytes), contentType: format.contentType, extension: format.extension };
  } catch (cause) {
    if (cause instanceof Malformed) return undefined;
    throw cause;
  }
}
