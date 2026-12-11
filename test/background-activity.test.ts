import { describe, expect, it } from "vitest";
import { watchBackground, type BackgroundState } from "../src/adapters/background-activity.js";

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
