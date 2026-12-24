import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TicketApi } from "../src/api-client.js";
import { WorkerError } from "../src/errors.js";
import { nullLogger } from "../src/logger.js";
import { Metrics } from "../src/metrics.js";
import { StatusUpdateReporter } from "../src/status-updates.js";
import { deferred, makeStatusTicket } from "./helpers.js";

describe("StatusUpdateReporter", () => {
  beforeEach(() => vi.useFakeTimers({ now: new Date("2026-11-30T14:00:00.000Z") }));
  afterEach(() => vi.useRealTimers());

  function setup(signal?: AbortSignal, logger = nullLogger()) {
    const reportStatusUpdate = vi.fn<TicketApi["reportStatusUpdate"]>().mockResolvedValue(undefined);
    const metrics = new Metrics();
    const reporter = new StatusUpdateReporter({
      api: { reportStatusUpdate }, ticket: makeStatusTicket(), logger, metrics, inputRevision: 1,
      ...(signal ? { signal } : {})
    });
    return { reporter, reportStatusUpdate, metrics };
  }

  it("posts immediately and sends only the newest queued update with the revision current at send", async () => {
    const { reporter, reportStatusUpdate, metrics } = setup();
    expect(await reporter.post("   ", "tool")).toEqual({ status: "rejected", reason: "empty" });
    expect(await reporter.post("  Download started  ", "tool")).toEqual({ status: "posted" });
    expect(reportStatusUpdate.mock.calls[0]?.[1]).toEqual({
      id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
      occurred_at: "2026-11-30T14:00:00.000Z", text: "Download started", source: "tool"
    });
    expect(await reporter.post("Half done", "reply")).toEqual({
      status: "queued", send_after_seconds: 30, replaced_previous: false
    });
    await vi.advanceTimersByTimeAsync(10_000);
    const prefix = "x".repeat(19_998);
    expect(await reporter.post("  " + prefix + "😀more  ", "reply")).toEqual({
      status: "queued", send_after_seconds: 20, replaced_previous: true
    });
    reporter.setInputRevision(3);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(reportStatusUpdate.mock.calls.map(([, update]) => update.text)).toEqual(["Download started"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(reportStatusUpdate.mock.calls.map(([ticket, update]) => [ticket.input_revision, update.occurred_at, update.text, update.source])).toEqual([
      [1, "2026-11-30T14:00:00.000Z", "Download started", "tool"],
      [3, "2026-11-30T14:00:10.000Z", prefix + "…", "reply"]
    ]);
    expect(metrics.snapshot().counters).toMatchObject({ status_update_sent: 2, status_update_failed: 0, status_update_dropped: 1 });
    await reporter.close();
  });

  it("sends a long update whole instead of cutting it off", async () => {
    const { reporter, reportStatusUpdate } = setup();
    const text = "- A list item in a long progress report.\n".repeat(200).trim();

    expect(await reporter.post(text, "commentary")).toEqual({ status: "posted" });
    expect(reportStatusUpdate.mock.calls[0]?.[1]).toMatchObject({ text });
    await reporter.close();
  });

  it.each(["tool", "reply", "commentary"] as const)("redacts %s updates before truncation", async (source) => {
    const { reporter, reportStatusUpdate } = setup();
    const prefix = "x".repeat(19_980);
    const text = `${prefix} tzu_live_synthetic_credential_for_this_test`;

    expect(await reporter.post(text, source)).toEqual({ status: "posted" });
    expect(reportStatusUpdate.mock.calls[0]?.[1]).toMatchObject({ text: `${prefix} [redacted]`, source });
    await reporter.close();
  });

  it("queues answers to people in order ahead of progress and never replaces them", async () => {
    const { reporter, reportStatusUpdate } = setup();
    expect(await reporter.post("Download started", "tool")).toEqual({ status: "posted" });
    expect(await reporter.post("Progress 50%", "tool")).toMatchObject({ status: "queued", send_after_seconds: 30 });
    expect(await reporter.post("Yes, the mirror works", "tool", "41")).toEqual({
      status: "queued", send_after_seconds: 30, replaced_previous: false
    });
    expect(await reporter.post("No PDF needed", "tool", "42")).toEqual({
      status: "queued", send_after_seconds: 60, replaced_previous: false
    });
    expect(await reporter.post("Progress 70%", "tool")).toMatchObject({ status: "queued", send_after_seconds: 90, replaced_previous: true });
    await vi.advanceTimersByTimeAsync(90_000);
    expect(reportStatusUpdate.mock.calls.map(([, update]) => [update.text, update.reply_to_comment_id])).toEqual([
      ["Download started", undefined],
      ["Yes, the mirror works", "41"],
      ["No PDF needed", "42"],
      ["Progress 70%", undefined]
    ]);
    for (let index = 0; index < 5; index += 1) await reporter.post("Answer " + index, "tool", "50");
    expect(await reporter.post("One answer too many", "tool", "51")).toEqual({ status: "rejected", reason: "queue_full" });
    await reporter.close();
  });

  it.each(["tool", "commentary"] as const)("does not let a stale timer send during an immediate %s request", async (source) => {
    let now = 0;
    const timers = new Map<number, () => void>();
    let nextTimer = 0;
    const clock = {
      now: () => now,
      setTimeout: ((callback: () => void) => { nextTimer += 1; timers.set(nextTimer, callback); return nextTimer; }) as unknown as typeof setTimeout,
      clearTimeout: ((id: number) => { timers.delete(id); }) as unknown as typeof clearTimeout
    };
    const inFlight = deferred<void>();
    const reportStatusUpdate = vi.fn<TicketApi["reportStatusUpdate"]>().mockResolvedValue(undefined);
    const reporter = new StatusUpdateReporter({
      api: { reportStatusUpdate }, ticket: makeStatusTicket(), logger: nullLogger(), metrics: new Metrics(), inputRevision: 1, clock
    });
    expect(await reporter.post("First", "tool")).toEqual({ status: "posted" });
    now = 10_000;
    expect(await reporter.post("Waiting", "tool")).toMatchObject({ status: "queued" });
    now = 30_000;
    reportStatusUpdate.mockImplementationOnce(() => inFlight.promise);
    const immediate = reporter.post("Window open", source);
    expect(await reporter.post("Answer", "tool", "7")).toMatchObject({ status: "queued" });
    for (const callback of [...timers.values()]) callback();
    expect(reportStatusUpdate.mock.calls.map(([, update]) => update.text)).toEqual(["First", "Window open"]);
    inFlight.resolve();
    await immediate;
    await reporter.close();
  });

  it("caps the run at twenty tool or reply posts and keeps posting commentary", async () => {
    const { reporter, reportStatusUpdate } = setup();
    for (let index = 1; index <= 21; index += 1) {
      expect(await reporter.post("Working " + index, "commentary")).toEqual({ status: "posted" });
    }
    for (let index = 1; index <= 20; index += 1) {
      expect(await reporter.post("Milestone " + index, "tool")).toEqual({ status: "posted" });
      await vi.advanceTimersByTimeAsync(30_000);
    }
    expect(await reporter.post("One more", "reply")).toEqual({ status: "rejected", reason: "limit" });
    expect(await reporter.post("Wrapping up", "commentary")).toEqual({ status: "posted" });
    expect(reportStatusUpdate.mock.calls.map(([, update]) => update.text)).toEqual([
      ...Array.from({ length: 21 }, (_, index) => "Working " + (index + 1)),
      ...Array.from({ length: 20 }, (_, index) => "Milestone " + (index + 1)),
      "Wrapping up"
    ]);
    await reporter.close();
  });

  it("posts commentary immediately and preserves FIFO order across in-flight requests", async () => {
    const { reporter, reportStatusUpdate } = setup();
    const first = deferred<void>();
    const second = deferred<void>();
    reportStatusUpdate.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);
    const sending = reporter.post("Starting", "commentary");
    expect(await reporter.post("Checking", "commentary")).toEqual({
      status: "queued", send_after_seconds: 0, replaced_previous: false
    });
    expect(await reporter.post("  Comparing results with Bearer synthetic-fixture  ", "commentary")).toMatchObject({ status: "queued" });
    expect(reportStatusUpdate.mock.calls.map(([, update]) => update.text)).toEqual(["Starting"]);
    first.resolve();
    expect(await sending).toEqual({ status: "posted" });
    expect(reportStatusUpdate.mock.calls.map(([, update]) => update.text)).toEqual(["Starting", "Checking"]);
    second.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(reportStatusUpdate.mock.calls.map(([, update]) => [update.source, update.text])).toEqual([
      ["commentary", "Starting"],
      ["commentary", "Checking"],
      ["commentary", "Comparing results with Bearer [redacted]"]
    ]);
    await reporter.close();
  });

  it("drops the oldest commentary when more than 100 messages are queued", async () => {
    const { reporter, reportStatusUpdate, metrics } = setup();
    const pending = deferred<void>();
    reportStatusUpdate.mockImplementationOnce(() => pending.promise);
    const sending = reporter.post("Starting", "tool");
    for (let index = 1; index <= 102; index += 1) await reporter.post("Working " + index, "commentary");
    expect(reportStatusUpdate.mock.calls.map(([, update]) => update.text)).toEqual(["Starting"]);
    expect(metrics.snapshot().counters).toMatchObject({ status_update_dropped: 2 });
    pending.resolve();
    await sending;
    await vi.advanceTimersByTimeAsync(0);
    expect(reportStatusUpdate.mock.calls.map(([, update]) => update.text)).toEqual([
      "Starting", ...Array.from({ length: 100 }, (_, index) => "Working " + (index + 3))
    ]);
    await reporter.close();
  });

  it("sends waiting answers before commentary and keeps the progress spacing", async () => {
    const { reporter, reportStatusUpdate } = setup();
    await reporter.post("Starting", "tool");
    await reporter.post("Progress 50%", "tool");
    await reporter.post("Yes", "tool", "41");
    await reporter.post("Checking", "commentary");
    await reporter.post("Comparing results", "commentary");
    const texts = () => reportStatusUpdate.mock.calls.map(([, update]) => update.text);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(texts()).toEqual(["Starting"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(texts()).toEqual(["Starting", "Yes", "Checking", "Comparing results"]);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(texts()).toEqual(["Starting", "Yes", "Checking", "Comparing results"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(texts()).toEqual(["Starting", "Yes", "Checking", "Comparing results", "Progress 50%"]);
    await reporter.close();
  });

  it("drops pending updates at close and aborts an in-flight request after two seconds", async () => {
    const { reporter, reportStatusUpdate, metrics } = setup();
    const pending = deferred<void>();
    reportStatusUpdate.mockImplementationOnce(async (_ticket, _update, signal) => {
      signal?.addEventListener("abort", () => pending.reject(signal.reason), { once: true });
      await pending.promise;
    });
    const first = reporter.post("Sending", "tool");
    expect(await reporter.post("Queued but finished", "reply")).toEqual({
      status: "queued", send_after_seconds: 30, replaced_previous: false
    });
    expect(await reporter.post("Wrapping up", "commentary")).toMatchObject({ status: "queued" });
    const close = reporter.close();
    expect(await reporter.post("Too late", "tool")).toEqual({ status: "rejected", reason: "closed" });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(reportStatusUpdate.mock.calls[0]?.[2]?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await close;
    expect(await first).toEqual({ status: "failed" });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reportStatusUpdate.mock.calls.map(([, update]) => update.text)).toEqual(["Sending"]);
    expect(metrics.snapshot().counters).toMatchObject({ status_update_failed: 1, status_update_dropped: 2 });
  });

  it("discards the pending slot and aborts immediately when the run is cancelled", async () => {
    const controller = new AbortController();
    const { reporter, reportStatusUpdate, metrics } = setup(controller.signal);
    const pending = deferred<void>();
    reportStatusUpdate.mockImplementationOnce(async (_ticket, _update, signal) => {
      signal?.addEventListener("abort", () => pending.reject(signal.reason), { once: true });
      await pending.promise;
    });
    const first = reporter.post("Sending", "tool");
    expect(await reporter.post("Waiting", "reply")).toMatchObject({ status: "queued" });
    expect(await reporter.post("Wrapping up", "commentary")).toMatchObject({ status: "queued" });
    controller.abort();
    expect(await first).toEqual({ status: "failed" });
    expect(await reporter.post("Finished", "tool")).toEqual({ status: "rejected", reason: "closed" });
    expect(metrics.snapshot().counters).toMatchObject({ status_update_dropped: 2 });
    await reporter.close();
  });

  it("returns a failure without logging update text even if the error includes it", async () => {
    const write = vi.fn<(line: string) => void>();
    const { reporter, reportStatusUpdate, metrics } = setup(undefined, pino({ level: "error" }, { write }));
    reportStatusUpdate.mockRejectedValueOnce(new Error("echoed PRIVATE_TEXT"));
    expect(await reporter.post("PRIVATE_TEXT", "tool")).toEqual({ status: "failed" });
    expect(write.mock.calls[0]?.[0]).toContain("status_update.report_failed");
    expect(write.mock.calls[0]?.[0]).not.toContain("PRIVATE_TEXT");
    expect(metrics.snapshot().counters).toMatchObject({ status_update_failed: 1 });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await reporter.post("Try again", "tool")).toEqual({ status: "posted" });
    await reporter.close();
  });

  it("stops sending after HTTP 409", async () => {
    const { reporter, reportStatusUpdate } = setup();
    reportStatusUpdate.mockRejectedValueOnce(new WorkerError({
      message: "Rejected", code: "HTTP_STATUS_ERROR", stage: "http.status_update", details: { status: 409 }
    }));
    expect(await reporter.post("Sending", "commentary")).toEqual({ status: "failed" });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await reporter.post("Another update", "reply")).toEqual({ status: "rejected", reason: "closed" });
    expect(reportStatusUpdate.mock.calls.map(([, update]) => update.text)).toEqual(["Sending"]);
    await reporter.close();
  });

  it.each(["tool", "commentary"] as const)("stops only commentary after HTTP 429 on a %s request", async (source) => {
    const { reporter, reportStatusUpdate, metrics } = setup();
    const pending = deferred<void>();
    reportStatusUpdate.mockImplementationOnce(() => pending.promise);
    const sending = reporter.post("Starting", source);
    await reporter.post("Progress 50%", "tool");
    await reporter.post("Yes", "tool", "41");
    await reporter.post("Checking", "commentary");
    pending.reject(new WorkerError({
      message: "Rejected", code: "HTTP_STATUS_ERROR", stage: "http.status_update", details: { status: 429 }
    }));
    expect(await sending).toEqual({ status: "failed" });
    expect(await reporter.post("Further commentary", "commentary")).toEqual({ status: "rejected", reason: "limit" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reportStatusUpdate.mock.calls.map(([, update]) => update.text)).toEqual(["Starting", "Yes", "Progress 50%"]);
    expect(metrics.snapshot().counters).toMatchObject({ status_update_dropped: 2 });
    await reporter.close();
  });
});
