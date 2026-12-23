import { randomUUID } from "node:crypto";
import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { createSecretDirectory } from "../../runtime-secrets.js";
import { extname, join } from "node:path";
import { z } from "zod";
import { CGROUP_ENV } from "../../conversation-cgroup.js";
import { LEASE_ENV } from "../../conversation-recovery.js";
import { WorkerError } from "../../errors.js";
import { startGoalStatusMcp } from "../../goal-status-mcp.js";
import { startImageUploadMcp } from "../../image-upload-mcp.js";
import type { LocalMcpServer } from "../../local-mcp.js";
import type { StdioMcpServer } from "../../types.js";
import { startPermissionRequestMcp } from "../../permission-request-mcp.js";
import type {
  AdapterContext, Input, RuntimeCreator, RuntimeThreadOptions, ThreadLike, WorkerThreadEvent
} from "../../runtime-adapter.js";
import { startStatusUpdateMcp } from "../../status-update-mcp.js";
import { startTaskEditMcp } from "../../task-edit-mcp.js";
import { confirmLeaseStopped, RuntimeProcess } from "../process.js";
import { createGeminiActivity } from "./activity.js";

const runtimeName = "Antigravity CLI";
const INIT_TIMEOUT_MS = 60_000;
/**
 * agy holds its final result until its async subagents (invoke_subagent) and
 * background commands report back, so this deadline only stops an agy that
 * lingers with nothing left to do. Process inspection cannot replace it: agy's
 * stdio MCP servers stay open as children and always look busy.
 */
export const AFTER_RESULT_EXIT_MS = 15_000;
/** Terminal agy errors meaning the account's allowance is spent. Tzu Do auto-switches provider on these. */
const USAGE_LIMIT = /credits balance is too low|prepaid balance is insufficient|(?:individual|model|third-party) quota reached|reached your [^.]*quota limit|exhausted your (?:quota|capacity)|RESOURCE_EXHAUSTED \(code 429\)/i;
const conversationId = z.uuid();
const eventHeader = z.looseObject({ event: z.string() });
const initEvent = z.object({
  conversation_id: conversationId,
  init: z.object({ model: z.string() })
});
const tokenCount = z.int().nonnegative().optional();
const resultEvent = z.object({
  result: z.object({
    conversation_id: conversationId.or(z.literal("")),
    status: z.string(),
    response: z.string(),
    error: z.string().optional(),
    structured_output: z.record(z.string(), z.unknown()).optional(),
    denied_actions: z.array(z.looseObject({ action: z.string(), display_name: z.string().optional() })).optional(),
    usage: z.object({
      input_tokens: tokenCount,
      cache_read_tokens: tokenCount,
      output_tokens: tokenCount,
      thinking_tokens: tokenCount
    }).optional()
  })
});
type Result = z.infer<typeof resultEvent>["result"];
type PreparedInput = { payload: string; directory?: string };
type TurnOptions = NonNullable<Parameters<ThreadLike["runStreamed"]>[1]>;

export function createGeminiRuntime(
  context: AdapterContext, executable: string, afterResultExitMs = AFTER_RESULT_EXIT_MS
): ReturnType<RuntimeCreator> {
  const environment = { ...context.environment };
  delete environment.API_KEY;
  let claimed = false;
  let current: RuntimeProcess | undefined;
  let closePromise: Promise<void> | undefined;
  let statusServerPromise: Promise<LocalMcpServer | undefined> | undefined;
  let uploadServerPromise: Promise<LocalMcpServer | undefined> | undefined;
  let taskServerPromise: Promise<LocalMcpServer | undefined> | undefined;
  let goalStatusServerPromise: Promise<LocalMcpServer | undefined> | undefined;
  let permissionServerPromise: Promise<LocalMcpServer | undefined> | undefined;

  async function close(): Promise<void> {
    try {
      await current?.stop();
    } finally {
      try { await (await statusServerPromise)?.close(); }
      catch { context.logger.warn({ event: "status_update.action_shutdown_unconfirmed" }, "Status update action shutdown unconfirmed"); }
      try { await (await uploadServerPromise)?.close(); }
      catch { context.logger.warn({ event: "image.upload_action_shutdown_unconfirmed" }, "Image upload action shutdown unconfirmed"); }
      try { await (await taskServerPromise)?.close(); }
      catch { context.logger.warn({ event: "task_edit.action_shutdown_unconfirmed" }, "Task edit action shutdown unconfirmed"); }
      try { await (await goalStatusServerPromise)?.close(); }
      catch { context.logger.warn({ event: "goal_status.action_shutdown_unconfirmed" }, "Goal Status action shutdown unconfirmed"); }
      try { await (await permissionServerPromise)?.close(); }
      catch { context.logger.warn({ event: "permission.action_shutdown_unconfirmed" }, "Permission request action shutdown unconfirmed"); }
      await confirmLeaseStopped(environment[CGROUP_ENV], environment[LEASE_ENV] ?? "", runtimeName);
    }
  }

  function ensureOpen(signal?: AbortSignal): void {
    signal?.throwIfAborted();
    if (closePromise) throw turnFailure("Antigravity CLI runtime is closed");
  }

  function thread(options: RuntimeThreadOptions, savedId?: string): ThreadLike {
    if (claimed) throw turnFailure("This Antigravity CLI runtime already owns a conversation");
    claimed = true;
    let id = savedId;
    let running = false;

    async function* run(input: Input, turn: TurnOptions = {}): AsyncGenerator<WorkerThreadEvent> {
      if (running) throw turnFailure("An Antigravity CLI turn is already running");
      running = true;
      try {
        let result = yield* attempt(input, turn);
        if (result === "missing") {
          ensureOpen(turn.signal);
          if (!turn.missingConversationInput) throw turnFailure("The saved Antigravity conversation could not be found");
          input = await turn.missingConversationInput();
          id = undefined;
          result = yield* attempt(input, turn);
        }
        if (result === "missing") throw turnFailure("Antigravity CLI failed to start a new conversation");
        const text = turn.outputSchema === undefined
          ? result.response
          : result.structured_output === undefined ? undefined : JSON.stringify(result.structured_output);
        if (!text?.trim()) throw turnFailure("Antigravity CLI finished without a complete handoff");

        ensureOpen(turn.signal);
        yield { type: "item.completed", item: { id: randomUUID(), type: "agent_message", text } };
        ensureOpen(turn.signal);
        yield {
          type: "turn.completed",
          usage: {
            input_tokens: result.usage?.input_tokens ?? 0,
            cached_input_tokens: result.usage?.cache_read_tokens ?? 0,
            cache_write_input_tokens: 0,
            output_tokens: result.usage?.output_tokens ?? 0,
            reasoning_output_tokens: result.usage?.thinking_tokens ?? 0
          }
        };
      } finally {
        running = false;
      }
    }

    async function* attempt(input: Input, turn: TurnOptions): AsyncGenerator<WorkerThreadEvent, Result | "missing"> {
      ensureOpen(turn.signal);
      const prepared = await prepareInput(input, turn.signal);
      let directory = prepared.directory;
      try {
        ensureOpen(turn.signal);
        if (options.postStatusUpdate) statusServerPromise ??= startStatusUpdateMcp(options.postStatusUpdate).catch(() => {
          context.logger.warn({ event: "status_update.action_unavailable" }, "Status update action unavailable; execution continues");
          return undefined;
        });
        if (options.uploadImage) uploadServerPromise ??= startImageUploadMcp(options.uploadImage).catch(() => {
          context.logger.warn({ event: "image.upload_action_unavailable" }, "Image upload action unavailable; execution continues");
          return undefined;
        });
        if (options.editTask) taskServerPromise ??= startTaskEditMcp(options.editTask).catch(() => {
          context.logger.warn({ event: "task_edit.action_unavailable" }, "Task edit action unavailable; execution continues");
          return undefined;
        });
        if (options.setGoalStatus) goalStatusServerPromise ??= startGoalStatusMcp(options.setGoalStatus).catch(() => {
          context.logger.warn({ event: "goal_status.action_unavailable" }, "Goal Status action unavailable; execution continues");
          return undefined;
        });
        if (options.requestPermission) permissionServerPromise ??= startPermissionRequestMcp(options.requestPermission).catch(() => {
          context.logger.warn({ event: "permission.action_unavailable" }, "Permission request action unavailable; execution continues");
          return undefined;
        });
        const servers = {
          ...Object.fromEntries((options.mcpServers ?? []).filter(server => !server.name.startsWith("tmatrix"))
            .map(server => [server.name, server])),
          // TMatrix's own tools come last so no other entry can replace them.
          "tmatrix-status": await statusServerPromise,
          "tmatrix-upload": await uploadServerPromise,
          "tmatrix-tasks": await taskServerPromise,
          "tmatrix-goal-status": await goalStatusServerPromise,
          "tmatrix-permission": await permissionServerPromise
        };
        if (Object.values(servers).some(Boolean)) {
          directory = await prepareMcpDirectory(servers, directory).catch(() => {
            context.logger.warn({ event: "gemini.mcp_config_unavailable" }, "Antigravity CLI MCP config unavailable; execution continues");
            return directory;
          });
        }
        return yield* runProcess(prepared.payload, turn, directory);
      } finally {
        if (directory) await rm(directory, { recursive: true, force: true });
      }
    }

    async function* runProcess(
      payload: string, turn: TurnOptions, directory?: string
    ): AsyncGenerator<WorkerThreadEvent, Result | "missing"> {
      ensureOpen(turn.signal);

      const requestedId = id;
      try {
        const args = argumentsFor(options, requestedId, turn, directory);
        current = new RuntimeProcess(executable, args, options.workingDirectory, environment, runtimeName);
      } catch {
        throw launchFailure();
      }
      const child = current;
      const abort = () => { void child.stop().catch(() => undefined); };
      turn.signal?.addEventListener("abort", abort, { once: true });
      let startupExpired = false;
      const startupTimer = setTimeout(() => {
        startupExpired = true;
        abort();
      }, INIT_TIMEOUT_MS);
      let activity: ReturnType<typeof createGeminiActivity> | undefined;
      let result: Result | undefined;
      let exitTimer: ReturnType<typeof setTimeout> | undefined;
      let resultExitDeadline: Promise<void> | undefined;
      let reaped = false;
      try {
        for await (const line of child.lines) {
          ensureOpen(turn.signal);
          const event = decode(line);
          if (!event) continue;

          if (event.event === "init") {
            const init = initEvent.safeParse(event);
            if (activity || result || !init.success || init.data.init.model !== options.model) {
              throw turnFailure("Antigravity CLI initialized with unexpected conversation metadata");
            }
            clearTimeout(startupTimer);
            if (requestedId && init.data.conversation_id !== requestedId) return "missing";

            id = init.data.conversation_id;
            activity = createGeminiActivity(id);
            yield { type: "thread.started", thread_id: id };
            ensureOpen(turn.signal);
            await turn.beforeStart?.();
            ensureOpen(turn.signal);
            // agy can replace a missing resume ID. Ticket input stays local until the matching init.
            child.send(payload);
            yield { type: "turn.started" };
          } else if (activity && event.event === "step_update") {
            yield* activity.handle(event);
          } else if (event.event === "result") {
            const parsed = resultEvent.safeParse(event);
            if (result || !parsed.success || (activity && parsed.data.result.conversation_id !== id)) {
              throw turnFailure("Antigravity CLI returned an invalid result");
            }
            result = parsed.data.result;
            clearTimeout(startupTimer);
            resultExitDeadline = new Promise(resolve => {
              exitTimer = setTimeout(() => {
                context.logger.warn({ event: "gemini.stopped_after_result" },
                  "Antigravity CLI stayed open after its final result; stopping it");
                reaped = true;
                abort();
                resolve();
              }, afterResultExitMs);
            });
            void child.exit.then(() => clearTimeout(exitTimer));
          }
        }

        // stdout can close before the process exits. Keep the deadline active until either happens.
        if (resultExitDeadline) await Promise.race([child.exit, resultExitDeadline]);
        clearTimeout(exitTimer);
        if (reaped) await child.stop();
        const exit = await child.exit;
        ensureOpen(turn.signal);
        if (startupExpired) {
          throw turnFailure("Antigravity CLI did not initialize within 60 seconds. Update agy and verify sign-in as the worker account.");
        }
        if (exit.kind === "unavailable" || (!activity && (exit.code === 126 || exit.code === 127))) {
          throw launchFailure();
        }
        if (result?.status !== "SUCCESS" && /authentication required|unauthenticated|not logged in|please (?:log|sign) in/i.test(result?.error ?? "")) {
          throw turnFailure("Antigravity CLI authentication failed. Check the worker account's agy sign-in or API credentials.");
        }
        if (result?.status === "ERROR" && /^invalid model selection\b/i.test(result.error ?? "")) {
          throw turnFailure("Antigravity CLI rejected the configured model. Run agy models as the worker account and select a listed model ID.");
        }
        if (result?.status === "WAITING") {
          throw turnFailure("Antigravity CLI is waiting for input. Check the worker account's native agy permissions and provide any required context before retrying.");
        }
        if (result?.denied_actions?.length) {
          const tools = [...new Set(result.denied_actions.map(denied => denied.display_name ?? denied.action))].join(", ");
          throw turnFailure(`Antigravity CLI denied ${tools} because the tool needed approval that an unattended run cannot give. Check the worker account's agy permissions before retrying.`);
        }
        if ((!reaped && exit.code !== 0) || child.inputFailed || (result && result.status !== "SUCCESS")) {
          const message = "Antigravity CLI ended the turn with an error";
          context.logger.warn({
            event: "gemini.turn_error",
            exit_code: exit.code,
            result_status: result?.status,
            result_error: result?.error?.slice(0, 500)
          }, message);
          if (result?.status !== "SUCCESS" && USAGE_LIMIT.test(result?.error ?? "")) throw usageLimitFailure();
          throw turnFailure(message);
        }
        if (!activity || !result) {
          throw turnFailure("Antigravity CLI ended the stream before completing the turn");
        }
        return result;
      } finally {
        clearTimeout(startupTimer);
        clearTimeout(exitTimer);
        turn.signal?.removeEventListener("abort", abort);
        await child.stop();
        current = undefined;
      }
    }

    return { async runStreamed(input, turn) { return { events: run(input, turn) }; } };
  }

  return {
    startThread: options => thread(options),
    resumeThread(id, options) {
      if (!conversationId.safeParse(id).success) throw turnFailure("The saved Antigravity conversation ID is invalid");
      return thread(options, id);
    },
    close: () => closePromise ??= close()
  };
}

/**
 * Deny rules for answer-only runs. agy honors deny rules even with --dangerously-skip-permissions,
 * including inside compound commands. `write_file(*)` blocks its file write and edit tools.
 * agy has no read-only shell mode and no file search tool without the shell, so commands are
 * denied by prefix: a shell redirect (`echo x > file`) or an unlisted program can still write.
 */
const ANSWER_ONLY_DENY = [
  "write_file(*)",
  ...["rm", "rmdir", "mv", "cp", "touch", "mkdir", "ln", "chmod", "chown", "truncate", "tee", "dd", "install", "sed -i",
    "bash", "sh", "zsh", "env", "xargs", "python", "python3", "node", "npx", "npm", "pnpm", "yarn", "tsx", "perl", "ruby", "make",
    "curl", "wget", "ssh", "scp", "rsync", "docker", "systemctl", "wrangler",
    "git -C", "git -c", "git --git-dir", "git --work-tree",
    "git add", "git am", "git apply", "git branch -d", "git branch -D", "git checkout", "git cherry-pick", "git clean", "git commit",
    "git config", "git fetch", "git gc", "git merge", "git mv", "git pull", "git push", "git rebase", "git reset", "git restore",
    "git revert", "git rm", "git stash", "git switch", "git tag", "git update-ref", "git worktree",
    "gh api", "gh pr create", "gh pr merge", "gh pr close", "gh pr comment", "gh pr edit", "gh pr review", "gh pr ready",
    "gh issue create", "gh issue close", "gh issue comment", "gh issue edit", "gh release", "gh repo create", "gh repo delete",
    "gh repo edit", "gh workflow run", "gh run rerun", "gh run cancel", "gh secret", "gh variable", "gh label"
  ].map(command => `command(${command})`)
];

function argumentsFor(
  options: RuntimeThreadOptions, id: string | undefined, turn: TurnOptions, directory?: string
): string[] {
  return [
    "--input-format", "stream-json", "--output-format", "stream-json",
    "--disable-slash-commands",
    // Unattended turns cannot answer approval prompts; agy would deny the tool and cancel the turn.
    "--dangerously-skip-permissions",
    ...(options.sandboxMode === "read-only" ? ["--settings", JSON.stringify({ permissions: { deny: ANSWER_ONLY_DENY } })] : []),
    "--model", options.model,
    ...(id ? ["--conversation", id] : []),
    ...(directory ? ["--add-dir", directory] : []),
    ...(turn.outputSchema === undefined ? [] : ["--json-schema", JSON.stringify(turn.outputSchema)])
  ];
}

async function prepareMcpDirectory(
  servers: Record<string, Pick<LocalMcpServer, "url"> & { headers: Record<string, string> } | Omit<StdioMcpServer, "name"> | undefined>,
  existing: string | undefined
): Promise<string> {
  const directory = existing ?? await createSecretDirectory("agy-mcp");
  const configDirectory = join(directory, ".agents");
  try {
    // agy discovers workspace MCP configs in directories passed with --add-dir.
    await mkdir(configDirectory);
    await writeFile(join(configDirectory, "mcp_config.json"), JSON.stringify({
      mcpServers: Object.fromEntries(Object.entries(servers).flatMap(([name, server]) =>
        // agy reads HTTP servers from serverUrl, not url.
        !server ? [] : [[name, "url" in server ? { serverUrl: server.url, headers: server.headers }
          : { command: server.command, args: server.args, env: server.env }]]))
    }), { mode: 0o600 });
    return directory;
  } catch (error) {
    await rm(existing ? configDirectory : directory, { recursive: true, force: true });
    throw error;
  }
}

function encodeInput(content: string): string {
  return JSON.stringify({ event: "user", message: { content } }) + "\n";
}

async function prepareInput(input: Input, signal?: AbortSignal): Promise<PreparedInput> {
  if (typeof input === "string") return { payload: encodeInput(input) };
  const text = input.flatMap(entry => entry.type === "text" ? [entry.text] : []).join("\n");
  const images = input.filter(entry => entry.type === "local_image");
  if (images.length === 0) return { payload: encodeInput(text) };

  let directory: string | undefined;
  try {
    directory = await createSecretDirectory("agy-images");
    const mentions: string[] = [];
    for (const [index, image] of images.entries()) {
      signal?.throwIfAborted();
      const extension = extname(image.path).toLowerCase();
      if (!/^\.(?:png|jpe?g|gif|webp)$/.test(extension)) throw new Error("Unsupported image type");
      const path = join(directory, `image-${index + 1}${extension}`);
      await copyFile(image.path, path);
      mentions.push(`@${path}`);
    }
    return { payload: encodeInput(`${text}\n\nLocal image attachments (inspect these files):\n${mentions.join("\n")}`), directory };
  } catch {
    if (directory) await rm(directory, { recursive: true, force: true });
    signal?.throwIfAborted();
    throw turnFailure("Antigravity CLI could not prepare the attached images.");
  }
}

function decode(line: string): z.infer<typeof eventHeader> | undefined {
  try {
    const parsed = eventHeader.safeParse(JSON.parse(line));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function launchFailure(): WorkerError {
  return turnFailure("Antigravity CLI could not start. Install agy on the worker PATH or set TMATRIX_AGY_PATH to its executable, and verify the working directory.");
}

function usageLimitFailure(): WorkerError {
  return new WorkerError({
    code: "GEMINI_USAGE_LIMIT", stage: "gemini.turn",
    message: "Antigravity CLI reported that its usage limit was reached."
  });
}

function turnFailure(message: string): WorkerError {
  return new WorkerError({ message, code: "GEMINI_TURN_FAILED", stage: "gemini.turn" });
}
