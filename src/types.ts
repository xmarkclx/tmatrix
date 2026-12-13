import { z } from "zod";
import { externalIdSchema } from "./identity-transport.js";

export const executionModeSchema = z.enum(["FAST", "NORMAL", "HIGH"]);
export const modelSchema = z.string()
  .trim()
  .min(1)
  .max(255)
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/,
    "Model must be a valid model identifier"
  );
export const reasoningEffortSchema = z.enum([
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra"
]);
export const serviceTierSchema = z.enum(["default", "priority"]);

const executionProfileShape = {
  execution_mode: executionModeSchema,
  model: modelSchema,
  reasoning_effort: reasoningEffortSchema,
  service_tier: serviceTierSchema
};

const optionalExecutionProfileShape = {
  execution_mode: executionModeSchema.optional(),
  model: modelSchema.optional(),
  reasoning_effort: reasoningEffortSchema.optional(),
  service_tier: serviceTierSchema.optional()
};

export const conversationReferenceSchema = z.object({
  thread_id: z.string().trim().min(1).max(255),
  runtime: z.string().trim().min(1).max(64),
  scope: z.string().trim().min(1).max(128)
});
export type ConversationReference = z.infer<typeof conversationReferenceSchema>;

const ticketContextShape = {
  supports_recheck: z.boolean().optional(),
  recheck: z.looseObject({
    attempt: z.number(),
    max_attempts: z.number(),
    scheduled_at: z.string().nullish(),
    due_at: z.string().nullish()
  }).optional().catch(undefined),
  conversation: conversationReferenceSchema.nullable().optional(),
  task_id: externalIdSchema.optional(),
  input_revision: z.number().int().nonnegative().optional(),
  project_path: z.string().optional(),
  trigger_comment_id: externalIdSchema.nullable().optional(),
  thread_anchor_comment_id: externalIdSchema.nullable().optional()
};

export const ticketEndpointsSchema = z.object({
  mark_taken: z.string().min(1),
  progress: z.string().min(1),
  status_update: z.string().min(1).optional(),
  image_upload: z.string().min(1).optional(),
  task_action: z.string().min(1).optional(),
  permission_request: z.string().min(1).optional(),
  permission_status: z.string().min(1).optional(),
  /** Live chat with the person (Executive Officer turns). Enables the `chat` tool. */
  chat: z.string().min(1).optional(),
  history: z.string().min(1),
  result: z.string().min(1)
});

export const ticketSchema = z.object({
  ticket_id: z.string().min(1),
  worker_id: z.string().min(1),
  instructions: z.string().min(1),
  endpoints: ticketEndpointsSchema,
  ...executionProfileShape,
  ...ticketContextShape
}).passthrough();

export const ownedTicketSchema = z.object({
  ticket_id: z.string().min(1),
  worker_id: z.string().min(1),
  instructions: z.string().min(1).optional(),
  endpoints: ticketEndpointsSchema.optional(),
  ...optionalExecutionProfileShape,
  ...ticketContextShape
}).passthrough();

export const steeringEventSchema = z.object({
  worker_id: z.string().min(1),
  input_revision: z.number().int().nonnegative(),
  content: z.string().min(1),
  trigger_comment_id: externalIdSchema.nullable().optional()
}).passthrough();

/** Durable user cancellation delivered through both polling and push control. */
export const cancellationRequestSchema = z.object({
  event_id: z.string().min(1),
  ticket_id: z.string().min(1),
  worker_id: z.string().min(1),
  requested_at: z.iso.datetime(),
  acknowledge: z.string().min(1)
}).passthrough();

export const pollResponseSchema = z.object({
  new_tickets: z.array(ticketSchema).default([]),
  owned_in_progress: z.array(ownedTicketSchema).default([]),
  steering_events: z.array(steeringEventSchema).default([]),
  cancellation_requests: z.array(cancellationRequestSchema).default([]),
  control_url: z.string().min(1).optional(),
  usage_sync_requested_at: z.iso.datetime({ offset: true }).optional().catch(undefined)
}).passthrough();

export type TicketEndpoints = z.infer<typeof ticketEndpointsSchema>;
export type ExecutionMode = z.infer<typeof executionModeSchema>;
export type ReasoningEffort = z.infer<typeof reasoningEffortSchema>;
export type ServiceTier = z.infer<typeof serviceTierSchema>;
export type Ticket = z.infer<typeof ticketSchema>;
export type ExecutionProfile = Readonly<Pick<
  Ticket,
  "execution_mode" | "model" | "reasoning_effort" | "service_tier"
>>;
export type OwnedTicket = z.infer<typeof ownedTicketSchema>;
export type SteeringEvent = z.infer<typeof steeringEventSchema>;
export type CancellationRequest = z.infer<typeof cancellationRequestSchema>;
export type PollResponse = z.infer<typeof pollResponseSchema>;

export function isRecoverableOwnedTicket(ticket: OwnedTicket): ticket is Ticket {
  return typeof ticket.instructions === "string" &&
    ticket.endpoints !== undefined &&
    ticket.execution_mode !== undefined &&
    ticket.model !== undefined &&
    ticket.reasoning_effort !== undefined &&
    ticket.service_tier !== undefined;
}

export interface PollRequest {
  poll_id: string;
  instance_id: string;
  swarm_id?: string;
  available_slots: number;
}

export interface ProgressEvent {
  sequence: number;
  occurred_at: string;
  kind: string;
  input_revision: number;
  summary: Record<string, unknown>;
}

export interface StatusUpdate {
  id: string;
  occurred_at: string;
  text: string;
  source?: "tool" | "reply" | "commentary";
  /** The person's comment this update answers; omitted for progress notes. */
  reply_to_comment_id?: string;
}

export const TASK_ACTION_TEXT_LIMIT = 20_000;
export const TASK_ACTION_TITLE_LIMIT = 500;
export const TASK_ACTION_PERSONALITY_LIMIT = 80;
export const TASK_ACTION_TYPES = [
  "append_description", "replace_description", "add_comment", "update_fields", "create_task", "queue_ai", "cancel_ai"
] as const;
const taskReference = z.string().min(1).max(200);

/** What the agent may send to `edit_task`; TMatrix adds the idempotency `id`. */
export const taskActionInputSchema = z.object({
  type: z.enum(TASK_ACTION_TYPES),
  target: taskReference.optional(),
  text: z.string().max(TASK_ACTION_TEXT_LIMIT).optional(),
  title: z.string().min(1).max(TASK_ACTION_TITLE_LIMIT).optional(),
  project: taskReference.optional(),
  parent: taskReference.optional(),
  status: taskReference.optional(),
  priority: taskReference.optional(),
  tags: z.array(taskReference).max(50).optional(),
  personality: z.string().trim().min(1).max(TASK_ACTION_PERSONALITY_LIMIT).optional(),
  instruction: z.string().trim().min(1).max(TASK_ACTION_TEXT_LIMIT).optional()
}).strict();
export type TaskActionInput = z.infer<typeof taskActionInputSchema>;
export type TaskAction = TaskActionInput & { id: string };

export const taskActionResponseSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("applied"), task_id: z.string(), task_label: z.string().nullable(),
    edits_used: z.number(), edits_free_limit: z.number()
  }),
  z.object({ status: z.literal("permission_required"), reason: z.enum(["edit_limit", "ai_run"]), message: z.string() }),
  z.object({ status: z.literal("blocked"), reason: z.string(), message: z.string() })
]);
export type TaskActionResponse = z.infer<typeof taskActionResponseSchema>;

export const PERMISSION_MESSAGE_LIMIT = 1_000;
export const PERMISSION_EDITS_LIMIT = 1_000;
export const PERMISSION_AI_RUNS_LIMIT = 500;

/** One batch permission request; TMatrix adds the idempotency `id`. */
export const permissionRequestInputSchema = z.object({
  message: z.string().min(1).max(PERMISSION_MESSAGE_LIMIT),
  edits: z.number().int().min(1).max(PERMISSION_EDITS_LIMIT).optional(),
  ai_runs: z.number().int().min(1).max(PERMISSION_AI_RUNS_LIMIT).optional()
}).strict();
export type PermissionRequestInput = z.infer<typeof permissionRequestInputSchema>;
export type PermissionRequest = PermissionRequestInput & { id: string };

export const permissionRequestResponseSchema = z.object({
  request_id: z.string().min(1), status: z.enum(["pending", "approved", "rejected"])
});
export type PermissionRequestResponse = z.infer<typeof permissionRequestResponseSchema>;
export const permissionStatusResponseSchema = z.object({ status: z.enum(["pending", "approved", "rejected", "expired"]) });
export type PermissionStatus = z.infer<typeof permissionStatusResponseSchema>["status"];

export const CHAT_TEXT_LIMIT = 20_000;

export const CHAT_SEARCH_QUERY_LIMIT = 200;
export const CHAT_SEARCH_RESULT_LIMIT = 25;

/** What the agent asks of the `chat` tool: send a reply, wait for the person's next messages, or search tasks. */
export const chatInputSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("reply"), text: z.string().min(1).max(CHAT_TEXT_LIMIT) }).strict(),
  z.object({ action: z.literal("wait") }).strict(),
  z.object({
    action: z.literal("search"),
    query: z.string().max(CHAT_SEARCH_QUERY_LIMIT).optional(),
    project: z.string().min(1).max(200).optional(),
    status: z.array(z.string().min(1).max(40)).min(1).max(20).optional(),
    limit: z.number().int().min(1).max(CHAT_SEARCH_RESULT_LIMIT).optional()
  }).strict()
]);
export type ChatInput = z.infer<typeof chatInputSchema>;

/**
 * Tzu Do's answer to one chat request. `results` carries matching tasks for a
 * search; `messages` carries new messages from the person; `waiting` means none arrived yet; `end` means the session should finish
 * (idle too long or too many messages for one session).
 */
export const chatSearchResultSchema = z.object({
  id: z.string(),
  key: z.string().nullable(),
  title: z.string(),
  project: z.string(),
  projectId: z.string(),
  status: z.string(),
  updatedAt: z.string(),
  snippet: z.string()
});

export const chatResponseSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("sent"), report: z.array(z.string()).default([]) }),
  z.object({ status: z.literal("results"), tasks: z.array(chatSearchResultSchema), total: z.number().int(), note: z.string().optional() }),
  z.object({ status: z.literal("messages"), messages: z.array(z.object({ role: z.string(), text: z.string(), at: z.string() })).min(1) }),
  z.object({ status: z.literal("waiting") }),
  z.object({ status: z.literal("end"), reason: z.string() })
]);
export type ChatResponse = z.infer<typeof chatResponseSchema>;

export interface UsageSummary {
  input_tokens: number;
  cached_input_tokens: number;
  cache_write_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
}

export type TicketResult = {
  status: "completed" | "failed";
  input_revision: number;
  context_summary?: string;
  user_message?: string;
  final_response?: string;
  error?: {
    code: string;
    message: string;
    stage: string;
    retryable: boolean;
  };
  thread_id?: string;
  conversation?: ConversationReference;
  started_at: string;
  completed_at: string;
  duration_ms: number;
  usage?: UsageSummary;
} & (
  | { outcome?: "AI_DONE" | "AI_NEEDS_FEEDBACK"; close_task?: boolean; recheck_after_minutes?: never }
  | { outcome: "AI_RECHECK"; close_task: false; recheck_after_minutes: number }
);
