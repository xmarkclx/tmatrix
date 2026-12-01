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
      occurred_at: "2026-11-30T14:00:00.000Z", text: "Download started"
    });
    expect(await reporter.post("Half done", "reply")).toEqual({
      status: "queued", send_after_seconds: 30, replaced_previous: false
    });
    await vi.advanceTimersByTimeAsync(10_000);
    const prefix = "x".repeat(1_998);
    expect(await reporter.post("  " + prefix + "😀more  ", "reply")).toEqual({
      status: "queued", send_after_seconds: 20, replaced_previous: true
    });
    reporter.setInputRevision(3);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(reportStatusUpdate.mock.calls.map(([, update]) => update.text)).toEqual(["Download started"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(reportStatusUpdate.mock.calls.map(([ticket, update]) => [ticket.input_revision, update.occurred_at, update.text])).toEqual([
      [1, "2026-11-30T14:00:00.000Z", "Download started"],
      [3, "2026-11-30T14:00:10.000Z", prefix + "…"]
    ]);
    expect(metrics.snapshot().counters).toMatchObject({ status_update_sent: 2, status_update_failed: 0, status_update_dropped: 1 });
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

  it("does not let a stale timer send while an immediate send is in flight", async () => {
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
    const immediate = reporter.post("Window open", "tool");
    expect(await reporter.post("Answer", "tool", "7")).toMatchObject({ status: "queued" });
    for (const callback of [...timers.values()]) callback();
    expect(reportStatusUpdate.mock.calls.map(([, update]) => update.text)).toEqual(["First", "Window open"]);
    inFlight.resolve();
    await immediate;
    await reporter.close();
  });

  it("caps the run at twenty posts", async () => {
    const { reporter, reportStatusUpdate } = setup();
    for (let index = 1; index <= 20; index += 1) {
      expect(await reporter.post("Milestone " + index, "tool")).toEqual({ status: "posted" });
      await vi.advanceTimersByTimeAsync(30_000);
    }
    expect(await reporter.post("One more", "reply")).toEqual({ status: "rejected", reason: "limit" });
    expect(reportStatusUpdate).toHaveBeenCalledTimes(20);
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
    const close = reporter.close();
    expect(await reporter.post("Too late", "tool")).toEqual({ status: "rejected", reason: "closed" });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(reportStatusUpdate.mock.calls[0]?.[2]?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await close;
    expect(await first).toEqual({ status: "failed" });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reportStatusUpdate.mock.calls.map(([, update]) => update.text)).toEqual(["Sending"]);
    expect(metrics.snapshot().counters).toMatchObject({ status_update_failed: 1, status_update_dropped: 1 });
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
    controller.abort();
    expect(await first).toEqual({ status: "failed" });
    expect(await reporter.post("Finished", "tool")).toEqual({ status: "rejected", reason: "closed" });
    expect(metrics.snapshot().counters).toMatchObject({ status_update_dropped: 1 });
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

  it.each([[409, "closed"], [429, "limit"]])("stops sending after HTTP %i", async (status, reason) => {
    const { reporter, reportStatusUpdate } = setup();
    reportStatusUpdate.mockRejectedValueOnce(new WorkerError({
      message: "Rejected", code: "HTTP_STATUS_ERROR", stage: "http.status_update", details: { status }
    }));
    expect(await reporter.post("Sending", "tool")).toEqual({ status: "failed" });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await reporter.post("Another update", "reply")).toEqual({ status: "rejected", reason });
    expect(reportStatusUpdate.mock.calls.map(([, update]) => update.text)).toEqual(["Sending"]);
    await reporter.close();
  });
});
