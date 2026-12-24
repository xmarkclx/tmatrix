import { describe, expect, it, vi } from "vitest";
import type { TicketApi } from "../src/api-client.js";
import { WorkerError } from "../src/errors.js";
import { nullLogger } from "../src/logger.js";
import { TaskEditor } from "../src/task-edits.js";
import { deferred, makeTicket } from "./helpers.js";

type Apply = NonNullable<TicketApi["applyTaskAction"]>;
const ticket = makeTicket({ input_revision: 3 });
ticket.endpoints.task_action = "POST https://tasks.example.test/api/v1/ai/tickets/T-1001/task-actions";
const applied = { status: "applied", task_id: "task-39", task_label: "RENEW-39", edits_used: 1 } as const;

function editor(applyTaskAction: Apply, signal?: AbortSignal) {
  return new TaskEditor({ api: { applyTaskAction }, ticket, logger: nullLogger(), inputRevision: 3, ...(signal ? { signal } : {}) });
}

describe("TaskEditor", () => {
  it("sends each edit with a fresh ID and the current revision and returns the server answer unchanged", async () => {
    const blocked = { status: "blocked", reason: "other_workspace", message: "That task is in another workspace." } as const;
    const needsPermission = { status: "permission_required", reason: "ai_run", message: "Ask the person first." } as const;
    const applyTaskAction = vi.fn<Apply>()
      .mockResolvedValueOnce(applied).mockResolvedValueOnce(blocked).mockResolvedValueOnce(needsPermission);
    const tasks = editor(applyTaskAction);

    expect(await tasks.edit({ type: "add_comment", target: "RENEW-39", text: "Renewal sent." })).toEqual(applied);
    tasks.setInputRevision(4);
    expect(await tasks.edit({ type: "create_task", title: "Follow up", project: "RENEW", tags: ["renewal"] })).toEqual(blocked);
    expect(await tasks.edit({ type: "queue_ai", target: "RENEW-40" })).toEqual(needsPermission);

    const uuid = expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(applyTaskAction.mock.calls).toEqual([
      [{ ...ticket, input_revision: 3 }, { id: uuid, type: "add_comment", target: "RENEW-39", text: "Renewal sent." }, expect.any(AbortSignal)],
      [{ ...ticket, input_revision: 4 }, { id: uuid, type: "create_task", title: "Follow up", project: "RENEW", tags: ["renewal"] }, expect.any(AbortSignal)],
      [{ ...ticket, input_revision: 4 }, { id: uuid, type: "queue_ai", target: "RENEW-40" }, expect.any(AbortSignal)]
    ]);
    expect(new Set(applyTaskAction.mock.calls.map(([, action]) => action.id)).size).toBe(3);
  });

  it.each([
    [{ type: "add_comment", text: "No target" }, "`target` is required for add_comment."],
    [{ type: "cancel_ai" }, "`target` is required for cancel_ai."],
    [{ type: "append_description", target: "RENEW-39" }, "`text` is required for append_description."],
    [{ type: "replace_description", target: "RENEW-39", text: "  " }, "`text` is required for replace_description."],
    [{ type: "create_task", project: "RENEW" }, "`title` is required for create_task."]
  ] as const)("explains the missing field for %j without calling the server", async (action, message) => {
    const applyTaskAction = vi.fn<Apply>();
    expect(await editor(applyTaskAction).edit(action)).toEqual({ status: "failed", message });
    expect(applyTaskAction).not.toHaveBeenCalled();
  });

  it("reports failures with secrets redacted and keeps accepting edits", async () => {
    const applyTaskAction = vi.fn<Apply>()
      .mockRejectedValueOnce(new Error("server said Bearer tzu_live_fixture_secret"))
      .mockRejectedValueOnce(new WorkerError({
        message: "API returned HTTP 404 for task_action", code: "HTTP_STATUS_ERROR", stage: "http.task_action", details: { status: 404 }
      }))
      .mockResolvedValueOnce(applied);
    const tasks = editor(applyTaskAction);
    const action = { type: "update_fields", target: "RENEW-39", status: "done" } as const;
    expect(await tasks.edit(action)).toEqual({ status: "failed", message: "server said Bearer [redacted]" });
    expect(await tasks.edit(action)).toEqual({ status: "failed", message: "API returned HTTP 404 for task_action" });
    expect(await tasks.edit(action)).toEqual(applied);
  });

  it("stops sending edits after the server answers 409", async () => {
    const applyTaskAction = vi.fn<Apply>().mockRejectedValue(new WorkerError({
      message: "API returned HTTP 409 for task_action", code: "HTTP_STATUS_ERROR", stage: "http.task_action", details: { status: 409 }
    }));
    const tasks = editor(applyTaskAction);
    const action = { type: "add_comment", target: "RENEW-39", text: "Late note" } as const;
    expect(await tasks.edit(action)).toEqual({ status: "failed", message: "API returned HTTP 409 for task_action" });
    expect(await tasks.edit(action)).toEqual({ status: "rejected", reason: "closed" });
    expect(applyTaskAction).toHaveBeenCalledOnce();
  });

  it.each(["close", "abort"])("aborts the request and refuses new edits on %s", async action => {
    const caller = new AbortController();
    const started = deferred<void>();
    const applyTaskAction = vi.fn<Apply>((_ticket, _action, signal) => new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new Error("Edit aborted")), { once: true });
      started.resolve();
    }));
    const tasks = editor(applyTaskAction, caller.signal);
    const edit = tasks.edit({ type: "add_comment", target: "RENEW-39", text: "Note" });
    await started.promise;
    if (action === "close") tasks.close();
    else caller.abort();
    expect(await edit).toEqual({ status: "failed", message: "Edit aborted" });
    expect(await tasks.edit({ type: "add_comment", target: "RENEW-39", text: "Note" })).toEqual({ status: "rejected", reason: "closed" });
    expect(applyTaskAction).toHaveBeenCalledOnce();
  });

  it("moves every listed task with one call and reports each one", async () => {
    const applyTaskAction = vi.fn<Apply>()
      .mockResolvedValueOnce({ ...applied, task_label: "CHLBIG-599", message: "Big › CHLBIG-575 → Big › CHLBIG-446" })
      .mockResolvedValueOnce({ status: "blocked", reason: "cycle", message: "A task cannot be moved under itself." })
      .mockRejectedValueOnce(new Error("socket hang up"));

    expect(await editor(applyTaskAction).edit({ type: "move_task", targets: ["CHLBIG-599", "CHLBIG-446", "CHLBIG-600"], parent: "CHLBIG-446", top_level: false })).toEqual({
      status: "moved",
      results: [
        { target: "CHLBIG-599", status: "applied", task_label: "CHLBIG-599", message: "Big › CHLBIG-575 → Big › CHLBIG-446" },
        { target: "CHLBIG-446", status: "blocked", message: "A task cannot be moved under itself." },
        { target: "CHLBIG-600", status: "failed", message: "socket hang up" }
      ]
    });
    expect(applyTaskAction.mock.calls.map(([, { id: _id, ...action }]) => action)).toEqual(
      ["CHLBIG-599", "CHLBIG-446", "CHLBIG-600"].map(target => ({ type: "move_task", target, parent: "CHLBIG-446" }))
    );
  });

  it("stops sending moves once the run no longer owns the ticket", async () => {
    const applyTaskAction = vi.fn<Apply>().mockRejectedValue(new WorkerError({
      message: "API returned HTTP 409 for task_action", code: "HTTP_STATUS_ERROR", stage: "http.task_action", details: { status: 409 }
    }));

    expect(await editor(applyTaskAction).edit({ type: "move_task", targets: ["RENEW-1", "RENEW-2"], top_level: true })).toEqual({
      status: "moved",
      results: [
        { target: "RENEW-1", status: "failed", message: "API returned HTTP 409 for task_action" },
        { target: "RENEW-2", status: "failed", message: "This AI run has ended, so the task was not moved." }
      ]
    });
    expect(applyTaskAction).toHaveBeenCalledOnce();
  });
});
