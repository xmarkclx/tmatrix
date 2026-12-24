# Worker prompt history

TMatrix fetches durable history once per ticket. It uses the full response to find the conversation and detect changes to task context. Only the prompt and the history tool determine which parts the model sees.

A resumed conversation receives the latest triggering comment and changed task context. Codex can call `read_ticket_history` when it needs an older comment. Call it without arguments to list recent comment IDs, with `before_comment_id` to page backward, or with `comment_id` to read a single comment. The tool serves the active ticket's history from memory and can return the private continuation selected for this reply.

A fresh conversation, including recovery when a saved conversation is missing, receives the task instructions and current request. When the worker can prove that the full comment section matches the fetched history, it replaces that section with lookup instructions. If a saved continuation exists, the prompt gives its comment ID and asks the model to read it before acting on prior work. The latest human instructions still take precedence. The tool stays available for the life of the runtime.

The worker sends the complete comment section and continuation when it cannot validate the snapshot or prepare the lookup. It also uses the full prompt for history containing image links so images can still be attached to the turn. Live human edits still carry TzuDo's authoritative conversation snapshot. The `serializePromptHistory` helper removes proven duplicate copies in the JSON supplement on both paths.

## Measured initial input size

The synthetic fixture captures the input `TicketRunner` hands to its runtime. The table measures UTF-8 bytes before the model reads any comments. It excludes provider overhead and follow-up tool calls.

| Synthetic ticket | Full history | On-demand history |
| --- | ---: | ---: |
| No comments | 12,173 | 12,173 |
| 12 comments and a saved continuation | 23,310 | 12,564 |
| 100 comments and a saved continuation | 104,933 | 12,564 |

Run the measurement with `node --import tsx scripts/measure-worker-prompt.mjs` after `npm ci`.

## Terminal display limit

The local initial-prompt preview stores at most 200 lines and 16 KiB of JSON-encoded UTF-8. The terminal displays a notice when it shows an excerpt. Long task instructions can still exceed the display limit.

## Status updates

When a ticket includes the optional `status_update` endpoint, TMatrix adds a short "Status updates" section to the prompt and exposes a `post_status_update` tool to Codex, Claude Code, and Gemini. The tool posts a silent note to the task thread. Working commentary also appears in the thread. Tzu Do receives one final structured handoff. When a newer task revision arrives before delivery, the next turn carries forward completed work that still applies. A queued local check-in can display a brief reply in TMatrix while keeping the completed task handoff for Tzu Do.

The tool accepts an optional `reply_to_comment_id`. When a person's comment arrives mid-run ("Human instruction #ID" in the steering input), the agent can answer it with that ID and keep working. Tzu Do threads the answer under the comment.

`StatusUpdateReporter` limits tool updates to 20 successful posts per run, at least 30 seconds apart. Up to five threaded answers wait in order. For progress notes, only the newest pending note waits.

Commentary has no spacing or per-run post limit. TMatrix sends one request at a time and keeps up to 100 commentary messages in order, dropping the oldest when the queue fills. Waiting answers go first, then commentary, then the pending progress note when its spacing allows. An HTTP 429 stops commentary for the rest of the run. TMatrix drops queued updates when the run ends. Tickets without the endpoint have no status update prompt, tool, or posts.

## Image uploads

When a ticket includes the optional `endpoints.image_upload` binding and the ticket API supports uploads, TMatrix adds an "Image uploads" section to the prompt and exposes the local `upload_image` MCP tool to Codex, Claude Code (headless and tmux), and Gemini. Like `endpoints.status_update`, the binding must declare a credential-free HTTPS `POST` URL on the poll origin. The daemon sends the image to that URL using its authenticated session and keeps worker credentials out of the runtime.

The tool accepts an absolute path to a local PNG, JPEG, GIF, or WebP file up to 10 MiB. It checks the file signature and rejects invalid paths, unsupported files, and calls after teardown. Each run allows 20 successful uploads. The tool returns a Markdown image `url` as a safe same-origin path beginning with `/` (with an optional query string) or a credential-free `https://` URL. Both forms must be free of fragments.

## Editing other tasks

When a ticket includes the optional `endpoints.task_action` binding and the ticket API supports task actions, TMatrix adds an "Editing other tasks" section to the prompt and exposes the local `edit_task` MCP tool (server `tmatrix-tasks`) to Codex, Claude Code (headless and tmux), and Gemini. The binding must declare a credential-free HTTPS `POST` URL on the poll origin. The daemon sends each edit with its authenticated session and keeps worker credentials out of the runtime.

The tool takes a `type` (`append_description`, `replace_description`, `add_comment`, `update_fields`, `create_task`, `move_task`, `queue_ai`, or `cancel_ai`) and the fields that type needs. `update_fields` accepts `title`, `status`, `priority`, `tags`, and `personality` (a personality ID such as `FAST`, `NORMAL`, `HIGH` or a UUID, or its exact name; at least one field is required). `queue_ai` accepts an optional `instruction` of up to 20,000 characters. Tzu Do posts it on the target task as a comment labelled as written by AI, then queues the run in that task's conversation. The instruction is required when the target task already has an AI reply. Tzu Do refuses it with reason `ai_instruction_chain` when the current run was itself started by an AI-written instruction, and with `own_task` for the worker's own task (`move_task` is the exception). Every type except `create_task` needs a `target`: a canonical task ID or a display label such as `RENEW-39`.

`move_task` moves tasks with their subtasks. It takes `target`, or `targets` with up to 100 tasks, plus a destination: `parent` (a task), `project` (its top level), or `top_level: true`. TMatrix sends one action for each task, in order, so each move has its own log entry and counts as one edit. It returns `moved` with a `results` row for each task: `applied` with the label and the old and new place, `blocked` with the reason (such as a cycle), or `failed`. A moved task keeps its ID, comments and AI work. Moving to another project gives it a new label there, so list tasks by ID if one call moves both a task and its subtask to another project. The worker may move its own task. Text can hold up to 20,000 characters and a title up to 500. TMatrix adds a fresh idempotency ID to each edit and reuses it when a request is retried.

Apart from `move_task`, the tool returns Tzu Do's answer unchanged: `applied` with the task ID, label, and edit count; `permission_required` with reason `ai_run`; or `blocked`. A request that fails returns `failed` with a message. Edits have no per-run limit and need no permission; Tzu Do enforces the permission rules for starting and stopping AI runs. An HTTP 409 closes the tool for the rest of the run, and later calls return `rejected` with reason `closed`, as do calls after teardown. Tickets without the binding have no prompt section and no tool.

## Goal Status

When a ticket includes the optional `endpoints.goal_status` binding and the ticket API supports it, TMatrix adds a "Goal Status" section to the prompt and exposes the local `set_goal_status` MCP tool (server `tmatrix-goal-status`) to Codex, Claude Code (headless and tmux), and Gemini. The binding must declare a credential-free HTTPS `POST` URL on the poll origin.

The tool accepts `markdown` of up to 1,000 characters; an empty string clears the Goal Status. Each call replaces the task's current Goal Status, and TMatrix sends calls in order so the latest one wins. Tzu Do coalesces rapid history entries, so TMatrix does not throttle the tool. The tool returns `saved` with `goal_status_at`, or `failed` with a message. A rate-limited request is not retried. An HTTP 409 closes the tool for the rest of the run, and later calls return `rejected` with reason `closed`. Tickets from older servers without the binding have no prompt section and no tool; if the tool is ever called without the binding, it returns `unavailable` with "Goal Status is not available on this Tzu Do server."

## Answer-only runs

When a ticket has `answer_only: true`, such as a question an Executive Officer asks a task's AI, TMatrix adds an "Answer-only run" section to the prompt and withholds `edit_task`, `set_goal_status`, and `request_permission`, even when the ticket carries their bindings. `post_status_update`, `upload_image`, and the ticket's MCP servers stay available. Steering messages do not change the mode.

The runtime is also launched read-only (`sandboxMode: "read-only"`):

| Runtime | Enforcement |
| --- | --- |
| Codex | `sandbox: "read-only"` on the thread and `sandboxPolicy: { type: "readOnly", networkAccess: false }` on every turn. The OS sandbox refuses all file writes; shell commands have no network, so `gh` and `git push` fail. |
| Claude Code (headless and tmux) | `--permission-mode dontAsk`, `--disallowedTools "Edit Write NotebookEdit MultiEdit"`, and `--allowedTools` for WebFetch, WebSearch, read-only `gh` subcommands, and the configured MCP servers. Claude Code denies every other tool call that is not read-only, including Bash commands that write. |
| Antigravity (`agy`) | `--settings` with `permissions.deny` for `write_file(*)` and a list of mutating command prefixes. agy has no read-only shell mode, so a shell redirect or an unlisted program can still write; the prompt covers those. |


When a ticket includes both the `endpoints.permission_request` and `endpoints.permission_status` bindings and the ticket API supports them, TMatrix adds an "Asking permission" section to the prompt and exposes the local `request_permission` MCP tool (server `tmatrix-permission`) to the same runtimes. Both bindings must be credential-free HTTPS `POST` URLs on the poll origin.

The tool accepts a `message` of up to 1,000 characters and `ai_runs` (1 to 500); both are required. The prompt tells the agent to ask once for the whole batch. It also tells the agent to send every planned `queue_ai` and collect the results before asking, because Tzu Do starts the run without a request when the person lets task AIs start runs on their own (up to a daily limit). The agent asks for runs only after `queue_ai` returns `permission_required`, and always before `cancel_ai`. TMatrix posts the request, then checks its status every 5 seconds. Each check is a short request. One call waits up to 45 seconds and then returns `pending`; the agent calls again with the same arguments and TMatrix keeps waiting on the same request, up to 10 minutes from the first call, so the person is asked once. The tool returns `approved`, `rejected`, `pending`, `timeout`, or `failed` with a message. An expired request returns `timeout`. A status check that fails with a network or server error counts as no answer yet, and the wait continues. The wait stops when the run is cancelled or ends.

Agent runtimes cut off tool calls that stay silent for about a minute, which is why one call waits at most 45 seconds. TMatrix also sets `tool_timeout_sec` to 120 on Codex's `tmatrix_permission` server; Claude Code and Gemini use their default tool timeouts.
