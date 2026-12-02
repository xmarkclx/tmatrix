import { describe, expect, it } from "vitest";
import { watchOutputActivity, type OutputSnapshot } from "../src/adapters/output-activity.js";

function watch(snapshots: (OutputSnapshot | undefined)[], limitMs = 60_000) {
  let reads = 0;
  return new Promise<{ reason: string; reads: number }>(resolve => {
    watchOutputActivity({
      quietMs: 20, limitMs,
      snapshot: async () => snapshots[Math.min(reads++, snapshots.length - 1)],
      onIdle: reason => resolve({ reason, reads })
    });
  });
}

describe("watchOutputActivity", () => {
  it("waits while output keeps growing and stops once it is quiet", async () => {
    const grow = (size: number) => new Map([["/tmp/job.log", `${size}:0`]]);
    expect(await watch([grow(1), grow(2), grow(3), grow(3)])).toEqual({ reason: "quiet", reads: 4 });
  });

  it("stops after one quiet window when there is nothing to inspect", async () => {
    expect(await watch([undefined])).toEqual({ reason: "quiet", reads: 2 });
    expect(await watch([new Map()])).toEqual({ reason: "quiet", reads: 2 });
  });

  it("stops at the limit even while output keeps growing", async () => {
    let size = 0;
    const result = await new Promise<string>(resolve => watchOutputActivity({
      quietMs: 20, limitMs: 100,
      snapshot: async () => new Map([["/tmp/server.log", `${size++}:0`]]),
      onIdle: resolve
    }));
    expect(result).toBe("limit");
  });

  it("never fires after cancel", async () => {
    let fired = false;
    watchOutputActivity({ quietMs: 10, limitMs: 1_000, snapshot: async () => undefined, onIdle: () => { fired = true; } }).cancel();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(fired).toBe(false);
  });
});
