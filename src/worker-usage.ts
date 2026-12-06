import type { Logger } from "pino";
import { WorkerError } from "./errors.js";
import type { ReadRuntimeQuota } from "./runtime-adapter.js";
import { isProvider, type Provider } from "./runtime-routing.js";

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

/** Picks the most-used window. A tie picks the later (or unknown) reset, the earliest the shown percentage can rise. */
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
type PublishUsage = (providers: ProviderUsage[], signal: AbortSignal) => Promise<readonly Provider[] | void>;
type ReportingSource = { id: string; origin: string; publish: PublishUsage };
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

  constructor(
    private readonly probes: Partial<Record<Provider, ReadRuntimeQuota>>,
    private readonly sourceId?: string,
    private readonly options: { logger?: Pick<Logger, "info">; startedAt?: number } = {}
  ) {
    this.startedAt = options.startedAt ?? Date.now();
  }

  addSource(source: { id: string; pollUrl: string; publish: PublishUsage }): void {
    const url = workerUsageEndpoint(source.pollUrl);
    if (!url || this.sources.has(source.id)) return;
    const previous = this.selectedSource();
    this.sources.set(source.id, { id: source.id, origin: url.origin, publish: source.publish });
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
    if (this.selectedSource() !== this.queuedManual) {
      this.queuedManual = undefined;
      return;
    }
    const wait = this.nextManualAt - Date.now();
    if (wait > 0) {
      this.manualTimer = setTimeout(() => {
        this.manualTimer = undefined;
        this.runQueuedManual();
      }, wait);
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

  private async checkProvider(provider: Provider, probe: ReadRuntimeQuota, signal: AbortSignal): Promise<ProviderUsage | undefined> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0) await retryDelay(2_000, signal);
      signal.throwIfAborted();
      const quota = await Promise.resolve().then(() => probe(signal)).catch(() => undefined);
      if (!quota?.display) continue;
      const { plan_remaining_percent, plan_resets_at, reset_windows, plan_windows, credits } = quota.display;
      if (plan_remaining_percent === null && plan_resets_at === null && !reset_windows &&
          !plan_windows && credits.kind === "unavailable") continue;
      return { provider, plan_remaining_percent, plan_resets_at, credits,
        ...(reset_windows ? { reset_windows } : {}),
        ...(plan_windows ? { plan_windows } : {}) };
    }
  }

  private async report(source: ReportingSource, trigger: ReportTrigger): Promise<void> {
    const signal = this.controller.signal;
    const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
    const checks = Object.entries(this.probes).flatMap(([provider, probe]) =>
      isProvider(provider) && probe ? [{ provider, result: this.checkProvider(provider, probe, probeSignal) }] : []);
    const results = await Promise.allSettled(checks.map(check => check.result));
    const providers = results.flatMap(check => check.status === "fulfilled" && check.value ? [check.value] : []);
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
      this.options.logger?.info({
        event: "worker_usage.cycle_completed", trigger, providers_reported: reported,
        providers_failed: checks.map(check => check.provider).filter(provider => !reported.includes(provider))
      }, "Worker usage report cycle completed");
    }
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    clearTimeout(this.manualTimer);
    this.controller.abort();
    await this.pending;
  }
}
