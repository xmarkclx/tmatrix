import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Logger } from "pino";
import { z } from "zod";
import type { RuntimeQuota } from "../../runtime-adapter.js";
import { currentResetTime, planWindowDisplay, resetWindowDisplay, type ResetCadence, type UsageCredits, type UsageDisplay } from "../../worker-usage.js";
import { RuntimeProcess } from "../process.js";

const resultSchema = z.object({
  status: z.literal("SUCCESS"),
  num_turns: z.literal(0).optional(),
  response: z.string(),
  command: z.object({ name: z.string(), data: z.unknown() }).optional()
});
const fraction = z.number().min(0).max(1).nullable().catch(null);
const resetTimeSchema = z.iso.datetime({ offset: true });
const bucketSchema = z.object({ remaining_fraction: fraction, reset_time: z.unknown().optional(), window: z.unknown().optional() });
const groupSchema = z.object({ name: z.string(), buckets: z.array(z.unknown()) });
const usageSchema = z.object({ groups: z.array(z.unknown()) });
const amountSchema = z.object({ remaining_credits: z.number().nonnegative().or(z.string()) });
const MAX_OUTPUT_BYTES = 128 * 1024;
const amountPattern = /^\d{1,15}(?:\.\d{1,15})?$/;
const geminiGroup = /^Gemini Models$/i;
const nativeCadences = new Map<unknown, ResetCadence>([["5h", "five_hour"], ["weekly", "weekly"]]);
const printedCadences = new Map<string | undefined, ResetCadence>([
  ["Five Hour Limit Remaining", "five_hour"], ["5 Hour Limit Remaining", "five_hour"], ["Weekly Limit Remaining", "weekly"]
]);
const nativeEnvironment = new Set([
  "HOME", "PATH", "USER", "LOGNAME", "TMPDIR", "TMP", "TEMP",
  "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME",
  "APPDATA", "LOCALAPPDATA", "USERPROFILE", "SYSTEMROOT", "WINDIR",
  "DBUS_SESSION_BUS_ADDRESS"
]);
type NativeCommand = "usage" | "credits";
type CommandResult = z.infer<typeof resultSchema>;
type FailureReason = "timeout" | "nonzero_exit" | "output_limit" | "invalid_json" | "invalid_schema" | "aborted";
type CommandReading<T> = { value: T; reason?: never } | { value?: never; reason: FailureReason };
interface GeminiQuotaOptions {
  timeoutMs?: number;
  retryDelayMs?: number;
  logger?: Pick<Logger, "warn">;
}

function planDisplay(result?: CommandResult): Omit<UsageDisplay, "credits"> {
  const data = usageSchema.safeParse(result?.command?.data);
  const windows = data.success
    ? data.data.groups.flatMap(entry => {
        const group = groupSchema.safeParse(entry);
        if (!group.success || !geminiGroup.test(group.data.name)) return [];
        return group.data.buckets.flatMap(entry => {
          const bucket = bucketSchema.safeParse(entry);
          return bucket.success ? [{
            remainingPercent: bucket.data.remaining_fraction === null ? null : bucket.data.remaining_fraction * 100,
            reset: bucket.data.reset_time,
            cadence: nativeCadences.get(bucket.data.window) ?? null
          }] : [];
        });
      })
    : (result?.response.split(/\r?\n/) ?? []).flatMap(line => {
        const [group, window, percent, reset] = line.split("\t");
        const cadence = printedCadences.get(window);
        if (!geminiGroup.test(group ?? "") || !cadence) return [];
        const value = percent !== undefined && /^\d{1,3}(?:\.\d+)?%$/.test(percent) ? Number(percent.slice(0, -1)) : null;
        return [{ remainingPercent: value !== null && value <= 100 ? value : null, reset, cadence }];
      });

  const now = Date.now();
  const current = windows.map(window => {
    const reset = resetTimeSchema.safeParse(window.reset);
    return { ...window, resetsAtMs: currentResetTime(reset.data, now) };
  });
  const namedWindows = resetWindowDisplay(current);
  const measured = current.flatMap(window => window.remainingPercent === null ? [] : [{ ...window, remainingPercent: window.remainingPercent }]);
  if (!measured.length) return { plan_remaining_percent: null, plan_resets_at: null, ...namedWindows };

  const planWindows = planWindowDisplay(measured);
  const remaining = Math.min(...measured.map(window => window.remainingPercent));
  let latestReset = now;
  for (const window of measured) {
    if (window.remainingPercent !== remaining) continue;
    if (window.resetsAtMs === null) {
      return { plan_remaining_percent: remaining, plan_resets_at: null, ...namedWindows, ...planWindows };
    }
    latestReset = Math.max(latestReset, window.resetsAtMs);
  }
  return { plan_remaining_percent: remaining, plan_resets_at: new Date(latestReset).toISOString(), ...namedWindows, ...planWindows };
}

function normalizeAmount(amount: string): string {
  const [digits, fraction = ""] = amount.split(".");
  return `${digits?.replace(/^0+(?=\d)/, "")}.${fraction.replace(/0+$/, "")}`;
}

function creditAmount(result: CommandResult): string | undefined {
  const printedAmounts = result.response.split(/\r?\n/)
    .filter(line => line === "Remaining credits" || line.startsWith("Remaining credits\t"))
    .map(line => line.slice("Remaining credits\t".length));
  const printed = printedAmounts[0];
  if (printedAmounts.length > 1 || (printed !== undefined && !amountPattern.test(printed))) return;
  if (!result.command) return printed;

  const parsed = amountSchema.safeParse(result.command.data);
  if (!parsed.success) return;
  const amount = parsed.data.remaining_credits;
  if (typeof amount === "string") {
    if (amountPattern.test(amount) && (printed === undefined || normalizeAmount(printed) === normalizeAmount(amount))) {
      return amount;
    }
  } else if (printed !== undefined) {
    // JSON.parse can round numeric decimals. Use the native decimal text after checking it agrees numerically.
    if (Number(printed) === amount) return printed;
  } else if (Number.isSafeInteger(amount) && amountPattern.test(String(amount))) {
    return String(amount);
  }
}

function readCredits(result?: CommandResult): UsageCredits {
  const amount = result && creditAmount(result);
  return amount === undefined ? { kind: "unavailable" } : { kind: "amount", amount, unit: "credits" };
}

async function runNativeCommand(options: {
  executable: string;
  command: NativeCommand;
  environment: Record<string, string>;
  signal: AbortSignal | undefined;
  timeoutMs: number;
  signedOut: () => void;
}): Promise<CommandReading<CommandResult>> {
  const deadline = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  let cwd: string | undefined;
  let child: RuntimeProcess | undefined;
  let stderrTail = "";
  try {
    signal.throwIfAborted();
    cwd = await mkdtemp(join(tmpdir(), "tmatrix-agy-quota-"));
    signal.throwIfAborted();
    child = new RuntimeProcess(options.executable, [
      "--output-format", "json", "--print-timeout", "15s", "--log-file", join(cwd, "agy.log"),
      "--print", `/${options.command}`
    ], cwd, options.environment, "Antigravity CLI quota", MAX_OUTPUT_BYTES, chunk => {
      if ((stderrTail + chunk.toString()).includes("Authentication required. Please visit the URL to log in:")) options.signedOut();
      stderrTail = (stderrTail + chunk.toString()).slice(-64);
    });
    const stop = () => { void child?.stop().catch(() => undefined); };
    signal.addEventListener("abort", stop, { once: true });
    try {
      child.endInput();
      let output = "";
      for await (const line of child.lines) output += line + "\n";
      const exit = await child.exit;
      if (child.outputLimitExceeded) return { reason: "output_limit" };
      signal.throwIfAborted();
      if (exit.kind !== "exited" || exit.code !== 0) return { reason: "nonzero_exit" };
      let parsed: unknown;
      try { parsed = JSON.parse(output); }
      catch { return { reason: "invalid_json" }; }
      const result = resultSchema.safeParse(parsed);
      if (!result.success || (result.data.command && result.data.command.name !== options.command)) {
        return { reason: "invalid_schema" };
      }
      return { value: result.data };
    } finally {
      signal.removeEventListener("abort", stop);
      await child.stop();
    }
  } catch {
    // Native errors may include account details. Only validated display fields leave the probe.
    if (child?.outputLimitExceeded) return { reason: "output_limit" };
    if (options.signal?.aborted) return { reason: "aborted" };
    return { reason: deadline.aborted ? "timeout" : "nonzero_exit" };
  } finally {
    if (cwd) await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function readGeminiQuota(
  executable: string,
  environment: Record<string, string>,
  signal?: AbortSignal,
  options: GeminiQuotaOptions = {}
): Promise<RuntimeQuota> {
  signal?.throwIfAborted();
  const signedOut = new AbortController();
  const probe = {
    executable,
    environment: {
      ...Object.fromEntries(Object.entries(environment).filter(([key]) => nativeEnvironment.has(key.toUpperCase()))),
      LC_ALL: "C",
      AGY_CLI_DISABLE_AUTO_UPDATE: "1"
    },
    signal: signal ? AbortSignal.any([signal, signedOut.signal]) : signedOut.signal,
    timeoutMs: options.timeoutMs ?? 20_000,
    signedOut: () => signedOut.abort()
  };
  const read = async <T>(command: NativeCommand, parse: (result: CommandResult) => T | undefined): Promise<CommandReading<T>> => {
    const result = await runNativeCommand({ ...probe, command });
    if (result.reason) return { reason: result.reason };
    const value = parse(result.value);
    return value === undefined ? { reason: "invalid_schema" } : { value };
  };
  const readPlan = () => read("usage", result => {
    const plan = planDisplay(result);
    if (plan.plan_remaining_percent !== null || plan.reset_windows || plan.plan_windows) return result;
  });
  const readBalance = () => read("credits", result => {
    const credits = readCredits(result);
    if (credits.kind !== "unavailable") return credits;
  });
  const retry = async <T>(command: NativeCommand, reason: FailureReason,
    readMissing: () => Promise<CommandReading<T>>): Promise<CommandReading<T>> => {
    if (reason === "output_limit") return { reason };
    try { await delay(options.retryDelayMs ?? 1_000, undefined, { signal }); }
    catch (error) {
      signal?.throwIfAborted();
      throw error;
    }
    const result = await readMissing();
    signal?.throwIfAborted();
    if (result.reason) options.logger?.warn({ event: "gemini_quota.command_failed", command, reason: result.reason });
    return result;
  };

  let [plan, credits] = await Promise.all([readPlan(), readBalance()]);
  signal?.throwIfAborted();
  if (signedOut.signal.aborted) {
    return { plan: "unknown", authenticated: false,
      display: { ...planDisplay(plan.value), credits: credits.value ?? readCredits() } };
  }
  if (plan.reason && !credits.reason) plan = await retry("usage", plan.reason, readPlan);
  else if (credits.reason && !plan.reason) credits = await retry("credits", credits.reason, readBalance);
  signal?.throwIfAborted();
  return { plan: "unknown", display: { ...planDisplay(plan.value), credits: credits.value ?? readCredits() } };
}
