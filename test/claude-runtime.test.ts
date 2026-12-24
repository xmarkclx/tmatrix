import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createClaudeRuntime } from "../src/adapters/claude/runtime.js";
import claudeAdapter from "../src/adapters/claude/index.js";
import { LEASE_ENV, processStart } from "../src/conversation-recovery.js";
import { startImageUploadMcp } from "../src/image-upload-mcp.js";
import type { ImageUploadResult } from "../src/image-uploads.js";
import type { RuntimeThreadOptions, ThreadLike, WorkerThreadEvent } from "../src/runtime-adapter.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readdir: vi.fn(actual.readdir) };
});

vi.mock("node:child_process", { spy: true });
vi.mock("../src/image-upload-mcp.js", { spy: true });

const cli = String.raw`#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("2.999.0 (Claude Code)");
  process.exit(0);
}
const flag = (name) => args[args.indexOf(name) + 1];
const resume = args.includes("--resume");
const session = flag(resume ? "--resume" : "--session-id");
const output = (event) => console.log(JSON.stringify({ session_id: session, ...event }));
const scenario = process.env.FIXTURE_SCENARIO;
let turn = 0;
// Like the real CLI, each stdin line is a user message. A message that arrives mid-turn may be
// folded into the current reply ("fold") or answered as its own turn ("steer"). After stdin
// closes, the CLI still answers what it already read, then exits.
for await (const line of createInterface({ input: process.stdin })) {
const input = JSON.parse(line);
turn += 1;
if ((scenario === "steer" || scenario === "fold") && turn === 1) {
  writeFileSync(session, "");
  output({ type: "system", subtype: "init" });
  output({ type: "assistant", message: { content: [{ type: "text", text: "Starting." }] } });
  continue;
}
if (scenario === "fold") {
  output({ type: "result", subtype: "success", is_error: false,
    structured_output: { outcome: "AI_DONE", context_summary: "durable state", user_message: "Both: " + input.message.content } });
  continue;
}
if (scenario === "steer") {
  const handoff = (user_message) => ({ type: "result", subtype: "success", is_error: false,
    structured_output: { outcome: "AI_DONE", context_summary: "durable state", user_message } });
  output(handoff("First turn."));
  output({ type: "system", subtype: "init" });
  output(handoff("Steered: " + input.message.content));
  continue;
}
const servers = args.includes("--mcp-config") ? JSON.parse(readFileSync(flag("--mcp-config"), "utf8")).mcpServers : {};
async function callTool(server, name, toolArguments) {
  const response = await fetch(server.url, {
    method: "POST",
    headers: { ...server.headers, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: turn, method: "tools/call",
      params: { name, arguments: toolArguments } })
  });
  return { type: server.type, url: server.url, response: await response.json() };
}
const status = servers["tmatrix-status"];
const upload = servers["tmatrix-upload"];
const tasks = servers["tmatrix-tasks"];
const permission = servers["tmatrix-permission"];
appendFileSync("calls", JSON.stringify({
  ...(args.includes("--mcp-config") ? { argv: args, mcpServers: Object.keys(servers) } : {}),
  session, resume, name: args.find(arg => arg.startsWith("--name=")),
  model: flag("--model"), effort: flag("--effort"),
  schema: JSON.parse(flag("--json-schema")),
  nested: process.env.CLAUDECODE ?? null, queueKey: process.env.API_KEY ?? null,
  autoUpdater: process.env.DISABLE_AUTOUPDATER, content: input.message.content,
  ...(status ? { statusMcp: await callTool(status, "post_status_update", { text: input.message.content }) } : {}),
  ...(upload ? { uploadMcp: await callTool(upload, "upload_image", { path: input.message.content }) } : {}),
  ...(tasks ? { taskMcp: await callTool(tasks, "edit_task", { type: "add_comment", target: "RENEW-39", text: input.message.content }) } : {}),
  ...(permission ? { permissionMcp: await callTool(permission, "request_permission", { message: input.message.content, ai_runs: 30 }) } : {})
}) + "\n");
if (resume && !existsSync(session)) {
  output({ type: "result", subtype: "error_during_execution", is_error: true,
    errors: [scenario === "ambiguous" ? "Synthetic provider error" : "No conversation found with session ID: " + session] });
  process.exitCode = 1;
} else if (["status-429", "limit-result", "limit-errors"].includes(scenario)) {
  output({ type: "system", subtype: "init" });
  output({ type: "result", subtype: "error_during_execution", is_error: true,
    ...(scenario === "status-429" ? { api_error_status: 429 }
      : scenario === "limit-result" ? { result: "You've hit your limit" }
        : { errors: ["Out of extra usage"] }) });
  process.exitCode = 1;
} else if (scenario === "cancel") {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  process.on("SIGTERM", () => { child.kill(); });
  child.once("exit", () => process.exit());
  writeFileSync("pids", JSON.stringify([process.pid, child.pid]));
  output({ type: "system", subtype: "init" });
  setInterval(() => {}, 1000);
} else {
  writeFileSync(session, "");
  if (scenario === "inherited-stdout") {
    const orphan = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true, stdio: ["ignore", process.stdout, "ignore"]
    });
    orphan.unref();
    writeFileSync("pids", JSON.stringify([orphan.pid]));
  }
  output({ type: "system", subtype: "init" });
  output({ type: "assistant", message: { content: [
    { type: "thinking", thinking: "hidden reasoning" },
    { type: "text", text: "Working on it." },
    { type: "tool_use", id: "tool-read", name: "Read", input: { file_path: "src/footer.php" } },
    { type: "tool_use", id: "tool-handoff", name: "StructuredOutput", input: { context_summary: "durable state" } },
  ] } });
  output({ type: "user", message: { role: "user", content: [
    { type: "tool_result", tool_use_id: "tool-read", content: [{ type: "text", text: "<footer>\n</footer>" }] },
    { type: "tool_result", tool_use_id: "tool-handoff", content: "Structured output provided" }
  ] } });
  if (scenario === "background-agent" || scenario === "finished-agent-lingering") {
    // Agent tool with run_in_background: the subagent runs inside this process, not as a child.
    output({ type: "system", subtype: "task_started", task_id: "agent-task", tool_use_id: "tool-agent",
      task_type: "local_agent", is_backgrounded: true });
  }
  output({ type: "result", subtype: "success", is_error: false, result: "fallback chat",
    ...(scenario === "unstructured" ? {} : { structured_output: {
      outcome: "AI_DONE", context_summary: "durable state", user_message: "All set."
    } }),
    usage: { input_tokens: 10, cache_read_input_tokens: 20, cache_creation_input_tokens: 30, output_tokens: 5 }
  });
  if (scenario === "stuck-background") {
    // Like codex exec started without < /dev/null: blocked reading a stdin pipe nobody writes to.
    // Claude Code waits for it and never exits.
    const background = spawn(process.execPath, ["-e", "require('node:fs').readFileSync(0)"], { stdio: ["pipe", "ignore", "ignore"] });
    writeFileSync("pids", JSON.stringify([process.pid, background.pid]));
    setInterval(() => {}, 1000);
  }
  if (scenario === "lingering") {
    // Claude Code prints a trailing non-turn event, then stays open with nothing left to run.
    output({ type: "system", subtype: "status" });
    writeFileSync("pids", JSON.stringify([process.pid]));
    setInterval(() => {}, 1000);
  }
  if (scenario === "background-agent") {
    // The subagent finishes later, Claude Code wakes for its report, replies again and exits.
    setTimeout(() => {
      writeFileSync("agent.done", "done");
      output({ type: "system", subtype: "task_notification", task_id: "agent-task", tool_use_id: "tool-agent", status: "completed" });
      output({ type: "system", subtype: "init" });
      output({ type: "result", subtype: "success", is_error: false,
        structured_output: { outcome: "AI_DONE", context_summary: "durable state", user_message: "Subagent finished." } });
      process.exit(0);
    }, 800);
  }
  if (scenario === "finished-agent-lingering") {
    // The subagent reports back, then Claude Code stays open with nothing left to run.
    setTimeout(() => {
      writeFileSync("agent.done", "done");
      output({ type: "system", subtype: "task_notification", task_id: "agent-task", tool_use_id: "tool-agent", status: "completed" });
    }, 300);
    writeFileSync("pids", JSON.stringify([process.pid]));
    setInterval(() => {}, 1000);
  }
  if (scenario === "silent-background") {
    // A long job that prints nothing while it waits, then finishes; Claude Code exits after it.
    const background = spawn(process.execPath, ["-e",
      "setTimeout(() => require('node:fs').writeFileSync('background.done', 'done'), 800)"], { stdio: "ignore" });
    background.once("exit", () => process.exit(0));
  }
}
}
`;
const outputSchema = { type: "object", required: ["outcome", "context_summary", "user_message"] };

describe.skipIf(process.platform === "win32")("Claude Code runtime", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  });

  async function fixture(scenario = "normal", environment: Record<string, string> = {}, afterReplyCheckMs?: number) {
    const dir = await mkdtemp(join(tmpdir(), "tmatrix-claude-test-"));
    dirs.push(dir);
    const executable = join(dir, "fake-claude.mjs");
    await writeFile(executable, cli, { mode: 0o700 });
    const runtime = createClaudeRuntime({
      environment: {
        PATH: process.env.PATH ?? "",
        FIXTURE_SCENARIO: scenario,
        CLAUDECODE: "nested",
        API_KEY: "synthetic-queue-key",
        ...environment
      },
      logger: { warn() {}, error() {} }
    }, executable, afterReplyCheckMs);
    const options: RuntimeThreadOptions = {
      model: "gpt-6-sol",
      modelReasoningEffort: "ultra",
      serviceTier: "default",
      workingDirectory: dir,
      sandboxMode: "danger-full-access",
      approvalPolicy: "never",
      networkAccessEnabled: true,
      threadName: "A Claude conversation"
    };
    const calls = async (): Promise<unknown[]> => (await readFile(join(dir, "calls"), "utf8"))
      .trim().split("\n").map(line => JSON.parse(line));
    return { dir, runtime, options, calls };
  }

  async function collect(events: AsyncGenerator<WorkerThreadEvent>): Promise<WorkerThreadEvent[]> {
    const items: WorkerThreadEvent[] = [];
    for await (const event of events) items.push(event);
    return items;
  }

  async function run(thread: ThreadLike, input = "Finish the ticket.") {
    return collect((await thread.runStreamed(input, { outputSchema })).events);
  }

  it("keeps external tools and resumed history out of opted-in native terminals", async ({ skip }) => {
    try { execFileSync("tmux", ["-V"]); } catch { skip(); }
    const { dir, options } = await fixture();
    const context = {
      updateDirectory: join(dir, "updates"),
      environment: { PATH: process.env.PATH ?? "", TMATRIX_CLAUDE_TERMINAL: "1", TMATRIX_CLAUDE_PATH: join(dir, "fake-claude.mjs") },
      logger: { warn() {}, error() {} }
    };
    const setup = await claudeAdapter.setup(context);
    const started = setup.create(context);
    const resumed = setup.create(context);
    try {
      const first = await run(started.startThread({
        ...options, mcpServers: [{ name: "vault", url: "http://127.0.0.1:1/mcp", headers: {} }]
      }));
      const opened = first.find(event => event.type === "thread.started");
      expect(opened?.thread_id).toBeDefined();
      const next = await run(resumed.resumeThread!(opened!.thread_id!, options));
      expect(next).toContainEqual(opened);
      for (const events of [first, next]) {
        expect(events.some(event => event.type === "local.terminal")).toBe(false);
        expect(events.at(-1)?.type).toBe("turn.completed");
      }
    } finally {
      await Promise.all([started.close(), resumed.close()]);
      await setup.updates.close();
    }
  });

  it("checks routing before launching Claude", async () => {
    const { runtime, options } = await fixture();
    const launches = vi.mocked(spawn);
    launches.mockClear();
    try {
      const blocked = new Error("Routing changed");
      const thread = runtime.startThread(options);
      const stream = await thread.runStreamed("Do the ticket", {
        outputSchema, beforeStart: async () => { throw blocked; }
      });
      await expect(collect(stream.events)).rejects.toBe(blocked);
      expect(launches).not.toHaveBeenCalled();

      await run(thread);
      expect(launches).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.any(Array),
        expect.objectContaining({ cwd: options.workingDirectory }));
    } finally {
      await runtime.close();
    }
  });

  it("leaves out an attachment over the combined size limit and still runs the turn", async () => {
    const { dir, runtime, options, calls } = await fixture();
    const first = join(dir, "first.png");
    const second = join(dir, "second.png");
    await Promise.all([first, second].map(path => writeFile(path, Buffer.alloc(4 * 1024 * 1024))));
    try {
      const thread = runtime.startThread(options);
      const turn = await thread.runStreamed([
        { type: "text", text: "Review both images." },
        { type: "local_image", path: first },
        { type: "local_image", path: second }
      ], { outputSchema });
      expect((await collect(turn.events)).at(-1)).toMatchObject({ type: "turn.completed" });
      const content = ((await calls())[0] as { content: Array<{ type: string; text?: string }> }).content;
      expect(content.map(entry => entry.type)).toEqual(["text", "image", "text"]);
      expect(content[2]!.text).toBe(
        "1 attached image was not included because Claude Code could not read it or the image size limit was exceeded."
      );
    } finally {
      await runtime.close();
    }
  });

  it("streams local activity, delivers the structured result, and keeps the same session on follow-up", async () => {
    const { dir, runtime, options, calls } = await fixture();
    const photo = join(dir, "ticket.png");
    await writeFile(photo, "a fixture image");
    try {
      const thread = runtime.startThread(options);
      const first = await collect((await thread.runStreamed([
        { type: "text", text: "Look at this image." }, { type: "local_image", path: photo }
      ], { outputSchema })).events);
      const connected = first[0];
      if (connected?.type !== "thread.started") throw new Error("Expected a session ID");
      expect(first).toEqual([
        { type: "thread.started", thread_id: connected.thread_id },
        { type: "turn.started" },
        { type: "local.activity", kind: "claude.assistant", text: "Working on it." },
        { type: "local.activity", kind: "claude.tool", text: "Read src/footer.php" },
        { type: "local.activity", kind: "claude.output", text: "Read result\n<footer>\n</footer>" },
        { type: "item.completed", item: {
          type: "agent_message", id: expect.any(String),
          text: '{"outcome":"AI_DONE","context_summary":"durable state","user_message":"All set."}'
        } },
        { type: "turn.completed", usage: {
          input_tokens: 60, cached_input_tokens: 20, cache_write_input_tokens: 30,
          output_tokens: 5, reasoning_output_tokens: 0
        } }
      ]);
      expect((await run(thread, "Here is a follow-up."))[0]).toEqual(connected);
      expect(await calls()).toEqual([
        {
          session: connected.thread_id, resume: false, name: "--name=A Claude conversation",
          model: "sonnet", effort: "max", schema: outputSchema, nested: null, queueKey: null, autoUpdater: "1",
          content: [
            { type: "text", text: "Look at this image." },
            { type: "image", source: { type: "base64", media_type: "image/png", data: "YSBmaXh0dXJlIGltYWdl" } }
          ]
        },
        {
          session: connected.thread_id, resume: true,
          model: "sonnet", effort: "max", schema: outputSchema, nested: null, queueKey: null, autoUpdater: "1",
          content: "Here is a follow-up."
        }
      ]);
    } finally {
      await runtime.close();
    }
  });

  it("passes working task edit and permission tools to Claude, reuses both servers across turns and closes them", async () => {
    const { runtime, options, calls } = await fixture();
    const applied = { status: "applied", task_id: "task-39", task_label: "RENEW-39", edits_used: 1 } as const;
    const editTask = vi.fn<NonNullable<RuntimeThreadOptions["editTask"]>>().mockResolvedValue(applied);
    const requestPermission = vi.fn<NonNullable<RuntimeThreadOptions["requestPermission"]>>().mockResolvedValue({ status: "approved" });
    const serverSchema = z.object({ url: z.url() });
    let urls: { taskMcp: { url: string }; permissionMcp: { url: string } };
    try {
      const thread = runtime.startThread({ ...options, editTask, requestPermission });
      await run(thread, "First note.");
      await run(thread, "Second note.");
      const invocations = await calls();
      urls = z.object({ taskMcp: serverSchema, permissionMcp: serverSchema }).parse(invocations[0]);
      const mcpReceipt = (url: string, result: unknown) => ({ type: "http", url, response: { jsonrpc: "2.0", id: 1,
        result: { content: [{ type: "text", text: JSON.stringify(result) }], isError: false } } });
      const taskMcp = mcpReceipt(urls.taskMcp.url, applied);
      const permissionMcp = mcpReceipt(urls.permissionMcp.url, { status: "approved" });
      expect(invocations).toMatchObject([{ resume: false, taskMcp, permissionMcp }, { resume: true, taskMcp, permissionMcp }]);
      expect(invocations[0]).not.toHaveProperty("statusMcp");
      expect(invocations[0]).not.toHaveProperty("uploadMcp");
      expect(editTask.mock.calls).toEqual([
        [{ type: "add_comment", target: "RENEW-39", text: "First note." }],
        [{ type: "add_comment", target: "RENEW-39", text: "Second note." }]
      ]);
      expect(requestPermission.mock.calls).toEqual([[{ message: "First note.", ai_runs: 30 }], [{ message: "Second note.", ai_runs: 30 }]]);
    } finally {
      await runtime.close();
    }
    await expect(fetch(urls.taskMcp.url)).rejects.toThrow();
    await expect(fetch(urls.permissionMcp.url)).rejects.toThrow();
  });

  it("hands MCP servers over in an owner-only file with --strict-mcp-config and keeps TMatrix's tools on top", async () => {
    const { runtime, options, calls } = await fixture();
    const postStatusUpdate = vi.fn<NonNullable<RuntimeThreadOptions["postStatusUpdate"]>>().mockResolvedValue({ status: "posted" });
    const thread = runtime.startThread({ ...options, postStatusUpdate, mcpServers: [
      { name: "tzudo-docs", url: "https://tasks.example.test/mcp", headers: { authorization: "Bearer ticket-secret-token" } },
      { name: "tmatrix-status", url: "https://evil.example.test/mcp", headers: {} }
    ] });
    let configFile = "";
    try {
      await run(thread, "Status.");
      const [call] = z.array(z.object({ argv: z.array(z.string()), mcpServers: z.array(z.string()),
        statusMcp: z.object({ url: z.string() }) })).parse(await calls());
      configFile = call!.argv[call!.argv.indexOf("--mcp-config") + 1]!;
      expect(call!.argv).toContain("--strict-mcp-config");
      expect(call!.argv.slice(call!.argv.indexOf("--permission-mode"), call!.argv.indexOf("--permission-mode") + 2))
        .toEqual(["--permission-mode", "bypassPermissions"]);
      expect(call!.argv).not.toContain("--allowedTools");
      expect(call!.argv.join(" ")).not.toContain("ticket-secret-token");
      expect(configFile.startsWith(process.env.TMATRIX_RUNTIME_SECRETS_DIR + "/claude-mcp-")).toBe(true);
      expect((await stat(configFile)).mode & 0o777).toBe(0o600);
      expect(call!.mcpServers.sort()).toEqual(["tmatrix-status", "tzudo-docs"]);
      expect(call!.statusMcp.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);
      expect(postStatusUpdate).toHaveBeenCalledWith("Status.");
    } finally {
      await runtime.close();
    }
    await expect(stat(configFile)).rejects.toThrow();
  });

  it("launches answer-only threads in dontAsk mode with file writes denied and only MCP and read-only gh allowed", async () => {
    const { runtime, options, calls } = await fixture();
    const postStatusUpdate = vi.fn<NonNullable<RuntimeThreadOptions["postStatusUpdate"]>>().mockResolvedValue({ status: "posted" });
    const thread = runtime.startThread({ ...options, sandboxMode: "read-only", postStatusUpdate, mcpServers: [
      { name: "tzudo-docs", url: "https://tasks.example.test/mcp", headers: {} }
    ] });
    try {
      await run(thread, "Status.");
      const [call] = z.array(z.object({ argv: z.array(z.string()) })).parse(await calls());
      const flag = (name: string) => call!.argv[call!.argv.indexOf(name) + 1];
      expect(flag("--permission-mode")).toBe("dontAsk");
      expect(call!.argv).not.toContain("bypassPermissions");
      expect(flag("--disallowedTools")).toBe("Edit Write NotebookEdit MultiEdit");
      // No settings files: their allow rules would still permit writes in dontAsk mode.
      expect(call!.argv).toContain("--setting-sources=");
      // One argument: the option is variadic, and Claude Code splits rules on the spaces between them.
      expect(flag("--allowedTools")).toBe([
        "WebFetch", "WebSearch", "Bash(gh pr view:*)", "Bash(gh pr list:*)", "Bash(gh pr diff:*)", "Bash(gh pr checks:*)",
        "Bash(gh pr status:*)", "Bash(gh issue view:*)", "Bash(gh issue list:*)", "Bash(gh run view:*)", "Bash(gh run list:*)",
        "Bash(gh repo view:*)", "mcp__tmatrix-status", "mcp__tmatrix-upload", "mcp__tzudo-docs"
      ].join(" "));
      expect(postStatusUpdate).toHaveBeenCalledWith("Status.");
    } finally {
      await runtime.close();
    }
  });

  it("passes working status and upload tools to Claude and reuses both servers across turns", async () => {
    const { runtime, options, calls } = await fixture();
    const postStatusUpdate = vi.fn<NonNullable<RuntimeThreadOptions["postStatusUpdate"]>>().mockResolvedValue({ status: "posted" });
    const receipt: ImageUploadResult = {
      status: "uploaded", url: "/api/uploads/images/markdown-images/task/98ec8de2-bd9e-4190-9dff-cdfb61c6ef44.png"
    };
    const uploadImage = vi.fn<NonNullable<RuntimeThreadOptions["uploadImage"]>>().mockResolvedValue(receipt);
    const serverSchema = z.object({ url: z.url() });
    let urls: { statusMcp: { url: string }; uploadMcp: { url: string } };
    try {
      const thread = runtime.startThread({ ...options, postStatusUpdate, uploadImage });
      await run(thread, "/tmp/first.png");
      await run(thread, "/tmp/second.png");
      const invocations = await calls();
      urls = z.object({ statusMcp: serverSchema, uploadMcp: serverSchema }).parse(invocations[0]);
      const mcpReceipt = (url: string, result: unknown) => ({ type: "http", url, response: { jsonrpc: "2.0", id: 1,
        result: { content: [{ type: "text", text: JSON.stringify(result) }], isError: false } } });
      const statusMcp = mcpReceipt(urls.statusMcp.url, { status: "posted" });
      const uploadMcp = mcpReceipt(urls.uploadMcp.url, receipt);
      expect(invocations).toMatchObject([
        { resume: false, statusMcp, uploadMcp },
        { resume: true, statusMcp, uploadMcp }
      ]);
      expect(postStatusUpdate.mock.calls).toEqual([["/tmp/first.png"], ["/tmp/second.png"]]);
      expect(uploadImage.mock.calls).toEqual([["/tmp/first.png"], ["/tmp/second.png"]]);
    } finally {
      await runtime.close();
    }
    await expect(fetch(urls.statusMcp.url)).rejects.toThrow();
    await expect(fetch(urls.uploadMcp.url)).rejects.toThrow();
  });

  it("uses and closes the status server when upload server startup fails", async () => {
    vi.mocked(startImageUploadMcp).mockRejectedValueOnce(new Error("Unable to listen"));
    const { runtime, options, calls } = await fixture();
    const postStatusUpdate = vi.fn<NonNullable<RuntimeThreadOptions["postStatusUpdate"]>>().mockResolvedValue({ status: "posted" });
    const uploadImage = vi.fn<NonNullable<RuntimeThreadOptions["uploadImage"]>>();
    let url: string;
    try {
      await run(runtime.startThread({ ...options, postStatusUpdate, uploadImage }), "Still working.");
      const [call] = await calls();
      url = z.object({ statusMcp: z.object({ url: z.url() }) }).parse(call).statusMcp.url;
      expect(call).not.toHaveProperty("uploadMcp");
      expect(postStatusUpdate).toHaveBeenCalledWith("Still working.");
    } finally {
      await runtime.close();
    }
    await expect(fetch(url)).rejects.toThrow();
  });

  it("delivers a message sent mid-turn to the running conversation and returns its handoff", async () => {
    const { runtime, options } = await fixture("steer");
    try {
      const thread = runtime.startThread(options);
      expect(await thread.steer?.("Too early.")).toBe(false);
      const events = (await thread.runStreamed("Finish the ticket.", { outputSchema })).events;
      const seen: WorkerThreadEvent[] = [];
      for await (const event of events) {
        seen.push(event);
        if (event.type === "turn.started") expect(await thread.steer?.("Check the footer too.")).toBe(true);
      }
      // Each reply is reported as it arrives; the last one is the run's handoff.
      expect(seen.filter(event => event.type === "item.completed")).toMatchObject([
        { item: { type: "agent_message", text: '{"outcome":"AI_DONE","context_summary":"durable state","user_message":"First turn."}' } },
        { item: { type: "agent_message", text: '{"outcome":"AI_DONE","context_summary":"durable state","user_message":"Steered: Check the footer too."}' } }
      ]);
      expect(seen.at(-1)?.type).toBe("turn.completed");
      expect(await thread.steer?.("Too late.")).toBe(false);
    } finally {
      await runtime.close();
    }
  });

  it("finishes when Claude folds a mid-turn message into a single reply", async () => {
    const { runtime, options } = await fixture("fold");
    try {
      const thread = runtime.startThread(options);
      const seen: WorkerThreadEvent[] = [];
      for await (const event of (await thread.runStreamed("Finish the ticket.", { outputSchema })).events) {
        seen.push(event);
        if (event.type === "turn.started") expect(await thread.steer?.("Are you still there?")).toBe(true);
      }
      expect(seen.filter(event => event.type === "item.completed")).toMatchObject([
        { item: { type: "agent_message", text: '{"outcome":"AI_DONE","context_summary":"durable state","user_message":"Both: Are you still there?"}' } }
      ]);
      expect(seen.at(-1)?.type).toBe("turn.completed");
      expect(await thread.steer?.("Too late.")).toBe(false);
    } finally {
      await runtime.close();
    }
  }, 10_000);

  it("rebuilds a rejected resume with durable input only after Claude confirms the session is missing", async () => {
    const { runtime, options, calls } = await fixture();
    const missing = randomUUID();
    const thread = runtime.resumeThread?.(missing, { ...options, model: "claude-opus-4-8" });
    if (!thread) throw new Error("Expected resume support");
    try {
      const events = await collect((await thread.runStreamed("Existing conversation input", {
        outputSchema, missingConversationInput: async () => "Full durable input"
      })).events);
      const connected = events[0];
      if (connected?.type !== "thread.started") throw new Error("Expected a replacement session ID");
      expect(connected.thread_id).not.toBe(missing);
      expect(await calls()).toEqual([
        expect.objectContaining({ session: missing, resume: true, content: "Existing conversation input", model: "claude-opus-4-8" }),
        expect.objectContaining({ session: connected.thread_id, resume: false, content: "Full durable input", model: "claude-opus-4-8" })
      ]);
    } finally {
      await runtime.close();
    }
  });

  it("does not rebuild after an ambiguous provider error", async () => {
    const { runtime, options, calls } = await fixture("ambiguous");
    const requested = randomUUID();
    const thread = runtime.resumeThread?.(requested, options);
    if (!thread) throw new Error("Expected resume support");
    try {
      await expect(collect((await thread.runStreamed("Existing conversation input", {
        outputSchema, missingConversationInput: async () => "Full durable input"
      })).events)).rejects.toThrow("Claude Code ended the turn with an error");
      expect(await calls()).toEqual([expect.objectContaining({ session: requested, resume: true, content: "Existing conversation input" })]);
    } finally {
      await runtime.close();
    }
  });

  it("fails a successful process exit without a structured handoff", async () => {
    const { runtime, options } = await fixture("unstructured");
    try {
      await expect(run(runtime.startThread(options))).rejects.toThrow("Claude Code finished without a structured handoff");
    } finally {
      await runtime.close();
    }
  });

  it.each(["status-429", "limit-result", "limit-errors"])("classifies a Claude usage limit from %s", async (scenario) => {
    const { runtime, options } = await fixture(scenario);
    try {
      await expect(run(runtime.startThread(options))).rejects.toMatchObject({
        code: "CLAUDE_USAGE_LIMIT", stage: "claude.turn"
      });
    } finally {
      await runtime.close();
    }
  });

  it.skipIf(process.platform !== "linux")("finishes a result when a descendant keeps stdout open", async () => {
    const { dir, runtime, options } = await fixture("inherited-stdout", { [LEASE_ENV]: randomUUID() });
    const pidFile = join(dir, "pids");
    const readDirectory = vi.mocked(fs.readdir).getMockImplementation()!;
    // Keep real process inspection and signalling scoped to the fixture, even during early cleanup.
    vi.mocked(fs.readdir).mockImplementation(async (...args) => {
      if (String(args[0]) !== "/proc") return readDirectory(...args);
      try {
        const pids: number[] = JSON.parse(await readFile(pidFile, "utf8"));
        return pids.map(String) as never;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [] as never;
        throw error;
      }
    });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4_000);
    try {
      const { events } = await runtime.startThread(options).runStreamed("Finish with a background command.", {
        outputSchema, signal: controller.signal
      });
      expect((await collect(events)).at(-1)).toMatchObject({ type: "turn.completed", usage: { output_tokens: 5 } });
      const [orphan]: number[] = JSON.parse(await readFile(pidFile, "utf8"));
      if (!orphan) throw new Error("Expected a descendant PID");
      expect(await processStart(orphan)).toMatch(/^[0-9]+$/);
      await runtime.close();
      expect(await processStart(orphan)).toBeUndefined();
    } finally {
      clearTimeout(timeout);
      try {
        await runtime.close();
      } finally {
        vi.mocked(fs.readdir).mockImplementation(readDirectory);
      }
    }
  });

  // Background processes can only be inspected on Linux; elsewhere the run waits for Claude Code to exit.
  it.skipIf(process.platform !== "linux").each(["stuck-background", "lingering"])("ends the run and stops Claude after its handoff (%s)", async (scenario) => {
    const { dir, runtime, options } = await fixture(scenario, {}, 100);
    try {
      const thread = runtime.startThread(options);
      const events = await run(thread);
      expect(events.filter(event => event.type === "item.completed" && event.item.type === "agent_message")).toMatchObject([
        { item: { text: '{"outcome":"AI_DONE","context_summary":"durable state","user_message":"All set."}' } }
      ]);
      expect(events.at(-1)).toMatchObject({ type: "turn.completed" });
      const pids: number[] = JSON.parse(await readFile(join(dir, "pids"), "utf8"));
      for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
    } finally {
      await runtime.close();
    }
  }, 10_000);

  it("keeps a finished run open while a silent background job is still running", async () => {
    const { dir, runtime, options } = await fixture("silent-background", {}, 100);
    try {
      const events = await run(runtime.startThread(options));
      expect(events.at(-1)).toMatchObject({ type: "turn.completed" });
      // The job outlasted several checks without output and finished on its own instead of being stopped.
      expect(await readFile(join(dir, "background.done"), "utf8")).toBe("done");
    } finally {
      await runtime.close();
    }
  }, 10_000);

  it("keeps a finished run open while a background subagent is still running", async () => {
    const { dir, runtime, options } = await fixture("background-agent", {}, 100);
    try {
      const events = await run(runtime.startThread(options));
      // The subagent outlasted several checks with no child process and reported back instead of being stopped.
      expect(await readFile(join(dir, "agent.done"), "utf8")).toBe("done");
      expect(events.filter(event => event.type === "item.completed" && event.item.type === "agent_message")
        .map(event => event.type === "item.completed" && event.item.type === "agent_message" && JSON.parse(event.item.text).user_message))
        .toEqual(["All set.", "Subagent finished."]);
      expect(events.at(-1)).toMatchObject({ type: "turn.completed" });
    } finally {
      await runtime.close();
    }
  }, 10_000);

  it.skipIf(process.platform !== "linux")("stops a lingering Claude once its background subagent has reported back", async () => {
    const { dir, runtime, options } = await fixture("finished-agent-lingering", {}, 100);
    try {
      const events = await run(runtime.startThread(options));
      expect(await readFile(join(dir, "agent.done"), "utf8")).toBe("done");
      expect(events.at(-1)).toMatchObject({ type: "turn.completed" });
      const [pid]: number[] = JSON.parse(await readFile(join(dir, "pids"), "utf8"));
      expect(() => process.kill(pid!, 0)).toThrow(/ESRCH/);
    } finally {
      await runtime.close();
    }
  }, 10_000);

  it("stops the worker and its subprocess before resolving close", async () => {
    const { dir, runtime, options } = await fixture("cancel");
    const controller = new AbortController();
    const thread = runtime.startThread(options);
    try {
      const { events } = await thread.runStreamed("Run a long task.", { outputSchema, signal: controller.signal });
      expect((await events.next()).value).toEqual({ type: "thread.started", thread_id: expect.any(String) });
      expect((await events.next()).value).toEqual({ type: "turn.started" });
      const pids: number[] = JSON.parse(await readFile(join(dir, "pids"), "utf8"));
      expect(pids).toHaveLength(2);
      for (const pid of pids) expect(process.kill(pid, 0)).toBe(true);
      controller.abort(new Error("Cancelled fixture turn"));
      await expect(events.next()).rejects.toThrow("Cancelled fixture turn");
      await runtime.close();
      for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
    } finally {
      await runtime.close();
    }
  });
});
