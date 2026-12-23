import { workerUsageEndpoint, type AccountUsage, type ProviderUsage } from "./worker-usage.js";
import type { SecurityAlert } from "./security-warning.js";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { IDENTITY_CONTRACT_HEADERS, parseIdentityJson, stringifyIdentityJson } from "./identity-transport.js";
import type { Logger } from "pino";
import type { WorkerConfig } from "./config.js";
import { errorContext, WorkerError } from "./errors.js";
import { redactPayload } from "./helpers/redact-secrets.js";
import type { UploadImagePayload } from "./helpers/read-upload-image.js";
import type { Metrics } from "./metrics.js";
import {
  goalStatusResponseSchema,
  permissionRequestResponseSchema,
  permissionStatusResponseSchema,
  pollResponseSchema,
  taskActionResponseSchema,
  type CancellationRequest,
  type GoalStatusResponse,
  type PermissionRequest,
  type PermissionRequestResponse,
  type PermissionStatus,
  type PollRequest,
  type PollResponse,
  type ProgressEvent,
  type RemoteMcpServer,
  type StatusUpdate,
  type TaskAction,
  type TaskActionResponse,
  type Ticket,
  type TicketResult
} from "./types.js";

type Fetch = typeof globalThis.fetch;
type Sleep = (milliseconds: number, signal?: AbortSignal) => Promise<void>;
type EndpointName =
  | "mark_taken"
  | "progress"
  | "status_update"
  | "image_upload"
  | "task_action"
  | "goal_status"
  | "permission_request"
  | "permission_status"
  | "history"
  | "result"
  | "cancellation_ack";
type TicketEndpointName = Exclude<EndpointName, "cancellation_ack">;
const postOnlyEndpoints: ReadonlySet<TicketEndpointName> = new Set([
  "status_update", "image_upload", "task_action", "goal_status", "permission_request", "permission_status"
]);

interface BoundEndpoint {
  method: "GET" | "POST" | "PUT" | "PATCH";
  url: string;
  path: string;
}

interface RequestOptions {
  operation: string;
  method: BoundEndpoint["method"];
  url: string;
  path: string;
  body?: unknown;
  expectJson?: boolean;
  optional?: boolean;
  checkUsageCompatibility?: (responseText: string) => UnsupportedUsageFields | undefined;
  signal?: AbortSignal;
}

const usageCompatibilityField = z.enum(["plan_resets_at", "reset_windows", "plan_windows"]);
type UsageCompatibilityField = z.infer<typeof usageCompatibilityField>;
type UsageWireRow = Omit<ProviderUsage, UsageCompatibilityField> & Partial<Pick<ProviderUsage, UsageCompatibilityField>>;
const optionalEndpointMissing = Symbol("optionalEndpointMissing");

class UnsupportedUsageFields {
  constructor(readonly fields: ReadonlySet<UsageCompatibilityField>) {}
}

const legacyUsageRejectionSchema = z.object({
  defined: z.literal(false),
  code: z.literal("BAD_REQUEST"),
  status: z.literal(400),
  message: z.literal("Input validation failed"),
  data: z.object({
    issues: z.array(z.object({
      code: z.literal("unrecognized_keys"),
      keys: z.array(usageCompatibilityField).min(1).max(usageCompatibilityField.options.length),
      path: z.tuple([z.literal("providers"), z.number().int().nonnegative()])
    }))
  })
});

function rejectedUsageFields(responseText: string, providers: UsageWireRow[]): UnsupportedUsageFields | undefined {
  try {
    const rejection = legacyUsageRejectionSchema.safeParse(parseIdentityJson(responseText));
    if (!rejection.success) return;
    const { issues } = rejection.data.data;
    const rejected = new Set(issues.flatMap(issue => issue.keys));
    if (!rejected.size) return;
    const fieldsByProvider = new Map<number, Set<UsageCompatibilityField>>();
    for (const { keys, path: [, index] } of issues) {
      const fields = new Set(keys);
      if (index >= providers.length || fieldsByProvider.has(index) || fields.size !== keys.length) return;
      fieldsByProvider.set(index, fields);
    }
    const matches = providers.every((provider, index) => {
      const expected = [...rejected].filter(key => provider[key] !== undefined);
      const fields = fieldsByProvider.get(index);
      return expected.length === (fields?.size ?? 0) && expected.every(key => fields?.has(key));
    });
    if (matches) return new UnsupportedUsageFields(rejected);
  } catch {
    return;
  }
}

export interface TicketApi {
  markTaken(ticket: Ticket, signal?: AbortSignal): Promise<void>;
  getHistory(ticket: Ticket, signal?: AbortSignal): Promise<unknown>;
  reportProgress(ticket: Ticket, event: ProgressEvent, signal?: AbortSignal): Promise<void>;
  reportStatusUpdate(ticket: Ticket, update: StatusUpdate, signal?: AbortSignal): Promise<void>;
  reportResult(ticket: Ticket, result: TicketResult, signal?: AbortSignal): Promise<unknown>;
  uploadImage?(ticket: Ticket, image: UploadImagePayload, signal?: AbortSignal): Promise<string>;
  applyTaskAction?(ticket: Ticket, action: TaskAction, signal?: AbortSignal): Promise<TaskActionResponse>;
  setGoalStatus?(ticket: Ticket, markdown: string, signal?: AbortSignal): Promise<GoalStatusResponse>;
  requestPermission?(ticket: Ticket, request: PermissionRequest, signal?: AbortSignal): Promise<PermissionRequestResponse>;
  permissionStatus?(ticket: Ticket, requestId: string, signal?: AbortSignal): Promise<PermissionStatus>;
}

export interface CancellationApi {
  acknowledgeCancellation(
    request: CancellationRequest,
    signal?: AbortSignal
  ): Promise<void>;
}

export class ApiClient implements TicketApi {
  private readonly config: WorkerConfig;
  private readonly logger: Logger;
  private readonly metrics: Metrics;
  private readonly fetch: Fetch;
  private readonly sleep: Sleep;
  private readonly random: () => number;

  constructor(options: {
    config: WorkerConfig;
    logger: Logger;
    metrics: Metrics;
    fetch?: Fetch;
    sleep?: Sleep;
    random?: () => number;
  }) {
    this.config = options.config;
    this.logger = options.logger.child({ component: "api_client" });
    this.metrics = options.metrics;
    this.fetch = options.fetch ?? globalThis.fetch;
    this.sleep = options.sleep ?? ((milliseconds, signal) => sleep(milliseconds, undefined, { signal }));
    this.random = options.random ?? Math.random;
  }

  /** Uses the configured trusted API origin; prompt content cannot choose the recipient or endpoint. */
  async alertUserEmergency(alert: SecurityAlert, signal?: AbortSignal): Promise<unknown> {
    const url = new URL("/api/v1/alert-user-emergency", this.config.poll_origin);
    return this.request({ operation: "security_alert", method: "POST", url: url.toString(),
      path: url.pathname, body: alert, expectJson: true, ...(signal ? { signal } : {}) });
  }

  async reportWorkerUsage(providers: ProviderUsage[], signal: AbortSignal): Promise<ProviderUsage["provider"][]> {
    const url = workerUsageEndpoint(this.config.poll_url);
    if (!url || !providers.length) return [];
    const request = { operation: "worker_usage", method: "POST", url: url.href, path: url.pathname,
      optional: true, signal } satisfies RequestOptions;
    let readings: UsageWireRow[] = providers;
    for (;;) {
      signal.throwIfAborted();
      try {
        const result = await this.request({ ...request, body: { providers: readings },
          checkUsageCompatibility: responseText => rejectedUsageFields(responseText, readings) });
        if (result === optionalEndpointMissing) return [];
        if (!(result instanceof UnsupportedUsageFields)) return readings.map(({ provider }) => provider);
        readings = readings.map(reading => {
          const supported = { ...reading };
          for (const field of result.fields) delete supported[field];
          return supported;
        });
      } catch (error) {
        if (!(error instanceof WorkerError) || error.code !== "HTTP_STATUS_ERROR" ||
            (error.details.status !== 400 && error.details.status !== 422)) throw error;
        // Older schemas reject the entire report when it contains an unknown provider.
        const legacy = readings.filter(({ provider }) => provider === "codex" || provider === "claude");
        if (legacy.length === 0 || legacy.length === readings.length) throw error;
        readings = legacy;
      }
    }
  }

  async reportWorkerAccountUsage(accounts: AccountUsage[], signal: AbortSignal): Promise<"unsupported" | void> {
    const url = workerUsageEndpoint(this.config.poll_url);
    if (!url || !accounts.length) return;
    signal.throwIfAborted();
    url.pathname = "/api/v1/ai/worker-account-usage";
    const result = await this.request({ operation: "worker_account_usage", method: "POST", url: url.href,
      path: url.pathname, body: { accounts }, optional: true, signal });
    if (result === optionalEndpointMissing) return "unsupported";
  }

  async poll(request: PollRequest, signal?: AbortSignal): Promise<PollResponse> {
    const url = new URL(this.config.poll_url);
    const response = await this.request({
      operation: "poll",
      method: "POST",
      url: url.toString(),
      path: url.pathname,
      body: request,
      expectJson: true,
      ...(signal ? { signal } : {})
    });

    const parsed = pollResponseSchema.safeParse(response);
    if (!parsed.success) {
      throw new WorkerError({
        message: "Poll response did not match the worker contract",
        code: "POLL_RESPONSE_INVALID",
        stage: "poll.parse",
        details: {
          issues: parsed.error.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message
          }))
        }
      });
    }
    // A ticket's MCP servers receive bearer tokens, so they must live on this source's own origin.
    const pinned = <T extends { ticket_id: string; mcp_servers?: RemoteMcpServer[] | undefined }>(ticket: T): T => {
      if (!ticket.mcp_servers) return ticket;
      const kept = ticket.mcp_servers.filter(server => isSourceMcpUrl(server.url, this.config.poll_origin));
      if (kept.length === ticket.mcp_servers.length) return ticket;
      this.logger.warn({ event: "ticket.mcp_servers_dropped", ticket_id: ticket.ticket_id,
        servers: ticket.mcp_servers.filter(server => !kept.includes(server)).map(server => server.name) },
      "Ticket MCP servers outside the source origin were dropped");
      return { ...ticket, mcp_servers: kept };
    };
    return { ...parsed.data, new_tickets: parsed.data.new_tickets.map(pinned),
      owned_in_progress: parsed.data.owned_in_progress.map(pinned) };
  }

  async markTaken(ticket: Ticket, signal?: AbortSignal): Promise<void> {
    const endpoint = this.endpoint(ticket, "mark_taken");
    await this.request({
      operation: "mark_taken",
      ...endpoint,
      body: this.ticketEnvelope(ticket),
      ...(signal ? { signal } : {})
    });
  }

  async getHistory(ticket: Ticket, signal?: AbortSignal): Promise<unknown> {
    const endpoint = this.endpoint(ticket, "history");
    const url = new URL(endpoint.url);
    for (const [name, value] of Object.entries(this.ticketEnvelope(ticket))) {
      url.searchParams.set(name, String(value));
    }
    return this.request({
      operation: "history",
      ...endpoint,
      url: url.toString(),
      ...(signal ? { signal } : {})
    });
  }

  async reportProgress(ticket: Ticket, event: ProgressEvent, signal?: AbortSignal): Promise<void> {
    const endpoint = this.endpoint(ticket, "progress");
    await this.request({
      operation: "progress",
      ...endpoint,
      body: { ...this.ticketEnvelope(ticket, event.input_revision), event },
      ...(signal ? { signal } : {})
    });
  }

  async reportStatusUpdate(ticket: Ticket, update: StatusUpdate, signal?: AbortSignal): Promise<void> {
    const endpoint = this.endpoint(ticket, "status_update");
    await this.request({
      operation: "status_update",
      ...endpoint,
      body: { ...this.ticketEnvelope(ticket), update },
      ...(signal ? { signal } : {})
    });
  }

  async reportResult(ticket: Ticket, result: TicketResult, signal?: AbortSignal): Promise<unknown> {
    const endpoint = this.endpoint(ticket, "result");
    return this.request({
      operation: "result",
      ...endpoint,
      body: { ...this.ticketEnvelope(ticket, result.input_revision), ...result },
      ...(signal ? { signal } : {})
    });
  }

  async uploadImage(ticket: Ticket, image: UploadImagePayload, signal?: AbortSignal): Promise<string> {
    const endpoint = this.endpoint(ticket, "image_upload");
    const body = new FormData();
    body.set("image", new Blob([image.bytes], { type: image.contentType }), image.filename);
    const invalid = () => new WorkerError({
      message: "The upload did not return a trusted image URL.",
      code: "IMAGE_UPLOAD_INVALID",
      stage: "image.upload"
    });
    const response = await this.request({
      operation: "image_upload",
      ...endpoint,
      body,
      expectJson: true,
      ...(signal ? { signal } : {})
    }).catch((cause: unknown) => {
      if (cause instanceof WorkerError && cause.code === "HTTP_RESPONSE_JSON_INVALID") throw invalid();
      throw cause;
    });
    const parsed = z.object({ url: z.string().min(1) }).safeParse(response);
    if (!parsed.success) throw invalid();
    const raw = parsed.data.url;
    if (/[\s\x00-\x1f\x7f\\]/.test(raw)) throw invalid();

    const relative = raw.startsWith("/") && !raw.startsWith("//");
    if (!relative && !/^https:\/\//i.test(raw)) throw invalid();
    const base = relative ? this.config.poll_origin : undefined;
    if (!URL.canParse(raw, base)) throw invalid();
    const url = new URL(raw, base);
    if (url.protocol !== "https:" || url.username || url.password || url.href.includes("#")) throw invalid();
    if (relative) {
      if (url.origin !== this.config.poll_origin || url.pathname.startsWith("//")) throw invalid();
      return `${url.pathname}${url.search}`;
    }
    return url.href;
  }

  /** Applies one logged edit to another task. `action.id` makes retries idempotent. */
  async applyTaskAction(ticket: Ticket, action: TaskAction, signal?: AbortSignal): Promise<TaskActionResponse> {
    return this.postJson(ticket, "task_action", { action }, taskActionResponseSchema, signal);
  }

  /** Replaces the task's Goal Status; the latest value wins, so a retry is harmless. An empty string clears it. */
  async setGoalStatus(ticket: Ticket, markdown: string, signal?: AbortSignal): Promise<GoalStatusResponse> {
    return this.postJson(ticket, "goal_status", { goal_status: { markdown } }, goalStatusResponseSchema, signal);
  }

  /** Asks the person for one batch permission. Poll `permissionStatus` for the decision. */
  async requestPermission(ticket: Ticket, request: PermissionRequest, signal?: AbortSignal): Promise<PermissionRequestResponse> {
    return this.postJson(ticket, "permission_request", { request }, permissionRequestResponseSchema, signal);
  }

  /** Reads the person's current decision on a permission request. */
  async permissionStatus(ticket: Ticket, requestId: string, signal?: AbortSignal): Promise<PermissionStatus> {
    const response = await this.postJson(ticket, "permission_status", { request_id: requestId }, permissionStatusResponseSchema, signal);
    return response.status;
  }

  private async postJson<Response>(
    ticket: Ticket,
    name: "task_action" | "goal_status" | "permission_request" | "permission_status",
    body: Record<string, unknown>,
    schema: z.ZodType<Response>,
    signal?: AbortSignal
  ): Promise<Response> {
    const endpoint = this.endpoint(ticket, name);
    const response = await this.request({
      operation: name,
      ...endpoint,
      body: { ...this.ticketEnvelope(ticket), ...body },
      expectJson: true,
      ...(signal ? { signal } : {})
    });
    const parsed = schema.safeParse(response);
    if (parsed.success) return parsed.data;
    throw new WorkerError({
      message: `API returned an unexpected response for ${name}`,
      code: "HTTP_RESPONSE_INVALID",
      stage: `http.${name}.parse`
    });
  }

  /** Confirms a cancellation only after the owning local process has stopped. */
  async acknowledgeCancellation(
    request: CancellationRequest,
    signal?: AbortSignal
  ): Promise<void> {
    const endpoint = this.boundEndpoint({
      binding: request.acknowledge,
      name: "cancellation_ack",
      ticketId: request.ticket_id,
      requiredMethod: "POST"
    });
    await this.request({
      operation: "cancellation_ack",
      ...endpoint,
      body: {
        event_id: request.event_id,
        ticket_id: request.ticket_id,
        worker_id: request.worker_id,
        instance_id: this.config.instance_id,
        ...(this.config.swarm_id ? { swarm_id: this.config.swarm_id } : {})
      },
      ...(signal ? { signal } : {})
    });
  }

  private ticketEnvelope(
    ticket: Ticket,
    inputRevision = ticket.input_revision ?? 0
  ): Record<string, unknown> {
    return {
      ticket_id: ticket.ticket_id,
      worker_id: ticket.worker_id,
      instance_id: this.config.instance_id,
      ...(this.config.swarm_id ? { swarm_id: this.config.swarm_id } : {}),
      input_revision: inputRevision
    };
  }

  private endpoint(ticket: Ticket, name: TicketEndpointName): BoundEndpoint {
    const binding = ticket.endpoints[name];
    return this.boundEndpoint({
      binding,
      name,
      ticketId: ticket.ticket_id,
      ...(name === "history" ? { requiredMethod: "GET" as const }
        : postOnlyEndpoints.has(name) ? { requiredMethod: "POST" as const } : {})
    });
  }

  /** Validates an API-provided action binding before attaching the worker key. */
  private boundEndpoint(options: {
    binding: string | undefined;
    name: EndpointName;
    ticketId: string;
    requiredMethod?: BoundEndpoint["method"];
  }): BoundEndpoint {
    const { binding, name, ticketId, requiredMethod } = options;
    const match = binding && /^(GET|POST|PUT|PATCH)\s+(.+)$/i.exec(binding.trim());
    if (!match?.[1] || !match[2]) {
      throw new WorkerError({
        message: `Invalid ${name} endpoint binding; expected \"METHOD https://...\"`,
        code: "ENDPOINT_BINDING_INVALID",
        stage: `report.${name}.validate`,
        details: { ticket_id: ticketId, endpoint_name: name }
      });
    }

    const method = match[1].toUpperCase() as BoundEndpoint["method"];
    if (
      (requiredMethod !== undefined && method !== requiredMethod) ||
      (requiredMethod === undefined && name !== "history" && method === "GET")
    ) {
      throw new WorkerError({
        message: `Invalid HTTP method for ${name} endpoint`,
        code: "ENDPOINT_METHOD_REJECTED",
        stage: `report.${name}.validate`,
        details: { ticket_id: ticketId, endpoint_name: name, method }
      });
    }
    let url: URL;
    try {
      url = new URL(match[2]);
    } catch (cause) {
      throw new WorkerError({
        message: `Invalid URL in ${name} endpoint binding`,
        code: "ENDPOINT_URL_INVALID",
        stage: `report.${name}.validate`,
        details: { ticket_id: ticketId, endpoint_name: name },
        cause
      });
    }

    if (url.protocol !== "https:" || url.origin !== this.config.poll_origin || url.username || url.password) {
      throw new WorkerError({
        message: `${name} endpoint must be credential-free HTTPS on the poll API origin`,
        code: "ENDPOINT_ORIGIN_REJECTED",
        stage: `report.${name}.validate`,
        details: {
          ticket_id: ticketId,
          endpoint_name: name,
          endpoint_origin: url.origin,
          expected_origin: this.config.poll_origin
        }
      });
    }

    return { method, url: url.toString(), path: url.pathname };
  }

  private async request(options: RequestOptions): Promise<unknown> {
    const operationId = randomUUID();
    const startedAt = Date.now();
    let lastError: unknown;

    const formData = options.body instanceof FormData ? options.body : undefined;
    // Text the agent wrote can quote secrets it saw; nothing it sends to the source skips redaction.
    const body = formData || !REDACTED_OPERATIONS.has(options.operation) ? options.body : redactPayload(options.body);
    // The upload endpoint can save an image before a request times out.
    const maxAttempts = options.optional || formData ? 1 : this.config.max_request_attempts;
    const isPoll = options.operation === "poll";
    const timeoutMs = isPoll ? this.config.poll_timeout_ms : this.config.request_timeout_ms;
    // Agent progress notes skip a rate-limit retry: a later note supersedes this one.
    const isStatusUpdate = options.operation === "status_update" || options.operation === "goal_status";
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(isPoll ? new WorkerError({
        message: `Poll request timed out after ${timeoutMs} ms`,
        code: "HTTP_REQUEST_TIMEOUT",
        stage: "http.poll",
        retryable: true
      }) : new Error("Request timed out")), timeoutMs);
      const abortFromCaller = () => controller.abort(options.signal?.reason);
      if (options.signal?.aborted) abortFromCaller();
      else options.signal?.addEventListener("abort", abortFromCaller, { once: true });
      const attemptStartedAt = Date.now();

      try {
        options.signal?.throwIfAborted();
        this.logger.debug({
          event: "http.request_started",
          operation: options.operation,
          operation_id: operationId,
          method: options.method,
          endpoint_path: options.path,
          attempt
        }, "Outbound API request started");

        const pendingResponse = this.fetch(options.url, {
          method: options.method,
          headers: {
            ...IDENTITY_CONTRACT_HEADERS,
            authorization: `Bearer ${this.config.api_key}`,
            accept: "application/json",
            ...(formData ? {} : { "content-type": "application/json" }),
            "user-agent": "aiworker/0.1.0",
            "x-aiworker-instance": this.config.instance_id,
            "x-request-id": operationId
          },
          ...(body !== undefined && options.method !== "GET" ? { body: formData ?? stringifyIdentityJson(body) } : {}),
          signal: controller.signal,
          // A redirect would replay a private body (and possibly the bearer key) to another URL.
          redirect: "error"
        });
        // Polls must release the source even when the transport ignores abort.
        const pollAborted = isPoll ? new Promise<never>((_, reject) => {
          const rejectOnAbort = () => reject(controller.signal.reason);
          if (controller.signal.aborted) rejectOnAbort();
          else controller.signal.addEventListener("abort", rejectOnAbort, { once: true });
        }) : undefined;
        const response = await (pollAborted ? Promise.race([pendingResponse, pollAborted]) : pendingResponse);
        if (options.optional && response.status === 404) {
          await response.body?.cancel().catch(() => undefined);
          return optionalEndpointMissing;
        }

        const pendingText = response.text();
        const responseText = await (pollAborted ? Promise.race([pendingText, pollAborted]) : pendingText);
        if (options.checkUsageCompatibility && response.status === 400 &&
          response.headers.get("content-type")?.includes("application/json")) {
          const unsupported = options.checkUsageCompatibility(responseText);
          if (unsupported) return unsupported;
        }
        if (!response.ok) {
          const retryable = !formData && (response.status === 408 || response.status >= 500 ||
            (response.status === 429 && !isStatusUpdate));
          throw new WorkerError({
            message: `API returned HTTP ${response.status} for ${options.operation}`,
            code: "HTTP_STATUS_ERROR",
            stage: `http.${options.operation}`,
            retryable,
            details: {
              operation: options.operation,
              operation_id: operationId,
              status: response.status,
              response_bytes: Buffer.byteLength(responseText),
              retry_after: isStatusUpdate || formData ? undefined : response.headers.get("retry-after") ?? undefined
            }
          });
        }

        let value: unknown;
        if (responseText === "") {
          value = undefined;
        } else if (options.expectJson || response.headers.get("content-type")?.includes("application/json")) {
          try {
            value = parseIdentityJson(responseText);
          } catch (cause) {
            throw new WorkerError({
              message: `API returned invalid JSON for ${options.operation}`,
              code: "HTTP_RESPONSE_JSON_INVALID",
              stage: `http.${options.operation}.parse`,
              details: {
                operation: options.operation,
                operation_id: operationId,
                response_bytes: Buffer.byteLength(responseText)
              },
              cause
            });
          }
        } else {
          value = responseText;
        }

        const durationMs = Date.now() - attemptStartedAt;
        this.metrics.observeDuration(`http.${options.operation}`, durationMs);
        this.logger.debug({
          event: "http.request_succeeded",
          operation: options.operation,
          operation_id: operationId,
          method: options.method,
          endpoint_path: options.path,
          status: response.status,
          attempt,
          duration_ms: durationMs
        }, "Outbound API request succeeded");
        return value;
      } catch (cause) {
        lastError = this.normalizeRequestError(cause, options, operationId);
        const retryable = lastError instanceof WorkerError && lastError.retryable;
        const willRetry = retryable && attempt < maxAttempts && !options.signal?.aborted;
        this.logger[willRetry ? "warn" : "error"]({
          event: willRetry ? "http.request_retrying" : "http.request_failed",
          operation: options.operation,
          operation_id: operationId,
          method: options.method,
          endpoint_path: options.path,
          attempt,
          duration_ms: Date.now() - attemptStartedAt,
          will_retry: willRetry,
          ...errorContext(lastError)
        }, willRetry ? "Outbound API request failed; retrying" : "Outbound API request failed");

        if (!willRetry) break;
        this.metrics.increment("http_retries");
        try {
          await this.sleep(this.retryDelay(attempt, lastError), isPoll || isStatusUpdate ? options.signal : undefined);
        } catch (cause) {
          lastError = this.normalizeRequestError(cause, options, operationId);
          break;
        }
      } finally {
        clearTimeout(timeout);
        options.signal?.removeEventListener("abort", abortFromCaller);
      }
    }

    this.metrics.observeDuration(`http.${options.operation}.failed`, Date.now() - startedAt);
    throw lastError;
  }

  private normalizeRequestError(
    cause: unknown,
    options: RequestOptions,
    operationId: string
  ): WorkerError {
    if (cause instanceof WorkerError) return cause;
    if (options.signal?.aborted) {
      return new WorkerError({
        message: `API request aborted for ${options.operation}`,
        code: "HTTP_REQUEST_ABORTED",
        stage: `http.${options.operation}`,
        details: { operation: options.operation, operation_id: operationId },
        cause
      });
    }
    return new WorkerError({
      message: `Network request failed for ${options.operation}`,
      code: "HTTP_NETWORK_ERROR",
      stage: `http.${options.operation}`,
      retryable: true,
      details: { operation: options.operation, operation_id: operationId },
      cause
    });
  }

  private retryDelay(attempt: number, error: unknown): number {
    const retryAfter = error instanceof WorkerError ? error.details.retry_after : undefined;
    if (typeof retryAfter === "string") {
      const seconds = Number(retryAfter);
      if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1_000, 60_000);
      const date = Date.parse(retryAfter);
      if (Number.isFinite(date)) return Math.min(Math.max(0, date - Date.now()), 60_000);
    }

    const exponential = Math.min(250 * 2 ** (attempt - 1), 10_000);
    return Math.round(exponential * (0.75 + this.random() * 0.5));
  }
}

/** Requests that carry agent-written text. */
const REDACTED_OPERATIONS = new Set(["result", "progress", "status_update", "task_action", "goal_status", "permission_request", "security_alert"]);

function isSourceMcpUrl(value: string, origin: string): boolean {
  const url = new URL(value);
  return url.origin === origin && !url.username && !url.password;
}
