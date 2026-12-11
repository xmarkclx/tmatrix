import type { Logger } from "pino";
import { WorkerError } from "./errors.js";
import { defaultAccount, type AccountReading } from "./runtime-accounts.js";
import { isProvider, type Provider } from "./runtime-routing.js";
import type { RuntimeQuota } from "./runtime-adapter.js";

export type UsageCredits =
  | { kind: "amount"; amount: string; unit: "credits" | "USD" }
  | { kind: "disabled" | "unavailable" | "unlimited" };
export type ResetCadence = "five_hour" | "weekly";
export interface UsageDisplay {
  plan_remaining_percent: number | null;
  /** When the window that sets plan_remaining_percent resets. */
  plan_resets_at: string | null;
  reset_windows?: Partial<Record<ResetCadence, string>>;
  /** Lowest percentage remaining for each measured 5-hour or weekly limit. */
  plan_windows?: Partial<Record<ResetCadence, number>>;
  credits: UsageCredits;
}
export interface PlanWindow { usedPercent: number; resetsAtMs: number | null }

const firstExpandedYearMs = Date.UTC(10_000, 0, 1);

export function currentResetTime(value: string | null | undefined, now: number): number | null {
  const time = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return time > now && time < firstExpandedYearMs ? time : null;
}

export function resetWindowDisplay(windows: readonly { cadence: ResetCadence | null; resetsAtMs: number | null }[]):
  Pick<UsageDisplay, "reset_windows"> {
  const reset_windows: NonNullable<UsageDisplay["reset_windows"]> = {};
  for (const cadence of ["five_hour", "weekly"] as const) {
    const dates = new Set(windows.flatMap(window =>
      window.cadence === cadence && window.resetsAtMs !== null ? [window.resetsAtMs] : []));
    const time = dates.values().next().value;
    if (dates.size === 1 && time !== undefined) reset_windows[cadence] = new Date(time).toISOString();
  }
  return Object.keys(reset_windows).length ? { reset_windows } : {};
}

export function planWindowDisplay(windows: readonly { cadence: ResetCadence | null; remainingPercent: number | null }[]):
  Pick<UsageDisplay, "plan_windows"> {
  const plan_windows: NonNullable<UsageDisplay["plan_windows"]> = {};
  for (const cadence of ["five_hour", "weekly"] as const) {
    const remaining = windows.flatMap(window =>
      window.cadence === cadence && window.remainingPercent !== null ? [window.remainingPercent] : []);
    if (remaining.length) plan_windows[cadence] = Math.min(...remaining);
  }
  return Object.keys(plan_windows).length ? { plan_windows } : {};
}

/** Picks the most-used window. A tie picks the later (or unknown) reset. */
export function tightestPlanWindow(windows: PlanWindow[]): PlanWindow | undefined {
  return windows.reduce<PlanWindow | undefined>((tightest, window) => !tightest ||
    window.usedPercent > tightest.usedPercent ||
    (window.usedPercent === tightest.usedPercent && (window.resetsAtMs ?? Infinity) > (tightest.resetsAtMs ?? Infinity))
    ? window : tightest, undefined);
}

export function planResetsAt(window: PlanWindow | undefined): string | null {
  return window?.resetsAtMs == null ? null : new Date(window.resetsAtMs).toISOString();
}

export type ProviderUsage = UsageDisplay & { provider: Provider };
export type AccountUsage = Omit<ProviderUsage, "plan_resets_at"> & { account: string; plan_resets_at?: string | null };
type UsageProbe = (signal: AbortSignal) => Promise<readonly AccountReading[] | RuntimeQuota>;
type PublishUsage = (providers: ProviderUsage[], signal: AbortSignal) => Promise<readonly Provider[] | void>;
type PublishAccountUsage = (accounts: AccountUsage[], signal: AbortSignal) => Promise<"unsupported" | void>;
type ReportingSource = { id: string; origin: string; publish: PublishUsage; publishAccounts?: PublishAccountUsage };
type ReportTrigger = "startup" | "interval" | "manual";
const manualRefreshIntervalMs = 30_000;

function retryDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    const abort = () => {
      clearTimeout(timeout);
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
  });
}

function hasAvailableUsage(display: UsageDisplay | undefined): boolean {
  return !!display && (display.plan_remaining_percent !== null || display.plan_resets_at !== null ||
    !!display.reset_windows || !!display.plan_windows || display.credits.kind !== "unavailable");
}

function providerUsage(provider: Provider, display: UsageDisplay): ProviderUsage {
  const { plan_remaining_percent, plan_resets_at, reset_windows, plan_windows, credits } = display;
  return { provider, plan_remaining_percent, plan_resets_at,
    ...(reset_windows ? { reset_windows } : {}), ...(plan_windows ? { plan_windows } : {}), credits };
}

function accountSnapshot(accounts: AccountUsage[]): AccountUsage[] {
  const maxAccounts = 64;
  if (accounts.length <= maxAccounts) return accounts;
  const defaults = accounts.filter(({ account }) => account === defaultAccount);
  const extras = accounts.filter(({ account }) => account !== defaultAccount);
  return [...defaults, ...extras.slice(0, maxAccounts - defaults.length)];
}

export function workerUsageEndpoint(pollUrl: string): URL | undefined {
  const url = new URL(pollUrl);
  const trusted = url.hostname === "tzudo.app" || url.hostname === "tzd.mc-lopez.com" ||
    /^pr-[1-9]\d*\.tzd\.mc-lopez\.com$/.test(url.hostname);
  if (!trusted || url.protocol !== "https:" || url.port || url.username || url.password ||
      url.pathname !== "/api/v1/ai/poll" || url.search || url.hash) return;
  return new URL("/api/v1/ai/worker-usage", url.origin);
}

export class WorkerUsageReporter {
  private readonly sources = new Map<string, ReportingSource>();
  private readonly controller = new AbortController();
  private timer?: NodeJS.Timeout;
  private pending: Promise<void> | undefined;
  private manualTimer: NodeJS.Timeout | undefined;
  private queuedManual: ReportingSource | undefined;
  private lastRequestAt = -Infinity;
  private nextManualAt = -Infinity;
  private readonly startedAt: number;
  private accountUsageSupported = true;
  private readonly logger: Pick<Logger, "info">;
  private readonly sourceId: string | undefined;

  constructor(private readonly probes: Partial<Record<Provider, UsageProbe>>,
    loggerOrSourceId?: Pick<Logger, "info"> | string,
    sourceIdOrOptions?: string | { logger?: Pick<Logger, "info">; startedAt?: number },
    options: { startedAt?: number } = {}) {
    this.logger = typeof loggerOrSourceId === "object" ? loggerOrSourceId
      : typeof sourceIdOrOptions === "object" ? sourceIdOrOptions.logger ?? { info() {} } : { info() {} };
    this.sourceId = typeof loggerOrSourceId === "string" ? loggerOrSourceId
      : typeof sourceIdOrOptions === "string" ? sourceIdOrOptions : undefined;
    const startedAt = typeof sourceIdOrOptions === "object" ? sourceIdOrOptions.startedAt : options.startedAt;
    this.startedAt = startedAt ?? Date.now();
  }

  addSource(source: Omit<ReportingSource, "origin"> & { pollUrl: string }): void {
    const url = workerUsageEndpoint(source.pollUrl);
    if (!url || this.sources.has(source.id)) return;
    const previous = this.selectedSource();
    this.sources.set(source.id, { id: source.id, origin: url.origin,
      publish: source.publish, ...(source.publishAccounts ? { publishAccounts: source.publishAccounts } : {}) });
    if (this.timer && !previous) this.refresh("startup");
  }

  private selectedSource(): ReportingSource | undefined {
    if (this.sourceId !== undefined) return this.sources.get(this.sourceId);
    const eligible = [...this.sources.values()].filter(source => source.origin === "https://tzudo.app");
    if (eligible.length === 1) return eligible[0];
  }

  start(): void {
    if (this.timer || this.controller.signal.aborted || !Object.values(this.probes).some(Boolean)) return;
    this.timer = setInterval(() => this.refresh("interval"), 5 * 60_000);
    this.timer.unref();
    this.refresh("startup");
  }

  requestRefresh(sourceId: string, requestedAt: string): void {
    const source = this.selectedSource();
    if (source?.id !== sourceId || !this.timer || this.controller.signal.aborted) return;
    const time = Date.parse(requestedAt);
    if (!Number.isFinite(time) || time < this.startedAt || time <= this.lastRequestAt) return;
    this.lastRequestAt = time;
    this.queuedManual = source;
    this.runQueuedManual();
  }

  private runQueuedManual(): void {
    if (!this.queuedManual || this.pending || this.manualTimer || this.controller.signal.aborted) return;
    if (this.selectedSource() !== this.queuedManual) { this.queuedManual = undefined; return; }
    const wait = this.nextManualAt - Date.now();
    if (wait > 0) {
      this.manualTimer = setTimeout(() => { this.manualTimer = undefined; this.runQueuedManual(); }, wait);
      this.manualTimer.unref();
      return;
    }
    this.queuedManual = undefined;
    this.nextManualAt = Date.now() + manualRefreshIntervalMs;
    this.refresh("manual");
  }

  private refresh(trigger: ReportTrigger): void {
    const source = this.selectedSource();
    if (this.pending || !source || this.controller.signal.aborted) return;
    this.pending = this.report(source, trigger).catch(() => undefined).finally(() => {
      this.pending = undefined;
      this.runQueuedManual();
    });
  }

  private async readProvider(provider: Provider, probe: UsageProbe, signal: AbortSignal): Promise<{
    best?: ProviderUsage; accounts: AccountUsage[]
  }> {
    let result: readonly AccountReading[] | RuntimeQuota | undefined;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0) await retryDelay(2_000, signal);
      signal.throwIfAborted();
      try {
        result = await probe(signal);
      } catch (error) {
        if (attempt === 1) throw error;
        continue;
      }
      if (Array.isArray(result)) {
        if (result.length === 0) throw new Error("Provider account scan returned no readings");
        if (result.some(({ quota }) => hasAvailableUsage(quota.display))) break;
        continue;
      }
      const quota = result as RuntimeQuota | undefined;
      if (hasAvailableUsage(quota?.display)) break;
    }
    const readings: readonly AccountReading[] = Array.isArray(result) ? result
      : result ? [{ account: defaultAccount, quota: result as RuntimeQuota }] : [];
    const byLabel = new Map(readings.map(({ account, quota }) => [account, quota]));
    const accounts: AccountUsage[] = [];
    let best: ProviderUsage | undefined;
    for (const account of [...byLabel.keys()].sort()) {
      const quota = byLabel.get(account)!;
      const display = quota.display;
      if (!display) {
        accounts.push({ provider, account, plan_remaining_percent: null, credits: { kind: "unavailable" } });
        continue;
      }
      const usage = providerUsage(provider, display);
      accounts.push({ ...usage, account });
      if (usage.plan_remaining_percent === null && usage.plan_resets_at === null && !usage.reset_windows &&
          !usage.plan_windows && usage.credits.kind === "unavailable") continue;
      if (!best || (usage.plan_remaining_percent ?? -1) > (best.plan_remaining_percent ?? -1)) best = usage;
    }
    return { ...(best ? { best } : {}), accounts };
  }

  private async report(source: ReportingSource, trigger: ReportTrigger): Promise<void> {
    const signal = this.controller.signal;
    const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
    const checks = Object.entries(this.probes).flatMap(([provider, probe]) =>
      isProvider(provider) && probe ? [{ provider, result: this.readProvider(provider, probe, probeSignal) }] : []);
    const results = await Promise.allSettled(checks.map(check => check.result));
    const reports = results.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
    const providers = reports.flatMap(({ best }) => best ? [best] : []);
    let reported: readonly Provider[] = [];
    try {
      for (let attempt = 0; attempt < 2 && providers.length; attempt += 1) {
        if (attempt > 0) await retryDelay(5_000, signal);
        if (signal.aborted || this.selectedSource() !== source) break;
        try {
          reported = await source.publish(providers, AbortSignal.any([signal, AbortSignal.timeout(25_000)]))
            ?? providers.map(usage => usage.provider);
          break;
        } catch (error) {
          const retryable = error instanceof WorkerError && (error.code === "HTTP_NETWORK_ERROR" ||
            (error.code === "HTTP_STATUS_ERROR" && typeof error.details.status === "number" && error.details.status >= 500));
          if (!retryable) break;
        }
      }
    } finally {
      this.logger.info({ event: "worker_usage.cycle_completed", trigger, providers_reported: reported,
        providers_failed: checks.map(check => check.provider).filter(provider => !reported.includes(provider)) },
      "Worker usage report cycle completed");
    }
    if (signal.aborted || this.selectedSource() !== source || !this.accountUsageSupported || !source.publishAccounts) return;
    // A failed provider scan is not an empty account snapshot. Preserve the last known active accounts.
    if (results.some(result => result.status === "rejected")) return;
    const accounts = accountSnapshot(reports.flatMap(report => report.accounts));
    if (!accounts.length) return;
    const unsupported = await source.publishAccounts(accounts, AbortSignal.any([signal, AbortSignal.timeout(25_000)]));
    if (unsupported === "unsupported") {
      this.accountUsageSupported = false;
      this.logger.info({ event: "worker_usage.accounts_unsupported" }, "Tzu Do does not support account usage reporting");
    }
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    clearTimeout(this.manualTimer);
    this.controller.abort();
    await this.pending;
  }
}
