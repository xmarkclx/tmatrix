import { describe, expect, it, vi } from "vitest";
import type { WorkerObservation } from "../src/local-worker-state.js";
import { nullLogger } from "../src/logger.js";
import { Metrics } from "../src/metrics.js";
import { SteeringMailbox, TicketRunner, type WorkerThreadEvent } from "../src/runner.js";
import { deferred, makeTicket } from "./helpers.js";

describe("live steering delivery failures", () => {
  it("reports a steer failure as unconfirmed delivery", async () => {
    const failureObserved = deferred<void>();
    const observations: WorkerObservation[] = [];
    const mailbox = new SteeringMailbox();
    mailbox.enqueueLocal("local-failure", "LOCAL_GUIDANCE: Check focus");
    const fixtureError = new Error("Private fixture error detail");
    const steer = vi.fn(async (): Promise<boolean> => { throw fixtureError; });
    const runStreamed = vi.fn(async () => ({ events: (async function* (): AsyncGenerator<WorkerThreadEvent> {
      yield { type: "turn.started" };
      await failureObserved.promise;
      yield { type: "item.completed", item: { id: "final", type: "agent_message", text: JSON.stringify({
        outcome: "AI_DONE", context_summary: "Completed", user_message: "Ready"
      }) } };
      yield { type: "turn.completed", usage: {
        input_tokens: 1, cached_input_tokens: 0, cache_write_input_tokens: 0,
        output_tokens: 1, reasoning_output_tokens: 0
      } };
    })() }));
    const api = {
      markTaken: vi.fn(async () => undefined),
      getHistory: vi.fn(async () => ({})),
      reportStatusUpdate: vi.fn(async () => undefined),
      reportProgress: vi.fn(async () => undefined),
      reportResult: vi.fn(async () => undefined)
    };
    const runner = new TicketRunner({
      runtimeFactory: () => ({ startThread: () => ({ runStreamed, steer }) }),
      api, logger: nullLogger(), metrics: new Metrics()
    });
    await expect(runner.run(makeTicket(), {
      runId: "failure-boundary", recovered: false, steering: mailbox,
      observe: event => {
        observations.push(event);
        if (event.kind === "steering.failed") failureObserved.resolve();
      }
    })).resolves.toMatchObject({ status: "completed" });
    expect(observations.filter(event => event.steering_id === "local-failure")).toEqual([{
      kind: "steering.failed", steering_id: "local-failure",
      text: "Could not confirm message delivery. It will not be resent automatically because the runtime may have received it."
    }]);
    expect(steer).toHaveBeenCalledTimes(1);
    expect(runStreamed).toHaveBeenCalledTimes(1);
    expect(mailbox.hasLocal()).toBe(false);
    expect(JSON.stringify(observations)).not.toContain(fixtureError.message);
  });
});
