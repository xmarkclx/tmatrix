import { expect, it, vi } from "vitest";
import { ApiClient } from "../src/api-client.js";
import { nullLogger } from "../src/logger.js";
import { Metrics } from "../src/metrics.js";
import { TicketRunner } from "../src/runner.js";
import type { Input, RuntimeThreadOptions, WorkerThreadEvent } from "../src/runtime-adapter.js";
import { ticketSchema } from "../src/types.js";
import { makeConfig, makeTicket, statusUpdateBinding } from "./helpers.js";

const legacyMessageRule = "Keep user_message concise: explain what changed and why, and link the PR and preview when available. Rely on linked PR/CI evidence instead of repeating verification results, diffs, file inventories, or logs. Mention remaining limitations or failures that affect review. For work without a PR, include only the brief evidence needed to assess the result. Technical details are optional; do not add a mandatory accordion or a no-changes statement for routine read-only or follow-up work. Do not copy context_summary, secrets, or hidden reasoning into the visible message.";

const legacyStatusPrompt = `## Status updates
While you work you can call \`post_status_update\` to post a short, silent note to the task thread. It sends no notifications and does not change the task status. Use it for meaningful milestones, long-running progress (for example "Download 96% done") or to answer a local TMatrix message mid-work. When a person's comment arrives while you work (shown as "Human instruction #ID") and asks something you can answer now, answer it with \`post_status_update\` and set \`reply_to_comment_id\` to that ID, then keep working; the answer is threaded under their comment. Keep each to one or two sentences and do not narrate routine steps; updates are rate limited. Your final structured handoff is still the one summary reply: make it complete on its own and never leave questions or required actions only in a status update.
Your working commentary also appears in the task thread. Keep it brief and user-friendly.

`;

it.each([false, true])("omits image uploads and preserves the legacy handoff schema and POST body (status updates: %s)", async (statusUpdates) => {
  const logger = nullLogger();
  const metrics = new Metrics();
  const fetch = vi.fn<typeof globalThis.fetch>(async (url) =>
    new URL(String(url)).pathname.endsWith("/history")
      ? Response.json({ summary: "Earlier context." })
      : new Response(null, { status: 204 })
  );
  const api = new ApiClient({ config: makeConfig(), logger, metrics, fetch });
  const captured: { prompt: Input; schema: string | undefined }[] = [];
  const threadOptions: RuntimeThreadOptions[] = [];
  const runner = new TicketRunner({
    api, logger, metrics, workingDirectory: process.cwd(),
    runtimeFactory: () => ({
      startThread: (runtimeOptions) => {
        threadOptions.push(runtimeOptions);
        return {
          async runStreamed(prompt, options) {
            captured.push({ prompt, schema: JSON.stringify(options?.outputSchema) });
            return {
              events: (async function* (): AsyncGenerator<WorkerThreadEvent> {
                yield { type: "thread.started", thread_id: "legacy-thread" };
                yield { type: "item.completed", item: {
                  id: "handoff", type: "agent_message",
                  text: '{"outcome":"AI_DONE","context_summary":"Work recorded.","user_message":"Ready for review.","close_task":false}'
                } };
                yield { type: "turn.completed", usage: {
                  input_tokens: 10, cached_input_tokens: 2, cache_write_input_tokens: 0,
                  output_tokens: 4, reasoning_output_tokens: 1
                } };
              })()
            };
          }
        };
      }
    })
  });
  const ticket = ticketSchema.parse(makeTicket());
  if (statusUpdates) ticket.endpoints.status_update = statusUpdateBinding;
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-12-06T00:00:00.000Z"));
    expect(await runner.run(ticket, { runId: "legacy-handoff", recovered: false }))
      .toEqual({ status: "completed", threadId: "legacy-thread" });
  } finally {
    vi.useRealTimers();
  }

  expect(threadOptions).toHaveLength(1);
  expect(threadOptions[0]).not.toHaveProperty("uploadImage");
  expect(threadOptions[0]).not.toHaveProperty("editTask");
  expect(threadOptions[0]).not.toHaveProperty("requestPermission");
  expect(captured).toEqual([{
    prompt: `# AI Worker ticket
Ticket ID: T-1001

Follow the ticket instructions exactly. The ticket decides how and where to deliver the work. Continue from the durable history when it shows prior progress; do not repeat completed side effects.

## Ticket instructions
Create HelloWorld.md with Hello World.

## Additional ticket data
{
  "execution_mode": "NORMAL",
  "model": "gpt-5.6-sol",
  "reasoning_effort": "medium",
  "service_tier": "default"
}

## Durable ticket history
{"summary":"Earlier context."}

${statusUpdates ? legacyStatusPrompt : ""}Return the required structured handoff. Use outcome AI_DONE when the work is ready for user review, or AI_NEEDS_FEEDBACK when a specific human answer is required. Any inherited_context in durable history is branch-specific prior-session evidence; the current ticket and latest human revision override it, and important claims should be verified against the workspace. context_summary is private rolling operational memory attached to the same comment as user_message: record completed work, artifacts, decisions, verification, blockers, and next steps for a fresh worker; keep it as short as useful and normally under 8000 characters, and never include secrets or hidden chain-of-thought. Keep user_message concise and human-facing, and do not duplicate the context summary in it.
Worker commentary and status updates are one-way. A new Tzu Do comment may reach this active turn, but only a returned handoff can ask the person for an answer. If a human answer blocks progress, stop starting new work, let any background job you started finish or stop it, and return AI_NEEDS_FEEDBACK right away with the questions at the bottom of user_message. For questions that do not block the work, continue on stated assumptions and list them in the handoff.
Set close_task to true only with AI_DONE and an explicit request in the latest human instructions to close or complete the task.
${legacyMessageRule}`,
    schema: JSON.stringify({
      type: "object",
      additionalProperties: false,
      required: ["outcome", "context_summary", "user_message", "close_task"],
      properties: {
        outcome: { type: "string", enum: ["AI_DONE", "AI_NEEDS_FEEDBACK"] },
        context_summary: {
          type: "string", minLength: 1, maxLength: 100000,
          description: "Private operational continuation state for the next fresh AI session: completed work, artifacts, decisions, verification, blockers, and next steps. Keep it as short as useful and normally under 8000 characters. Never include secrets or hidden chain-of-thought."
        },
        user_message: {
          type: "string", minLength: 1, maxLength: 100000,
          description: `Concise human-visible result or question. Do not repeat the continuation context. ${legacyMessageRule}`
        },
        close_task: {
          type: "boolean",
          description: "true only when the human's latest instructions explicitly ask you to close, complete or mark the task done, and outcome is AI_DONE; otherwise false."
        }
      }
    })
  }]);
  expect(fetch.mock.calls.filter(([url]) => String(url).endsWith("/result"))
    .map(([url, options]) => [url, options?.method, options?.body]))
    .toEqual([[
      "https://tasks.example.test/api/tickets/T-1001/result", "POST",
      '{"ticket_id":"T-1001","worker_id":"w-1001","instance_id":"test-instance","swarm_id":"test-swarm","input_revision":0,"status":"completed","outcome":"AI_DONE","context_summary":"Work recorded.","user_message":"Ready for review.","final_response":"Ready for review.","thread_id":"legacy-thread","started_at":"2026-12-06T00:00:00.000Z","completed_at":"2026-12-06T00:00:00.000Z","duration_ms":0,"usage":{"input_tokens":10,"cached_input_tokens":2,"cache_write_input_tokens":0,"output_tokens":4,"reasoning_output_tokens":1}}'
    ]]);
});
