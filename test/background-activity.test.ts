import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { backgroundState, watchBackground, type BackgroundState } from "../src/adapters/background-activity.js";

function watch(states: BackgroundState[], maxChecks = 20) {
  let checks = 0;
  return new Promise<{ reason: string; checks: number }>(resolve => {
    const watcher = watchBackground({
      intervalMs: 5,
      state: async () => {
        checks += 1;
        if (checks >= maxChecks) { watcher.cancel(); resolve({ reason: "still waiting", checks }); }
        return states[Math.min(checks - 1, states.length - 1)] ?? "unknown";
      },
      onIdle: reason => resolve({ reason, checks })
    });
  });
}

describe("watchBackground", () => {
  it("stops once nothing is left running", async () => {
    expect(await watch(["working", "working", "none"])).toEqual({ reason: "none", checks: 3 });
  });

  it("stops only after background processes are stuck on input for two checks in a row", async () => {
    expect(await watch(["stuck", "working", "stuck", "stuck"])).toEqual({ reason: "stuck", checks: 4 });
  });

  it("keeps waiting on working or uninspectable processes", async () => {
    expect(await watch(["working"])).toEqual({ reason: "still waiting", checks: 20 });
    expect(await watch(["unknown"])).toEqual({ reason: "still waiting", checks: 20 });
  });
});

/** A node script that keeps its event loop waiting on stdin, like a stdio MCP server. */
const SERVER = "process.stdin.resume()";
/**
 * A stand-in runtime: stdio servers as piped children in its own process group, and
 * commands detached into their own group, as Claude Code and agy start them.
 */
const RUNTIME = `
  const { spawn } = require("node:child_process");
  const [server, command] = process.argv.slice(1);
  spawn("/bin/sh", ["-c", 'node -e "$1"; true', "sh", server], { stdio: "pipe" });
  if (command) spawn("/bin/sh", ["-c", command], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
  process.stdin.resume();
`;

// Process start-up can take seconds on a busy machine.
const patience = { timeout: 4_000 };

describe.runIf(process.platform === "linux")("backgroundState", () => {
  const leaders: ChildProcess[] = [];
  afterEach(async () => {
    for (const leader of leaders.splice(0)) {
      const pids = [leader.pid!, ...await descendantsOf(leader.pid!)];
      for (const pid of pids) try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
  });

  async function runtime(command = ""): Promise<number> {
    const leader = spawn(process.execPath, ["-e", RUNTIME, SERVER, command], { detached: true, stdio: "pipe" });
    leaders.push(leader);
    // The leader, its server's shell and node, and the command's own processes.
    const expected = command ? 3 : 2;
    await vi.waitFor(async () => expect((await descendantsOf(leader.pid!)).length).toBeGreaterThanOrEqual(expected), patience);
    return leader.pid!;
  }

  it("reports nothing left when only the runtime's stdio servers remain", async () => {
    const pid = await runtime();
    await vi.waitFor(async () => expect(await backgroundState(pid)).toBe("none"), patience);
  });

  it("reports a background command blocked on input as stuck beside a stdio server", async () => {
    // Opened read-write, so `cat` waits for input that nothing will ever write.
    const fifo = join(await mkdtemp(join(tmpdir(), "background-")), "stdin");
    execFileSync("mkfifo", [fifo]);
    const pid = await runtime(`exec 3<>${fifo}; cat <&3; true`);
    await vi.waitFor(async () => expect(await backgroundState(pid)).toBe("stuck"), patience);
  });

  it("keeps waiting on a working background command beside a stdio server", async () => {
    const pid = await runtime("sleep 30; true");
    await vi.waitFor(async () => expect(await backgroundState(pid)).toBe("working"), patience);
  });
});

async function descendantsOf(pid: number): Promise<number[]> {
  const children = (await readFile(`/proc/${pid}/task/${pid}/children`, "utf8").catch(() => ""))
    .split(" ").filter(Boolean).map(Number);
  return [...children, ...(await Promise.all(children.map(descendantsOf))).flat()];
}
