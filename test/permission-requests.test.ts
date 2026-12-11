import { describe, expect, it, vi } from "vitest";
import type { TicketApi } from "../src/api-client.js";
import { WorkerError } from "../src/errors.js";
import { nullLogger } from "../src/logger.js";
import { PermissionRequester, type PermissionClock } from "../src/permission-requests.js";
import { deferred, makeTicket } from "./helpers.js";

type Ask = NonNullable<TicketApi["requestPermission"]>;
type Status = NonNullable<TicketApi["permissionStatus"]>;
const ticket = makeTicket({ input_revision: 3 });
const httpError = (status: number) => new WorkerError({
  message: `API returned HTTP ${status} for permission_status`, code: "HTTP_STATUS_ERROR", stage: "http.permission_status", details: { status }
});

/** A clock whose sleep returns at once and moves time forward by the requested wait. */
function fakeClock() {
  let now = 1_000_000;
  const sleeps: number[] = [];
  const clock: PermissionClock = {
    now: () => now,
    sleep: async (milliseconds, signal) => { signal.throwIfAborted(); sleeps.push(milliseconds); now += milliseconds; }
  };
  return { clock, sleeps };
}

function requester(api: { requestPermission: Ask; permissionStatus: Status }, clock: PermissionClock, signal?: AbortSignal) {
  return new PermissionRequester({ api, ticket, logger: nullLogger(), inputRevision: 3, clock, ...(signal ? { signal } : {}) });
}

describe("PermissionRequester", () => {
  it.each(["approved", "rejected"] as const)("polls every 5 seconds until the person answers %s", async answer => {
    const { clock, sleeps } = fakeClock();
    const requestPermission = vi.fn<Ask>().mockResolvedValue({ request_id: "request-7", status: "pending" });
    const permissionStatus = vi.fn<Status>().mockResolvedValueOnce("pending").mockResolvedValueOnce("pending").mockResolvedValueOnce(answer);
    const permissions = requester({ requestPermission, permissionStatus }, clock);

    expect(await permissions.request({ message: "Queue 30 renewal tasks.", edits: 30, ai_runs: 30 })).toEqual({ status: answer });
    expect(requestPermission.mock.calls).toEqual([[
      { ...ticket, input_revision: 3 },
      { id: expect.stringMatching(/^[0-9a-f-]{36}$/), message: "Queue 30 renewal tasks.", edits: 30, ai_runs: 30 },
      expect.any(AbortSignal)
    ]]);
    expect(permissionStatus.mock.calls).toEqual(Array.from({ length: 3 }, () =>
      [{ ...ticket, input_revision: 3 }, "request-7", expect.any(AbortSignal)]));
    expect(sleeps).toEqual([5_000, 5_000, 5_000]);
  });

  it("returns an immediate decision without polling", async () => {
    const { clock, sleeps } = fakeClock();
    const permissionStatus = vi.fn<Status>();
    const permissions = requester({
      requestPermission: async () => ({ request_id: "request-7", status: "approved" }), permissionStatus
    }, clock);
    expect(await permissions.request({ message: "Edit 40 tasks.", edits: 40 })).toEqual({ status: "approved" });
    expect(permissionStatus).not.toHaveBeenCalled();
    expect(sleeps).toEqual([]);
  });

  it("answers pending after 45 seconds and keeps the same request across calls until 10 minutes have passed", async () => {
    const { clock, sleeps } = fakeClock();
    const requestPermission = vi.fn<Ask>().mockResolvedValue({ request_id: "request-7", status: "pending" });
    const permissionStatus = vi.fn<Status>().mockResolvedValue("pending");
    const permissions = requester({ requestPermission, permissionStatus }, clock);

    const first = await permissions.request({ message: "Stop 2 runs.", ai_runs: 2 });
    expect(first).toEqual({
      status: "pending",
      message: "No answer yet. Call request_permission again with the same arguments to keep waiting, up to 10 minutes in total. The person is asked only once."
    });
    expect(sleeps.reduce((total, wait) => total + wait, 0)).toBe(45_000);

    const statuses = [first.status];
    while (statuses.at(-1) === "pending") statuses.push((await permissions.request({ message: "Stop 2 runs.", ai_runs: 2 })).status);
    expect(statuses).toEqual([...Array.from({ length: 13 }, () => "pending"), "timeout"]);
    expect(requestPermission).toHaveBeenCalledTimes(1);
    expect(permissionStatus).toHaveBeenCalledTimes(120);
    expect(sleeps.reduce((total, wait) => total + wait, 0)).toBe(600_000);

    // The wait is over, so a new call asks the person again.
    await permissions.request({ message: "Stop 2 runs.", ai_runs: 2 });
    expect(requestPermission).toHaveBeenCalledTimes(2);
  });

  it("returns the decision on a later call for the same request", async () => {
    const { clock } = fakeClock();
    const requestPermission = vi.fn<Ask>().mockResolvedValue({ request_id: "request-7", status: "pending" });
    const permissionStatus = vi.fn<Status>().mockResolvedValue("pending");
    const permissions = requester({ requestPermission, permissionStatus }, clock);
    expect((await permissions.request({ message: "Edit 40 tasks.", edits: 20 })).status).toBe("pending");
    permissionStatus.mockResolvedValue("approved");
    expect(await permissions.request({ message: "Edit 40 tasks.", edits: 20 })).toEqual({ status: "approved" });
    expect(requestPermission).toHaveBeenCalledTimes(1);
    expect(permissionStatus.mock.calls.at(-1)?.[1]).toBe("request-7");
  });

  it("treats an expired request as unanswered", async () => {
    const { clock } = fakeClock();
    const permissions = requester({
      requestPermission: async () => ({ request_id: "request-7", status: "pending" }), permissionStatus: async () => "expired"
    }, clock);
    expect(await permissions.request({ message: "Edit 40 tasks.", edits: 40 })).toEqual({
      status: "timeout",
      message: "The request expired without an answer. Finish the rest of the work without it and ask in your final handoff."
    });
  });

  it("keeps waiting through a dropped status check and stops on a refusal", async () => {
    const { clock } = fakeClock();
    const requestPermission = vi.fn<Ask>().mockResolvedValue({ request_id: "request-7", status: "pending" });
    const permissionStatus = vi.fn<Status>()
      .mockRejectedValueOnce(new Error("socket hang up")).mockRejectedValueOnce(httpError(503)).mockResolvedValueOnce("approved")
      .mockRejectedValueOnce(httpError(404));
    const permissions = requester({ requestPermission, permissionStatus }, clock);
    expect(await permissions.request({ message: "Edit 40 tasks.", edits: 40 })).toEqual({ status: "approved" });
    expect(await permissions.request({ message: "Edit 40 tasks.", edits: 40 })).toEqual({
      status: "failed", message: "API returned HTTP 404 for permission_status"
    });
    expect(permissionStatus).toHaveBeenCalledTimes(4);
  });

  it("requires a number of edits or AI runs and redacts secrets from a failed request", async () => {
    const { clock } = fakeClock();
    const requestPermission = vi.fn<Ask>().mockRejectedValue(new Error("server said Bearer tzu_live_fixture_secret"));
    const permissions = requester({ requestPermission, permissionStatus: vi.fn<Status>() }, clock);
    expect(await permissions.request({ message: "Please." })).toEqual({ status: "failed", message: "Set `edits`, `ai_runs`, or both." });
    expect(requestPermission).not.toHaveBeenCalled();
    expect(await permissions.request({ message: "Please.", edits: 21 })).toEqual({ status: "failed", message: "server said Bearer [redacted]" });
  });

  it("closes after the server answers 409", async () => {
    const { clock } = fakeClock();
    const requestPermission = vi.fn<Ask>().mockRejectedValue(new WorkerError({
      message: "API returned HTTP 409 for permission_request", code: "HTTP_STATUS_ERROR", stage: "http.permission_request", details: { status: 409 }
    }));
    const permissions = requester({ requestPermission, permissionStatus: vi.fn<Status>() }, clock);
    expect(await permissions.request({ message: "Please.", edits: 21 })).toEqual({
      status: "failed", message: "API returned HTTP 409 for permission_request"
    });
    expect(await permissions.request({ message: "Please.", edits: 21 })).toEqual({
      status: "failed", message: "Permission requests are closed for this run."
    });
    expect(requestPermission).toHaveBeenCalledOnce();
  });

  it.each(["close", "abort"])("stops waiting on %s", async action => {
    const caller = new AbortController();
    const waiting = deferred<void>();
    const clock: PermissionClock = {
      now: () => 0,
      sleep: (_milliseconds, signal) => new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("The operation was aborted")), { once: true });
        waiting.resolve();
      })
    };
    const permissionStatus = vi.fn<Status>();
    const permissions = requester({
      requestPermission: async () => ({ request_id: "request-7", status: "pending" }), permissionStatus
    }, clock, caller.signal);
    const request = permissions.request({ message: "Edit 40 tasks.", edits: 40 });
    await waiting.promise;
    if (action === "close") permissions.close();
    else caller.abort();
    const closed = { status: "failed", message: "Permission requests are closed for this run." };
    expect(await request).toEqual(closed);
    expect(await permissions.request({ message: "Edit 40 tasks.", edits: 40 })).toEqual(closed);
    expect(permissionStatus).not.toHaveBeenCalled();
  });
});
