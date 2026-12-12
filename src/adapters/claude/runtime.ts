import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { z } from "zod";
import { CGROUP_ENV } from "../../conversation-cgroup.js";
import { LEASE_ENV } from "../../conversation-recovery.js";
import { WorkerError } from "../../errors.js";
import type {
  AdapterContext, Input, RuntimeCreator, RuntimeThreadOptions, ThreadLike, WorkerThreadEvent
} from "../../runtime-adapter.js";
import { assistantActivity, toolResultActivity, type ToolNames } from "./activity.js";
import { createClaudeMcp } from "./mcp.js";
import { RuntimeProcess, confirmLeaseStopped } from "../process.js";
import { backgroundState, watchBackground } from "../background-activity.js";
import { modelProvider } from "../../runtime-routing.js";

const sessionIdSchema = z.uuid();
const eventHeader = z.looseObject({ type: z.string() });
const initSchema = z.object({ subtype: z.literal("init"), session_id: sessionIdSchema });
const assistantSchema = z.object({
  session_id: sessionIdSchema,
  message: z.object({ content: z.array(z.unknown()) })
});
const userSchema = z.object({
  session_id: sessionIdSchema,
  message: z.object({ content: z.union([z.string(), z.array(z.unknown())]) })
});
const tokenCount = z.int().nonnegative().optional().catch(undefined);
const resultSchema = z.object({
  session_id: sessionIdSchema,
  is_error: z.boolean(),
  subtype: z.string(),
  result: z.string().optional(),
  structured_output: z.record(z.string(), z.unknown()).optional(),
  api_error_status: z.number().nullable().optional(),
  errors: z.array(z.string()).optional(),
  usage: z.object({
    input_tokens: tokenCount,
    output_tokens: tokenCount,
    cache_read_input_tokens: tokenCount,
    cache_creation_input_tokens: tokenCount
  }).optional()
});
type ClaudeResult = z.infer<typeof resultSchema>;
type TurnOptions = NonNullable<Parameters<ThreadLike["runStreamed"]>[1]>;
type TurnUsage = Extract<WorkerThreadEvent, { type: "turn.completed" }>["usage"];
/** The last reply of a finished process, with usage summed across all of its replies. */
type Completed = Omit<ClaudeResult, "usage"> & { usage: TurnUsage };

function replyText(result: Pick<ClaudeResult, "result" | "structured_output">, turn: TurnOptions): string | undefined {
  if (turn.outputSchema === undefined) return result.result;
  return result.structured_output === undefined ? undefined : JSON.stringify(result.structured_output);
}

export const USAGE_LIMIT = /usage limit|limit reached|hit your limit|rate limit|out of (?:extra )?usage|credit balance/i;

const imageTypes = new Map([
  [".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"],
  [".gif", "image/gif"], [".webp", "image/webp"]
]);
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_IMAGE_TOTAL_BYTES = 7 * 1024 * 1024;
/**
 * A handoff that answers every message ends the process at once. After a reply that
 * may still owe a mid-turn message its answer, Claude Code waits for its background
 * shells before exiting, so a background command blocked on input nothing will send
 * (`codex exec` without `< /dev/null`) would keep the run open and hold every later
 * message in the queue. The background processes are then checked at this interval;
 * working ones are waited on however long they take.
 */
export const AFTER_REPLY_CHECK_MS = 60_000;

export function claudeModel(model: string): string {
  return modelProvider(model) === "codex" ? "sonnet" : model;
}

export function createClaudeRuntime(context: AdapterContext, executable: string,
  afterReplyCheckMs = AFTER_REPLY_CHECK_MS): ReturnType<RuntimeCreator> {
  const environment: Record<string, string> = { ...context.environment, DISABLE_AUTOUPDATER: "1" };
  delete environment.CLAUDECODE;
  delete environment.API_KEY;
  const ownerToken = environment[LEASE_ENV] ?? "";
  const cgroup = environment[CGROUP_ENV];
  let threadClaimed = false;
  let current: RuntimeProcess | undefined;
  let closePromise: Promise<void> | undefined;
  const mcp = createClaudeMcp(context.logger);

  async function close(): Promise<void> {
    try {
      await current?.stop();
    } finally {
      await mcp.close();
      await confirmLeaseStopped(cgroup, ownerToken, "Claude Code");
    }
  }

  function ensureOpen(signal?: AbortSignal): void {
    signal?.throwIfAborted();
    if (closePromise) throw turnFailure("Claude Code runtime is closed");
  }

  function thread(options: RuntimeThreadOptions, savedId?: string): ThreadLike {
    if (threadClaimed) throw new Error("This Claude Code runtime already owns a conversation");
    threadClaimed = true;
    let sessionId = savedId ?? randomUUID();
    let resume = savedId !== undefined;
    let running = false;
    const tools: ToolNames = new Map();
    /**
     * The running process while it still accepts input. Claude Code may fold a
     * message sent mid-turn into the current reply, so replies are not counted
     * against messages. Input closes at the first reply; Claude Code still answers
     * everything it has already received and exits once it has nothing left to do.
     */
    let inbox: RuntimeProcess | undefined;
    /**
     * Messages the running process has received but not yet answered with a reply. A
     * folded mid-turn message never gets its own reply, so this can stay above zero;
     * the run then falls back to waiting for Claude Code to exit.
     */
    let unanswered = 0;

    async function steer(input: Input, turn: { signal?: AbortSignal } = {}): Promise<boolean> {
      if (!inbox) return false;
      const payload = await encodeInput(input, turn.signal);
      const target = inbox;
      if (!target || closePromise) return false;
      target.write(payload);
      unanswered += 1;
      return true;
    }

    async function* run(input: Input, turn: TurnOptions = {}): AsyncGenerator<WorkerThreadEvent> {
      if (closePromise || running) throw turnFailure("Claude Code runtime is unavailable");
      running = true;
      try {
        let result = yield* attempt(input, turn);
        if (result === "missing") {
          if (!turn.missingConversationInput) throw turnFailure("The saved Claude Code conversation could not be found");
          input = await turn.missingConversationInput();
          sessionId = randomUUID();
          resume = false;
          result = yield* attempt(input, turn);
        }
        if (result === "missing") throw turnFailure("Claude Code failed to start a new conversation");
        ensureOpen(turn.signal);
        if (replyText(result, turn) === undefined) throw turnFailure("Claude Code finished without a structured handoff");
        yield { type: "turn.completed", usage: result.usage };
      } finally {
        running = false;
      }
    }

    /** Runs one Claude Code process until it exits, yielding every reply as it arrives. */
    async function* attempt(input: Input, turn: TurnOptions): AsyncGenerator<WorkerThreadEvent, Completed | "missing"> {
      ensureOpen(turn.signal);
      const payload = await encodeInput(input, turn.signal);
      ensureOpen(turn.signal);
      await turn.beforeStart?.();
      ensureOpen(turn.signal);

      const mcpArgs = await mcp.args(options);
      ensureOpen(turn.signal);

      try {
        current = new RuntimeProcess(executable, [...argumentsFor(options, sessionId, resume, turn), ...mcpArgs],
          options.workingDirectory, environment, "Claude Code");
      } catch {
        throw turnFailure("Unable to start Claude Code");
      }
      const child = current;
      const abort = () => { void child.stop().catch(() => undefined); };
      turn.signal?.addEventListener("abort", abort, { once: true });
      let connected = false;
      let result: ClaudeResult | undefined;
      /** Set when the process was stopped after a complete reply: its handoff, or a stay-open reply. */
      let reaped = false;
      /** True between a reply and the next sign of a new turn (init, assistant or tool result). */
      let replied = false;
      let reaper: { cancel(): void } | undefined;
      unanswered = 1;
      const usage = { input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 };
      try {
        ensureOpen(turn.signal);
        child.write(payload);
        for await (const line of child.lines) {
          ensureOpen(turn.signal);
          const event = decode(line);
          if (!event) continue;

          if (event.type === "system" && event.subtype === "init") {
            const init = initSchema.safeParse(event);
            if (!init.success || init.data.session_id !== sessionId) {
              throw turnFailure("Claude Code connected to an unexpected conversation");
            }
            replied = false;
            if (connected) continue;
            connected = true;
            resume = true;
            inbox = child;
            yield { type: "thread.started", thread_id: sessionId };
            ensureOpen(turn.signal);
            yield { type: "turn.started" };
          } else if (event.type === "assistant" && connected) {
            replied = false;
            const assistant = assistantSchema.safeParse(event);
            if (assistant.success && assistant.data.session_id === sessionId) {
              yield* assistantActivity(assistant.data.message.content, tools);
            }
          } else if (event.type === "user" && connected) {
            replied = false;
            const user = userSchema.safeParse(event);
            if (user.success && user.data.session_id === sessionId && Array.isArray(user.data.message.content)) {
              yield* toolResultActivity(user.data.message.content, tools);
            }
          } else if (event.type === "result") {
            const parsed = resultSchema.safeParse(event);
            if (!parsed.success || parsed.data.session_id !== sessionId) {
              throw turnFailure("Claude Code returned an invalid result");
            }
            result = parsed.data;
            if (inbox === child) inbox = undefined;
            child.endInput();
            replied = true;
            // Once every message has its reply, this reply is the run's handoff. Anything
            // later comes from background tasks waking the session, not the person.
            unanswered = Math.max(0, unanswered - 1);
            const answeredEverything = unanswered === 0;
            const pid = child.pid;
            // One watcher per process. While Claude Code is answering a message it had
            // already received, it is never treated as idle.
            reaper ??= watchBackground({
              intervalMs: afterReplyCheckMs,
              state: async () => !replied || pid === undefined ? "unknown" : backgroundState(pid),
              onWaiting: () => context.logger.warn({ event: "claude.waiting_on_background" },
                "Claude Code replied and is waiting for its background processes to finish"),
              onIdle: (reason) => {
                reaped = true;
                context.logger.warn({ event: "claude.stopped_after_result", reason },
                  reason === "stuck"
                    ? "Claude Code's background processes are blocked waiting for input after its last reply; stopping them"
                    : "Claude Code stayed open after its last reply with nothing left to run; stopping it");
                void child.stop().catch(() => undefined);
              }
            });
            const cached = result.usage?.cache_read_input_tokens ?? 0;
            const written = result.usage?.cache_creation_input_tokens ?? 0;
            usage.input_tokens += (result.usage?.input_tokens ?? 0) + cached + written;
            usage.cached_input_tokens += cached;
            usage.cache_write_input_tokens += written;
            usage.output_tokens += result.usage?.output_tokens ?? 0;
            const text = result.is_error || result.subtype !== "success" ? undefined : replyText(result, turn);
            if (text !== undefined) {
              yield { type: "item.completed", item: { id: randomUUID(), type: "agent_message", text } };
              if (answeredEverything) {
                reaped = true;
                context.logger.warn({ event: "claude.stopped_after_handoff" },
                  "Claude Code delivered its handoff; stopping it and its background tasks so they cannot start another reply");
                await child.stop();
                // stop() confirms only the CLI's exit for a leased process; end the rest of its group too.
                if (pid !== undefined) try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
                break;
              }
            }
          }
        }

        reaper?.cancel();
        const exit = await child.exit;
        ensureOpen(turn.signal);
        if (exit.kind === "unavailable") {
          throw turnFailure("Claude Code could not start. Verify the Claude Code installation and working directory.");
        }
        if (!connected && resume && exit.code === 1 && result?.is_error === true &&
            result.subtype === "error_during_execution" &&
            result.errors?.includes(`No conversation found with session ID: ${sessionId}`)) {
          return "missing";
        }
        if (result?.is_error && (result.api_error_status === 429 || USAGE_LIMIT.test(result.result ?? "") ||
            result.errors?.some(error => USAGE_LIMIT.test(error)))) {
          throw usageLimitFailure();
        }
        if (result?.api_error_status === 401 || result?.api_error_status === 403 ||
            result?.result === "Not logged in · Please run /login") {
          throw turnFailure("Claude Code authentication failed. Check the worker account's Claude Code sign-in or API credentials.");
        }
        // A reaped process exits by signal after a complete reply; that exit is not a failure.
        if ((!reaped && (exit.code !== 0 || child.inputFailed)) || result?.is_error) {
          throw turnFailure("Claude Code ended the turn with an error");
        }
        if (!connected || !result || result.subtype !== "success") {
          throw turnFailure("Claude Code ended the stream before completing the turn");
        }
        return { ...result, usage };
      } finally {
        reaper?.cancel();
        if (inbox === child) inbox = undefined;
        turn.signal?.removeEventListener("abort", abort);
        await child.stop();
        current = undefined;
      }
    }

    return { steer, async runStreamed(input, turn) { return { events: run(input, turn) }; } };
  }

  return {
    startThread: (options) => thread(options),
    resumeThread: (id, options) => {
      if (!sessionIdSchema.safeParse(id).success) throw turnFailure("The saved Claude Code conversation ID is invalid");
      return thread(options, id);
    },
    close: () => closePromise ??= close()
  };
}

function argumentsFor(options: RuntimeThreadOptions, id: string, resume: boolean, turn: TurnOptions): string[] {
  return [
    "--print", "--verbose",
    "--input-format", "stream-json", "--output-format", "stream-json",
    "--permission-mode", "bypassPermissions",
    "--model", claudeModel(options.model),
    "--effort", options.modelReasoningEffort === "ultra" ? "max" : options.modelReasoningEffort,
    ...(resume ? ["--resume", id] : ["--session-id", id, `--name=${options.threadName}`]),
    ...(turn.outputSchema === undefined ? [] : ["--json-schema", JSON.stringify(turn.outputSchema)])
  ];
}

function decode(line: string): z.infer<typeof eventHeader> | undefined {
  try {
    const event = eventHeader.safeParse(JSON.parse(line));
    return event.success ? event.data : undefined;
  } catch {
    return undefined;
  }
}


async function encodeInput(input: Input, signal?: AbortSignal): Promise<string> {
  const message = (content: unknown) => JSON.stringify({
    type: "user", message: { role: "user", content }, session_id: "", parent_tool_use_id: null
  }) + "\n";
  if (typeof input === "string") return message(input);

  const content: unknown[] = [];
  let bytesRemaining = MAX_IMAGE_TOTAL_BYTES;
  let skipped = 0;
  for (const entry of input) {
    if (entry.type === "text") {
      content.push(entry);
      continue;
    }
    const mediaType = imageTypes.get(extname(entry.path).toLowerCase());
    const bytes = mediaType ? await readFile(entry.path, { signal }).catch(() => undefined) : undefined;
    signal?.throwIfAborted();
    if (!mediaType || !bytes?.length || bytes.length > Math.min(MAX_IMAGE_BYTES, bytesRemaining)) {
      // One bad attachment must not cost the person their whole request.
      skipped += 1;
      continue;
    }
    bytesRemaining -= bytes.length;
    content.push({ type: "image", source: { type: "base64", media_type: mediaType, data: bytes.toString("base64") } });
  }
  if (skipped > 0) {
    content.push({
      type: "text",
      text: `${skipped} attached ${skipped === 1 ? "image was" : "images were"} not included because ` +
        "Claude Code could not read it or the image size limit was exceeded."
    });
  }
  return message(content);
}

export function turnFailure(message: string): WorkerError {
  return new WorkerError({ message, code: "CLAUDE_TURN_FAILED", stage: "claude.turn" });
}

export function usageLimitFailure(): WorkerError {
  return new WorkerError({
    code: "CLAUDE_USAGE_LIMIT", stage: "claude.turn",
    message: "Claude Code reported that its usage limit was reached."
  });
}
