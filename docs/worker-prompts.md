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

When a ticket includes the optional `status_update` endpoint, TMatrix adds a short "Status updates" section to the prompt and exposes a `post_status_update` tool to Codex and Claude Code. The tool posts a silent note to the task thread. Each structured reply in a run is also posted as a status update once the run continues past it; the last reply becomes the final handoff. Plain commentary is not posted.

The tool accepts an optional `reply_to_comment_id`. When a person's comment arrives mid-run ("Human instruction #ID" in the steering input), the agent can answer it with that ID and keep working; Tzu Do threads the answer under the comment. In-between replies are not threaded automatically, because TMatrix cannot tell which comment a reply answers.

`StatusUpdateReporter` limits each run to 20 posted updates, at least 30 seconds apart. An update that arrives too early waits as the single pending update, and a newer one replaces it. Answers to a person's comment are never replaced: up to 5 wait in order and are sent before the pending progress update. A pending update is dropped when the run ends because the final reply summarises the work. Tickets without the endpoint get no prompt section, no tool and no posted replies.
