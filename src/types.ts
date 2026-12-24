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
  thread_anchor_comment_id: externalIdSchema.nullable().optional(),
  /** The run may only answer: no file edits, commits, pull requests or task changes. Steering never changes it. */
  answer_only: z.boolean().optional()
};

export const ticketEndpointsSchema = z.object({
  mark_taken: z.string().min(1),
  progress: z.string().min(1),
  status_update: z.string().min(1).optional(),
  image_upload: z.string().min(1).optional(),
  task_action: z.string().min(1).optional(),
  goal_status: z.string().min(1).optional(),
  permission_request: z.string().min(1).optional(),
  permission_status: z.string().min(1).optional(),
  history: z.string().min(1),
  result: z.string().min(1)
});

function isAllowedMcpUrl(value: string): boolean {
  const url = new URL(value);
  return url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
}

/**
 * A remote MCP server the ticket asks the agent to use, such as Tzu Do's
 * Executive Officer tools. TMatrix adds it to the agent's MCP client with the
 * URL and headers as given; the server owns the tools and their permissions.
 */
export const MCP_SERVER_NAME = /^[a-z][a-z0-9_-]{0,31}$/;

export const remoteMcpServerSchema = z.object({
  // tmatrix* names belong to the daemon's own tools; a ticket must not be able to replace them.
  name: z.string().regex(MCP_SERVER_NAME).refine(name => !name.startsWith("tmatrix"), "tmatrix* MCP server names are reserved"),
  url: z.string().url().refine(isAllowedMcpUrl, "MCP servers must use https"),
  headers: z.record(z.string(), z.string())
});
export type RemoteMcpServer = z.infer<typeof remoteMcpServerSchema>;
/** A local command-line MCP server the person allowlisted in TMatrix settings. */
export interface StdioMcpServer { name: string; command: string; args: string[]; env: Record<string, string> }
/** An MCP server handed to the agent: remote (HTTP) or a local command. */
export type McpServer = RemoteMcpServer | StdioMcpServer;
/** A malformed list is dropped rather than failing the whole ticket. */
const mcpServersSchema = z.array(remoteMcpServerSchema).max(4).optional().catch(undefined);

export const ticketSchema = z.object({
  ticket_id: z.string().min(1),
  worker_id: z.string().min(1),
  instructions: z.string().min(1),
  endpoints: ticketEndpointsSchema,
  mcp_servers: mcpServersSchema,
  ...executionProfileShape,
  ...ticketContextShape
}).passthrough();

export const ownedTicketSchema = z.object({
  ticket_id: z.string().min(1),
  worker_id: z.string().min(1),
  instructions: z.string().min(1).optional(),
  endpoints: ticketEndpointsSchema.optional(),
  /** The server left out the prompt because this poll could not start the ticket. */
  payload_omitted: z.boolean().optional(),
  mcp_servers: mcpServersSchema,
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

/** Executive Officer turns run in their own lane, outside `max_workers`. */
export function isOfficerTicket(ticket: Ticket): boolean {
  return ticket.subject_kind === "officer";
}

export interface PollRequest {
  poll_id: string;
  instance_id: string;
  swarm_id?: string;
  available_slots: number;
  /** New Executive Officer turns this poll accepts, separate from available_slots. */
  officer_slots?: number;
  /** Owned claims this daemon already runs or has stopped. Their prompts are not needed. */
  known_worker_ids?: string[];
  /** Other owned claims this poll can start. The server may omit prompts beyond this. */
  recovery_slots?: number;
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
  "append_description", "replace_description", "add_comment", "update_fields", "create_task", "move_task", "queue_ai", "cancel_ai"
] as const;
/** Most tasks one `move_task` call may list. */
export const TASK_ACTION_TARGETS_LIMIT = 100;
const taskReference = z.string().min(1).max(200);

/** What the agent may send to `edit_task`; TMatrix adds the idempotency `id`. */
export const taskActionInputSchema = z.object({
  type: z.enum(TASK_ACTION_TYPES),
  target: taskReference.optional(),
  targets: z.array(taskReference).min(1).max(TASK_ACTION_TARGETS_LIMIT).optional(),
  top_level: z.boolean().optional(),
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
/** One change as Tzu Do receives it: a bulk move is sent as one action for each task, and `top_level` only when true. */
export type TaskAction = Omit<TaskActionInput, "targets" | "top_level"> & { id: string; top_level?: true };

export const taskActionResponseSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("applied"), task_id: z.string(), task_label: z.string().nullable(),
    edits_used: z.number(),
    /** `move_task` only: where the task was and where it is now. */
    message: z.string().optional()
  }),
  z.object({ status: z.literal("permission_required"), reason: z.literal("ai_run"), message: z.string() }),
  z.object({ status: z.literal("blocked"), reason: z.string(), message: z.string() })
]);
export type TaskActionResponse = z.infer<typeof taskActionResponseSchema>;

export const GOAL_STATUS_MARKDOWN_LIMIT = 1_000;
export const goalStatusResponseSchema = z.object({ success: z.literal(true), goal_status_at: z.string().nullable() });
export type GoalStatusResponse = z.infer<typeof goalStatusResponseSchema>;

export const PERMISSION_MESSAGE_LIMIT = 1_000;
export const PERMISSION_AI_RUNS_LIMIT = 500;

/** One batch permission request; TMatrix adds the idempotency `id`. */
export const permissionRequestInputSchema = z.object({
  message: z.string().min(1).max(PERMISSION_MESSAGE_LIMIT),
  ai_runs: z.number().int().min(1).max(PERMISSION_AI_RUNS_LIMIT)
}).strict();
export type PermissionRequestInput = z.infer<typeof permissionRequestInputSchema>;
export type PermissionRequest = PermissionRequestInput & { id: string };

export const permissionRequestResponseSchema = z.object({
  request_id: z.string().min(1), status: z.enum(["pending", "approved", "rejected"])
});
export type PermissionRequestResponse = z.infer<typeof permissionRequestResponseSchema>;
export const permissionStatusResponseSchema = z.object({ status: z.enum(["pending", "approved", "rejected", "expired"]) });
export type PermissionStatus = z.infer<typeof permissionStatusResponseSchema>["status"];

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
