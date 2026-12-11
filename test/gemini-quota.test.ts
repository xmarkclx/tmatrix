import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setupAdapter } from "../src/adapter-loader.js";
import adapter from "../src/adapters/gemini/index.js";
import { readGeminiQuota } from "../src/adapters/gemini/quota.js";
import type { ReadRuntimeQuota } from "../src/runtime-adapter.js";

type Command = "usage" | "credits";
type Attempt = { output?: unknown; code?: number; stall?: boolean; oversized?: boolean; signedOut?: boolean; delayMs?: number };
type Fixtures = Record<Command, Attempt | Attempt[]>;
type Invocation = { pid: number; cwd: string; home: string; log: string; leaked: boolean; printTimeout: string };

async function invocations(directory: string, command: Command): Promise<Invocation[]> {
  const log = await readFile(join(directory, command + ".jsonl"), "utf8");
  return log.trim().split("\n").map(line => JSON.parse(line));
}

const zeroCredits = { output: { status: "SUCCESS", response: "Remaining credits\t0" } };
const zeroCreditDisplay = { kind: "amount", amount: "0", unit: "credits" };

const usage = {
  status: "SUCCESS",
  response: "",
  num_turns: 0,
  command: {
    name: "usage",
    data: { groups: [
      { name: "Claude and GPT models", buckets: [{ remaining_fraction: 0.01 }] },
      { name: "Gemini Models", buckets: [
        { remaining_fraction: 0.75 }, { remaining_fraction: 0.25 }, { remaining_fraction: null }
      ] },
      { name: "Gemini and Claude Models", buckets: [{ remaining_fraction: 0 }] }
    ] }
  }
};

describe.skipIf(process.platform === "win32")("Gemini usage reporting", () => {
  const directories: string[] = [];
  afterEach(async () => {
    await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
  });

  async function fixture(commands?: Fixtures) {
    const directory = await mkdtemp(join(tmpdir(), "tmatrix-gemini-quota-test-"));
    directories.push(directory);
    const executable = join(directory, "agy.cjs");
    if (commands) await writeFile(executable, `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const args = process.argv.slice(2);
const value = name => args[args.indexOf(name) + 1];
const command = value("--print").slice(1);
const configs = ${JSON.stringify(commands)};
if (value("--output-format") !== "json" || !Object.hasOwn(configs, command)) process.exit(1);
const history = join(__dirname, command + ".jsonl");
const attempt = existsSync(history) ? readFileSync(history, "utf8").trim().split("\\n").length : 0;
const config = Array.isArray(configs[command]) ? configs[command][attempt] : configs[command];
appendFileSync(history, JSON.stringify({
  pid: process.pid,
  cwd: process.cwd(),
  home: process.env.HOME,
  log: value("--log-file"),
  printTimeout: value("--print-timeout"),
  leaked: ["API_KEY", "GEMINI_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "TMATRIX_CONVERSATION_LEASE"]
    .some(key => process.env[key] !== undefined)
}) + "\\n");
if (!config) process.exit(1);
if (config.signedOut) {
  process.stderr.write("Authentication required. Please visit the URL to log in:\\n");
  setInterval(() => {}, 1000);
} else if (config.oversized) {
  process.stdout.write("é".repeat(100000));
  setInterval(() => {}, 1000);
} else if (config.stall) setInterval(() => {}, 1000);
else setTimeout(() => {
  console.log(JSON.stringify(config.output));
  process.exitCode = config.code ?? 0;
}, config.delayMs ?? 0);
`, { mode: 0o700 });

    const environment = {
      HOME: directory,
      TMATRIX_AGY_PATH: executable,
      API_KEY: "synthetic",
      GEMINI_API_KEY: "synthetic",
      GOOGLE_APPLICATION_CREDENTIALS: "synthetic",
      TMATRIX_CONVERSATION_LEASE: "synthetic"
    };
    const warn = vi.fn();
    const setup = await setupAdapter(adapter, {
      environment,
      updateDirectory: directory,
      logger: { warn, error() {} }
    });
    if (!setup.readQuota) throw new Error("Gemini setup did not provide a quota reader");
    const read: ReadRuntimeQuota = setup.readQuota;
    return { read, directory, executable, environment, warn };
  }

  it("reports the smallest known Gemini window and exact credit balance in isolated processes", async () => {
    const { read, directory } = await fixture({
      usage: { output: usage },
      credits: { output: {
        status: "SUCCESS", num_turns: 0, response: "",
        command: { name: "credits", data: { remaining_credits: "120.007500" } }
      } }
    });

    await expect(read(undefined, directory)).resolves.toEqual({
      plan: "unknown",
      display: { plan_remaining_percent: 25, plan_resets_at: null, credits: { kind: "amount", amount: "120.007500", unit: "credits" } }
    });
    for (const child of (await Promise.all([invocations(directory, "usage"), invocations(directory, "credits")])).flat()) {
      expect(child.home).toBe(directory);
      expect(child.leaked).toBe(false);
      expect(child.cwd).not.toBe(directory);
      expect(isAbsolute(child.cwd)).toBe(true);
      expect(child.log).toBe(join(child.cwd, "agy.log"));
      expect(child.printTimeout).toBe("15s");
      await expect(stat(child.cwd)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("preserves zero credits when usage fails authentication", async () => {
    const { read, warn } = await fixture({
      usage: { code: 1, output: { status: "ERROR", error: "Authentication required" } },
      credits: { output: { status: "SUCCESS", response: "Remaining credits\t0\nUpgrade\tignored" } }
    });
    await expect(read()).resolves.toEqual({
      plan: "unknown",
      display: { plan_remaining_percent: null, plan_resets_at: null, credits: { kind: "amount", amount: "0", unit: "credits" } }
    });
    expect(warn).toHaveBeenCalledExactlyOnceWith({
      event: "gemini_quota.command_failed", command: "usage", reason: "nonzero_exit"
    });
  });

  it("waits for a usage command that takes longer than the old deadline", { timeout: 15_000 }, async () => {
    const { read, directory } = await fixture({
      usage: { output: usage, delayMs: 8_200 },
      credits: zeroCredits
    });
    await expect(read()).resolves.toEqual({ plan: "unknown", display: {
      plan_remaining_percent: 25, plan_resets_at: null, credits: zeroCreditDisplay
    } });
    expect(await invocations(directory, "usage")).toHaveLength(1);
    expect(await invocations(directory, "credits")).toHaveLength(1);
  });

  it("retries only usage after its first attempt times out", async () => {
    const { executable, environment, directory } = await fixture({
      usage: [{ stall: true }, { output: usage }],
      credits: zeroCredits
    });
    await expect(readGeminiQuota(executable, environment, undefined, { timeoutMs: 750, retryDelayMs: 0 }))
      .resolves.toEqual({ plan: "unknown", display: {
        plan_remaining_percent: 25, plan_resets_at: null, credits: zeroCreditDisplay
      } });
    const children = await invocations(directory, "usage");
    expect(children).toHaveLength(2);
    expect(await invocations(directory, "credits")).toHaveLength(1);
    for (const child of children) {
      expect(() => process.kill(child.pid, 0)).toThrow(/ESRCH/);
      await expect(stat(child.cwd)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("retries only credits when its first exit fails", async () => {
    const { read, directory, warn } = await fixture({
      usage: { output: usage },
      credits: [{ code: 1 }, zeroCredits]
    });
    await expect(read()).resolves.toEqual({ plan: "unknown", display: {
      plan_remaining_percent: 25, plan_resets_at: null, credits: zeroCreditDisplay
    } });
    expect(await invocations(directory, "usage")).toHaveLength(1);
    expect(await invocations(directory, "credits")).toHaveLength(2);
    expect(warn).not.toHaveBeenCalled();
  });

  it("leaves a full failure for the reporter to retry", async () => {
    const { read, directory } = await fixture({ usage: { code: 1 }, credits: { code: 1 } });
    await expect(read()).resolves.toEqual({ plan: "unknown", display: {
      plan_remaining_percent: null, plan_resets_at: null, credits: { kind: "unavailable" }
    } });
    expect(await invocations(directory, "usage")).toHaveLength(1);
    expect(await invocations(directory, "credits")).toHaveLength(1);
  });

  it("cancels during the retry delay without starting another child", async () => {
    const { executable, environment, directory } = await fixture({
      usage: { code: 1 },
      credits: zeroCredits
    });
    const controller = new AbortController();
    const result = readGeminiQuota(executable, environment, controller.signal, { retryDelayMs: 10_000 });
    const expectAbort = expect(result).rejects.toMatchObject({ name: "AbortError" });
    try {
      await vi.waitFor(async () => {
        for (const command of ["usage", "credits"] as const) {
          const children = await invocations(directory, command);
          for (const child of children) await expect(stat(child.cwd)).rejects.toMatchObject({ code: "ENOENT" });
        }
      }, { timeout: 3_000 });
      await delay(10);
      controller.abort();
      await expectAbort;
      for (const command of ["usage", "credits"] as const) {
        const children = await invocations(directory, command);
        expect(children).toHaveLength(1);
        for (const child of children) expect(() => process.kill(child.pid, 0)).toThrow(/ESRCH/);
      }
    } finally {
      controller.abort();
    }
  });

  it("reports native usage when credits are unavailable and ignores other groups", async () => {
    const { read } = await fixture({
      usage: { output: {
        status: "SUCCESS",
        response: [
          "Gemini Models\tWeekly Limit Remaining\t40%\t2030-01-02T00:00:00Z",
          "Gemini Models\tFive Hour Limit Remaining\t25%\t2030-01-01T08:00:00+08:00",
          "Claude and GPT models\tWeekly Limit Remaining\t0%\t2030-01-01T00:00:00Z"
        ].join("\n")
      } },
      credits: { code: 1, output: { status: "ERROR", error: "Authentication required" } }
    });
    await expect(read()).resolves.toEqual({
      plan: "unknown",
      display: {
        plan_remaining_percent: 25, plan_resets_at: "2030-01-01T00:00:00.000Z", credits: { kind: "unavailable" },
        plan_windows: { five_hour: 25, weekly: 40 },
        reset_windows: { five_hour: "2030-01-01T00:00:00.000Z", weekly: "2030-01-02T00:00:00.000Z" }
      }
    });
  });

  it.each([
    { fiveHourRemaining: 0.4, fiveHourReset: "2030-01-02T00:00:00Z", expected: "2030-01-01T00:00:00.000Z" },
    { fiveHourRemaining: 0.4, fiveHourReset: undefined, expected: "2030-01-01T00:00:00.000Z" },
    { fiveHourRemaining: 0.25, fiveHourReset: "2030-01-02T00:00:00Z", expected: "2030-01-02T00:00:00.000Z" },
    { fiveHourRemaining: 0.25, fiveHourReset: undefined, expected: null },
    { fiveHourRemaining: 0.25, fiveHourReset: null, expected: null },
    { fiveHourRemaining: 0.25, fiveHourReset: "soon", expected: null },
    { fiveHourRemaining: 0.25, fiveHourReset: "9999-12-31T23:59:59-01:00", expected: null },
    { fiveHourRemaining: 0.25, fiveHourReset: "2020-01-01T00:00:00Z", expected: null }
  ])("reports the Gemini reset for a weekly 25% bucket and five-hour $fiveHourRemaining bucket with reset $fiveHourReset",
    async ({ fiveHourRemaining, fiveHourReset, expected }) => {
      const { read } = await fixture({
        usage: { output: { ...usage,
          response: "Gemini Models\tWeekly Limit Remaining\t0%\t2030-01-03T00:00:00Z",
          command: { name: "usage", data: { groups: [
            { name: "Gemini Models", buckets: [
              { window: "weekly", remaining_fraction: 0.25, reset_time: "2030-01-01T00:00:00Z" },
              { window: "5h", remaining_fraction: fiveHourRemaining, reset_time: fiveHourReset }
            ] },
            { name: "Claude and GPT models", buckets: [{ remaining_fraction: 0, reset_time: "2030-01-04T00:00:00Z" }] }
          ] } }
        } },
        credits: { output: { status: "SUCCESS", response: "Remaining credits\t5.001" } }
      });
      await expect(read()).resolves.toEqual({ plan: "unknown", display: {
        plan_remaining_percent: 25, plan_resets_at: expected, credits: { kind: "amount", amount: "5.001", unit: "credits" },
        plan_windows: { five_hour: fiveHourRemaining === 0.25 ? 25 : 40, weekly: 25 },
        reset_windows: {
          weekly: "2030-01-01T00:00:00.000Z",
          ...(fiveHourReset === "2030-01-02T00:00:00Z" ? { five_hour: "2030-01-02T00:00:00.000Z" } : {})
        }
      } });
    });

  it("reports the lowest percentage for duplicate weekly buckets with different resets", async () => {
    const { read } = await fixture({
      usage: { output: { ...usage, command: { name: "usage", data: { groups: [
        { name: "Gemini Models", buckets: [
          { window: "weekly", remaining_fraction: 0.4, reset_time: "2030-01-01T00:00:00Z" },
          { window: "weekly", remaining_fraction: 0.5, reset_time: "2030-01-02T00:00:00Z" },
          { window: "daily", remaining_fraction: 0.25, reset_time: "2030-01-03T00:00:00Z" }
        ] },
        { name: "Claude and GPT models", buckets: [
          { window: "5h", remaining_fraction: 0, reset_time: "2030-01-01T00:00:00Z" }
        ] }
      ] } } } },
      credits: { output: { status: "SUCCESS", response: "Remaining credits\t0" } }
    });
    await expect(read()).resolves.toEqual({
      plan: "unknown", display: {
        plan_remaining_percent: 25, plan_resets_at: "2030-01-03T00:00:00.000Z",
        plan_windows: { weekly: 40 },
        credits: { kind: "amount", amount: "0", unit: "credits" }
      }
    });
  });

  it("keeps an explicitly named Gemini deadline when its remaining fraction is unavailable", async () => {
    const { read } = await fixture({
      usage: { output: { ...usage, command: { name: "usage", data: { groups: [{ name: "Gemini Models", buckets: [
        { window: "5h", remaining_fraction: null, reset_time: "2030-01-01T00:00:00Z" },
        { window: "weekly", remaining_fraction: 0.4, reset_time: "2030-01-02T00:00:00Z" }
      ] }] } } } },
      credits: { output: { status: "SUCCESS", response: "Remaining credits\t0" } }
    });
    await expect(read()).resolves.toEqual({
      plan: "unknown", display: {
        plan_remaining_percent: 40, plan_resets_at: "2030-01-02T00:00:00.000Z",
        plan_windows: { weekly: 40 },
        reset_windows: { five_hour: "2030-01-01T00:00:00.000Z", weekly: "2030-01-02T00:00:00.000Z" },
        credits: { kind: "amount", amount: "0", unit: "credits" }
      }
    });
  });

  it.each([
    { amount: 1.23456789012345, printed: "1.234567890123450", expected: "1.234567890123450" },
    { amount: 123456789012345.12, printed: "123456789012345.123456789012345", expected: "123456789012345.123456789012345" },
    { amount: 1e-7, printed: "0.0000001", expected: "0.0000001" },
    { amount: 0, printed: "", expected: "0" },
    { amount: 1e-7, printed: "", expected: null },
    { amount: 1.2, printed: "1.3", expected: null },
    { amount: "123456789012345.123456789012345", printed: "123456789012345.123456789012346", expected: null },
    { amount: 0, printed: "unavailable", expected: null }
  ])("validates the exact credit amount for $amount and '$printed'", async ({ amount, printed, expected }) => {
    const { read } = await fixture({
      usage: { output: usage },
      credits: { output: {
        status: "SUCCESS", num_turns: 0, response: printed ? `Remaining credits\t${printed}` : "",
        command: { name: "credits", data: { remaining_credits: amount } }
      } }
    });
    await expect(read()).resolves.toEqual({
      plan: "unknown",
      display: {
        plan_remaining_percent: 25, plan_resets_at: null,
        credits: expected === null ? { kind: "unavailable" } : { kind: "amount", amount: expected, unit: "credits" }
      }
    });
  });

  it("stops oversized output before a newline and keeps the other result", async () => {
    const { read, directory } = await fixture({
      usage: { oversized: true },
      credits: { output: { status: "SUCCESS", response: "Remaining credits\t0" } }
    });
    await expect(read()).resolves.toEqual({
      plan: "unknown",
      display: { plan_remaining_percent: null, plan_resets_at: null, credits: { kind: "amount", amount: "0", unit: "credits" } }
    });
    const children = await invocations(directory, "usage");
    expect(children).toHaveLength(1);
    for (const child of children) {
      expect(() => process.kill(child.pid, 0)).toThrow(/ESRCH/);
      await expect(stat(child.cwd)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("omits a display when agy is missing", async () => {
    const { read } = await fixture();
    await expect(read()).resolves.toEqual({ plan: "unknown" });
  });

  it("identifies a signed-out CLI and stops its login prompt", async () => {
    const { read, directory } = await fixture({ usage: { signedOut: true }, credits: { stall: true } });
    await expect(read()).resolves.toEqual({
      plan: "unknown", authenticated: false,
      display: { plan_remaining_percent: null, plan_resets_at: null, credits: { kind: "unavailable" } }
    });
    const [child] = await invocations(directory, "usage");
    expect(child).toBeDefined();
    expect(() => process.kill(child!.pid, 0)).toThrow(/ESRCH/);
  });

  it("stops both live processes and removes their working directories on cancellation", async () => {
    const { read, directory } = await fixture({ usage: { stall: true }, credits: { stall: true } });
    const controller = new AbortController();
    const result = read(controller.signal);
    const expectAbort = expect(result).rejects.toMatchObject({ name: "AbortError" });
    try {
      const children = await vi.waitFor(async () =>
        (await Promise.all([invocations(directory, "usage"), invocations(directory, "credits")])).flat(), { timeout: 3_000 });
      controller.abort();
      await expectAbort;
      for (const child of children) {
        expect(() => process.kill(child.pid, 0)).toThrow(/ESRCH/);
        await expect(stat(child.cwd)).rejects.toMatchObject({ code: "ENOENT" });
      }
    } finally {
      controller.abort();
      await expectAbort;
    }
  });
});
