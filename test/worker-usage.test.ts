import { describe, expect, it, vi } from "vitest";
import { ApiClient } from "../src/api-client.js";
import { nullLogger } from "../src/logger.js";
import { Metrics } from "../src/metrics.js";
import type { AccountReading } from "../src/runtime-accounts.js";
import { WorkerUsageReporter, type AccountUsage, type ProviderUsage, type UsageDisplay } from "../src/worker-usage.js";
import { deferred, makeConfig } from "./helpers.js";

const codexUsage = {
  provider: "codex", plan_remaining_percent: 0, plan_resets_at: "2026-11-26T18:25:03.000Z",
  credits: { kind: "amount", amount: "1203.1250001234", unit: "credits" }
} satisfies ProviderUsage;
const claudeUsage = {
  provider: "claude", plan_remaining_percent: 71.5, plan_resets_at: null, credits: { kind: "unavailable" }
} satisfies ProviderUsage;
const geminiUsage = {
  provider: "gemini", plan_remaining_percent: 43, plan_resets_at: "2026-11-26T19:25:03.000Z",
  credits: { kind: "amount", amount: "51.25", unit: "credits" }
} satisfies ProviderUsage;
const codexWithWindows = { ...codexUsage, reset_windows: {
  five_hour: "2026-11-26T18:25:03.000Z", weekly: "2026-11-28T18:25:03.000Z"
} } satisfies ProviderUsage;
const geminiWithWindows = { ...geminiUsage, reset_windows: {
  weekly: "2026-11-26T19:25:03.000Z"
} } satisfies ProviderUsage;
const codexWithPlanWindows = { ...codexWithWindows, plan_windows: { five_hour: 0, weekly: 35 } } satisfies ProviderUsage;
const geminiWithPlanWindows = { ...geminiWithWindows, plan_windows: { weekly: 43 } } satisfies ProviderUsage;

function clientAt(pollUrl: string, fetch: typeof globalThis.fetch) {
  return new ApiClient({
    config: makeConfig({ poll_url: pollUrl, poll_origin: new URL(pollUrl).origin }),
    logger: nullLogger(), metrics: new Metrics(), fetch
  });
}

function reading(display: UsageDisplay, account = "default"): AccountReading {
  return { account, quota: { plan: "unknown", display } };
}

const skipAccountPublish = async () => {};

describe("worker usage reports", () => {
  it("posts only sanitized figures through the preview source key and tolerates an older API", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 404 }));
    const client = clientAt("https://pr-43.tzd.mc-lopez.com/api/v1/ai/poll", fetch);
    await expect(client.reportWorkerUsage([codexUsage, claudeUsage], new AbortController().signal)).resolves.toEqual([]);
    expect(fetch.mock.calls).toHaveLength(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://pr-43.tzd.mc-lopez.com/api/v1/ai/worker-usage");
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-secret-key");
    expect(JSON.parse(String(init?.body))).toEqual({ providers: [codexUsage, claudeUsage] });
  });

  it("rejects generic queue endpoints and does not retry service failures", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => new Response(null, { status: 503 }));
    const signal = new AbortController().signal;
    for (const url of [
      "https://example.com/api/v1/ai/poll", "https://tzudo.app/api/v1/other/poll",
      "https://pr-43.tzd.mc-lopez.com.example.com/api/v1/ai/poll", "https://tzudo.app:8443/api/v1/ai/poll"
    ]) await clientAt(url, fetch).reportWorkerUsage([codexUsage], signal);
    await expect(clientAt("https://tzudo.app/api/v1/ai/poll", fetch).reportWorkerUsage([codexUsage], signal))
      .rejects.toMatchObject({ code: "HTTP_STATUS_ERROR", details: { status: 503 } });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(["https://tzudo.app/api/v1/ai/worker-usage"]);
  });

  const resetIssue = (index: number, keys = ["plan_resets_at"]) => ({
    code: "unrecognized_keys", keys, path: ["providers", index]
  });
  const inputError = (issues: unknown[]) => ({
    defined: false, code: "BAD_REQUEST", status: 400, message: "Input validation failed", data: { issues }
  });

  it("retries only the report fields supported by the older Tzu Do schema and checks again on the next report", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(inputError([resetIssue(0), resetIssue(1)]), { status: 400 }))
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    const client = clientAt("https://tzudo.app/api/v1/ai/poll", fetch);
    const signal = new AbortController().signal;
    await client.reportWorkerUsage([codexUsage, claudeUsage], signal);
    await client.reportWorkerUsage([codexUsage, claudeUsage], signal);
    expect(fetch.mock.calls.map(([url, init]) => [
      url, init?.method, init?.redirect, new Headers(init?.headers).get("authorization"), JSON.parse(String(init?.body))
    ])).toEqual([
      ["https://tzudo.app/api/v1/ai/worker-usage", "POST", "error", "Bearer test-secret-key", { providers: [codexUsage, claudeUsage] }],
      ["https://tzudo.app/api/v1/ai/worker-usage", "POST", "error", "Bearer test-secret-key", { providers: [
        { provider: "codex", plan_remaining_percent: 0, credits: { kind: "amount", amount: "1203.1250001234", unit: "credits" } },
        { provider: "claude", plan_remaining_percent: 71.5, credits: { kind: "unavailable" } }
      ] }],
      ["https://tzudo.app/api/v1/ai/worker-usage", "POST", "error", "Bearer test-secret-key", { providers: [codexUsage, claudeUsage] }]
    ]);
  });

  it.each([
    { status: 401, payload: { code: "UNAUTHORIZED" } },
    { status: 403, payload: { code: "FORBIDDEN" } },
    { status: 400, payload: { code: "BAD_REQUEST", message: "Bad request" } },
    { status: 400, payload: inputError([{ code: "invalid_format", path: ["providers", 0, "plan_resets_at"] }]) },
    { status: 400, payload: inputError([resetIssue(0), { code: "invalid_type", path: ["providers", 0, "credits"] }]) },
    { status: 400, payload: inputError([{ ...resetIssue(0), keys: ["plan_resets_at", "unknown"] }]) },
    { status: 400, payload: inputError([resetIssue(1)]) }
  ])("preserves unrelated usage errors at status $status", async ({ status, payload }) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(payload, { status }));
    const client = clientAt("https://tzudo.app/api/v1/ai/poll", fetch);
    await expect(client.reportWorkerUsage([codexUsage], new AbortController().signal))
      .rejects.toMatchObject({ code: "HTTP_STATUS_ERROR", details: { status } });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("makes at most one fallback request and surfaces its error", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(inputError([resetIssue(0)]), { status: 400 }))
      .mockResolvedValueOnce(Response.json({ code: "FORBIDDEN" }, { status: 403 }));
    const client = clientAt("https://tzudo.app/api/v1/ai/poll", fetch);
    await expect(client.reportWorkerUsage([codexUsage], new AbortController().signal))
      .rejects.toMatchObject({ code: "HTTP_STATUS_ERROR", details: { status: 403 } });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("keeps legacy meters fresh on servers that reject the Gemini provider", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 400 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const client = clientAt("https://tzudo.app/api/v1/ai/poll", fetch);
    await expect(client.reportWorkerUsage([codexUsage, claudeUsage, geminiUsage], new AbortController().signal))
      .resolves.toEqual(["codex", "claude"]);
    expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
      { providers: [codexUsage, claudeUsage, geminiUsage] },
      { providers: [codexUsage, claudeUsage] }
    ]);
  });

  it("keeps Gemini credits when the API supports Gemini but rejects reset fields", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(inputError([resetIssue(0), resetIssue(1), resetIssue(2)]), { status: 400 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const client = clientAt("https://tzudo.app/api/v1/ai/poll", fetch);
    await client.reportWorkerUsage([codexUsage, claudeUsage, geminiUsage], new AbortController().signal);
    expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
      { providers: [codexUsage, claudeUsage, geminiUsage] },
      { providers: [codexUsage, claudeUsage, geminiUsage].map(({ plan_resets_at, ...usage }) => usage) }
    ]);
  });

  it("drops only named resets on an older strict API and keeps Gemini and the limiting resets", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(inputError([
        resetIssue(2, ["reset_windows"]), resetIssue(0, ["reset_windows"])
      ]), { status: 400 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const client = clientAt("https://tzudo.app/api/v1/ai/poll", fetch);
    await client.reportWorkerUsage([codexWithWindows, claudeUsage, geminiWithWindows], AbortSignal.timeout(1000));
    expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
      { providers: [codexWithWindows, claudeUsage, geminiWithWindows] },
      { providers: [codexUsage, claudeUsage, geminiUsage] }
    ]);
  });

  it("drops only plan windows when the API supports both reset fields and Gemini", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(inputError([
        resetIssue(0, ["plan_windows"]), resetIssue(2, ["plan_windows"])
      ]), { status: 400 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const client = clientAt("https://tzudo.app/api/v1/ai/poll", fetch);
    await client.reportWorkerUsage([codexWithPlanWindows, claudeUsage, geminiWithPlanWindows], AbortSignal.timeout(1000));
    expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
      { providers: [codexWithPlanWindows, claudeUsage, geminiWithPlanWindows] },
      { providers: [codexWithWindows, claudeUsage, geminiWithWindows] }
    ]);
  });

  it("drops all three optional fields when the API rejects them and supports Gemini", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(inputError([
        resetIssue(0, ["reset_windows", "plan_resets_at", "plan_windows"]), resetIssue(1),
        resetIssue(2, ["plan_windows", "plan_resets_at", "reset_windows"])
      ]), { status: 400 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const client = clientAt("https://tzudo.app/api/v1/ai/poll", fetch);
    await client.reportWorkerUsage([codexWithPlanWindows, claudeUsage, geminiWithPlanWindows], AbortSignal.timeout(1000));
    expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
      { providers: [codexWithPlanWindows, claudeUsage, geminiWithPlanWindows] },
      { providers: [codexUsage, claudeUsage, geminiUsage].map(({ plan_resets_at, ...usage }) => usage) }
    ]);
  });

  it.each([
    [resetIssue(0, ["reset_windows"]), resetIssue(1, ["reset_windows"])],
    [resetIssue(0, ["reset_windows", "reset_windows"])],
    [resetIssue(0, ["reset_windows"]), { code: "invalid_format", path: ["providers", 0, "reset_windows", "five_hour"] }],
    [resetIssue(0, ["plan_windows"]), { code: "invalid_type", path: ["providers", 0, "credits"] }]
  ].map(issues => ({ issues })))("rejects validation errors that do not establish the legacy schema", async ({ issues }) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(inputError(issues), { status: 400 }));
    const client = clientAt("https://tzudo.app/api/v1/ai/poll", fetch);
    await expect(client.reportWorkerUsage([codexWithPlanWindows, claudeUsage], AbortSignal.timeout(1000)))
      .rejects.toMatchObject({ code: "HTTP_STATUS_ERROR", details: { status: 400 } });
    expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
      { providers: [codexWithPlanWindows, claudeUsage] }
    ]);
  });

  it("keeps Codex and Claude readings on servers that reject both Gemini and reset fields", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(inputError([
        resetIssue(0), resetIssue(1),
        { code: "invalid_value", path: ["providers", 2, "provider"], values: ["codex", "claude"] },
        resetIssue(2), { code: "too_big", path: ["providers"], maximum: 2 }
      ]), { status: 400 }))
      .mockResolvedValueOnce(Response.json(inputError([resetIssue(0), resetIssue(1)]), { status: 400 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const client = clientAt("https://tzudo.app/api/v1/ai/poll", fetch);
    await client.reportWorkerUsage([codexUsage, claudeUsage, geminiUsage], new AbortController().signal);
    expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
      { providers: [codexUsage, claudeUsage, geminiUsage] },
      { providers: [codexUsage, claudeUsage] },
      { providers: [codexUsage, claudeUsage].map(({ plan_resets_at, ...usage }) => usage) }
    ]);
  });

  it("publishes the highest remaining plan per provider and the complete account snapshot", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => new Response(null, { status: 204 }));
    const pollUrl = "https://tzudo.app/api/v1/ai/poll";
    const client = clientAt(pollUrl, fetch);
    const personal = { ...codexWithWindows, plan_remaining_percent: 63 };
    const work = { ...personal, credits: { kind: "unlimited" } } satisfies ProviderUsage;
    const { provider: claudeProvider, ...claudeDisplay } = claudeUsage;
    const unknownClaude = { ...claudeDisplay, plan_remaining_percent: null };
    const reporter = new WorkerUsageReporter({
      codex: async () => [reading(work, "work"), reading(codexWithWindows), reading(personal, "alpha")],
      claude: async () => [reading(unknownClaude, "alpha"), reading(claudeUsage),
        { account: "empty", quota: { plan: "unavailable" } }]
    }, nullLogger());
    reporter.addSource({ id: "production", pollUrl, publish: client.reportWorkerUsage.bind(client),
      publishAccounts: client.reportWorkerAccountUsage.bind(client) });
    try {
      reporter.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(fetch.mock.calls.map(([url, init]) => [url, init?.method, init?.redirect,
        new Headers(init?.headers).get("authorization"), JSON.parse(String(init?.body))])).toEqual([
        ["https://tzudo.app/api/v1/ai/worker-usage", "POST", "error", "Bearer test-secret-key",
          { providers: [personal, claudeUsage] }],
        ["https://tzudo.app/api/v1/ai/worker-account-usage", "POST", "error", "Bearer test-secret-key", { accounts: [
          { ...personal, account: "alpha" }, { ...codexWithWindows, account: "default" }, { ...work, account: "work" },
          { ...unknownClaude, provider: claudeProvider, account: "alpha" }, { ...claudeUsage, account: "default" },
          { provider: "claude", account: "empty", plan_remaining_percent: null, credits: { kind: "unavailable" } }
        ] }]
      ]);
    } finally {
      await reporter.close();
      vi.useRealTimers();
    }
  });

  it("continues reporting after API errors and disables account reports only after a 404", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const pollUrl = "https://tzudo.app/api/v1/ai/poll";
    const client = clientAt(pollUrl, fetch);
    const logger = nullLogger();
    const info = vi.spyOn(logger, "info");
    const reporter = new WorkerUsageReporter({ codex: async () => [reading(codexUsage)] }, logger);
    reporter.addSource({ id: "production", pollUrl, publish: client.reportWorkerUsage.bind(client),
      publishAccounts: client.reportWorkerAccountUsage.bind(client) });
    try {
      reporter.start();
      await vi.advanceTimersByTimeAsync(600_000);
      expect(fetch.mock.calls.map(([url, init]) => [new URL(String(url)).pathname, JSON.parse(String(init?.body))])).toEqual([
        ["/api/v1/ai/worker-usage", { providers: [codexUsage] }],
        ["/api/v1/ai/worker-usage", { providers: [codexUsage] }],
        ["/api/v1/ai/worker-account-usage", { accounts: [{ ...codexUsage, account: "default" }] }],
        ["/api/v1/ai/worker-usage", { providers: [codexUsage] }],
        ["/api/v1/ai/worker-usage", { providers: [codexUsage] }]
      ]);
      expect(info.mock.calls.filter(([fields]) => (fields as { event?: string }).event === "worker_usage.accounts_unsupported")).toEqual([
        [{ event: "worker_usage.accounts_unsupported" }, "Tzu Do does not support account usage reporting"]
      ]);
      expect(info.mock.calls.filter(([fields]) => (fields as { event?: string }).event === "worker_usage.cycle_completed").map(([fields]) => fields)).toEqual([
        { event: "worker_usage.cycle_completed", trigger: "startup", providers_reported: [], providers_failed: ["codex"] },
        { event: "worker_usage.cycle_completed", trigger: "interval", providers_reported: [], providers_failed: ["codex"] },
        { event: "worker_usage.cycle_completed", trigger: "interval", providers_reported: ["codex"], providers_failed: [] }
      ]);
    } finally {
      await reporter.close();
      vi.useRealTimers();
    }
  });

  it("rebuilds the bounded snapshot when the account registry changes", async () => {
    vi.useFakeTimers();
    let codex = [reading(codexUsage), ...Array.from({ length: 65 }, (_, index) =>
      reading(codexUsage, `work-${String(index).padStart(2, "0")}`))];
    const snapshots: AccountUsage[][] = [];
    const reporter = new WorkerUsageReporter({ codex: async () => codex,
      claude: async () => [reading(claudeUsage)] }, nullLogger());
    reporter.addSource({ id: "production", pollUrl: "https://tzudo.app/api/v1/ai/poll", async publish() {},
      async publishAccounts(accounts) { snapshots.push(accounts); } });
    try {
      reporter.start();
      await vi.advanceTimersByTimeAsync(0);
      codex = [reading(codexUsage), reading(codexUsage, "work-64")];
      await vi.advanceTimersByTimeAsync(300_000);
      expect(snapshots[0]).toHaveLength(64);
      expect(snapshots[0]?.slice(0, 2)).toEqual([{ ...codexUsage, account: "default" }, { ...claudeUsage, account: "default" }]);
      expect(snapshots[1]).toEqual([{ ...codexUsage, account: "default" }, { ...codexUsage, account: "work-64" },
        { ...claudeUsage, account: "default" }]);
    } finally {
      await reporter.close();
      vi.useRealTimers();
    }
  });

  it("does not publish an empty account snapshot after a provider scan fails", async () => {
    vi.useFakeTimers();
    const publishAccounts = vi.fn(async () => {});
    const reporter = new WorkerUsageReporter({ codex: async () => { throw new Error("fixture scan failure"); } }, nullLogger());
    reporter.addSource({ id: "production", pollUrl: "https://tzudo.app/api/v1/ai/poll",
      async publish() {}, publishAccounts });
    try {
      reporter.start();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(publishAccounts).not.toHaveBeenCalled();
    } finally {
      await reporter.close();
      vi.useRealTimers();
    }
  });

  it("retries unavailable account readings and reports the healthy retry", async () => {
    vi.useFakeTimers();
    const unavailable: AccountReading = { account: "work", quota: { plan: "unavailable" } };
    let reads = 0;
    const providers: ProviderUsage[][] = [];
    const snapshots: AccountUsage[][] = [];
    const reporter = new WorkerUsageReporter({ codex: async () => {
      reads += 1;
      return reads === 1 ? [unavailable] : [reading(codexUsage, "work")];
    } }, nullLogger());
    reporter.addSource({ id: "production", pollUrl: "https://tzudo.app/api/v1/ai/poll",
      async publish(value) { providers.push([...value]); },
      async publishAccounts(value) { snapshots.push([...value]); } });
    try {
      reporter.start();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(reads).toBe(2);
      expect(providers).toEqual([[codexUsage]]);
      expect(snapshots).toEqual([[{ ...codexUsage, account: "work" }]]);
    } finally {
      await reporter.close();
      vi.useRealTimers();
    }
  });

  it("refreshes the sole production source while idle and aborts on close", async () => {
    vi.useFakeTimers();
    const first = deferred<void>();
    const last = deferred<void>();
    const history: { source: string; providers: ProviderUsage[] }[] = [];
    let codexReads = 0;
    let claudeReads = 0;
    let aborted = false;
    const reporter = new WorkerUsageReporter({
      codex: async (signal) => {
        if (++codexReads === 1) await first.promise;
        else {
          signal.addEventListener("abort", () => { aborted = true; last.resolve(); }, { once: true });
          await last.promise;
        }
        return [reading(codexWithPlanWindows)];
      },
      claude: async () => {
        claudeReads += 1;
        return [reading(claudeUsage)];
      },
      gemini: async () => [reading(geminiWithPlanWindows)]
    }, nullLogger());
    reporter.addSource({ id: "production", pollUrl: "https://tzudo.app/api/v1/ai/poll",
      async publish(providers) { history.push({ source: "production", providers }); }, publishAccounts: skipAccountPublish });
    reporter.addSource({ id: "preview", pollUrl: "https://pr-43.tzd.mc-lopez.com/api/v1/ai/poll",
      async publish(providers) { history.push({ source: "preview", providers }); }, publishAccounts: skipAccountPublish });
    try {
      reporter.start();
      await vi.advanceTimersByTimeAsync(300_001);
      first.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(history).toEqual([{ source: "production", providers: [codexWithPlanWindows, claudeUsage, geminiWithPlanWindows] }]);
      expect([codexReads, claudeReads]).toEqual([1, 1]);
      await vi.advanceTimersByTimeAsync(300_000);
      expect([codexReads, claudeReads]).toEqual([2, 2]);
      await reporter.close();
      await vi.advanceTimersByTimeAsync(300_000);
      expect(aborted).toBe(true);
      expect(history).toHaveLength(1);
    } finally {
      first.resolve();
      last.resolve();
      await reporter.close();
      vi.useRealTimers();
    }
  });

  it("stops default reporting if a second production account is added during a check", async () => {
    vi.useFakeTimers();
    const first = deferred<void>();
    const reports: string[] = [];
    let checks = 0;
    const reporter = new WorkerUsageReporter({ codex: async () => {
      checks += 1;
      if (checks === 2) await first.promise;
      return [reading(codexUsage)];
    } }, nullLogger());
    const add = (id: string) => reporter.addSource({ id, pollUrl: "https://tzudo.app/api/v1/ai/poll",
      async publish() { reports.push(id); }, publishAccounts: skipAccountPublish });
    try {
      add("one");
      reporter.start();
      await vi.advanceTimersByTimeAsync(300_001);
      expect(checks).toBe(2);
      add("two");
      first.resolve();
      await vi.advanceTimersByTimeAsync(600_000);
      expect(reports).toEqual(["one"]);
      expect(checks).toBe(2);
    } finally {
      first.resolve();
      await reporter.close();
      vi.useRealTimers();
    }
  });

  it.each([["preview", ["preview"]], ["missing", []]] as const)("publishes only to the explicitly selected source (%s)", async (chosen, expected) => {
    vi.useFakeTimers();
    const reports: string[] = [];
    const reporter = new WorkerUsageReporter({ codex: async () => [reading(codexUsage)] }, nullLogger(), chosen);
    try {
      for (const [id, host] of [["production", "tzudo.app"], ["preview", "pr-43.tzd.mc-lopez.com"]] as const) {
        reporter.addSource({ id, pollUrl: `https://${host}/api/v1/ai/poll`, async publish() { reports.push(id); },
          publishAccounts: skipAccountPublish });
      }
      reporter.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(reports).toEqual(expected);
    } finally {
      await reporter.close();
      vi.useRealTimers();
    }
  });

  it("queues one manual report for the selected source and spaces manual starts by 30 seconds", async () => {
    vi.useFakeTimers();
    const start = Date.parse("2030-01-01T00:00:00.000Z");
    vi.setSystemTime(start);
    const startup = deferred<void>();
    const firstManual = deferred<void>();
    const reports: { milliseconds: number; providers: ProviderUsage[] }[] = [];
    const info = vi.fn();
    let reads = 0;
    const display = { ...codexWithWindows, plan_windows: { five_hour: 0, weekly: 75 } };
    const reporter = new WorkerUsageReporter({
      codex: async () => {
        reads += 1;
        if (reads === 1) await startup.promise;
        if (reads === 2) await firstManual.promise;
        return { plan: "exhausted", display };
      },
      claude: async () => ({ plan: "available", display: claudeUsage })
    }, undefined, { logger: { info } });
    reporter.addSource({ id: "production", pollUrl: "https://tzudo.app/api/v1/ai/poll",
      async publish(providers) {
        reports.push({ milliseconds: Date.now() - start, providers });
        return providers.map(usage => usage.provider);
      } });
    reporter.addSource({ id: "preview", pollUrl: "https://pr-43.tzd.mc-lopez.com/api/v1/ai/poll",
      async publish() { throw new Error("Unexpected source"); } });
    try {
      reporter.start();
      reporter.requestRefresh("production", "2029-12-31T23:59:59.999Z");
      reporter.requestRefresh("preview", "2030-01-01T00:00:10.000Z");
      await vi.advanceTimersByTimeAsync(10);
      reporter.requestRefresh("production", "2030-01-01T00:00:00.010Z");
      expect(reads).toBe(1);
      startup.resolve();
      await vi.advanceTimersByTimeAsync(1);
      expect(reads).toBe(2);
      reporter.requestRefresh("production", "2030-01-01T00:00:00.011Z");
      await vi.advanceTimersByTimeAsync(1);
      reporter.requestRefresh("production", "2030-01-01T00:00:00.012Z");
      firstManual.resolve();
      await vi.advanceTimersByTimeAsync(29_997);
      expect(reports).toEqual([
        { milliseconds: 10, providers: [display, claudeUsage] },
        { milliseconds: 12, providers: [display, claudeUsage] }
      ]);
      await vi.advanceTimersByTimeAsync(1);
      reporter.requestRefresh("production", "2030-01-01T00:00:00.012Z");
      reporter.requestRefresh("production", "2030-01-01T00:00:00.011Z");
      await vi.advanceTimersByTimeAsync(30_000);
      expect(reports.map(report => report.milliseconds)).toEqual([10, 12, 30_010]);
      expect(info.mock.calls.map(([fields]) => fields)).toEqual(["startup", "manual", "manual"].map(trigger => ({
        event: "worker_usage.cycle_completed", trigger, providers_reported: ["codex", "claude"], providers_failed: []
      })));
    } finally {
      startup.resolve();
      firstManual.resolve();
      await reporter.close();
      vi.useRealTimers();
    }
  });

  it.each(["network", "503", "503 twice", "401"])("handles a %s publish failure with one cycle log", async failure => {
    vi.useFakeTimers();
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => new Response(null, { status: 204 }));
    if (failure === "network") fetch.mockRejectedValueOnce(new TypeError("Synthetic network error"));
    else fetch.mockResolvedValueOnce(new Response(null, { status: failure === "401" ? 401 : 503 }));
    if (failure === "503 twice") fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
    const url = "https://tzudo.app/api/v1/ai/poll";
    const client = clientAt(url, fetch);
    const info = vi.fn();
    const reporter = new WorkerUsageReporter({
      codex: async () => ({ plan: "exhausted", display: codexUsage })
    }, undefined, { logger: { info } });
    reporter.addSource({ id: "production", pollUrl: url, publish: (providers, signal) => client.reportWorkerUsage(providers, signal) });
    try {
      reporter.start();
      await vi.advanceTimersByTimeAsync(4_999);
      expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([{ providers: [codexUsage] }]);
      await vi.advanceTimersByTimeAsync(1);
      const uploads = Array.from({ length: failure === "401" ? 1 : 2 }, () => ({ providers: [codexUsage] }));
      expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual(uploads);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual(uploads);
      const succeeded = failure === "network" || failure === "503";
      expect(info.mock.calls.map(([fields]) => fields)).toEqual([{
        event: "worker_usage.cycle_completed", trigger: "startup",
        providers_reported: succeeded ? ["codex"] : [], providers_failed: succeeded ? [] : ["codex"]
      }]);
    } finally {
      await reporter.close();
      vi.useRealTimers();
    }
  });

  it("logs the accepted providers after an empty probe and a legacy fallback", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 400 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const url = "https://tzudo.app/api/v1/ai/poll";
    const client = clientAt(url, fetch);
    const info = vi.fn();
    const probeTimes: number[] = [];
    const start = Date.now();
    const planOnlyCodex = {
      provider: "codex", plan_remaining_percent: null, plan_resets_at: null,
      plan_windows: { five_hour: 0 }, credits: { kind: "unavailable" }
    } satisfies ProviderUsage;
    const reporter = new WorkerUsageReporter({
      codex: async () => ({ plan: "exhausted", display: planOnlyCodex }),
      claude: async () => {
        probeTimes.push(Date.now() - start);
        return { plan: "unknown", display: { plan_remaining_percent: null, plan_resets_at: null, credits: { kind: "unavailable" } } };
      },
      gemini: async () => ({ plan: "unknown", display: geminiUsage })
    }, undefined, { logger: { info } });
    reporter.addSource({ id: "production", pollUrl: url, publish: (providers, signal) => client.reportWorkerUsage(providers, signal) });
    try {
      reporter.start();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(probeTimes).toEqual([0, 2_000]);
      expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
        { providers: [planOnlyCodex, geminiUsage] }, { providers: [planOnlyCodex] }
      ]);
      expect(info.mock.calls.map(([fields]) => fields)).toEqual([{
        event: "worker_usage.cycle_completed", trigger: "startup",
        providers_reported: ["codex"], providers_failed: ["claude", "gemini"]
      }]);
    } finally {
      await reporter.close();
      vi.useRealTimers();
    }
  });
});
