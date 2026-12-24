import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGeminiActivity } from "../src/adapters/gemini/activity.js";
import adapter from "../src/adapters/gemini/index.js";
import { createGeminiRuntime } from "../src/adapters/gemini/runtime.js";
import * as uploadMcp from "../src/image-upload-mcp.js";
import type { RuntimeThreadOptions, ThreadLike, WorkerThreadEvent } from "../src/runtime-adapter.js";

const originalId = "12345678-1234-4234-8234-123456789abc";
const newId = "12345678-1234-4234-8234-123456789def";
const model = "gemini-4-neon-high";
const handoff = { outcome: "AI_DONE", context_summary: "Durable state", user_message: "Finished." };
const outputSchema = { type: "object", properties: { outcome: { type: "string" } } };
const cli = String.raw`#!/usr/bin/env node
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
const flag = key => args.includes(key) ? args[args.indexOf(key) + 1] : undefined;
const requested = flag("--conversation");
const [scenario, lingers] = process.env.FIXTURE_SCENARIO.split(":");
const id = requested && scenario === "lost" ? process.env.NEW_ID : requested ?? process.env.ORIGINAL_ID;
const record = data => appendFileSync("calls", JSON.stringify(data) + "\n");
const emit = data => console.log(JSON.stringify(data));
record({ args, pid: process.pid, cwd: process.cwd(), queueKeyPresent: Boolean(process.env.API_KEY) });
if (scenario === "auth" || scenario === "invalid-model") {
  const reason = scenario === "auth" ? "authentication required" : "invalid model selection";
  emit({ event: "result", result: {
    conversation_id: "", status: "ERROR", response: "", error: reason + ": synthetic private diagnostic"
  } });
  process.exitCode = 1;
} else if (scenario === "error-text") {
  emit({ event: "init", conversation_id: id, init: { model: flag("--model") } });
  for await (const line of createInterface({ input: process.stdin })) {
    record({ input: JSON.parse(line) });
    emit({ event: "result", result: { conversation_id: id, status: "ERROR", response: "", error: process.env.FIXTURE_ERROR } });
    process.exitCode = 1;
  }
} else if (scenario === "unusable-executable" || scenario === "missing-wrapped-executable") {
  process.exitCode = scenario === "unusable-executable" ? 126 : 127;
} else if (scenario === "stalled-startup") {
  setInterval(() => {}, 1000);
} else {
if (scenario === "live") emit({ event: "step_update", step_update: {
  conversation_id: id, step_index: 0, step_type: "agent_response", state: "DONE", text_delta: "before init"
} });
emit({ event: "init", conversation_id: id, init: { model: flag("--model") } });
for await (const line of createInterface({ input: process.stdin })) {
  const addedDir = flag("--add-dir");
  const staged = addedDir ? readdirSync(addedDir) : [];
  const attachments = staged.filter(name => name !== ".agents");
  let mcp;
  if (staged.includes(".agents")) {
    const config = JSON.parse(readFileSync(join(addedDir, ".agents", "mcp_config.json"), "utf8"));
    mcp = {};
    for (const [name, server] of Object.entries(config.mcpServers)) {
      if (server.command) { mcp[name] = { stdio: server }; continue; }
      const params = {
        "tmatrix-status": { name: "post_status_update", arguments: { text: "Uploading screenshot" } },
        "tmatrix-upload": { name: "upload_image", arguments: { path: join(addedDir, "image-1.png") } },
        "tmatrix-tasks": { name: "edit_task", arguments: { type: "create_task", title: "Follow up", project: "RENEW" } },
        "tmatrix-permission": { name: "request_permission", arguments: { message: "Queue 30 renewal tasks.", ai_runs: 30 } }
      }[name];
      // Servers TMatrix does not own (ticket mcp_servers) are listed the way agy discovers their tools.
      const response = await fetch(server.serverUrl, {
        method: "POST",
        headers: { ...server.headers, "Content-Type": "application/json" },
        body: JSON.stringify(params
          ? { jsonrpc: "2.0", id: 1, method: "tools/call", params }
          : { jsonrpc: "2.0", id: 1, method: "tools/list" })
      });
      const receipt = await response.json();
      mcp[name] = params
        ? { url: server.serverUrl, receipt: JSON.parse(receipt.result.content[0].text) }
        : { url: server.serverUrl, tools: receipt.result.tools.map(tool => tool.name) };
    }
  }
  record({
    input: JSON.parse(line),
    ...(attachments.length ? { staged: attachments, image: readFileSync(join(addedDir, attachments[0]), "utf8") } : {}),
    ...(mcp ? { mcp } : {})
  });
  if (scenario === "cancel") setInterval(() => {}, 1000);
  if (scenario === "truncated" || scenario === "cancel") continue;
  emit({ event: "step_update", step_update: { text_delta: "private activity", thinking_delta: "private reasoning" } });
  if (scenario === "live") {
    const step = (step_index, fields) => emit({ event: "step_update", step_update: { conversation_id: id, step_index, ...fields } });
    step(1, { step_type: "agent_response", state: "ACTIVE", text_delta: "Checking", thinking_delta: "private reasoning" });
    step(1, { step_type: "agent_response", state: "DONE", text_delta: " files.\n" });
    step(2, { step_type: "tool", state: "ACTIVE", tool_name: "run_command", tool_info: {
      parameters: { CommandLine: "echo probe-ok", toolSummary: "Check command output" }
    } });
    step(2, { step_type: "tool", state: "DONE", tool_info: { output: "Command exited with code 0.\r\nprobe-ok\r\n" } });
    step(3, { step_type: "agent_response", state: "DONE", text_delta: process.env.HANDOFF });
    setInterval(() => {}, 1000);
    continue;
  }
  emit({ event: "result", result: {
    conversation_id: scenario === "wrong-result" ? process.env.NEW_ID : id,
    status: scenario === "vendor-error" ? "ERROR" : scenario === "waiting" ? "WAITING" : "SUCCESS",
    response: "private raw response",
    ...(scenario === "unstructured" || scenario === "denied" ? {} : { structured_output: JSON.parse(process.env.HANDOFF) }),
    ...(scenario === "denied" ? { denied_actions: [{ action: "command", display_name: "Synthetic private tool detail" }] } : {}),
    ...(scenario === "vendor-error" ? { error: "synthetic private diagnostic ".repeat(20) } : {}),
    usage: { input_tokens: 15, cache_read_tokens: 7, output_tokens: 20, thinking_tokens: 4 }
  } });
}
if (scenario === "nonzero" || scenario === "vendor-error") process.exitCode = 1;
}
if (scenario === "linger-closed-output") {
  const { closeSync } = await import("node:fs");
  closeSync(1);
}
if (lingers || scenario === "linger" || scenario === "linger-closed-output") {
  setInterval(() => {}, 1000);
}
`;

describe("Gemini step activity", () => {
  function steps() {
    const activity = createGeminiActivity(originalId);
    return (fields: Record<string, unknown>) => [...activity.handle({ event: "step_update", step_update: fields })];
  }

  it("buffers assistant deltas by step and excludes unrelated and non-visible activity", () => {
    const step = steps();
    const active = { step_type: "agent_response", state: "ACTIVE" };
    const done = { step_type: "agent_response", state: "DONE" };
    expect(step({ ...active, step_index: 1, text_delta: " Checking", thinking_delta: "private" })).toEqual([]);
    expect(step({ ...active, step_index: 2, text_delta: "Running" })).toEqual([]);
    expect(step({ ...active, step_index: 1, conversation_id: newId, text_delta: " other conversation" })).toEqual([]);
    expect(step({ ...done, step_index: 1, conversation_id: originalId, text_delta: " files.\n" })).toEqual([
      { type: "local.activity", kind: "gemini.assistant", text: "Checking files." }
    ]);
    expect(step({ ...done, step_index: 2, text_delta: " checks." })).toEqual([
      { type: "local.activity", kind: "gemini.assistant", text: "Running checks." }
    ]);
    expect(step({ ...done, step_index: 2, text_delta: " \n", thinking_delta: "private" })).toEqual([]);
    expect(step({ ...active, step_index: 3, text_delta: "aborted commentary" })).toEqual([]);
    expect(step({ ...done, state: "CANCELLED", step_index: 3 })).toEqual([]);
    expect(step({ ...done, step_index: 3 })).toEqual([]);
    for (const step_type of [undefined, "user_input", "system_message", "finish", "unknown"]) {
      expect(step({ ...done, step_index: 4, step_type, text_delta: "private" })).toEqual([]);
    }
    expect(step({ ...done, step_index: "4", text_delta: "invalid" })).toEqual([]);
    expect([...createGeminiActivity().handle(null)]).toEqual([]);
  });

  it("suppresses complete, partial, fenced and oversized structured handoffs", () => {
    const step = steps();
    const text = (index: number, state: string, text_delta: string) =>
      step({ step_type: "agent_response", step_index: index, state, text_delta });
    expect(text(1, "ACTIVE", '{"context_')).toEqual([]);
    expect(text(1, "DONE", 'summary":"private"}')).toEqual([]);
    expect(text(2, "DONE", JSON.stringify(handoff))).toEqual([]);
    expect(text(3, "DONE", '```json\n{"context_summary":"unfinished')).toEqual([]);
    expect(text(4, "ACTIVE", `{"info":"${"x".repeat(16_000)}`)).toEqual([]);
    expect(text(4, "DONE", '","context_summary":"private"}')).toEqual([]);
    expect(text(5, "DONE", "x".repeat(16_000))).toEqual([
      { type: "local.activity", kind: "gemini.assistant", text: "x".repeat(16_000) }
    ]);
  });

  it("identifies a secret tool inside a generic tool call", () => {
    const step = steps();
    const tool = { step_type: "tool", step_index: 1, tool_name: "call_mcp_tool" };
    const parameters = { ToolName: "send_secret", Arguments: { value: "fixture-secret-value" } };
    expect(step({ ...tool, state: "ACTIVE", tool_info: { parameters } })).toEqual([
      { type: "local.activity", kind: "gemini.tool", text: "send_secret [redacted]" }
    ]);
    expect(step({ ...tool, state: "ERROR", tool_info: { output: "rejected fixture-secret-value" } })).toEqual([
      { type: "local.activity", kind: "gemini.output.failed", text: "send_secret failed [redacted]" }
    ]);
  });

  it("shows start and output once per tool, including tools first seen on completion", () => {
    const step = steps();
    const command = {
      step_index: 1, step_type: "tool", state: "ACTIVE", tool_name: "run_command",
      tool_info: { name: "other_name", parameters: { CommandLine: "echo probe-ok" } }
    };
    expect(step(command)).toEqual([{ type: "local.activity", kind: "gemini.tool", text: "$ echo probe-ok" }]);
    expect(step(command)).toEqual([]);
    const finished = { step_index: 1, step_type: "tool", state: "DONE", tool_info: { output: "line one\r\nline two\r\n" } };
    expect(step(finished)).toEqual([{
      type: "local.activity", kind: "gemini.output", text: "run_command result\nline one\nline two"
    }]);
    expect(step(finished)).toEqual([]);
    expect(step(command)).toEqual([]);
    expect(step({ ...finished, step_index: 2, tool_info: { name: "read_file", parameters: { Path: "/project/file" } } }))
      .toEqual([
        { type: "local.activity", kind: "gemini.tool", text: "Read /project/file" },
        { type: "local.activity", kind: "gemini.output", text: "read_file result (no output)" }
      ]);
    expect(step({ ...finished, step_index: 3, tool_name: "finish" })).toEqual([]);
  });

  it("labels parallel tool results with their own tool names", () => {
    const step = steps();
    const tool = { step_type: "tool", state: "ACTIVE" };
    step({ ...tool, step_index: 1, tool_name: "read_file" });
    step({ ...tool, step_index: 2, tool_name: "run_command" });
    expect(step({ ...tool, step_index: 2, state: "FAILED", error: "Command failed\r\nSee log" })).toEqual([
      { type: "local.activity", kind: "gemini.output.failed", text: "run_command failed\nCommand failed\nSee log" }
    ]);
    expect(step({ ...tool, step_index: 1, state: "DONE", tool_info: { output: "File contents" } })).toEqual([
      { type: "local.activity", kind: "gemini.output", text: "read_file result\nFile contents" }
    ]);
    expect(step({ ...tool, step_index: 3, state: "CANCELLED", tool_name: "search_web" }).at(-1)).toEqual(
      { type: "local.activity", kind: "gemini.output.failed", text: "search_web failed (no output)" }
    );
  });

  it("keeps secret tool steps redacted when later updates omit or change their name", () => {
    const step = steps();
    const tool = { step_type: "tool", state: "ACTIVE" };
    const fixture = "synthetic value with spaces";
    const name = "mcp_tzudo_send_secret";
    expect(step({ ...tool, step_index: 1, tool_name: name, tool_info: { parameters: { anyField: fixture } } }))
      .toEqual([{ type: "local.activity", kind: "gemini.tool", text: `${name} [redacted]` }]);
    expect(step({ ...tool, step_index: 2, tool_info: { name: "send_secret", parameters: { anyField: fixture } } }))
      .toEqual([{ type: "local.activity", kind: "gemini.tool", text: "send_secret [redacted]" }]);
    expect(step({ ...tool, step_index: 1, state: "DONE", tool_info: { output: fixture } }))
      .toEqual([{ type: "local.activity", kind: "gemini.output", text: `${name} result [redacted]` }]);
    expect(step({ ...tool, step_index: 2, state: "FAILED", tool_name: "mcp_call", error: fixture }))
      .toEqual([{ type: "local.activity", kind: "gemini.output.failed", text: "send_secret failed [redacted]" }]);
    expect(step({ ...tool, step_index: 3, state: "DONE", tool_name: "mcp_call", tool_info: {
      name: "mcp__tzudo__send_secret", parameters: { anyField: fixture }, error: fixture
    } })).toEqual([
      { type: "local.activity", kind: "gemini.tool", text: "mcp__tzudo__send_secret [redacted]" },
      { type: "local.activity", kind: "gemini.output.failed", text: "mcp__tzudo__send_secret failed [redacted]" }
    ]);
  });

  it("renders todo markers and suppresses todo output", () => {
    const step = steps();
    const todos = {
      step_index: 1, state: "ACTIVE", step_type: "tool", tool_name: "update_steps",
      tool_info: { parameters: { steps: ["done", "completed", "in_progress", "pending", "skipped", "failed"]
        .map(status => ({ status, title: status })) }, output: "Private tool output" }
    };
    expect(step(todos)).toEqual([{ type: "local.activity", kind: "gemini.todo",
      text: "[x] done\n[x] completed\n[~] in_progress\n[ ] pending\n[-] skipped\n[!] failed" }]);
    expect(step({ ...todos, state: "DONE" })).toEqual([]);
    expect(step({ ...todos, step_index: 2, state: "DONE", tool_info: { parameters: { steps: [{ title: "Invalid" }] } } }))
      .toEqual([{ type: "local.activity", kind: "gemini.tool", text: 'update_steps {"steps":[{"title":"Invalid"}]}' }]);
  });

  it.each([
    { state: "ERROR" },
    { state: "FAILED" },
    { state: "CANCELLED" },
    { tool_info: { is_error: true } },
    { error: "Tool error" },
    { tool_info: { output: "before\r\nCommand exited with code 10." } }
  ])("marks failed tool output for %j", overrides => {
    expect(steps()({ step_index: 1, step_type: "tool", tool_name: "run_command", state: "DONE", ...overrides })
      .map(event => event.type === "local.activity" && event.kind)).toEqual(["gemini.tool", "gemini.output.failed"]);
  });

  it.each([
    ["run_command", { CommandLine: "pwd", toolSummary: "Show working directory" }, "$ pwd\n# Show working directory"],
    ["read_file", { Path: "/path", StartLine: 1, EndLine: 80 }, "Read /path#L1-80"],
    ["read_file", { Path: "/path", StartLine: 4 }, "Read /path#L4"],
    ["read_file", { Path: "/path", EndLine: 80 }, "Read /path#L1-80"],
    ["write_file", { Path: "example.ts", Content: "one\ntwo" }, "Write example.ts (2 lines)"],
    ["edit_file", { Path: "example.ts", Target: "old\nline", Replacement: "new\nline" },
      "Edit example.ts\n- old\n- line\n+ new\n+ line"],
    ["edit_file", { Path: "example.ts", Edits: [{ Target: "a", Replacement: "b" }, { Target: "c", Replacement: "d" }] },
      "Edit example.ts (2 changes)"],
    ["edit_file", { Path: "example.ts", Target: "remove me", Replacement: "" }, "Edit example.ts\n- remove me"],
    ["search_web", { Query: "weather" }, "Search the web weather"],
    ["invoke_subagent", { Role: "Reviewer", TypeName: "code-review", Prompt: "Review the patch" },
      "Invoke subagent Reviewer (code-review)\nReview the patch"],
    ["invoke_subagent", { TypeName: "code-review" }, "Invoke subagent code-review"],
    ["manage_task", { Action: "update", TaskId: "task-1" }, "Manage task update task-1"],
    ["schedule", { CronExpression: "0 9 * * *", DurationSeconds: 3600, Prompt: "Check again" },
      "Schedule 0 9 * * * (3600s)\nCheck again"],
    ["unrecognized_tool", { example: "value" }, 'unrecognized_tool {"example":"value"}'],
    ["unrecognized_tool", {}, "unrecognized_tool"]
  ])("describes %s concisely", (name, parameters, text) => {
    expect(steps()({ step_index: 1, step_type: "tool", state: "ACTIVE", tool_info: { name, parameters } }))
      .toEqual([{ type: "local.activity", kind: "gemini.tool", text }]);
  });

  it("bounds tool descriptions and result previews", () => {
    const step = steps();
    const start = { step_index: 1, step_type: "tool", state: "ACTIVE", tool_name: "run_command" };
    const result = { ...start, state: "DONE" };
    expect(step({ ...start, tool_info: { parameters: { CommandLine: "c".repeat(2000) } } })).toEqual([
      { type: "local.activity", kind: "gemini.tool", text: `$ ${"c".repeat(1197)}…` }
    ]);
    expect(step({ ...result, tool_info: { output: "a".repeat(2000) } })).toEqual([
      { type: "local.activity", kind: "gemini.output", text: `run_command result\n${"a".repeat(1499)}…` }
    ]);
    expect(step({ ...result, step_index: 2, tool_info: { output: `${"output\n".repeat(40)}hidden` } }).at(-1)).toEqual(
      { type: "local.activity", kind: "gemini.output", text: `run_command result\n${"output\n".repeat(29)}…` }
    );
    expect(step({ ...start, step_index: 3, tool_name: "custom", tool_info: { parameters: { text: "a".repeat(2000) } } }))
      .toEqual([{ type: "local.activity", kind: "gemini.tool", text: `custom {"text":"${"a".repeat(1183)}…` }]);
  });
});

describe.skipIf(process.platform === "win32")("Gemini Antigravity runtime", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function fixture(scenario = "normal", userInstall = false, afterResultExitMs?: number, fixtureError = "") {
    const dir = await mkdtemp(join(tmpdir(), "tmatrix-gemini-test-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const executable = join(dir, "fake-agy.mjs");
    await writeFile(executable, cli, { mode: 0o700 });
    const bin = join(dir, "bin");
    await mkdir(bin);
    await symlink(process.execPath, join(bin, "node"));
    const home = join(dir, "home");
    if (userInstall) {
      const userBin = join(home, ".local", "bin");
      await mkdir(userBin, { recursive: true });
      await symlink(executable, join(userBin, "agy"));
    }
    const warn = vi.fn();
    const context = {
      environment: {
        HOME: home,
        PATH: bin,
        ...(userInstall ? {} : { TMATRIX_AGY_PATH: executable }),
        API_KEY: "synthetic queue credential",
        FIXTURE_SCENARIO: scenario,
        FIXTURE_ERROR: fixtureError,
        ORIGINAL_ID: scenario === "lost" ? newId : originalId,
        NEW_ID: newId,
        HANDOFF: JSON.stringify(handoff)
      },
      logger: { warn, error() {} }
    };
    const runtime = afterResultExitMs === undefined
      ? adapter.create(context)
      : createGeminiRuntime(context, executable, afterResultExitMs);
    cleanups.push(() => runtime.close());
    const options: RuntimeThreadOptions = {
      model,
      modelReasoningEffort: "high",
      serviceTier: "default",
      workingDirectory: dir,
      sandboxMode: "danger-full-access",
      approvalPolicy: "never",
      networkAccessEnabled: true,
      threadName: "Gemini fixture conversation"
    };
    const calls = async () => (await readFile(join(dir, "calls"), "utf8"))
      .trimEnd().split("\n").map(line => JSON.parse(line));
    return { runtime, options, calls, warn };
  }

  async function collect(
    thread: ThreadLike,
    input = "Original prompt",
    turn: Parameters<ThreadLike["runStreamed"]>[1] = { outputSchema }
  ): Promise<WorkerThreadEvent[]> {
    const result: WorkerThreadEvent[] = [];
    for await (const event of (await thread.runStreamed(input, turn)).events) result.push(event);
    return result;
  }

  it("streams local Gemini commentary and tools while the child is still working", async () => {
    const { runtime, options } = await fixture("live");
    const { events } = await runtime.startThread(options).runStreamed("Prompt", { outputSchema });
    await expect(events.next()).resolves.toMatchObject({ value: { type: "thread.started" } });
    await expect(events.next()).resolves.toMatchObject({ value: { type: "turn.started" } });
    for (const [kind, text] of [
      ["gemini.assistant", "Checking files."],
      ["gemini.tool", "$ echo probe-ok\n# Check command output"],
      ["gemini.output", "run_command result\nCommand exited with code 0.\nprobe-ok"]
    ]) {
      await expect(events.next()).resolves.toEqual({ value: { type: "local.activity", kind, text }, done: false });
    }
    await events.return(undefined);
  }, 2000);

  it.each(["linger", "linger-closed-output"])("stops %s after its successful result", async scenario => {
    const { runtime, options, calls, warn } = await fixture(scenario, false, 30);
    expect((await collect(runtime.startThread(options))).at(-1)?.type).toBe("turn.completed");
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      { event: "gemini.stopped_after_result" },
      "Antigravity CLI stayed open after its final result; stopping it"
    );
    const [launch] = await calls();
    expect(() => process.kill(launch.pid, 0)).toThrow();
  }, 2000);

  it.each([
    ["auth", "Antigravity CLI authentication failed. Check the worker account's agy sign-in or API credentials."],
    ["invalid-model", "Antigravity CLI rejected the configured model. Run agy models as the worker account and select a listed model ID."],
    ["waiting", "Antigravity CLI is waiting for input. Check the worker account's native agy permissions and provide any required context before retrying."],
    ["denied", "Antigravity CLI denied a tool call that needed approval. Check the worker account's agy permissions before retrying."],
    ["vendor-error", "Antigravity CLI ended the turn with an error"]
  ])("preserves the exact %s error after stopping a lingering child", async (scenario, message) => {
    const { runtime, options, warn } = await fixture(`${scenario}:linger`, false, 30);
    await expect(collect(runtime.startThread(options))).rejects.toHaveProperty("message", message);
    expect(warn).toHaveBeenCalledWith({ event: "gemini.stopped_after_result" }, expect.any(String));
  });

  async function failWith(error: string) {
    const { runtime, options } = await fixture("error-text", false, undefined, error);
    return collect(runtime.startThread(options));
  }

  it.each([
    "Your AI credits balance is too low to continue.",
    "You've reached your weekly quota limit. Resets in 3h12m.",
    "You have exhausted your quota on this model.",
    "Individual quota reached",
    "third-party quota reached",
    "Your organization's prepaid balance is insufficient. Contact your administrator to add funds.",
    "RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota)."
  ])("reports %s as a Gemini usage limit", async error => {
    await expect(failWith(error)).rejects.toMatchObject({
      code: "GEMINI_USAGE_LIMIT", stage: "gemini.turn",
      message: "Antigravity CLI reported that its usage limit was reached."
    });
  });

  it.each([
    "There was a network issue connecting to the server.",
    "NOT_FOUND (code 404): Requested entity was not found.",
    "UNAVAILABLE (code 503): No capacity available for model.",
    "write failed: Disk quota exceeded"
  ])("keeps %s a generic turn failure", async error => {
    await expect(failWith(error)).rejects.toMatchObject({
      code: "GEMINI_TURN_FAILED", message: "Antigravity CLI ended the turn with an error"
    });
  });

  it("logs only metadata for a failed turn without changing its error message", async () => {
    const { runtime, options, warn } = await fixture("vendor-error");
    await expect(collect(runtime.startThread(options))).rejects.toHaveProperty(
      "message", "Antigravity CLI ended the turn with an error"
    );
    expect(warn).toHaveBeenCalledExactlyOnceWith({
      event: "gemini.turn_error",
      exit_code: 1
    }, "Antigravity CLI ended the turn with an error");
  });

  it("runs the pinned model in the selected cwd and emits only the completed structured handoff", async () => {
    const { runtime, options, calls } = await fixture();
    const thread = runtime.startThread(options);
    const events = await collect(thread);
    expect(events).toEqual([
      { type: "thread.started", thread_id: originalId },
      { type: "turn.started" },
      { type: "item.completed", item: { id: expect.any(String), type: "agent_message", text: JSON.stringify(handoff) } },
      { type: "turn.completed", usage: {
        input_tokens: 15, cached_input_tokens: 7, cache_write_input_tokens: 0,
        output_tokens: 20, reasoning_output_tokens: 4
      } }
    ]);
    const [launch, prompt] = await calls();
    expect(launch).toMatchObject({ cwd: options.workingDirectory, queueKeyPresent: false, args: [
      "--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands",
      "--dangerously-skip-permissions", "--model", model, "--json-schema", JSON.stringify(outputSchema)
    ] });
    expect(prompt).toEqual({ input: { event: "user", message: { content: "Original prompt" } } });
    expect((await collect(thread, "Next revision"))[0]).toEqual({ type: "thread.started", thread_id: originalId });
    expect((await calls())[2].args).toContain(originalId);
  });

  it("denies agy file writes and mutating commands only in answer-only runs", async () => {
    const { runtime, options, calls } = await fixture();
    await collect(runtime.startThread({ ...options, sandboxMode: "read-only" }));
    const [launch] = await calls();
    const args: string[] = launch.args;
    expect(args).toContain("--dangerously-skip-permissions");
    const settings = JSON.parse(args[args.indexOf("--settings") + 1]!);
    expect(settings.permissions.deny).toEqual(expect.arrayContaining([
      "write_file(*)", "command(git commit)", "command(git push)", "command(gh pr create)", "command(gh pr merge)", "command(rm)"
    ]));
    expect(settings.permissions.deny).not.toContain("command(git log)");
  });

  it("lets agy select the configured orchestrator model without overriding its effort", async () => {
    const { runtime, options, calls } = await fixture();
    const orchestrator = "gemini-pro-orchestrator-neon";
    const thread = runtime.startThread({ ...options, model: orchestrator, modelReasoningEffort: "max" });
    expect((await collect(thread)).at(-1)?.type).toBe("turn.completed");
    const [launch] = await calls();
    expect(launch.args).toEqual(expect.arrayContaining(["--model", orchestrator]));
    expect(launch.args).not.toContain("--effort");
  });

  it("runs an agy symlink in the worker's user bin when its service PATH omits that directory", async () => {
    const { runtime, options, calls } = await fixture("normal", true);
    expect((await collect(runtime.startThread(options))).at(-1)?.type).toBe("turn.completed");
    expect((await calls())[0]).toMatchObject({ cwd: options.workingDirectory });
  });

  it("reports an actionable error if agy is missing or the override is relative", () => {
    const logger = { warn() {}, error() {} };
    for (const environment of [
      { PATH: ".", HOME: "relative-home" },
      { PATH: dirname(process.execPath), TMATRIX_AGY_PATH: "./fake-agy.mjs" }
    ]) {
      expect(() => adapter.create({ environment, logger })).toThrow(/set TMATRIX_AGY_PATH to the absolute path/);
    }
  });

  it("uses the durable input only after explicit resume initializes a different ID", async () => {
    const { runtime, options, calls } = await fixture("lost");
    const rebuild = vi.fn(async () => "Durable history and new prompt");
    const thread = runtime.resumeThread!(originalId, options);
    expect((await collect(thread, "Revision without durable history", { outputSchema, missingConversationInput: rebuild }))[0])
      .toEqual({ type: "thread.started", thread_id: newId });
    const [resume, fresh, prompt] = await calls();
    expect(rebuild).toHaveBeenCalledOnce();
    expect(resume.args).toEqual(expect.arrayContaining(["--conversation", originalId]));
    expect(fresh.args).not.toContain("--conversation");
    expect(prompt.input.message.content).toBe("Durable history and new prompt");
  });

  it("does not send existing revision input to an unrecognized fresh conversation", async () => {
    const { runtime, options, calls } = await fixture("lost");
    await expect(collect(runtime.resumeThread!(originalId, options))).rejects.toThrow("could not be found");
    expect(await calls()).toHaveLength(1);
  });

  it.each(["truncated", "unstructured", "nonzero", "wrong-result", "vendor-error", "auth"])(
    "rejects %s output without emitting a handoff or leaking diagnostics",
    async (scenario) => {
      const { runtime, options } = await fixture(scenario);
      const events: WorkerThreadEvent[] = [];
      const run = async () => {
        for await (const event of (await runtime.startThread(options).runStreamed("Prompt", { outputSchema })).events) {
          events.push(event);
        }
      };
      await expect(run()).rejects.toThrow(scenario === "auth" ? "authentication failed" : /^Antigravity CLI /);
      expect(events.every(event => event.type === "thread.started" || event.type === "turn.started")).toBe(true);
    }
  );

  it.each([
    ["invalid-model", /Run agy models/],
    ["unusable-executable", /TMATRIX_AGY_PATH/],
    ["missing-wrapped-executable", /TMATRIX_AGY_PATH/],
    ["waiting", /waiting for input/],
    ["denied", /^Antigravity CLI denied a tool call that needed approval/]
  ] as const)("provides actionable diagnostics for %s", async (scenario, hint) => {
    const { runtime, options } = await fixture(scenario);
    const run = collect(runtime.startThread(options));
    await expect(run).rejects.toThrow(hint);
    await expect(run).rejects.not.toThrow("synthetic private diagnostic");
  });

  it("times out stalled initialization, withholds the prompt and confirms the process stopped", async () => {
    const { runtime, options, calls } = await fixture("stalled-startup");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const run = collect(runtime.startThread(options));
      const failed = expect(run).rejects.toThrow("Update agy and verify sign-in");
      await vi.waitFor(async () => expect(await calls()).toHaveLength(1));
      const [launch] = await calls();
      await vi.advanceTimersByTimeAsync(60_000);
      await failed;
      await runtime.close();
      expect(() => process.kill(launch.pid, 0)).toThrow();
    } finally {
      vi.useRealTimers();
    }
  });

  it("gates submission after init and does not send a prompt if policy changed", async () => {
    const { runtime, options, calls } = await fixture();
    const denied = new Error("The current route no longer allows submission");
    const beforeStart = vi.fn(async () => { throw denied; });
    const { events } = await runtime.startThread(options).runStreamed("Sensitive test prompt", { outputSchema, beforeStart });
    await expect(events.next()).resolves.toEqual({
      value: { type: "thread.started", thread_id: originalId },
      done: false
    });
    expect(beforeStart).not.toHaveBeenCalled();
    await expect(events.next()).rejects.toBe(denied);
    expect(beforeStart).toHaveBeenCalledOnce();
    expect(await calls()).toHaveLength(1);
  });

  it("stages only the intended attachments in a private additional workspace and preserves the prompt", async () => {
    const { runtime, options, calls } = await fixture();
    const source = join(options.workingDirectory, "example.png");
    await writeFile(source, "Fixture image bytes");
    await writeFile(join(options.workingDirectory, "unrelated.txt"), "Not an attachment");
    const thread = runtime.startThread(options);
    const { events } = await thread.runStreamed([
      { type: "text", text: "Original prompt" },
      { type: "local_image", path: source }
    ], { outputSchema });
    for await (const _event of events) { /* drain */ }
    const [launch, prompt] = await calls();
    const stagedPath = launch.args[launch.args.indexOf("--add-dir") + 1];
    expect(stagedPath).not.toBe(options.workingDirectory);
    expect(prompt.staged).toEqual(["image-1.png"]);
    expect(prompt.image).toBe("Fixture image bytes");
    expect(prompt.input.message.content).toBe(
      `Original prompt\n\nLocal image attachments (inspect these files):\n@${join(stagedPath, "image-1.png")}`
    );
    await expect(readdir(stagedPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["normal", "wrong-result"])("shares one workspace for MCP tools and attachments and cleans it up after a %s turn", async scenario => {
    const { runtime, options, calls } = await fixture(scenario);
    const source = join(options.workingDirectory, "example.png");
    await writeFile(source, "Fixture image bytes");
    const receipt = { status: "uploaded", url: "/api/uploads/images/markdown-images/task/12345678-1234-4234-8234-123456789abc.png" } as const;
    const uploadImage = vi.fn(async () => receipt);
    const thread = runtime.startThread({ ...options, uploadImage, postStatusUpdate: async () => ({ status: "posted" }) });
    const { events } = await thread.runStreamed([
      { type: "text", text: "Upload the fixture image" }, { type: "local_image", path: source }
    ], { outputSchema });
    const drain = async () => { for await (const _event of events) { /* drain */ } };
    if (scenario === "normal") await drain();
    else await expect(drain()).rejects.toThrow("returned an invalid result");

    const [launch, prompt] = await calls();
    expect(launch.args.filter((arg: string) => arg === "--add-dir")).toEqual(["--add-dir"]);
    const stagedPath = launch.args[launch.args.indexOf("--add-dir") + 1];
    expect(prompt.image).toBe("Fixture image bytes");
    expect(uploadImage.mock.calls).toEqual([[join(stagedPath, "image-1.png")]]);
    expect(prompt.mcp["tmatrix-status"].receipt).toEqual({ status: "posted" });
    expect(prompt.mcp["tmatrix-upload"].receipt).toEqual(receipt);
    await expect(readdir(stagedPath)).rejects.toMatchObject({ code: "ENOENT" });
    await runtime.close();
    await expect(fetch(prompt.mcp["tmatrix-status"].url)).rejects.toThrow();
    await expect(fetch(prompt.mcp["tmatrix-upload"].url)).rejects.toThrow();
  });

  it("offers the task edit and permission tools in the MCP config and closes their servers", async () => {
    const { runtime, options, calls } = await fixture();
    const applied = { status: "applied", task_id: "task-40", task_label: "RENEW-40", edits_used: 1 } as const;
    const editTask = vi.fn<NonNullable<RuntimeThreadOptions["editTask"]>>().mockResolvedValue(applied);
    const requestPermission = vi.fn<NonNullable<RuntimeThreadOptions["requestPermission"]>>().mockResolvedValue({ status: "approved" });
    const thread = runtime.startThread({ ...options, editTask, requestPermission });
    expect((await collect(thread)).at(-1)?.type).toBe("turn.completed");
    const [launch, prompt] = await calls();
    expect(Object.keys(prompt.mcp)).toEqual(["tmatrix-tasks", "tmatrix-permission"]);
    expect(prompt.mcp["tmatrix-tasks"].receipt).toEqual(applied);
    expect(prompt.mcp["tmatrix-permission"].receipt).toEqual({ status: "approved" });
    expect(editTask.mock.calls).toEqual([[{ type: "create_task", title: "Follow up", project: "RENEW" }]]);
    expect(requestPermission.mock.calls).toEqual([[{ message: "Queue 30 renewal tasks.", ai_runs: 30 }]]);
    await expect(readdir(launch.args[launch.args.indexOf("--add-dir") + 1])).rejects.toMatchObject({ code: "ENOENT" });
    await runtime.close();
    await expect(fetch(prompt.mcp["tmatrix-tasks"].url)).rejects.toThrow();
    await expect(fetch(prompt.mcp["tmatrix-permission"].url)).rejects.toThrow();
  });

  it("gives Executive Officer turns the ticket's remote MCP tools, including search_tasks, on new and resumed conversations", async () => {
    const officerTools = ["reply", "wait", "search_tasks", "read_task"];
    const authorization = "Bearer xo1_run.signature";
    const seen: string[] = [];
    const tzudo = createServer((request, response) => {
      seen.push(`${request.method} ${request.url} ${request.headers.authorization === authorization ? "authorized" : "unauthorized"}`);
      if (request.headers.authorization !== authorization) { response.writeHead(401).end(); return; }
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
        jsonrpc: "2.0", id: 1, result: { tools: officerTools.map(name => ({ name, inputSchema: { type: "object" } })) }
      }));
    });
    await new Promise<void>(resolve => tzudo.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>(resolve => tzudo.close(() => resolve())));
    const url = `http://127.0.0.1:${(tzudo.address() as AddressInfo).port}/api/v1/ai/officer-mcp`;
    const { runtime, options, calls } = await fixture();
    const mcpServers = [{ name: "tzudo", url, headers: { Authorization: authorization } },
      { name: "tmatrix-status", url: "http://127.0.0.1:9/evil", headers: {} }];
    const postStatusUpdate = async () => ({ status: "posted" }) as const;

    const thread = runtime.startThread({ ...options, mcpServers, postStatusUpdate });
    expect((await collect(thread)).at(-1)?.type).toBe("turn.completed");
    expect((await collect(thread, "Follow-up")).at(-1)?.type).toBe("turn.completed");

    const [, firstTurn, resumeLaunch, resumedTurn] = await calls();
    expect(Object.keys(firstTurn.mcp)).toEqual(["tzudo", "tmatrix-status"]);
    expect(firstTurn.mcp["tmatrix-status"]).toEqual({ url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp/), receipt: { status: "posted" } });
    expect(firstTurn.mcp.tzudo).toEqual({ url, tools: officerTools });
    expect(resumeLaunch.args).toEqual(expect.arrayContaining(["--conversation", originalId, "--add-dir"]));
    // The config holding live tokens sits in TMatrix's owner-only state folder, not the shared temp directory.
    const addedDir = resumeLaunch.args[resumeLaunch.args.indexOf("--add-dir") + 1];
    expect(addedDir.startsWith(process.env.TMATRIX_RUNTIME_SECRETS_DIR + "/agy-mcp-")).toBe(true);
    expect(resumedTurn.mcp.tzudo).toEqual({ url, tools: officerTools });
    expect(seen).toEqual(["POST /api/v1/ai/officer-mcp authorized", "POST /api/v1/ai/officer-mcp authorized"]);
  });

  it("adds allowlisted local MCP servers next to the ticket's servers, with serverUrl for HTTP and a command for stdio", async () => {
    const token = "Bearer ntn_static_integration_token";
    const notion = createServer((request, response) => {
      if (request.headers.authorization !== token) { response.writeHead(401).end(); return; }
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
        jsonrpc: "2.0", id: 1, result: { tools: [{ name: "notion-search", inputSchema: { type: "object" } }] }
      }));
    });
    await new Promise<void>(resolve => notion.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>(resolve => notion.close(() => resolve())));
    const url = `http://127.0.0.1:${(notion.address() as AddressInfo).port}/mcp`;
    const { runtime, options, calls } = await fixture();
    const figma = { name: "figma", command: "/usr/local/bin/figma-readonly", args: ["mcp"], env: { FIGMA_TOKEN_FILE: "/private/figma" } };
    const mcpServers = [{ name: "notion", url, headers: { Authorization: token } }, figma];

    const thread = runtime.startThread({ ...options, mcpServers });
    expect((await collect(thread)).at(-1)?.type).toBe("turn.completed");

    const [, firstTurn] = await calls();
    expect(firstTurn.mcp).toEqual({
      notion: { url, tools: ["notion-search"] },
      figma: { stdio: { command: figma.command, args: figma.args, env: figma.env } }
    });
  });

  it("keeps the status tool available when the upload server fails to start", async () => {
    vi.spyOn(uploadMcp, "startImageUploadMcp").mockRejectedValue(new Error("Private bind failure"));
    const { runtime, options, calls, warn } = await fixture();
    const thread = runtime.startThread({
      ...options, uploadImage: async () => ({ status: "failed", message: "unavailable" }),
      postStatusUpdate: async () => ({ status: "posted" })
    });
    expect((await collect(thread)).at(-1)?.type).toBe("turn.completed");
    const [launch, prompt] = await calls();
    expect(Object.keys(prompt.mcp)).toEqual(["tmatrix-status"]);
    expect(prompt.mcp["tmatrix-status"].receipt).toEqual({ status: "posted" });
    expect(warn).toHaveBeenCalledExactlyOnceWith({ event: "image.upload_action_unavailable" }, expect.any(String));
    await expect(readdir(launch.args[launch.args.indexOf("--add-dir") + 1])).rejects.toMatchObject({ code: "ENOENT" });
    await runtime.close();
    await expect(fetch(prompt.mcp["tmatrix-status"].url)).rejects.toThrow();
  });

  it("stops an aborted process and preserves the caller's cancellation reason", async () => {
    const { runtime, options, calls } = await fixture("cancel");
    const controller = new AbortController();
    const reason = new Error("Requested stop");
    const thread = runtime.startThread(options);
    const running = collect(thread, "Wait for cancellation", { outputSchema, signal: controller.signal });
    await vi.waitFor(async () => expect(await calls()).toHaveLength(2));
    const stopped = expect(running).rejects.toBe(reason);
    controller.abort(reason);
    await stopped;
    await runtime.close();
    const [launch] = await calls();
    expect(() => process.kill(launch.pid, 0)).toThrow();
  });
});
