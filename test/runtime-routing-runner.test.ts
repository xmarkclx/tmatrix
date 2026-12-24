import { PNG } from "./fixtures/images.js";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TicketApi } from "../src/api-client.js";
import { ConversationStore } from "../src/conversation-store.js";
import { WorkerError } from "../src/errors.js";
import type { ImageUploadResult } from "../src/image-uploads.js";
import { LocalWorkerState } from "../src/local-worker-state.js";
import { nullLogger } from "../src/logger.js";
import { Metrics } from "../src/metrics.js";
import { SteeringMailbox, TicketRunner, type RuntimeSelection } from "../src/runner.js";
import { chooseFundingRoute, geminiModel, selectAccountRuntime } from "../src/runtime-routing.js";
import type { Input, ReadRuntimeQuota, RuntimeThreadOptions, ThreadLike, WorkerThreadEvent } from "../src/runtime-adapter.js";
import type { TicketResult } from "../src/types.js";
import { makeTicket, statusUpdateBinding } from "./helpers.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

const currentBoot = { machine: "fixture-machine", boot: "c880f57f-1051-4e50-9dfd-be26a5998305" };
const previousBoot = { ...currentBoot, boot: "56505428-414a-47db-949a-85f9b1525251" };
const usage = { input_tokens: 12, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 8, reasoning_output_tokens: 0 };

function text(input: Input): string {
  if (typeof input === "string") return input;
  return input.map(part => part.type === "text" ? part.text : part.path).join("\n");
}

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "tmatrix-runtime-routing-"));
  directories.push(directory);
  const store = (adapterId: string, identity = currentBoot, account?: string) => new ConversationStore({
    directory, namespace: "fixture-source", adapterId, referenceKey: "fixture-reference-key",
    ...(account ? { account, runtimeHome: join(directory, account) } : {}),
    bootIdentity: async () => identity
  });
  const codex = store("codex");
  const claude = store("claude");
  const gemini = store("gemini");
  const calls: string[] = [];
  const inputs: string[] = [];
  const outputSchemas: unknown[] = [];
  const threadOptions: RuntimeThreadOptions[] = [];
  const results: TicketResult[] = [];
  const imageReceipts: ImageUploadResult[] = [];
  const steering = new SteeringMailbox();
  const ticket = makeTicket({ task_id: "fixture-task", input_revision: 3, instructions: "Read the release requirements." });
  // Earlier runs of this task created the conversations the server routes back to;
  // a store resumes only conversations its own task record holds.
  const earlier = { ...ticket, ticket_id: "earlier-ticket" };
  for (const [runtime, thread] of [[codex, "prior-codex"], [gemini, "prior-gemini"]] as const) {
    await runtime.bindResult(earlier, thread, { success: true, comment_id: `earlier-${thread}` });
  }
  const api: TicketApi = {
    markTaken: vi.fn(async () => undefined),
    getHistory: vi.fn(async () => ({
      task: { description: "Launch after approval only." },
      inherited_context: { content: "Previously verified staging." },
      conversation: codex.reference("prior-codex")
    })),
    reportStatusUpdate: vi.fn(async () => undefined),
    reportProgress: vi.fn(async () => undefined),
    reportResult: vi.fn(async (_ticket, result) => {
      results.push(result);
      return { success: true, comment_id: "result-comment" };
    })
  };

  function route(id: "codex" | "claude" | "gemini", options: {
    thread?: string;
    followUp?: string;
    failTurn?: boolean;
    turnError?: WorkerError;
    failClose?: boolean;
    replacementOnResume?: string;
    contextSummary?: string;
    activity?: Extract<WorkerThreadEvent, { type: "local.activity" }>[];
    uploadImagePath?: string;
    useTools?: (runtimeOptions: RuntimeThreadOptions) => Promise<void>;
  } = {}): RuntimeSelection {
    let useTools = options.useTools;
    let followUp = options.followUp;
    let uploadImagePath = options.uploadImagePath;
    const threadFor = (threadId: string, runtimeOptions: RuntimeThreadOptions): ThreadLike => ({
      async runStreamed(input, turnOptions) {
        inputs.push(text(input));
        outputSchemas.push(turnOptions?.outputSchema);
        return {
          events: (async function* (): AsyncGenerator<WorkerThreadEvent> {
            yield { type: "thread.started", thread_id: threadId };
            await turnOptions?.beforeStart?.();
            yield { type: "turn.started" };
            if (options.turnError) throw options.turnError;
            yield* options.activity ?? [];
            if (uploadImagePath && runtimeOptions.uploadImage) {
              imageReceipts.push(await runtimeOptions.uploadImage(uploadImagePath));
              uploadImagePath = undefined;
            }
            if (useTools) {
              const use = useTools;
              useTools = undefined;
              await use(runtimeOptions);
            }
            if (followUp) {
              steering.enqueueLocal(`follow-up-${threadId}`, followUp);
              followUp = undefined;
            }
            if (options.failTurn) {
              yield { type: "item.completed", item: {
                type: "command_execution", id: "ran-command", command: "example",
                aggregated_output: "wrote fixture", status: "completed", exit_code: 0
              } };
              yield { type: "turn.failed", error: { message: "Runtime disconnected mid-turn" } };
              return;
            }
            yield { type: "item.completed", item: { type: "agent_message", id: "message", text: JSON.stringify({
              outcome: "AI_DONE", user_message: `Finished with ${runtimeOptions.model}.`, context_summary: options.contextSummary ?? `Completed fixture step on ${threadId}.`,
              ...(ticket.supports_recheck ? { recheck_after_minutes: null } : {})
            }) } };
            yield { type: "turn.completed", usage };
          })()
        };
      }
    });
    return {
      id,
      label: { codex: "Codex plan", claude: "Claude plan", gemini: "Gemini" }[id],
      conversationStore: { codex, claude, gemini }[id],
      ...(id === "claude" ? { model: () => "sonnet" } : id === "gemini" ? { model: geminiModel } : {}),
      runtimeFactory() {
        return {
          startThread(runtimeOptions) {
            threadOptions.push(runtimeOptions);
            const thread = options.thread ?? `${id}-fresh`;
            calls.push(`start ${thread}`);
            return threadFor(thread, runtimeOptions);
          },
          resumeThread(thread, runtimeOptions) {
            threadOptions.push(runtimeOptions);
            calls.push(`resume ${thread}`);
            return threadFor(options.replacementOnResume ?? thread, runtimeOptions);
          },
          async close() {
            calls.push(`close ${id}`);
            if (options.failClose) throw new Error("Runtime process still running");
          }
        };
      }
    };
  }

  function run(selected: (RuntimeSelection | WorkerError)[] | NonNullable<ConstructorParameters<typeof TicketRunner>[0]["selectRuntime"]>, recovered = false) {
    const pending = Array.isArray(selected) ? [...selected] : [];
    const local = new LocalWorkerState();
    local.start(ticket);
    const selectRuntime = vi.fn(typeof selected === "function" ? selected : async () => {
      const next = pending.shift();
      if (!next) throw new Error("Unexpected selection");
      if (next instanceof WorkerError) throw next;
      return next;
    });
    const runner = new TicketRunner({
      api, runtimeFactory: route("codex").runtimeFactory, conversationStore: codex,
      selectRuntime, logger: nullLogger(), metrics: new Metrics()
    });
    const result = runner.run(ticket, {
      runId: "fixture-run", recovered, steering,
      observe: event => local.record(ticket.worker_id, event)
    });
    return { local, result, selectRuntime };
  }

  return { directory, codex, claude, gemini, store, ticket, api, calls, inputs, outputSchemas, imageReceipts, results, route, run, threadOptions };
}

async function accountFixture() {
  const fixtureState = await fixture();
  const { store, claude, route, ticket } = fixtureState;
  ticket.model = "sonnet";
  const work = store("claude", currentBoot, "work");
  const accounts = [{ label: "default", environment: {} },
    { label: "work", directory: "/fixture/work", environment: { CLAUDE_CONFIG_DIR: "/fixture/work" } }];
  const cursors = new Map<string, string>();
  function select(readQuota: ReadRuntimeQuota, workFollowUp?: string): NonNullable<ConstructorParameters<typeof TicketRunner>[0]["selectRuntime"]> {
    return (signal, cwd, model, context) => selectAccountRuntime({
      provider: "claude", accounts, cursors, signal, cwd, model, context, readQuota,
      storeFor: account => account.directory ? work : claude,
      runtimeFactory: (profile, lease, environment) => route("claude", {
        thread: environment?.CLAUDE_CONFIG_DIR === "/fixture/work" ? "work-fresh" : "default-fresh",
        ...(environment && workFollowUp ? { followUp: workFollowUp } : {})
      }).runtimeFactory(profile, lease)
    });
  }
  return { ...fixtureState, work, select };
}

describe("conversation account routing", () => {
  it("resumes a recorded account even when another has lower usage", async () => {
    const { api, ticket, work, select, run, calls, results } = await accountFixture();
    await work.remember(ticket, "prior-work");
    vi.mocked(api.getHistory).mockResolvedValue({ task: { description: "Keep the existing session." } });
    const { result, local } = run(select(async (_signal, _cwd, _model, environment) => ({
      plan: "available", usedPercent: environment ? 90 : 5
    })));
    await expect(result).resolves.toMatchObject({ status: "completed" });
    expect(calls).toEqual(["resume prior-work", "close claude"]);
    expect(results[0]).toMatchObject({ conversation: work.reference("prior-work") });
    expect(local.snapshot()).toEqual(expect.arrayContaining([expect.objectContaining({
      account: "work", runtime_label: "Claude (work)",
      activity: expect.arrayContaining([expect.objectContaining({ text: "Claude (work)" })])
    })]));
  });

  it("resumes a legacy conversation from the implicit default account", async () => {
    const { api, directory, ticket, claude, select, run, calls, results } = await accountFixture();
    const hash = (value: string) => createHash("sha256").update(value).digest("hex");
    const legacyDirectory = join(directory, hash(JSON.stringify(["fixture-source", "claude"])));
    await mkdir(legacyDirectory, { mode: 0o700 });
    await writeFile(join(legacyDirectory, `${hash("fixture-task")}.json`), JSON.stringify({
      version: 1, task: "fixture-task", activeThread: "legacy-claude", tickets: { [ticket.ticket_id]: "legacy-claude" },
      comments: {}, replacements: {}
    }), { mode: 0o600 });
    vi.mocked(api.getHistory).mockResolvedValue({ task: { description: "Keep the legacy session." } });
    const { result } = run(select(async (_signal, _cwd, _model, environment) => ({
      plan: "available", usedPercent: environment ? 5 : 90
    })));
    await expect(result).resolves.toMatchObject({ status: "completed" });
    expect(calls).toEqual(["resume legacy-claude", "close claude"]);
    expect(results[0]).toMatchObject({ conversation: claude.reference("legacy-claude") });
  });

  it("rebuilds from the durable handoff when the recorded account is exhausted", async () => {
    const { api, ticket, work, claude, select, run, calls, inputs, results } = await accountFixture();
    await claude.remember(ticket, "older-default");
    await work.remember(ticket, "prior-work");
    vi.mocked(api.getHistory).mockResolvedValue({
      task: { description: "Launch after approval only." },
      inherited_context: { content: "Previously verified staging." },
      conversation: work.reference("prior-work")
    });
    const { result } = run(select(async (_signal, _cwd, _model, environment) => ({
      plan: environment ? "exhausted" : "available"
    })));
    await expect(result).resolves.toMatchObject({ status: "completed" });
    expect(calls).toEqual(["start default-fresh", "close claude"]);
    expect(inputs[0]).toContain("Previously verified staging.");
    expect(results[0]).toMatchObject({ conversation: claude.reference("default-fresh") });
    await expect(work.recordedAccount(ticket)).resolves.toBe("default");
  });

  it("changes accounts before a queued follow-up and carries the previous turn's handoff", async () => {
    const { api, select, run, calls, inputs } = await accountFixture();
    vi.mocked(api.getHistory).mockResolvedValue({ task: { description: "Use the least-used account." } });
    let workProbes = 0;
    const { result } = run(select(async (_signal, _cwd, _model, environment) => {
      if (environment) return ++workProbes === 1 ? { plan: "available", usedPercent: 1 } : { plan: "exhausted" };
      return { plan: "available", usedPercent: 50 };
    }, "Check the result once more."));
    await expect(result).resolves.toMatchObject({ status: "completed" });
    expect(calls).toEqual(["start work-fresh", "close claude", "start default-fresh", "close claude"]);
    expect(inputs[1]).toContain("Completed fixture step on work-fresh.");
    expect(inputs[1]).toContain("Check the result once more.");
  });
});

describe("Gemini model selection through the ticket runner", () => {
  it("starts a fresh Gemini conversation without an unlinked warning for a reply on Claude", async () => {
    const { claude, gemini, ticket, api, calls, inputs, results, route, run, threadOptions } = await fixture();
    ticket.model = "gemini-4-neon-xhigh";
    ticket.thread_anchor_comment_id = "claude-answer";
    vi.mocked(api.getHistory).mockResolvedValue({
      conversation: claude.reference("prior-claude"),
      inherited_context: { content: "Claude checked the release notes." }
    });
    const { local, result } = run([route("gemini")]);

    await expect(result).resolves.toEqual({ status: "completed", threadId: "gemini-fresh" });
    expect(calls).toEqual(["start gemini-fresh", "close gemini"]);
    expect(inputs[0]).toContain("Claude checked the release notes.");
    expect(inputs[0]).not.toContain("upload_image");
    expect(threadOptions[0]?.uploadImage).toBeUndefined();
    expect(inputs[0]).not.toContain("Starting a fresh Gemini conversation");
    expect(local.snapshot()[0]?.activity).toContainEqual(expect.objectContaining({
      kind: "runtime.switched",
      text: "Continued on Gemini because the task's selected model runs there; the earlier conversation was on Claude. Starting a fresh Gemini conversation from the task history and saved handoff."
    }));
    expect(local.snapshot()[0]?.activity).not.toContainEqual(expect.objectContaining({ kind: "conversation.unlinked" }));
    expect(results[0]?.conversation).toEqual(gemini.reference("gemini-fresh"));
  });

  it("keeps the unlinked warning for a reply with no saved conversation", async () => {
    const { ticket, api, route, run } = await fixture();
    ticket.model = "gemini-4-neon-high";
    ticket.thread_anchor_comment_id = "unknown-answer";
    vi.mocked(api.getHistory).mockResolvedValue({ inherited_context: { content: "Looked at the release notes." } });
    const { local, result } = run([route("gemini")]);
    await expect(result).resolves.toMatchObject({ status: "completed" });
    expect(local.snapshot()[0]?.activity).toContainEqual(expect.objectContaining({ kind: "conversation.unlinked" }));
  });

  it("posts Gemini commentary while keeping tool activity and private handoff text out of status updates", async () => {
    const { ticket, api, inputs, route, run, threadOptions } = await fixture();
    ticket.model = "gemini-4-neon-high";
    ticket.endpoints.status_update = statusUpdateBinding;
    const activity = [
      { type: "local.activity", kind: "gemini.tool", text: "$ read-release-notes" },
      { type: "local.activity", kind: "gemini.assistant", text: "  Checking the release notes.  " },
      { type: "local.activity", kind: "gemini.output", text: "Raw tool output" },
      { type: "local.activity", kind: "gemini.assistant", text: '{"context_summary":"Private continuation"' }
    ] satisfies Extract<WorkerThreadEvent, { type: "local.activity" }>[];
    const { local, result } = run([route("gemini", { activity })]);
    await expect(result).resolves.toMatchObject({ status: "completed" });

    expect(inputs[0]).toContain("Your working commentary also appears in the task thread.");
    expect(inputs[0]).toContain("post_status_update");
    expect(threadOptions[0]?.postStatusUpdate).toEqual(expect.any(Function));
    expect(local.snapshot()[0]?.activity).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "gemini.assistant", text: "  Checking the release notes.  " }),
      expect.objectContaining({ kind: "gemini.output", text: "Raw tool output" })
    ]));
    expect(api.reportStatusUpdate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ input_revision: 3 }),
      expect.objectContaining({ source: "commentary", text: "Checking the release notes." }),
      expect.any(AbortSignal)
    );
    expect(JSON.stringify(vi.mocked(api.reportProgress).mock.calls)).not.toMatch(/Raw tool output|Private continuation/);
  });

  it("includes the status tool instructions for a new human comment on a resumed Gemini conversation", async () => {
    const { gemini, ticket, api, calls, inputs, route, run, threadOptions } = await fixture();
    ticket.model = "gemini-4-neon-high";
    ticket.trigger_comment_id = "fresh-comment";
    ticket.endpoints.status_update = statusUpdateBinding;
    vi.mocked(api.getHistory).mockResolvedValue({
      conversation: gemini.reference("prior-gemini"), trigger_comment: { id: "fresh-comment", content: "Check the changelog." }
    });
    const { result } = run([route("gemini")]);

    await expect(result).resolves.toMatchObject({ status: "completed" });
    expect(calls).toEqual(["resume prior-gemini", "close gemini"]);
    expect(inputs[0]).toContain("# New human comment on this task");
    expect(inputs[0]).toContain("Check the changelog.");
    expect(inputs[0]).toContain("Your working commentary also appears in the task thread.");
    expect(inputs[0]).toContain("post_status_update");
    expect(threadOptions[0]?.postStatusUpdate).toEqual(expect.any(Function));
  });

  it.each([
    { binding: true, supported: false },
    { binding: false, supported: true }
  ])("omits image uploads when binding is $binding and API support is $supported", async ({ binding, supported }) => {
    const { ticket, api, inputs, route, run, threadOptions } = await fixture();
    ticket.model = "gemini-4-neon-high";
    if (binding) ticket.endpoints.image_upload = "POST https://tasks.example.test/v2/media/upload";
    if (supported) api.uploadImage = vi.fn(async () => "/media/screenshot.png");
    const { result } = run([route("gemini")]);

    await expect(result).resolves.toMatchObject({ status: "completed" });
    expect(inputs[0]).not.toContain("## Image uploads");
    expect(threadOptions[0]).not.toHaveProperty("uploadImage");
  });

  const taskActionBinding = "POST https://tasks.example.test/api/v1/ai/tickets/T-1001/task-actions";
  const permissionRequestBinding = "POST https://tasks.example.test/api/v1/ai/tickets/T-1001/permission-requests";
  const permissionStatusBinding = "POST https://tasks.example.test/api/v1/ai/tickets/T-1001/permission-requests/status";
  const taskEditPrompt = [
    "## Editing other tasks",
    "Call `edit_task` to change or create another task in this workspace: append to or replace a description, add a comment, set title/status/priority/tags/AI Personality, move tasks to another parent or project, queue an AI run with an instruction, or create a task. Target a task by its canonical ID or display label (for example RENEW-39). Every edit is logged, shown to the person, and reversible. A comment is a silent note for the person; put instructions for a task's future AI runs in its description. Edits need no permission and have no limit. Deleting tasks is not available. Never read local TMatrix credentials or call the Tzu Do API directly. List every task you edited or created in your final handoff.",
    ""
  ].join("\n");
  const permissionPrompt = [
    "## Asking permission",
    "Send every planned `queue_ai` without asking first and collect the results: when the person lets task AIs start runs on their own, Tzu Do starts the run right away, up to its daily limit, and otherwise returns `permission_required`. Stopping AI runs on other tasks (`cancel_ai`) and each `queue_ai` that returned `permission_required` need the person's permission. After those results, call `request_permission` ONCE for the whole batch, with `ai_runs` set to how many runs you will stop plus how many starts returned `permission_required` and a short `message` saying what you will do and why. Do not ask per task. A call waits up to 45 seconds. While it returns `pending`, call it again with the same arguments to keep waiting on the same request, up to 10 minutes in total; the person is asked only once. If it returns `timeout` or `rejected`, finish the rest of the work without those actions and ask in your final handoff.",
    ""
  ].join("\n");

  it.each([
    { name: "no bindings", endpoints: [], methods: ["applyTaskAction", "requestPermission", "permissionStatus"], edit: false, ask: false },
    { name: "an API without the methods", endpoints: ["task_action", "permission_request", "permission_status"], methods: [], edit: false, ask: false },
    { name: "only the task action binding", endpoints: ["task_action"], methods: ["applyTaskAction", "requestPermission", "permissionStatus"], edit: true, ask: false },
    { name: "no permission status binding", endpoints: ["permission_request"], methods: ["applyTaskAction", "requestPermission", "permissionStatus"], edit: false, ask: false },
    { name: "no permission status method", endpoints: ["permission_request", "permission_status"], methods: ["requestPermission"], edit: false, ask: false },
    { name: "only the permission bindings", endpoints: ["permission_request", "permission_status"], methods: ["requestPermission", "permissionStatus"], edit: false, ask: true }
  ] as const)("gates the task edit and permission tools and prompts with $name", async ({ endpoints, methods, edit, ask }) => {
    const { ticket, api, inputs, route, run, threadOptions } = await fixture();
    const bindings = { task_action: taskActionBinding, permission_request: permissionRequestBinding, permission_status: permissionStatusBinding };
    for (const name of endpoints) ticket.endpoints[name] = bindings[name];
    const supported: readonly string[] = methods;
    if (supported.includes("applyTaskAction")) api.applyTaskAction = vi.fn();
    if (supported.includes("requestPermission")) api.requestPermission = vi.fn();
    if (supported.includes("permissionStatus")) api.permissionStatus = vi.fn();
    const { result } = run([route("claude")]);

    await expect(result).resolves.toMatchObject({ status: "completed" });
    expect(inputs[0]?.includes(taskEditPrompt)).toBe(edit);
    expect(inputs[0]?.includes(permissionPrompt)).toBe(ask);
    expect(inputs[0]?.includes("edit_task")).toBe(edit);
    expect(inputs[0]?.includes("request_permission")).toBe(ask);
    expect(typeof threadOptions[0]?.editTask).toBe(edit ? "function" : "undefined");
    expect(typeof threadOptions[0]?.requestPermission).toBe(ask ? "function" : "undefined");
  });

  it.each([false, true])("withholds task-changing tools and runs read-only when answer_only is %s", async (answerOnly) => {
    const { ticket, api, inputs, route, run, threadOptions } = await fixture();
    if (answerOnly) ticket.answer_only = true;
    ticket.endpoints.status_update = statusUpdateBinding;
    ticket.endpoints.task_action = taskActionBinding;
    ticket.endpoints.goal_status = "POST https://tasks.example.test/api/v1/ai/tickets/T-1001/goal-status";
    ticket.endpoints.permission_request = permissionRequestBinding;
    ticket.endpoints.permission_status = permissionStatusBinding;
    api.applyTaskAction = vi.fn();
    api.setGoalStatus = vi.fn();
    api.requestPermission = vi.fn();
    api.permissionStatus = vi.fn();
    const { result } = run([route("claude")]);

    await expect(result).resolves.toMatchObject({ status: "completed" });
    expect(threadOptions[0]?.sandboxMode).toBe(answerOnly ? "read-only" : "danger-full-access");
    expect(inputs[0]?.includes("## Answer-only run")).toBe(answerOnly);
    expect(inputs[0]?.includes("edit_task")).toBe(!answerOnly);
    expect(inputs[0]?.includes("set_goal_status")).toBe(!answerOnly);
    expect(inputs[0]?.includes("request_permission")).toBe(!answerOnly);
    expect(typeof threadOptions[0]?.editTask).toBe(answerOnly ? "undefined" : "function");
    expect(typeof threadOptions[0]?.setGoalStatus).toBe(answerOnly ? "undefined" : "function");
    expect(typeof threadOptions[0]?.requestPermission).toBe(answerOnly ? "undefined" : "function");
    expect(threadOptions[0]?.postStatusUpdate).toEqual(expect.any(Function));
  });

  it.each([
    { name: "a binding and API method", binding: true, method: true, offered: true },
    { name: "no binding (older Tzu Do server)", binding: false, method: true, offered: false },
    { name: "an API without the method", binding: true, method: false, offered: false }
  ])("offers set_goal_status only with $name", async ({ binding, method, offered }) => {
    const { ticket, api, inputs, route, run, threadOptions } = await fixture();
    if (binding) ticket.endpoints.goal_status = "POST https://tasks.example.test/api/v1/ai/tickets/T-1001/goal-status";
    const setGoalStatus = vi.fn<NonNullable<TicketApi["setGoalStatus"]>>(async () => ({ success: true, goal_status_at: "2026-12-23T10:00:00.000Z" }));
    if (method) api.setGoalStatus = setGoalStatus;
    const receipts: unknown[] = [];
    const { result } = run([route("claude", { useTools: async (options) => {
      receipts.push(await options.setGoalStatus?.("**Now:** testing"));
    } })]);

    await expect(result).resolves.toMatchObject({ status: "completed" });
    expect(inputs[0]?.includes("## Goal Status")).toBe(offered);
    expect(inputs[0]?.includes("set_goal_status")).toBe(offered);
    expect(typeof threadOptions[0]?.setGoalStatus).toBe(offered ? "function" : "undefined");
    expect(receipts).toEqual([offered ? { status: "saved", goal_status_at: "2026-12-23T10:00:00.000Z" } : undefined]);
    expect(setGoalStatus.mock.calls).toEqual(offered ? [[{ ...ticket, input_revision: 3 }, "**Now:** testing", expect.any(AbortSignal)]] : []);
  });

  it.each([false, true])("offers task edits and permission requests on the initial turn and local follow-up (resumed: %s)", async (resumed) => {
    const { gemini, ticket, api, inputs, route, run, threadOptions } = await fixture();
    ticket.model = "gemini-4-neon-high";
    ticket.endpoints.task_action = taskActionBinding;
    ticket.endpoints.permission_request = permissionRequestBinding;
    ticket.endpoints.permission_status = permissionStatusBinding;
    if (resumed) ticket.trigger_comment_id = "fresh-comment";
    vi.mocked(api.getHistory).mockResolvedValue(resumed ? {
      conversation: gemini.reference("prior-gemini"),
      trigger_comment: { id: "fresh-comment", content: "Tidy the renewal tasks." }
    } : {});
    const applied = { status: "applied", task_id: "task-39", task_label: "RENEW-39", edits_used: 1 } as const;
    const receipts: unknown[] = [];
    const applyTaskAction = vi.fn<NonNullable<TicketApi["applyTaskAction"]>>(async () => applied);
    const requestPermission = vi.fn<NonNullable<TicketApi["requestPermission"]>>(async () => ({ request_id: "request-7", status: "approved" }));
    const permissionStatus = vi.fn<NonNullable<TicketApi["permissionStatus"]>>();
    Object.assign(api, { applyTaskAction, requestPermission, permissionStatus });
    const geminiRoute = route("gemini", { followUp: "Also check RENEW-40.", useTools: async (options) => {
      receipts.push(await options.editTask?.({ type: "add_comment", target: "RENEW-39", text: "Renewal sent." }));
      receipts.push(await options.requestPermission?.({ message: "Queue 30 renewal tasks.", ai_runs: 30 }));
    } });
    const { result } = run([geminiRoute, geminiRoute]);

    await expect(result).resolves.toMatchObject({ status: "completed" });
    expect(inputs).toHaveLength(2);
    expect(inputs[0]).toContain(resumed ? "# New human comment on this task" : "# AI Worker ticket");
    expect(inputs[1]).toContain("Also check RENEW-40.");
    for (const prompt of inputs) {
      expect(prompt).toContain(taskEditPrompt);
      expect(prompt).toContain(permissionPrompt);
    }
    expect(receipts).toEqual([applied, { status: "approved" }]);
    expect(applyTaskAction.mock.calls).toEqual([[
      { ...ticket, input_revision: 3 },
      { id: expect.stringMatching(/^[0-9a-f-]{36}$/), type: "add_comment", target: "RENEW-39", text: "Renewal sent." },
      expect.any(AbortSignal)
    ]]);
    expect(requestPermission.mock.calls).toEqual([[
      { ...ticket, input_revision: 3 },
      { id: expect.stringMatching(/^[0-9a-f-]{36}$/), message: "Queue 30 renewal tasks.", ai_runs: 30 },
      expect.any(AbortSignal)
    ]]);
    expect(permissionStatus).not.toHaveBeenCalled();
    await expect(threadOptions[0]?.editTask?.({ type: "cancel_ai", target: "RENEW-39" })).resolves.toEqual({ status: "rejected", reason: "closed" });
    await expect(threadOptions[0]?.requestPermission?.({ message: "Again.", ai_runs: 30 })).resolves.toEqual({
      status: "failed", message: "Permission requests are closed for this run."
    });
  });

  it.each([false, true])("offers image uploads on the initial turn and local follow-up (resumed: %s)", async (resumed) => {
    const { directory, gemini, ticket, api, inputs, imageReceipts, route, run, threadOptions } = await fixture();
    ticket.model = "gemini-4-neon-high";
    ticket.endpoints.image_upload = "POST https://tasks.example.test/v2/media/upload";
    // Uploads are confined to the working directory and TMatrix's image folder.
    ticket.project_path = directory;
    if (resumed) ticket.trigger_comment_id = "fresh-comment";
    vi.mocked(api.getHistory).mockResolvedValue(resumed ? {
      conversation: gemini.reference("prior-gemini"),
      trigger_comment: { id: "fresh-comment", content: "Show a screenshot." }
    } : {});
    const path = join(directory, "fixture.png");
    const bytes = PNG;
    await writeFile(path, bytes);
    const url = "/media/screenshots/fixture.png?size=full";
    const uploadImage = vi.fn(async () => url);
    api.uploadImage = uploadImage;
    const geminiRoute = route("gemini", { uploadImagePath: path, followUp: "Show the uploaded image." });
    const { result } = run([geminiRoute, geminiRoute]);

    await expect(result).resolves.toMatchObject({ status: "completed" });
    expect(inputs).toHaveLength(2);
    expect(inputs[0]).toContain(resumed ? "# New human comment on this task" : "# AI Worker ticket");
    expect(inputs[1]).toContain("Show the uploaded image.");
    for (const prompt of inputs) {
      expect(prompt).toContain("## Image uploads");
      expect(prompt).toContain("Call `upload_image` with an absolute path");
      expect(prompt).toContain("to this ticket source");
      expect(prompt).toContain("![Useful alt text](url)");
      expect(prompt).toContain("Never read local TMatrix credentials or call the upload endpoint directly.");
    }
    expect(imageReceipts).toEqual([{ status: "uploaded", url }]);
    expect(uploadImage).toHaveBeenCalledExactlyOnceWith(ticket, {
      bytes: new Uint8Array(bytes), contentType: "image/png", filename: "fixture.png"
    }, expect.any(AbortSignal));
    const runtimeUpload = threadOptions[0]?.uploadImage;
    expect(runtimeUpload).toBeTypeOf("function");
    await expect(runtimeUpload?.(path)).resolves.toMatchObject({ status: "rejected", reason: "closed" });
  });

  it.each([false, true])("includes the status tool across a switch and on the next Gemini turn (recheck: %s)", async (supportsRecheck) => {
    const { claude, ticket, api, calls, inputs, outputSchemas, route, run } = await fixture();
    ticket.supports_recheck = supportsRecheck;
    ticket.endpoints.status_update = statusUpdateBinding;
    await claude.bindResult({ ...ticket, ticket_id: "earlier-ticket" }, "prior-claude", { success: true, comment_id: "earlier-claude" });
    vi.mocked(api.getHistory).mockResolvedValue({ conversation: claude.reference("prior-claude") });
    const gemini = route("gemini");
    const { result } = run([
      route("claude", { followUp: "Add the release date." }),
      route("gemini", { followUp: "Add the release link." }),
      gemini
    ]);

    await expect(result).resolves.toMatchObject({ status: "completed" });
    expect(calls).toEqual(["resume prior-claude", "close claude", "start gemini-fresh", "close gemini"]);
    expect(inputs[0]).toContain("post_status_update");
    expect(inputs[1]).toContain("Add the release date.");
    expect(inputs[1]).toContain("post_status_update");
    expect(inputs[2]).toContain("Add the release link.");
    expect(inputs[2]).toContain("post_status_update");
    expect(inputs[2]?.includes('Never ask the human to reply "continue"')).toBe(supportsRecheck);
    expect(outputSchemas.slice(1)).toHaveLength(2);
    for (const schema of outputSchemas.slice(1)) {
      expect(schema).toMatchObject({
        properties: { outcome: { enum: supportsRecheck ? ["AI_DONE", "AI_NEEDS_FEEDBACK", "AI_RECHECK"] : ["AI_DONE", "AI_NEEDS_FEEDBACK"] } }
      });
    }
  });

  it("dispatches a Neon model with its original ID and resumes the provider-scoped conversation", async () => {
    const { gemini, ticket, api, calls, inputs, results, route, run } = await fixture();
    ticket.model = "gemini-4-neon-xhigh";
    vi.mocked(api.getHistory).mockResolvedValue({
      conversation: gemini.reference("prior-gemini"), context_summary: "Gemini context."
    });
    const otherProviderProbe = vi.fn(async () => ({ plan: "available" as const }));
    const { result } = run(async (signal, _cwd, model) => {
      const funding = await chooseFundingRoute({ model, ...(signal ? { signal } : {}), cursors: new Map(),
        accounts: async provider => ({ readings: [{ account: "default",
          quota: provider === "codex" ? await otherProviderProbe() : { plan: "unknown" } }] }) });
      if (funding.provider !== "gemini") throw new Error(`Unexpected provider: ${funding.provider}`);
      return route(funding.provider);
    });

    await expect(result).resolves.toMatchObject({ status: "completed" });
    expect(otherProviderProbe).not.toHaveBeenCalled();
    expect(calls).toEqual(["resume prior-gemini", "close gemini"]);
    expect(inputs[0]).toContain("Read the release requirements.");
    expect(inputs[0]).not.toContain("## Status updates");
    expect(api.reportStatusUpdate).not.toHaveBeenCalled();
    expect(results[0]).toMatchObject({
      user_message: "Finished with gemini-4-neon-xhigh.", conversation: gemini.reference("prior-gemini")
    });
  });

  it("resumes a Gemini attempt after recovering the shared task lease", async () => {
    const { gemini, store, ticket, calls, results, route, run } = await fixture();
    ticket.model = "gemini-4-neon-low";
    const previous = await store("codex", previousBoot).acquire(ticket);
    await previous.rememberRuntime?.("gemini", gemini.reference("interrupted-gemini"));
    const { result, selectRuntime } = run([route("gemini")], true);
    await expect(result).resolves.toMatchObject({ status: "completed", threadId: "interrupted-gemini" });
    expect(selectRuntime).toHaveBeenCalledWith(undefined, expect.any(String), "gemini-4-neon-low", expect.any(Object));
    expect(calls).toEqual(["resume interrupted-gemini", "close gemini"]);
    expect(results[0]).toMatchObject({ conversation: gemini.reference("interrupted-gemini") });
  });

  it("reports an agy turn failure without changing providers", async () => {
    const { ticket, calls, results, route, run } = await fixture();
    ticket.model = "gemini-4-neon-high";
    const unavailable = new WorkerError({ code: "GEMINI_UNAVAILABLE", stage: "gemini.run", message: "Could not start Antigravity." });
    const { result, selectRuntime } = run([route("gemini", { turnError: unavailable }), route("codex")]);
    await expect(result).resolves.toMatchObject({ status: "failed" });
    expect(selectRuntime).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(["start gemini-fresh", "close gemini"]);
    expect(results[0]).toMatchObject({ error: { code: "GEMINI_UNAVAILABLE" } });
  });
});

describe("automatic runtime routing at turn boundaries", () => {
  it("explains a fresh conversation on another provider when the task's model runs there", async () => {
    const { calls, inputs, route, run } = await fixture();
    const { result } = run([route("claude")]);
    await expect(result).resolves.toMatchObject({ status: "completed" });
    expect(calls[0]).toBe("start claude-fresh");
    expect(inputs[0]).toMatch(/^# Provider change\nContinued on Claude because the task's selected model runs there; the earlier conversation was on Codex\./);
    expect(inputs[0]).toContain("Previously verified staging.");
  });

  it("uses one claim and continues from the previous handoff when switching providers", async () => {
    const { codex, claude, ticket, api, calls, inputs, results, route, run } = await fixture();
    const first = route("codex", { followUp: "Add the staging summary." });
    const second = route("claude", { followUp: "Add the release link." });
    const last = { ...route("codex", { thread: "codex-credits" }), label: "Codex credits" };
    const { local, result, selectRuntime } = run([first, second, last]);
    await expect(result).resolves.toEqual({ status: "completed", threadId: "codex-credits" });
    expect(api.markTaken).toHaveBeenCalledTimes(1);
    expect(selectRuntime).toHaveBeenCalledTimes(3);
    expect(calls).toEqual([
      "resume prior-codex", "close codex", "start claude-fresh", "close claude", "start codex-credits", "close codex"
    ]);
    // Each switch tells the runtime why the task moved and asks it to tell the person.
    expect(inputs[0]).not.toContain("# Provider change");
    expect(inputs[1]).toContain("# Provider change\nContinued on Claude because the task's selected model runs there; the earlier conversation was on Codex. Current route: Claude plan.");
    expect(inputs[1]).toContain("Start user_message with one short sentence telling the person that this reply continued on Claude and why.");
    expect(inputs[2]).toContain("Continued on Codex because the task's selected model runs there; the earlier conversation was on Claude. Current route: Codex credits.");
    expect(local.snapshot()[0]?.activity.filter(entry => entry.kind === "runtime.switched")).toHaveLength(2);
    expect(inputs[1]).toContain("Previously verified staging.");
    expect(inputs[1]).toContain("Completed fixture step on prior-codex.");
    expect(inputs[1]).toContain("Add the staging summary.");
    expect(inputs[2]).toContain("Completed fixture step on claude-fresh.");
    expect(inputs[2]).toContain("Add the release link.");
    expect(results).toEqual([expect.objectContaining({
      conversation: codex.reference("codex-credits"), input_revision: 3, status: "completed"
    })]);
    expect(await claude.resolve({ ...ticket, ticket_id: "another-ticket" }, {})).toBe("claude-fresh");
    expect(local.snapshot()[0]).toMatchObject({
      worker_type: "codex", model: "gpt-5.6-sol", thread_id: "codex-credits",
      activity: expect.arrayContaining([
        expect.objectContaining({ kind: "runtime.selected", text: "Claude plan" }),
        expect.objectContaining({ kind: "runtime.selected", text: "Codex credits" })
      ])
    });
  });

  it("creates a Claude conversation from durable context when the saved provider is Codex", async () => {
    const { claude, calls, inputs, results, route, run } = await fixture();
    const { local, result } = run([route("claude")]);
    await expect(result).resolves.toEqual({ status: "completed", threadId: "claude-fresh" });
    expect(calls).toEqual(["start claude-fresh", "close claude"]);
    expect(inputs[0]).toContain("Read the release requirements.");
    expect(inputs[0]).toContain("Previously verified staging.");
    expect(local.snapshot()[0]).toMatchObject({ worker_type: "claude", model: "sonnet" });
    expect(results[0]).toMatchObject({
      conversation: claude.reference("claude-fresh"), user_message: "Finished with sonnet."
    });
  });

  it("fails a Claude usage-limit turn instead of switching to another model", async () => {
    const { calls, results, route, run } = await fixture();
    const limit = new WorkerError({ code: "CLAUDE_USAGE_LIMIT", stage: "claude.turn", message: "Usage limit reached" });
    const { result, selectRuntime } = run([route("claude", { turnError: limit }), route("codex")]);
    await expect(result).resolves.toEqual({ status: "failed", threadId: "claude-fresh" });
    expect(selectRuntime).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(["start claude-fresh", "close claude"]);
    expect(results[0]).toMatchObject({ status: "failed", error: { code: "CLAUDE_USAGE_LIMIT" } });
  });

  it("does not start another runtime after a non-limit Claude failure", async () => {
    const { calls, results, route, run } = await fixture();
    const error = new WorkerError({ code: "CLAUDE_TURN_FAILED", stage: "claude.turn", message: "Claude Code disconnected" });
    const { result, selectRuntime } = run([route("claude", { turnError: error }), route("codex")]);
    await expect(result).resolves.toEqual({ status: "failed", threadId: "claude-fresh" });
    expect(selectRuntime).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(["start claude-fresh", "close claude"]);
    expect(results[0]).toMatchObject({ status: "failed", error: { code: "CLAUDE_TURN_FAILED" } });
  });

  it("does not start another runtime after a failed turn that may have written changes", async () => {
    const { calls, results, route, run } = await fixture();
    const { result, selectRuntime } = run([route("codex", { followUp: "Try the alternate provider.", failTurn: true }), route("claude")]);
    await expect(result).resolves.toEqual({ status: "failed", threadId: "prior-codex" });
    expect(selectRuntime).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(["resume prior-codex", "close codex"]);
    expect(results[0]).toMatchObject({ status: "failed", error: { code: "CODEX_TURN_FAILED" } });
  });

  it("saves completed work and the pending follow-up when the next quota check cannot select a provider", async () => {
    const { codex, calls, inputs, results, route, run } = await fixture();
    const hold = new WorkerError({ code: "RUNTIME_QUOTA_UNAVAILABLE", stage: "runtime.route", message: "No verified plan allowance." });
    const { result } = run([route("codex", {
      followUp: "Add the staging summary.", contextSummary: "A".repeat(100_000)
    }), hold]);
    await expect(result).resolves.toEqual({ status: "completed", threadId: "prior-codex" });
    expect(calls).toEqual(["resume prior-codex", "close codex"]);
    expect(inputs).toHaveLength(1);
    expect(results[0]).toMatchObject({
      status: "completed", outcome: "AI_NEEDS_FEEDBACK", conversation: codex.reference("prior-codex"),
      user_message: expect.stringContaining("Finished with gpt-5.6-sol."),
      context_summary: expect.stringContaining("Queued local message: Add the staging summary.")
    });
    expect(results[0]?.user_message).toContain("The queued follow-up did not start.");
    expect(results[0]?.context_summary).toHaveLength(100_000);
    expect(results[0]?.context_summary).toMatch(/<!-- tmatrix-conversation:v1:/);
  });

  it("resumes the interrupted provider's exact thread even if the server still reports a completed Codex route", async () => {
    const { claude, store, ticket, calls, inputs, results, route, run } = await fixture();
    const previous = await store("codex", previousBoot).acquire(ticket);
    await previous.rememberRuntime?.("claude", claude.reference("interrupted-claude"));
    const { result } = run([route("claude")], true);
    await expect(result).resolves.toEqual({ status: "completed", threadId: "interrupted-claude" });
    expect(calls).toEqual(["resume interrupted-claude", "close claude"]);
    expect(inputs[0]).toContain("Verify earlier side effects before acting");
    expect(results[0]).toMatchObject({ conversation: claude.reference("interrupted-claude") });
  });

  it("recovers the saved provider after another interruption before dispatch", async () => {
    const { claude, store, ticket, calls, route, run } = await fixture();
    const stalled = await store("codex", { ...previousBoot, boot: "4adc1e64-761b-481a-b125-bfe01ffcd268" }).acquire(ticket);
    await stalled.rememberRuntime?.("claude", claude.reference("interrupted-claude"));
    const second = await store("codex", previousBoot).acquire(ticket);
    expect(second.recoveredAttempt?.conversation).toEqual(claude.reference("interrupted-claude"));

    const { result } = run([route("claude")], true);
    await expect(result).resolves.toEqual({ status: "completed", threadId: "interrupted-claude" });
    expect(calls).toEqual(["resume interrupted-claude", "close claude"]);
  });

  it("allows a new ticket to switch providers after recovering an older ticket's stale task lock", async () => {
    const { codex, store, ticket, calls, route, run } = await fixture();
    const previous = await store("codex", previousBoot).acquire({ ...ticket, ticket_id: "prior-ticket" });
    await previous.rememberRuntime?.("codex", codex.reference("prior-codex"));
    const { result } = run([route("claude")]);
    await expect(result).resolves.toEqual({ status: "completed", threadId: "claude-fresh" });
    expect(calls).toEqual(["start claude-fresh", "close claude"]);
  });

  it("declines ambiguous recovery on a different provider before sending the ticket prompt", async () => {
    const { store, ticket, calls, results, route, run } = await fixture();
    const previous = await store("codex", previousBoot).acquire(ticket);
    await previous.rememberRuntime?.("codex");
    const { result } = run([route("claude")], true);
    await expect(result).resolves.toEqual({ status: "failed" });
    expect(calls).toEqual([]);
    expect(results[0]).toMatchObject({ status: "failed", error: { code: "RUNTIME_RECOVERY_PROVIDER_CHANGED" } });
  });

  it("does not continue on a replacement thread during interrupted-run recovery", async () => {
    const { codex, store, ticket, calls, results, route, run } = await fixture();
    const previous = await store("codex", previousBoot).acquire(ticket);
    await previous.rememberRuntime?.("codex", codex.reference("interrupted-codex"));
    const { result } = run([route("codex", { replacementOnResume: "another-codex" })], true);
    await expect(result).resolves.toEqual({ status: "failed" });
    expect(calls).toEqual(["resume interrupted-codex", "close codex"]);
    expect(results[0]).toMatchObject({ status: "failed", error: { code: "RUNTIME_RECOVERY_UNVERIFIED" } });
  });

  it("keeps the task lease when the old runtime cannot confirm its teardown", async () => {
    const { claude, ticket, calls, results, route, run } = await fixture();
    const { result } = run([route("codex", { followUp: "Add the staging link.", failClose: true }), route("claude")]);
    await expect(result).resolves.toEqual({ status: "failed", threadId: "prior-codex" });
    expect(calls).toEqual(["resume prior-codex", "close codex"]);
    await expect(claude.acquire(ticket, AbortSignal.timeout(50))).rejects.toMatchObject({ name: "AbortError" });
    expect(results[0]).toMatchObject({ status: "failed", error: { code: "CODEX_RUN_FAILED" } });
  });
});
