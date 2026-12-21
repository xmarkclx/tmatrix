import { crc32 } from "node:zlib";

// 1x1 images written by Pillow 10.2, so real decoders accept them.
export const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc0000003010100c9fe92ef0000000049454e44ae426082",
  "hex"
);
export const JPEG = Buffer.from(
  "ffd8ffe000104a46494600010100000100010000ffdb004300100b0c0e0c0a100e0d0e1211101318281a181616183123251d283a333d3c3933383740485c4e404457453738506d51575f626768673e4d71797064785c656763ffc0000b080001000101011100ffc4001f0000010501010101010100000000000000000102030405060708090a0bffc400b5100002010303020403050504040000017d01020300041105122131410613516107227114328191a1082342b1c11552d1f02433627282090a161718191a25262728292a3435363738393a434445464748494a535455565758595a636465666768696a737475767778797a838485868788898a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3c4c5c6c7c8c9cad2d3d4d5d6d7d8d9dae1e2e3e4e5e6e7e8e9eaf1f2f3f4f5f6f7f8f9faffda0008010100003f002bffd9",
  "hex"
);
export const GIF = Buffer.from("47494638376101000100810000ff00000000000000000000002c000000000100010000080400010404003b", "hex");
export const WEBP_LOSSLESS = Buffer.from("524946461c000000574542505650384c0f0000002f000000000710fd8ffe0722a2ff0100", "hex");
export const WEBP_LOSSY = Buffer.from(
  "524946463800000057454250565038202c0000009001009d012a0100010002c04c25a00274ba00039800feee431fee6c738b7057ff6d0fff5a1ffeb43fe94000",
  "hex"
);

export const PRIVATE_KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ\n-----END OPENSSH PRIVATE KEY-----\n";

export function pngChunk(type: string, data: Uint8Array | string): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), Buffer.from(data)]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length - 4);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

/** Inserts `chunks` into the fixture PNG right after IHDR. */
export function pngWith(...chunks: Buffer[]): Buffer {
  return Buffer.concat([PNG.subarray(0, 33), ...chunks, PNG.subarray(33)]);
}

export function riffChunk(fourcc: string, data: Uint8Array | string): Buffer {
  const body = Buffer.from(data);
  const header = Buffer.alloc(8);
  header.write(fourcc, 0, "latin1");
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat(body.length % 2 ? [header, body, Buffer.from([0])] : [header, body]);
}

export function webp(...chunks: Buffer[]): Buffer {
  const body = Buffer.concat(chunks);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(body.length + 4);
  return Buffer.concat([Buffer.from("RIFF"), size, Buffer.from("WEBP"), body]);
}
