import { z } from "zod";
import { handoffShaped } from "../../helpers/handoff-shaped.js";
import { secretToolName, TOOL_PAYLOAD_REDACTED } from "../../helpers/is-secret-tool-call.js";
import type { WorkerThreadEvent } from "../../runtime-adapter.js";

const MAX_ASSISTANT_CHARS = 16_000;
const MAX_TOOL_CHARS = 1_200;
const MAX_OUTPUT_CHARS = 1_500;
const MAX_OUTPUT_LINES = 30;

const stepEvent = z.object({
  event: z.literal("step_update"),
  step_update: z.object({
    conversation_id: z.string().optional(),
    step_index: z.int().nonnegative(),
    state: z.enum(["ACTIVE", "DONE", "ERROR", "FAILED", "CANCELLED"]),
    step_type: z.enum(["agent_response", "tool"]),
    text_delta: z.string().optional(),
    tool_name: z.string().optional(),
    tool_info: z.object({
      name: z.string().optional(),
      parameters: z.record(z.string(), z.unknown()).optional().catch(undefined),
      output: z.string().optional().catch(undefined),
      is_error: z.boolean().optional().catch(undefined),
      error: z.string().optional().catch(undefined)
    }).optional(),
    error: z.string().optional().catch(undefined)
  })
});

const todoSchema = z.array(z.object({ title: z.string(), status: z.string() }));
const todoMarkers = new Map([
  ["done", "[x]"], ["completed", "[x]"], ["in_progress", "[~]"],
  ["pending", "[ ]"], ["skipped", "[-]"], ["failed", "[!]"]
]);

export function createGeminiActivity(expectedConversationId?: string) {
  const responses = new Map<number, string | null>();
  const tools = new Map<number, { name: string; finished: boolean }>();

  function* handle(event: unknown): Iterable<WorkerThreadEvent> {
    const parsed = stepEvent.safeParse(event);
    if (!parsed.success) return;
    const step = parsed.data.step_update;
    if (expectedConversationId !== undefined && step.conversation_id !== undefined &&
        step.conversation_id !== expectedConversationId) return;

    if (step.step_type === "agent_response") {
      const buffered = responses.get(step.step_index);
      const delta = step.text_delta ?? "";
      // Drop oversized steps because a truncated handoff can look like commentary.
      const text = buffered === null || (buffered?.length ?? 0) + delta.length > MAX_ASSISTANT_CHARS
        ? null : (buffered ?? "") + delta;
      if (step.state === "ACTIVE") {
        responses.set(step.step_index, text);
        return;
      }
      responses.delete(step.step_index);
      const trimmed = text?.trim();
      if (step.state === "DONE" && trimmed && !handoffShaped(trimmed)) {
        yield { type: "local.activity", kind: "gemini.assistant", text: trimmed };
      }
      return;
    }

    const previous = tools.get(step.step_index);
    if (previous?.finished) return;
    const secretName = secretToolName(previous?.name) ?? secretToolName(step.tool_name) ??
      secretToolName(step.tool_info?.name, step.tool_info?.parameters);
    const name = secretName ?? step.tool_name ?? step.tool_info?.name ?? previous?.name;
    if (!name) return;
    const finished = step.state !== "ACTIVE";
    tools.set(step.step_index, { name, finished });
    if (name === "finish") return;

    if (secretName) {
      if (secretName !== previous?.name) {
        yield { type: "local.activity", kind: "gemini.tool", text: `${name} ${TOOL_PAYLOAD_REDACTED}` };
      }
    } else if (!previous) {
      const input = step.tool_info?.parameters ?? {};
      const todos = name === "update_steps" ? todoSchema.safeParse(input.steps).data : undefined;
      if (todos) {
        yield { type: "local.activity", kind: "gemini.todo",
          text: todos.map(todo => `${todoMarkers.get(todo.status) ?? "[ ]"} ${todo.title}`).join("\n") };
      } else {
        yield { type: "local.activity", kind: "gemini.tool", text: clip(describeTool(name, input), MAX_TOOL_CHARS) };
      }
    }

    if (!finished || name === "update_steps") return;
    const error = step.error?.trim() || step.tool_info?.error?.trim();
    const output = secretName ? "" : (step.tool_info?.output ?? "").replaceAll("\r\n", "\n").trim();
    const failed = step.state !== "DONE" || step.tool_info?.is_error === true || Boolean(error) ||
      /^Command exited with code (?!0\b)\d+/m.test(output);
    const label = `${name} ${failed ? "failed" : "result"}`;
    const body = secretName ? undefined : output || error?.replaceAll("\r\n", "\n");
    yield { type: "local.activity", kind: failed ? "gemini.output.failed" : "gemini.output",
      text: secretName ? `${label} ${TOOL_PAYLOAD_REDACTED}` : `${label}${body ? `\n${preview(body)}` : " (no output)"}` };
  }

  return { handle };
}

function describeTool(name: string, input: Record<string, unknown>): string {
  const field = (...keys: string[]) => keys.map(key => input[key]).find(value => typeof value === "string");
  const count = (key: string) => {
    const value = input[key];
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  };
  const path = () => field("Path", "TargetFile", "AbsolutePath", "FilePath", "path", "file_path") || "file";
  switch (name) {
    case "run_command":
      return `$ ${field("CommandLine", "command") || name}${detail(field("toolSummary"), "\n# ")}`;
    case "read_file": {
      const start = count("StartLine");
      const end = count("EndLine");
      const rangeStart = start === undefined && end === undefined ? "" : `#L${start ?? 1}`;
      const rangeEnd = end === undefined ? "" : `-${end}`;
      return `Read ${path()}${rangeStart}${rangeEnd}`;
    }
    case "write_file": {
      const lines = field("Content")?.split("\n").length;
      return `Write ${path()}${lines === undefined ? "" : ` (${lines} lines)`}`;
    }
    case "edit_file": {
      if (Array.isArray(input.Edits)) return `Edit ${path()} (${input.Edits.length} changes)`;
      const diff = [
        ...editLines(field("Target"), "-"),
        ...editLines(field("Replacement"), "+")
      ];
      return [`Edit ${path()}`, ...diff].join("\n");
    }
    case "search_web": return `Search the web${detail(field("Query", "query"))}`;
    case "invoke_subagent": {
      const role = field("Role");
      const type = field("TypeName");
      const label = role && type ? `${role} (${type})` : role || type;
      return `Invoke subagent${detail(label)}${detail(field("Prompt"), "\n")}`;
    }
    case "manage_task": return `Manage task${detail(field("Action"))}${detail(field("TaskId"))}`;
    case "schedule": {
      const duration = count("DurationSeconds");
      const durationLabel = duration === undefined ? "" : ` (${duration}s)`;
      return `Schedule${detail(field("CronExpression"))}${durationLabel}${detail(field("Prompt"), "\n")}`;
    }
    default: {
      const args = JSON.stringify(input);
      return args === "{}" ? name : `${name} ${args}`;
    }
  }
}

function detail(value: string | undefined, prefix = " "): string {
  return value ? prefix + value : "";
}

function editLines(text: string | undefined, mark: string): string[] {
  return text ? text.split(/\r?\n/, 8).map(line => `${mark} ${line}`) : [];
}

function preview(output: string): string {
  const lines = output.split("\n", MAX_OUTPUT_LINES + 1);
  if (lines.length > MAX_OUTPUT_LINES) lines.splice(MAX_OUTPUT_LINES - 1, 2, "…");
  return clip(lines.join("\n"), MAX_OUTPUT_CHARS);
}

function clip(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}
