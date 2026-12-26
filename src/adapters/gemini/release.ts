import { execFile } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, open, readdir, rm, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { createGunzip } from "node:zlib";
import { z } from "zod";

const run = promisify(execFile);
/** Undocumented endpoint used by Google's install.sh and agy's own updater; every failure must be soft. */
export const AGY_MANIFEST_BASE = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";
const DOWNLOAD_ORIGIN = "https://storage.googleapis.com";
const DOWNLOAD_PREFIX = "/antigravity-public/antigravity-cli/";
const ARCHIVE_ENTRY = "antigravity";
const MANIFEST_LIMIT = 64 * 1024;
const DOWNLOAD_LIMIT = 768 * 1024 * 1024;
const EXTRACT_LIMIT = 1024 * 1024 * 1024;
export const agyVersionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export interface AgyRelease { version: string; url: string; sha512: string }
const releaseSchema = z.object({
  version: z.string().regex(agyVersionPattern),
  url: z.string().max(2048),
  sha512: z.string().regex(/^[0-9a-f]{128}$/)
});

/** Agy must never replace its own executable while TMatrix runs or pins it. */
export function agyCliEnvironment(environment: Record<string, string>): Record<string, string> {
  return { ...environment, AGY_CLI_DISABLE_AUTO_UPDATE: "1" };
}

export function agyPlatform(platform: string = process.platform, arch: string = process.arch) {
  const os = ({ linux: "linux", darwin: "darwin", win32: "windows" } as Record<string, string>)[platform];
  const cpu = ({ x64: "amd64", arm64: "arm64" } as Record<string, string>)[arch];
  const id = os && cpu ? `${os}_${cpu}` : undefined;
  if (!id || !["linux_amd64", "linux_arm64", "darwin_amd64", "darwin_arm64", "windows_amd64"].includes(id)) return undefined;
  return { id, windows: os === "windows", executable: os === "windows" ? "agy.exe" : "agy" };
}

function deadline(signal: AbortSignal | undefined, milliseconds: number): AbortSignal {
  const timeout = AbortSignal.timeout(milliseconds);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function downloadUrl(value: string, windows: boolean): URL {
  const url = new URL(value);
  if (url.origin !== DOWNLOAD_ORIGIN || url.username || url.password || url.search || url.hash ||
      !url.pathname.startsWith(DOWNLOAD_PREFIX) || url.pathname.includes("..") ||
      !url.pathname.endsWith(windows ? ".exe" : ".tar.gz")) {
    throw new Error("Antigravity CLI download URL is outside the official bucket");
  }
  return url;
}

async function* limitedBody(url: URL | string, limit: number, signal: AbortSignal): AsyncGenerator<Buffer> {
  const response = await fetch(url, { signal, redirect: "error" });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error("Antigravity CLI request failed");
  }
  const reader = response.body.getReader();
  let size = 0;
  try {
    const declared = response.headers.get("content-length");
    if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > limit)) throw new Error("Antigravity CLI response is too large");
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) return;
      size += value.length;
      if (size > limit) throw new Error("Antigravity CLI response is too large");
      yield Buffer.from(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function latestAgyRelease(signal?: AbortSignal, manifestBase = AGY_MANIFEST_BASE): Promise<AgyRelease> {
  const target = agyPlatform();
  if (!target) throw new Error("Antigravity CLI updates are unsupported on this platform");
  const bounded = deadline(signal, 30_000);
  const chunks: Buffer[] = [];
  for await (const chunk of limitedBody(`${manifestBase}/${target.id}.json`, MANIFEST_LIMIT, bounded)) chunks.push(chunk);
  const release = releaseSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  downloadUrl(release.url, target.windows);
  return { version: release.version, url: release.url, sha512: release.sha512 };
}

async function writeAll(file: FileHandle, value: Buffer): Promise<void> {
  let offset = 0;
  while (offset < value.length) {
    const { bytesWritten } = await file.write(value, offset, value.length - offset);
    if (bytesWritten === 0) throw new Error("Could not write the Antigravity CLI file");
    offset += bytesWritten;
  }
}

function tarText(block: Buffer, start: number, size: number): string {
  const field = block.subarray(start, start + size);
  const nul = field.indexOf(0);
  return field.subarray(0, nul < 0 ? field.length : nul).toString("utf8");
}

function tarNumber(block: Buffer, start: number, size: number): number {
  const value = tarText(block, start, size).trim();
  if (!/^[0-7]+$/.test(value)) throw new Error("Invalid Antigravity CLI archive number");
  const number = Number.parseInt(value, 8);
  if (!Number.isSafeInteger(number)) throw new Error("Invalid Antigravity CLI archive number");
  return number;
}

/** Returns the file size from the only accepted header: one regular file named "antigravity". */
function binaryHeader(block: Buffer): number {
  let checksum = 0;
  for (let i = 0; i < 512; i++) checksum += i >= 148 && i < 156 ? 32 : block[i]!;
  if (checksum !== tarNumber(block, 148, 8) || !tarText(block, 257, 6).startsWith("ustar")) {
    throw new Error("Invalid Antigravity CLI archive header");
  }
  const type = block[156];
  if ((type !== 0 && type !== 48) || tarText(block, 345, 155) || tarText(block, 0, 100) !== ARCHIVE_ENTRY) {
    throw new Error("Unexpected Antigravity CLI archive entry");
  }
  const size = tarNumber(block, 124, 12);
  if (size === 0 || size > EXTRACT_LIMIT) throw new Error("Invalid Antigravity CLI archive size");
  return size;
}

/** The archive holds exactly one binary; anything after it except zero padding is rejected. */
export async function extractAgyArchive(archive: string, destination: string, signal: AbortSignal): Promise<void> {
  let header = Buffer.alloc(0);
  let remaining: number | undefined;
  let file: FileHandle | undefined;
  let total = 0;
  let failure: unknown;
  try {
    await pipeline(createReadStream(archive), createGunzip(), async source => {
      for await (const raw of source) {
        try {
          signal.throwIfAborted();
          let chunk = Buffer.from(raw as Uint8Array);
          total += chunk.length;
          if (total > EXTRACT_LIMIT + 64 * 1024) throw new Error("Antigravity CLI archive exceeds its extraction limit");
          if (remaining === undefined) {
            const count = Math.min(512 - header.length, chunk.length);
            header = Buffer.concat([header, chunk.subarray(0, count)]);
            chunk = chunk.subarray(count);
            if (header.length < 512) continue;
            remaining = binaryHeader(header);
            file = await open(destination, "wx", 0o755);
          }
          if (remaining > 0 && chunk.length > 0) {
            const count = Math.min(remaining, chunk.length);
            await writeAll(file!, chunk.subarray(0, count));
            remaining -= count;
            chunk = chunk.subarray(count);
          }
          if (chunk.length > 0 && !chunk.every(byte => byte === 0)) throw new Error("Unexpected data in Antigravity CLI archive");
        } catch (error) {
          // Record the original failure before for-await closes its iterator (Node can surface AbortError instead).
          failure = error;
          throw error;
        }
      }
      if (remaining !== 0) throw new Error("Truncated Antigravity CLI archive");
    }, { signal });
  } catch (error) {
    throw failure ?? error;
  } finally {
    await file?.close();
  }
}

/** Install into a caller-owned empty directory; activation is the update manager's separate step. */
export async function installAgyRelease(release: AgyRelease, directory: string, signal?: AbortSignal): Promise<string> {
  const target = agyPlatform();
  if (!target || !agyVersionPattern.test(release.version) || !/^[0-9a-f]{128}$/.test(release.sha512)) {
    throw new Error("Invalid Antigravity CLI release");
  }
  const url = downloadUrl(release.url, target.windows);
  const bounded = deadline(signal, 20 * 60_000);
  if (!(await lstat(directory)).isDirectory() || (await readdir(directory)).length !== 0) {
    throw new Error("Antigravity CLI candidate directory is not an empty directory");
  }
  const executable = join(directory, target.executable);
  const download = target.windows ? executable : join(directory, ".download.tar.gz");
  const hash = createHash("sha512");
  const file = await open(download, "wx", target.windows ? 0o755 : 0o600);
  try {
    for await (const chunk of limitedBody(url, DOWNLOAD_LIMIT, bounded)) {
      hash.update(chunk);
      await writeAll(file, chunk);
    }
  } finally { await file.close(); }
  if (!timingSafeEqual(hash.digest(), Buffer.from(release.sha512, "hex"))) {
    throw new Error("Antigravity CLI download failed SHA-512 verification");
  }
  if (!target.windows) {
    try { await extractAgyArchive(download, executable, bounded); }
    finally { await rm(download, { force: true }); }
  }
  bounded.throwIfAborted();
  return executable;
}

/** Reads `agy --version` without letting agy update itself; undefined means unusable. */
export async function probeAgyVersion(
  executable: string, environment: Record<string, string>, signal?: AbortSignal
): Promise<string | undefined> {
  try {
    const { stdout } = await run(executable, ["--version"], {
      env: agyCliEnvironment(environment), signal, timeout: 30_000, maxBuffer: 8192, windowsHide: true
    });
    const version = /^(?:agy\s+|antigravity\s+)?v?(\d+\.\d+\.\d+)(?:\s|$)/i.exec(stdout.trim())?.[1];
    return version && agyVersionPattern.test(version) ? version : undefined;
  } catch { return undefined; }
}
