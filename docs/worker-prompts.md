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

TMatrix adds a short "Image uploads" section to the prompt and exposes a local `upload_image` MCP tool to Codex, Claude Code (headless and tmux), and Gemini. The tool accepts an absolute path to a local PNG, JPEG, GIF, or WebP file up to 10 MiB, verifies its file signature before reading, and uploads it through the daemon's authenticated Tzu Do session (`POST /api/uploads/images/upload`) so worker credentials never enter the runtime. `ImageUploader` caps each run at 20 successful uploads, returns the relative Markdown image `url` on success, and rejects invalid paths, non-images, or calls after teardown.
