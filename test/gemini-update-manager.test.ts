import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GEMINI_CHECK_INTERVAL_MS, GeminiUpdateManager } from "../src/adapters/gemini/update-manager.js";
import {
  AGY_MANIFEST_BASE, agyPlatform, installAgyRelease, latestAgyRelease, probeAgyVersion, type AgyRelease
} from "../src/adapters/gemini/release.js";

const directories: string[] = [];
const managers: GeminiUpdateManager[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await Promise.all(managers.splice(0).map(manager => manager.close()));
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

async function temporary(prefix: string) {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

async function setup(overrides: { host?: string | undefined; environment?: Record<string, string> } = {}) {
  const root = await temporary("tmatrix-agy-update-");
  const host = "host" in overrides ? overrides.host : join(root, "host", "agy");
  let version = "1.7.0";
  const latest = vi.fn(async (): Promise<AgyRelease> => ({ version, url: "https://example.invalid/agy", sha512: "0".repeat(128) }));
  const install = vi.fn(async (release: AgyRelease, candidate: string) => {
    const path = join(candidate, "agy");
    await writeFile(path, release.version);
    return path;
  });
  const probe = vi.fn(async (path: string) => path === host ? "1.6.2" : (await readFile(path, "utf8")));
  const options = {
    directory: join(root, "store"), environment: overrides.environment ?? {}, host: () => host,
    latest, install, probe, supported: true
  };
  const manager = new GeminiUpdateManager(options);
  managers.push(manager);
  await manager.initialize();
  return { manager, options, host, latest, install, probe, setVersion(value: string) { version = value; } };
}

const versionDirectories = async (store: string) => (await readdir(store)).filter(name => name.startsWith("v-")).sort();

describe("Antigravity CLI managed updates", () => {
  it("uses the host agy until a managed copy is verified and active, then pins the managed copy", async () => {
    const { manager, options, host, install } = await setup();
    expect(manager.snapshot()).toMatchObject({ status: "idle", current_version: "1.6.2", can_rollback: false });
    expect(manager.acquire()!.executablePath).toBe(host);

    await manager.checkNow();
    expect(install).toHaveBeenCalledTimes(1);
    expect(manager.snapshot()).toMatchObject({ status: "updated", current_version: "1.7.0", latest_version: "1.7.0" });
    const lease = manager.acquire()!;
    expect(dirname(dirname(lease.executablePath))).toBe(options.directory);
    expect(await readFile(lease.executablePath, "utf8")).toBe("1.7.0");
    lease.release();
  });

  it("installs a managed copy even when the host agy already has the latest version", async () => {
    const { manager, install, setVersion } = await setup();
    setVersion("1.6.2");
    await manager.checkNow();
    expect(install).toHaveBeenCalledTimes(1);
    expect(manager.snapshot()).toMatchObject({ status: "updated", current_version: "1.6.2" });
  });

  it("falls back to the host agy when the manifest check fails, and keeps a managed copy when one exists", async () => {
    const { manager, host, latest } = await setup();
    latest.mockRejectedValueOnce(new Error("manifest moved"));
    await manager.checkNow();
    expect(manager.snapshot()).toMatchObject({ status: "failed", current_version: "1.6.2" });
    expect(manager.snapshot().error).toContain("host agy");
    expect(manager.acquire()!.executablePath).toBe(host);

    await manager.checkNow();
    const managed = manager.acquire()!.executablePath;
    latest.mockRejectedValueOnce(new Error("manifest moved"));
    await manager.checkNow();
    expect(manager.snapshot()).toMatchObject({ status: "failed", current_version: "1.7.0" });
    expect(manager.acquire()!.executablePath).toBe(managed);
  });

  it("reports no executable when there is neither a host nor a managed agy", async () => {
    const { manager } = await setup({ host: undefined });
    expect(manager.snapshot().current_version).toBe("unknown");
    expect(manager.acquire()).toBeUndefined();
  });

  it("does not activate a download whose version probe disagrees with the manifest", async () => {
    const { manager, host, probe, options } = await setup();
    probe.mockResolvedValueOnce("1.6.9");
    await manager.checkNow();
    expect(manager.snapshot()).toMatchObject({ status: "failed", current_version: "1.6.2" });
    expect(manager.acquire()!.executablePath).toBe(host);
    expect(await readdir(options.directory)).not.toContain("current.json");
    expect((await readdir(options.directory)).filter(name => name.startsWith(".candidate-"))).toEqual([]);
  });

  it("keeps only the current and one rollback version, plus versions a worker still pins", async () => {
    const { manager, options, setVersion } = await setup();
    await manager.checkNow();
    const pinned = manager.acquire()!;
    setVersion("1.8.0");
    await manager.checkNow();
    setVersion("1.9.0");
    await manager.checkNow();
    expect(manager.snapshot()).toMatchObject({ current_version: "1.9.0", previous_version: "1.8.0" });
    // 1.7.0 is outside retention but a running worker still uses it.
    expect(await versionDirectories(options.directory)).toHaveLength(3);
    expect(await readFile(pinned.executablePath, "utf8")).toBe("1.7.0");

    pinned.release();
    await vi.waitFor(async () => expect(await versionDirectories(options.directory)).toHaveLength(2));
    setVersion("2.0.0");
    await manager.checkNow();
    await vi.waitFor(async () => expect(await versionDirectories(options.directory)).toHaveLength(2));
    const kept = await versionDirectories(options.directory);
    const versions = await Promise.all(kept.map(name => readFile(join(options.directory, name, "agy"), "utf8")));
    expect(versions.sort()).toEqual(["1.9.0", "2.0.0"]);
  });

  it("rolls back for new workers, blocks the rejected version, and restores it after restart", async () => {
    const { manager, options, setVersion } = await setup();
    await manager.checkNow();
    setVersion("1.8.0");
    await manager.checkNow();
    await manager.rollback();
    expect(manager.snapshot()).toMatchObject({ current_version: "1.7.0", previous_version: "1.8.0", blocked_version: "1.8.0" });
    await manager.checkNow();
    expect(manager.snapshot()).toMatchObject({ status: "up_to_date", current_version: "1.7.0" });
    await manager.close();

    const restarted = new GeminiUpdateManager(options);
    managers.push(restarted);
    await restarted.initialize();
    expect(restarted.snapshot()).toMatchObject({ current_version: "1.7.0", blocked_version: "1.8.0", can_rollback: true });
    expect(await readFile(restarted.acquire()!.executablePath, "utf8")).toBe("1.7.0");
  });

  it("does not manage updates when TMATRIX_AGY_PATH names an explicit agy", async () => {
    const { manager, host, latest } = await setup({ environment: { TMATRIX_AGY_PATH: "/opt/agy" } });
    expect(manager.snapshot()).toMatchObject({ status: "disabled", current_version: "1.6.2" });
    manager.start();
    await manager.checkNow();
    expect(latest).not.toHaveBeenCalled();
    expect(manager.acquire()!.executablePath).toBe(host);
  });

  it("checks on startup and every 24 hours", async () => {
    vi.useFakeTimers();
    const { manager, latest, setVersion } = await setup();
    setVersion("1.6.2");
    latest.mockRejectedValue(new Error("offline"));
    manager.start();
    await vi.waitFor(() => expect(manager.snapshot().status).toBe("failed"));
    await vi.advanceTimersByTimeAsync(GEMINI_CHECK_INTERVAL_MS);
    expect(latest).toHaveBeenCalledTimes(2);
  });
});

describe.skipIf(process.platform === "win32")("Antigravity CLI release download", () => {
  const target = agyPlatform()!;
  const official = `https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.2-1/${target.id}/cli.tar.gz`;
  const respond = (body: Buffer | string) => new Response(typeof body === "string" ? body : new Uint8Array(body), { status: 200 });
  const sha512 = (value: Buffer) => createHash("sha512").update(value).digest("hex");

  async function archive(entries: Record<string, string>): Promise<Buffer> {
    const root = await temporary("tmatrix-agy-archive-");
    await mkdir(join(root, "content"));
    for (const [name, content] of Object.entries(entries)) await writeFile(join(root, "content", name), content);
    execFileSync("tar", ["-czf", join(root, "cli.tar.gz"), "-C", join(root, "content"), ...Object.keys(entries)]);
    return readFile(join(root, "cli.tar.gz"));
  }

  it("resolves this platform's manifest and rejects downloads outside the official bucket", async () => {
    const fetch = vi.fn(async () => respond(JSON.stringify({ version: "1.6.2", url: official, sha512: "a".repeat(128) })));
    vi.stubGlobal("fetch", fetch);
    await expect(latestAgyRelease()).resolves.toEqual({ version: "1.6.2", url: official, sha512: "a".repeat(128) });
    expect(String((fetch.mock.calls[0] as unknown[])[0])).toBe(`${AGY_MANIFEST_BASE}/${target.id}.json`);

    fetch.mockResolvedValueOnce(respond(JSON.stringify({ version: "1.6.2", url: "https://attacker.example/cli.tar.gz", sha512: "a".repeat(128) })));
    await expect(latestAgyRelease()).rejects.toThrow("official bucket");
    fetch.mockResolvedValueOnce(respond(JSON.stringify({ version: "1.6.2", url: official, sha512: "not-a-digest" })));
    await expect(latestAgyRelease()).rejects.toThrow();
  });

  it("verifies SHA-512 before extracting the single agy binary", async () => {
    const tarball = await archive({ antigravity: "#!/bin/sh\necho 1.6.2\n" });
    vi.stubGlobal("fetch", vi.fn(async () => respond(tarball)));
    const candidate = await temporary("tmatrix-agy-candidate-");
    const executable = await installAgyRelease({ version: "1.6.2", url: official, sha512: sha512(tarball) }, candidate);
    expect(executable).toBe(join(candidate, "agy"));
    expect(await readFile(executable, "utf8")).toBe("#!/bin/sh\necho 1.6.2\n");
    expect((await stat(executable)).mode & 0o111).not.toBe(0);
    expect(await readdir(candidate)).toEqual(["agy"]);

    const tampered = await temporary("tmatrix-agy-candidate-");
    await expect(installAgyRelease({ version: "1.6.2", url: official, sha512: "b".repeat(128) }, tampered))
      .rejects.toThrow("SHA-512");
    expect(await readdir(tampered)).not.toContain("agy");
  });

  it("rejects archives that contain anything besides the agy binary", async () => {
    const tarball = await archive({ antigravity: "binary", extra: "unexpected" });
    vi.stubGlobal("fetch", vi.fn(async () => respond(tarball)));
    const candidate = await temporary("tmatrix-agy-candidate-");
    await expect(installAgyRelease({ version: "1.6.2", url: official, sha512: sha512(tarball) }, candidate)).rejects.toThrow();
  });

  it("probes --version with agy's own auto-updater disabled", async () => {
    const root = await temporary("tmatrix-agy-probe-");
    const script = join(root, "agy");
    await writeFile(script, '#!/bin/sh\n[ "$AGY_CLI_DISABLE_AUTO_UPDATE" = 1 ] && echo 1.6.2 || echo updating\n');
    await chmod(script, 0o755);
    await expect(probeAgyVersion(script, { PATH: process.env.PATH ?? "" })).resolves.toBe("1.6.2");
  });
});
