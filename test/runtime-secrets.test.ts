import { mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSecretDirectory, sweepStaleSecretDirectories } from "../src/runtime-secrets.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

async function root(): Promise<string> {
  const parent = await mkdtemp(join(tmpdir(), "tmatrix-secrets-test-"));
  roots.push(parent);
  return join(parent, "runtime");
}

describe("runtime secret folders", () => {
  it("creates owner-only folders tagged with the daemon PID", async () => {
    const base = await root();
    const directory = await createSecretDirectory("claude-mcp", base);
    expect(directory).toMatch(new RegExp(`/claude-mcp-${process.pid}-[A-Za-z0-9]{6}$`));
    expect((await stat(base)).mode & 0o777).toBe(0o700);
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
  });

  it("removes folders left by a daemon that is gone and keeps live ones", async () => {
    const base = await root();
    const mine = await createSecretDirectory("agy-mcp", base);
    for (const name of ["claude-mcp-41-AbC123", "agy-mcp-42-XyZ789", "unrelated"]) await mkdir(join(base, name));
    const removed = await sweepStaleSecretDirectories(base, pid => pid === 42);
    expect(removed).toEqual(["claude-mcp-41-AbC123"]);
    expect((await readdir(base)).sort()).toEqual(["agy-mcp-42-XyZ789", mine.split("/").at(-1), "unrelated"].sort());
  });

  it("does nothing when the folder does not exist yet", async () => {
    expect(await sweepStaleSecretDirectories(join(await root(), "missing"))).toEqual([]);
  });
});
