import { mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaudeUpdateManager } from "../src/adapters/claude/update-manager.js";
import { registrySignatures } from "./fixtures/npm-registry.js";

// Trust a throwaway registry key in place of npm's pinned key.
vi.mock("../src/adapters/npm-registry-signature.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/adapters/npm-registry-signature.js")>(),
  NPM_REGISTRY_KEYS: (await import("./fixtures/npm-registry.js")).testRegistryKeys
}));

const signedIntegrity = `sha512-${Buffer.alloc(64, 7).toString("base64")}`;
const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

/** Registry metadata for the exact platform package, signed unless told otherwise. */
function stubRegistry(signedFor = signedIntegrity) {
  const fetchMock = vi.fn(async (url: string | URL) => {
    const [, name, version] = /^https:\/\/registry\.npmjs\.org\/(@anthropic-ai\/claude-code-[^/]+)\/([^/]+)$/.exec(String(url))!;
    return Response.json({ name, version, dist: { integrity: signedIntegrity, signatures: registrySignatures(name!, version!, signedFor) } });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function setup(candidateVersion?: string) {
  const root = await mkdtemp(join(tmpdir(), "tmatrix-claude-updates-"));
  roots.push(root);
  await writeFile(join(root, "package.json"), JSON.stringify({ type: "commonjs" }));
  const bin = join(root, "bin");
  const store = join(root, "store");
  const original = join(bin, "claude");
  const commandLog = join(root, "npm-commands");
  const latest = join(root, "latest-tag");
  await writeFile(latest, "2.1.221");
  // The `stable` dist-tag lags `latest`; the updater must never install it.
  const staleStable = join(root, "stable-tag");
  await writeFile(staleStable, "2.1.220");
  // The integrity npm records for the package it installed.
  const installedIntegrity = join(root, "installed-integrity");
  await writeFile(installedIntegrity, signedIntegrity);
  stubRegistry();
  const environment = { PATH: bin, TMATRIX_CLAUDE_PATH: original };
  await mkdir(bin);
  await writeFile(original, "#!/bin/sh\nprintf '2.1.220 (Claude Code)\\n'\n", { mode: 0o700 });
  await writeFile(join(bin, "npm"), `#!${process.execPath}
const { appendFileSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(commandLog)}, args[0] + '\\n');
const latest = readFileSync(${JSON.stringify(latest)}, 'utf8');
if (args[0] === 'view') {
  if (args[1] === '@anthropic-ai/claude-code@latest') process.stdout.write(JSON.stringify(latest));
  else if (args[1] === '@anthropic-ai/claude-code@stable') process.stdout.write(JSON.stringify(readFileSync(${JSON.stringify(staleStable)}, 'utf8')));
  else process.exit(1);
} else {
  if (!args.includes('--ignore-scripts') || !args.includes('--@anthropic-ai:registry=https://registry.npmjs.org/')) process.exit(1);
  const candidate = ${candidateVersion ? JSON.stringify(candidateVersion) : 'latest'};
  const [, platform, requested] = args.find(arg => arg.startsWith('@anthropic-ai/claude-code-')).split('@');
  const modules = join(args[args.indexOf('--prefix') + 1], 'node_modules');
  const target = join(modules, '@' + platform);
  mkdirSync(target, { recursive: true });
  writeFileSync(join(modules, '.package-lock.json'), JSON.stringify({ packages: { ['node_modules/@' + platform]: {
    version: requested, integrity: readFileSync(${JSON.stringify(installedIntegrity)}, 'utf8') } } }));
  writeFileSync(join(target, 'claude'), "#!/bin/sh\\nprintf '"+ candidate +" (Claude Code)\\\\n'\\n", { mode: 0o700 });
}
`, { mode: 0o700 });
  return { manager: new ClaudeUpdateManager(store, environment), original, store, environment, commandLog, latest, staleStable, installedIntegrity };
}

describe.skipIf(process.platform === "win32" || !["arm64", "x64"].includes(process.arch))("Claude runtime updates", () => {
  it("activates a verified latest release without replacing the CLI selected by a running worker", async () => {
    const { manager, original, store, environment, commandLog } = await setup("2.1.221");
    await manager.initialize();
    const runningWorkerCLI = manager.executable();
    expect(runningWorkerCLI).toBe(original);
    const originalContents = await readFile(original, "utf8");
    await Promise.all([manager.checkNow(), manager.checkNow()]);
    expect(await readFile(commandLog, "utf8")).toBe("view\ninstall\n");
    expect(manager.snapshot()).toMatchObject({ status: "updated", current_version: "2.1.221", previous_version: "2.1.220" });
    expect(manager.executable()).toBe(join(store, "2.1.221", "claude"));
    expect(await readFile(runningWorkerCLI, "utf8")).toBe(originalContents);
    await manager.close();

    const restarted = new ClaudeUpdateManager(store, environment);
    await restarted.initialize();
    expect(restarted.executable()).toBe(join(store, "2.1.221", "claude"));
    await restarted.close();
  });

  it("refuses a release without a valid registry signature before running npm install", async () => {
    const { manager, original, commandLog } = await setup("2.1.221");
    stubRegistry(`sha512-${Buffer.alloc(64, 8).toString("base64")}`);
    await manager.initialize();
    await manager.checkNow();
    expect(manager.snapshot()).toMatchObject({ status: "failed", current_version: "2.1.220" });
    expect(await readFile(commandLog, "utf8")).toBe("view\n");
    expect(manager.executable()).toBe(original);
    await manager.close();
  });

  it("refuses a package whose installed integrity differs from the signed integrity", async () => {
    const { manager, original, installedIntegrity } = await setup("2.1.221");
    await writeFile(installedIntegrity, `sha512-${Buffer.alloc(64, 9).toString("base64")}`);
    await manager.initialize();
    await manager.checkNow();
    expect(manager.snapshot()).toMatchObject({ status: "failed", current_version: "2.1.220" });
    expect(manager.executable()).toBe(original);
    await manager.close();
  });

  it("holds the native executable after its launcher switches to a newer version", async () => {
    const { manager, original } = await setup();
    const first = `${original}-2.1.220`;
    const second = `${original}-2.1.221`;
    await rename(original, first);
    await symlink(first, original);
    await writeFile(second, await readFile(first, "utf8").then(text => text.replace("2.1.220", "2.1.221")), { mode: 0o700 });
    await manager.initialize();
    const worker = manager.acquire();
    await rm(original);
    await symlink(second, original);
    await rm(first);
    expect(await readFile(worker.executable, "utf8")).toContain("2.1.220 (Claude Code)");
    worker.release();
    await expect(readFile(worker.executable)).rejects.toMatchObject({ code: "ENOENT" });
    await manager.close();
  });

  it("keeps a running worker's managed binary through subsequent updates", async () => {
    const { manager, store, latest } = await setup();
    await manager.initialize();
    await manager.checkNow();
    const runningWorker = manager.acquire();
    await writeFile(latest, "2.1.222");
    await manager.checkNow();
    await writeFile(latest, "2.1.223");
    await manager.checkNow();
    expect(manager.snapshot()).toMatchObject({ status: "updated", current_version: "2.1.223" });
    await expect(readFile(join(store, "2.1.221", "claude"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(runningWorker.executable, "utf8")).toContain("2.1.221 (Claude Code)");
    runningWorker.release();
    await expect(readFile(runningWorker.executable)).rejects.toMatchObject({ code: "ENOENT" });
    await manager.close();
  });

  it("installs the latest dist-tag when it is ahead of stable", async () => {
    const { manager, store, latest, staleStable } = await setup();
    await writeFile(staleStable, "2.1.221");
    await writeFile(latest, "2.1.224");
    await manager.initialize();
    await manager.checkNow();
    expect(manager.snapshot()).toMatchObject({ status: "updated", current_version: "2.1.224", latest_version: "2.1.224" });
    expect(manager.executable()).toBe(join(store, "2.1.224", "claude"));
    await manager.close();
  });

  it("keeps the current executable when the new binary identifies as a different version", async () => {
    const { manager, original, store, environment } = await setup("2.1.222");
    await manager.initialize();
    await manager.checkNow();
    expect(manager.snapshot()).toMatchObject({ status: "failed", current_version: "2.1.220", latest_version: "2.1.221" });
    expect(manager.executable()).toBe(original);
    const restarted = new ClaudeUpdateManager(store, environment);
    await restarted.initialize();
    expect(restarted.executable()).toBe(original);
    await Promise.all([manager.close(), restarted.close()]);
  });
});
