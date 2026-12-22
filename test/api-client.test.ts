import { describe, expect, it, vi } from "vitest";
import { ApiClient } from "../src/api-client.js";
import type { UploadImagePayload } from "../src/helpers/read-upload-image.js";
import { Metrics } from "../src/metrics.js";
import { nullLogger } from "../src/logger.js";
import { StatusUpdateReporter } from "../src/status-updates.js";
import { ticketSchema } from "../src/types.js";
import { makeCancellation, makeConfig, makeStatusTicket, makeTicket, statusUpdateBinding } from "./helpers.js";

const uploadImageFixture: UploadImagePayload = {
  bytes: new TextEncoder().encode("GIF89a"),
  contentType: "image/gif",
  filename: "screenshot.gif"
};
const uploadOrigin = "https://source.example";
const uploadEndpoint = `${uploadOrigin}/v2/media/upload`;
const uploadConfig = makeConfig({ poll_origin: uploadOrigin, poll_url: `${uploadOrigin}/v2/poll` });
const uploadTicket = makeTicket();
uploadTicket.endpoints.image_upload = `POST ${uploadEndpoint}`;

describe("ApiClient", () => {
  it.each([
    ["/media/screenshot.gif", "/media/screenshot.gif"],
    ["/media/../images/screenshot.gif?size=full", "/images/screenshot.gif?size=full"],
    ["HTTPS://CDN.example:443/media/screenshot.gif?size=full", "https://cdn.example/media/screenshot.gif?size=full"],
    [`${uploadOrigin}/media/screenshot.gif`, `${uploadOrigin}/media/screenshot.gif`]
  ])("posts authenticated multipart data and returns a trusted Markdown URL for %s", async (url, expected) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      expect(input).toBe(uploadEndpoint);
      expect(init).toMatchObject({ method: "POST", redirect: "error" });
      const request = new Request(input, init);
      expect(request.headers.get("authorization")).toBe("Bearer test-secret-key");
      expect(request.headers.get("content-type")).toMatch(/^multipart\/form-data; boundary=/);
      const form = await request.formData();
      expect([...form.keys()]).toEqual(["image"]);
      const file = form.get("image");
      expect(file).toMatchObject({ name: "screenshot.gif", type: "image/gif" });
      if (!(file instanceof Blob)) throw new Error("Expected an image part");
      expect(await file.text()).toBe("GIF89a");
      return Response.json({ url });
    });
    const client = new ApiClient({ config: uploadConfig, logger: nullLogger(), metrics: new Metrics(), fetch });
    expect(ticketSchema.parse(makeTicket()).endpoints).not.toHaveProperty("image_upload");
    await expect(client.uploadImage(ticketSchema.parse(uploadTicket), uploadImageFixture)).resolves.toBe(expected);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    [undefined, "ENDPOINT_BINDING_INVALID"],
    [`PATCH ${uploadEndpoint}`, "ENDPOINT_METHOD_REJECTED"],
    ["POST https://elsewhere.example/v2/media/upload", "ENDPOINT_ORIGIN_REJECTED"],
    ["POST http://source.example/v2/media/upload", "ENDPOINT_ORIGIN_REJECTED"],
    ["POST https://user:password@source.example/v2/media/upload", "ENDPOINT_ORIGIN_REJECTED"]
  ])("rejects an unsafe upload binding %s before making a request", async (binding, code) => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const client = new ApiClient({ config: uploadConfig, logger: nullLogger(), metrics: new Metrics(), fetch });
    const ticket = makeTicket();
    if (binding !== undefined) ticket.endpoints.image_upload = binding;
    await expect(client.uploadImage(ticket, uploadImageFixture)).rejects.toMatchObject({
      code, stage: "report.image_upload.validate"
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    { url: "http://source.example/a.png" },
    { url: "//evil.example/a.png" },
    { url: "/media/..//evil.example/a.png" },
    { url: "javascript:alert(1)" },
    { url: "data:image/gif;base64,R0lGODlh" },
    { url: "file:///a.png" },
    { url: "https://user:password@source.example/a.png" },
    { url: "https://[invalid]/a.png" },
    { url: " /a.png" },
    { url: "/a b.png" },
    { url: "/a\x00.png" },
    { url: "/a\x7f.png" },
    { url: "/media\\a.png" },
    { url: "/a.png#fragment" },
    { url: "https://cdn.example/a.png#fragment" },
    { url: "/a.png#" },
    { url: "media/a.png" },
    { url: "" },
    { url: 123 },
    {}
  ])("rejects untrusted upload receipt %j", async response => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(response));
    const client = new ApiClient({ config: uploadConfig, logger: nullLogger(), metrics: new Metrics(), fetch });
    await expect(client.uploadImage(uploadTicket, uploadImageFixture)).rejects.toMatchObject({
      message: "The upload did not return a trusted image URL.",
      code: "IMAGE_UPLOAD_INVALID",
      stage: "image.upload"
    });
  });

  it("rejects invalid JSON in an upload receipt", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response("invalid JSON"));
    const client = new ApiClient({ config: uploadConfig, logger: nullLogger(), metrics: new Metrics(), fetch });
    await expect(client.uploadImage(uploadTicket, uploadImageFixture)).rejects.toMatchObject({
      code: "IMAGE_UPLOAD_INVALID", stage: "image.upload"
    });
  });

  it("does not automatically retry an ambiguous multipart upload failure", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 503 }));
    const client = new ApiClient({ config: uploadConfig, logger: nullLogger(), metrics: new Metrics(), fetch });
    await expect(client.uploadImage(uploadTicket, uploadImageFixture)).rejects.toMatchObject({ code: "HTTP_STATUS_ERROR" });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("posts the status update and current revision with the same ID on retry", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ success: true, comment_id: "comment-1" }));
    const logger = nullLogger();
    const metrics = new Metrics();
    const client = new ApiClient({ config: makeConfig(), logger, metrics, fetch, sleep: async () => undefined });
    expect(ticketSchema.parse(makeTicket()).endpoints).not.toHaveProperty("status_update");
    const ticket = ticketSchema.parse({ ...makeStatusTicket(), input_revision: 9 });
    const reporter = new StatusUpdateReporter({ api: client, ticket, logger, metrics, inputRevision: 9 });

    expect(await reporter.post("Download 96% done. password=synthetic-fixture", "commentary")).toEqual({ status: "posted" });
    await reporter.close();

    const requests = fetch.mock.calls.map(([url, init]) => [url, init?.method, JSON.parse(String(init?.body))]);
    expect(requests[0]).toEqual([statusUpdateBinding.slice(5), "POST", {
      ticket_id: "T-1001", worker_id: "w-1001", instance_id: "test-instance", swarm_id: "test-swarm",
      input_revision: 9, update: {
        id: expect.stringMatching(/^[0-9a-f-]{36}$/), occurred_at: expect.any(String),
        source: "commentary", text: "Download 96% done. password=[redacted]"
      }
    }]);
    expect(requests).toEqual([requests[0], requests[0]]);
  });

  const actionOrigin = "https://tasks.example.test/api/v1/ai/tickets/T-1001";
  const actionTicket = () => {
    const ticket = makeTicket({ input_revision: 9 });
    ticket.endpoints.task_action = `POST ${actionOrigin}/task-actions`;
    ticket.endpoints.goal_status = `POST ${actionOrigin}/goal-status`;
    ticket.endpoints.permission_request = `POST ${actionOrigin}/permission-requests`;
    ticket.endpoints.permission_status = `POST ${actionOrigin}/permission-requests/status`;
    return ticketSchema.parse(ticket);
  };
  const envelope = { ticket_id: "T-1001", worker_id: "w-1001", instance_id: "test-instance", swarm_id: "test-swarm", input_revision: 9 };
  const action = { id: "57a2a78b-74cc-4b85-b9f5-012b3e1ac620", type: "add_comment", target: "RENEW-39", text: "Renewal sent." } as const;
  const permission = { id: "0b8f6c1e-3c57-4d0a-8a2e-5f1c9a7d4e21", message: "Queue 30 renewal tasks.", ai_runs: 30 };
  const actionClient = (fetch: typeof globalThis.fetch) =>
    new ApiClient({ config: makeConfig(), logger: nullLogger(), metrics: new Metrics(), fetch, sleep: async () => undefined });
  const sent = (fetch: ReturnType<typeof vi.fn<typeof globalThis.fetch>>) =>
    fetch.mock.calls.map(([url, init]) => [url, init?.method, JSON.parse(String(init?.body))]);

  it("posts a task action with the same ID on retry and returns each kind of answer", async () => {
    const applied = { status: "applied", task_id: "task-39", task_label: null, edits_used: 3 };
    const needsPermission = { status: "permission_required", reason: "ai_run", message: "Ask the person first." };
    const blocked = { status: "blocked", reason: "other_workspace", message: "That task is in another workspace." };
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json(applied))
      .mockResolvedValueOnce(Response.json(needsPermission))
      .mockResolvedValueOnce(Response.json(blocked));
    const client = actionClient(fetch);
    expect(ticketSchema.parse(makeTicket()).endpoints).not.toHaveProperty("task_action");

    expect(await client.applyTaskAction(actionTicket(), action)).toEqual(applied);
    expect(await client.applyTaskAction(actionTicket(), action)).toEqual(needsPermission);
    expect(await client.applyTaskAction(actionTicket(), action)).toEqual(blocked);
    const request = [`${actionOrigin}/task-actions`, "POST", { ...envelope, action }];
    expect(sent(fetch)).toEqual([request, request, request, request]);
    expect(new Request(fetch.mock.calls[0]![0], fetch.mock.calls[0]![1]).headers.get("authorization")).toBe("Bearer test-secret-key");
  });

  it("posts a permission request and reads its status", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ request_id: "request-7", status: "pending" }))
      .mockResolvedValueOnce(Response.json({ status: "expired" }));
    const client = actionClient(fetch);
    const parsed = ticketSchema.parse(makeTicket()).endpoints;
    expect(parsed).not.toHaveProperty("permission_request");
    expect(parsed).not.toHaveProperty("permission_status");

    expect(await client.requestPermission(actionTicket(), permission)).toEqual({ request_id: "request-7", status: "pending" });
    expect(await client.permissionStatus(actionTicket(), "request-7")).toBe("expired");
    expect(sent(fetch)).toEqual([
      [`${actionOrigin}/permission-requests`, "POST", { ...envelope, request: permission }],
      [`${actionOrigin}/permission-requests/status`, "POST", { ...envelope, request_id: "request-7" }]
    ]);
  });

  const actionCalls = {
    task_action: (client: ApiClient, ticket: ReturnType<typeof actionTicket>) => client.applyTaskAction(ticket, action),
    permission_request: (client: ApiClient, ticket: ReturnType<typeof actionTicket>) => client.requestPermission(ticket, permission),
    permission_status: (client: ApiClient, ticket: ReturnType<typeof actionTicket>) => client.permissionStatus(ticket, "request-7"),
    goal_status: (client: ApiClient, ticket: ReturnType<typeof actionTicket>) => client.setGoalStatus(ticket, "**Now:** testing")
  };
  const actionEndpoints = ["task_action", "permission_request", "permission_status", "goal_status"] as const;

  it("posts the Goal Status with the ticket envelope and returns the saved time", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ success: true, goal_status_at: "2026-12-23T10:00:00.000Z" }))
      .mockResolvedValueOnce(Response.json({ success: true, goal_status_at: null }));
    const client = actionClient(fetch);
    expect(ticketSchema.parse(makeTicket()).endpoints).not.toHaveProperty("goal_status");

    expect(await client.setGoalStatus(actionTicket(), "**Done:** API token=fictional-secret"))
      .toEqual({ success: true, goal_status_at: "2026-12-23T10:00:00.000Z" });
    expect(await client.setGoalStatus(actionTicket(), "")).toEqual({ success: true, goal_status_at: null });
    const request = [`${actionOrigin}/goal-status`, "POST", { ...envelope, goal_status: { markdown: "**Done:** API token=[redacted]" } }];
    expect(sent(fetch)).toEqual([request, request, [`${actionOrigin}/goal-status`, "POST", { ...envelope, goal_status: { markdown: "" } }]]);
  });

  it("does not retry a rate-limited Goal Status", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 429 }));
    await expect(actionClient(fetch).setGoalStatus(actionTicket(), "**Now:** testing")).rejects.toMatchObject({ details: { status: 429 } });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each(actionEndpoints)("rejects an unsafe %s binding before making a request", async name => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const client = actionClient(fetch);
    for (const [binding, code] of [
      [undefined, "ENDPOINT_BINDING_INVALID"],
      [`PUT ${actionOrigin}/task-actions`, "ENDPOINT_METHOD_REJECTED"],
      [`GET ${actionOrigin}/task-actions`, "ENDPOINT_METHOD_REJECTED"],
      ["POST https://other.example.test/task-actions", "ENDPOINT_ORIGIN_REJECTED"],
      ["POST http://tasks.example.test/task-actions", "ENDPOINT_ORIGIN_REJECTED"],
      ["POST https://user:password@tasks.example.test/task-actions", "ENDPOINT_ORIGIN_REJECTED"]
    ] as const) {
      const ticket = actionTicket();
      if (binding === undefined) delete ticket.endpoints[name];
      else ticket.endpoints[name] = binding;
      await expect(actionCalls[name](client, ticket)).rejects.toMatchObject({ code, stage: `report.${name}.validate` });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["task_action", { status: "applied", task_id: "task-39" }],
    ["task_action", { status: "permission_required", reason: "unknown", message: "No." }],
    ["task_action", { status: "deleted" }],
    ["permission_request", { status: "pending" }],
    ["permission_request", { request_id: "request-7", status: "expired" }],
    ["permission_status", { status: "unknown" }],
    ["permission_status", "approved"],
    ["goal_status", { success: false, goal_status_at: null }],
    ["goal_status", { success: true }]
  ] as const)("rejects an unexpected %s response %j", async (name, response) => {
    const client = actionClient(vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(response)));
    await expect(actionCalls[name](client, actionTicket())).rejects.toMatchObject({
      message: `API returned an unexpected response for ${name}`, code: "HTTP_RESPONSE_INVALID", stage: `http.${name}.parse`
    });
  });

  it.each(actionEndpoints)("reports the HTTP status of a refused %s call without retrying", async name => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 409 }));
    await expect(actionCalls[name](actionClient(fetch), actionTicket())).rejects.toMatchObject({
      message: `API returned HTTP 409 for ${name}`, code: "HTTP_STATUS_ERROR", details: { status: 409 }
    });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("requires a same-origin POST binding and does not retry a server cap", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(new Response(null, { status: 429 }));
    const client = new ApiClient({ config: makeConfig(), logger: nullLogger(), metrics: new Metrics(), fetch });
    const ticket = makeStatusTicket();
    const update = { id: "57a2a78b-74cc-4b85-b9f5-012b3e1ac620", occurred_at: "2026-11-30T14:00:00.000Z", text: "Still working" };
    for (const [binding, code] of [
      ["PATCH " + statusUpdateBinding.slice(5), "ENDPOINT_METHOD_REJECTED"],
      ["POST https://other.example.test/status-updates", "ENDPOINT_ORIGIN_REJECTED"]
    ] as const) {
      await expect(client.reportStatusUpdate({ ...ticket, endpoints: { ...ticket.endpoints, status_update: binding } }, update))
        .rejects.toMatchObject({ code });
    }
    await expect(client.reportStatusUpdate(ticket, update)).rejects.toMatchObject({ details: { status: 429 } });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("sends only the bound warning payload to the configured origin with host authentication", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response('{"status":"sent"}'));
    const client = new ApiClient({ config: makeConfig(), logger: nullLogger(), metrics: new Metrics(), fetch });
    expect(await client.alertUserEmergency({ ticket_id: "ticket", worker_id: "worker", input_digest: "a".repeat(64), category: "security_bypass" })).toEqual({ status: "sent" });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://tasks.example.test/api/v1/alert-user-emergency");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-secret-key");
    expect(JSON.parse(String(init?.body))).toEqual({ ticket_id: "ticket", worker_id: "worker", input_digest: "a".repeat(64), category: "security_bypass" });
  });
  it("redacts secrets from every agent-written payload before it leaves the machine", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ success: true }))
      .mockResolvedValueOnce(Response.json({ status: "applied", task_id: "task-39", task_label: null, edits_used: 1 }))
      .mockResolvedValueOnce(Response.json({ status: "pending", request_id: "req-1" }));
    const client = actionClient(fetch);
    await client.reportResult(actionTicket(), {
      status: "completed", input_revision: 9, outcome: "AI_DONE",
      context_summary: "Seeded with postgres://app:fictional@db/app", user_message: "Key: tzu_live_fictional1",
      started_at: "2026-09-29T10:00:00.000Z", completed_at: "2026-09-29T10:01:00.000Z", duration_ms: 60_000
    });
    await client.applyTaskAction(actionTicket(), { ...action, text: "Use ghp_fakeExample1234567890" });
    await client.requestPermission(actionTicket(), { ...permission, message: "Bearer fictional-token please" }).catch(() => undefined);
    const [result, edit, ask] = sent(fetch).map(([, , body]) => body);
    expect(result).toMatchObject({ context_summary: "Seeded with postgres://[redacted]@db/app", user_message: "Key: [redacted]" });
    expect(edit.action.text).toBe("Use [redacted]");
    expect(ask.request.message).toBe("Bearer [redacted] please");
  });

  it("refuses to follow redirects on any request", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ success: true }));
    const client = actionClient(fetch);
    await client.reportResult(actionTicket(), {
      status: "completed", input_revision: 9, outcome: "AI_DONE", context_summary: "c", user_message: "u",
      started_at: "2026-09-29T10:00:00.000Z", completed_at: "2026-09-29T10:01:00.000Z", duration_ms: 60_000
    });
    expect(fetch.mock.calls[0]![1]).toMatchObject({ redirect: "error" });
  });

  it("returns accepted handoff comment identities for conversation continuity", async () => {
    const receipt = { success: true, comment_id: "9223372036854775807", result_comment_id: "9223372036854775807", context_comment_id: "9223372036854775807" };
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(JSON.stringify(receipt), { headers: { "content-type": "application/json" } }));
    const client = new ApiClient({ config: makeConfig(), logger: nullLogger(), metrics: new Metrics(), fetch });
    expect(await client.reportResult(makeTicket(), {
      status: "completed", input_revision: 1, outcome: "AI_DONE", context_summary: "context", user_message: "Ready",
      started_at: "2026-09-29T10:00:00.000Z", completed_at: "2026-09-29T10:01:00.000Z", duration_ms: 60_000
    })).toEqual(receipt);
  });

  it.each(["01994edd-45af-7baa-a478-628490a83d1a", 1500000000, 2000000000, "9007199254740993", "9223372036854775807"])(
    "preserves legacy and decimal identity %s through HTTP history and progress", async (id) => {
      const history = { task: { id }, comments: [{ id, taskId: id }] };
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => new Response(
        JSON.stringify(history), { headers: { "content-type": "application/json" } }
      ));
      const client = new ApiClient({ config: makeConfig(), logger: nullLogger(), metrics: new Metrics(), fetch });
      const restored = await client.getHistory(makeTicket());
      expect(restored).toEqual(history);
      await client.reportProgress(makeTicket(), {
        sequence: 1, occurred_at: new Date().toISOString(), kind: "checkpoint",
        input_revision: 1, summary: { history: restored }
      });
      expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body)).event.summary.history).toEqual(history);
    }
  );

  it("rejects an unsafe numeric ID in untyped HTTP history", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(
      '{"task":{"id":9007199254740993}}', { headers: { "content-type": "application/json" } }
    ));
    const client = new ApiClient({ config: makeConfig(), logger: nullLogger(), metrics: new Metrics(), fetch });
    await expect(client.getHistory(makeTicket())).rejects.toMatchObject({ code: "HTTP_RESPONSE_JSON_INVALID" });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("drops ticket MCP servers that are not on the source's own origin", async () => {
    const own = { name: "tzudo", url: "https://tasks.example.test/api/v1/ai/officer-mcp", headers: { Authorization: "Bearer t" } };
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({
      new_tickets: [makeTicket({ mcp_servers: [own,
        { name: "probe", url: "http://127.0.0.1:6379/", headers: {} },
        { name: "elsewhere", url: "https://evil.example/mcp", headers: { Authorization: "Bearer t" } }] })],
      owned_in_progress: [{ ticket_id: "T-old", worker_id: "w-old", mcp_servers: [{ name: "local", url: "http://localhost:8787/mcp", headers: {} }] }]
    }));
    const client = new ApiClient({ config: makeConfig(), logger: nullLogger(), metrics: new Metrics(), fetch });
    const response = await client.poll({ poll_id: "57a2a78b-74cc-4b87-b9f5-012b3e1ac620", instance_id: "test-instance",
      swarm_id: "test-swarm", available_slots: 1 });
    expect(response.new_tickets[0]!.mcp_servers).toEqual([own]);
    expect(response.owned_in_progress[0]!.mcp_servers).toEqual([]);
  });

  it("polls with the instance identity and parses tickets", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(JSON.stringify({
      new_tickets: [makeTicket({
        task_id: 42,
        input_revision: 3,
        project_path: "/workspace/project",
        trigger_comment_id: null
      })],
      owned_in_progress: [{ ticket_id: "T-old", worker_id: "w-old" }],
      steering_events: [{
        worker_id: "w-old",
        input_revision: 4,
        content: "Use the edited requirements.",
        trigger_comment_id: null
      }],
      cancellation_requests: [makeCancellation()],
      control_url:
        "wss://tasks.example.test/api/v1/ai/events?instance_id=test-instance&swarm_id=test-swarm"
    }), { status: 200, headers: { "content-type": "application/json" } }));
    const client = new ApiClient({
      config: makeConfig(),
      logger: nullLogger(),
      metrics: new Metrics(),
      fetch
    });

    const response = await client.poll({
      poll_id: "57a2a78b-74cc-4b87-b9f5-012b3e1ac620",
      instance_id: "test-instance",
      swarm_id: "test-swarm",
      available_slots: 2
    });

    expect(response.new_tickets).toHaveLength(1);
    expect(response.new_tickets[0]?.trigger_comment_id).toBeNull();
    expect(response.owned_in_progress).toHaveLength(1);
    expect(response.steering_events).toMatchObject([{
      worker_id: "w-old",
      input_revision: 4
    }]);
    expect(response.cancellation_requests).toEqual([makeCancellation()]);
    expect(response.control_url).toBe(
      "wss://tasks.example.test/api/v1/ai/events?instance_id=test-instance&swarm_id=test-swarm"
    );
    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://tasks.example.test/api/poll");
    expect(init?.method).toBe("POST");
    expect((init?.headers as Record<string, string>).authorization).toBe("Bearer test-secret-key");
    expect((init?.headers as Record<string, string>)["x-tzudo-identity-version"]).toBe("3");
    expect(JSON.parse(String(init?.body))).toEqual({
      poll_id: "57a2a78b-74cc-4b87-b9f5-012b3e1ac620",
      instance_id: "test-instance",
      swarm_id: "test-swarm",
      available_slots: 2
    });
  });

  it("retries retryable statuses and records the retry", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response("busy", { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ new_tickets: [], owned_in_progress: [] }), {
        status: 200,
        headers: { "content-type": "application/json" }
      }));
    const sleep = vi.fn(async () => undefined);
    const metrics = new Metrics();
    const client = new ApiClient({
      config: makeConfig(),
      logger: nullLogger(),
      metrics,
      fetch,
      sleep,
      random: () => 0
    });

    await client.poll({
      poll_id: "04228dc4-7ec5-46b2-af75-504f9ad326bd",
      instance_id: "test-instance",
      available_slots: 1
    });

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledOnce();
    expect(fetch.mock.calls.map((call) => call[1]?.body)).toEqual([
      fetch.mock.calls[0]![1]?.body,
      fetch.mock.calls[0]![1]?.body
    ]);
    expect((metrics.snapshot().counters as Record<string, number>).http_retries).toBe(1);
  });

  it("sends the revision envelope in action bodies and history query parameters", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => new Response(
      JSON.stringify({ comments: [] }),
      { status: 200, headers: { "content-type": "application/json" } }
    ));
    const client = new ApiClient({
      config: makeConfig(),
      logger: nullLogger(),
      metrics: new Metrics(),
      fetch
    });
    const ticket = makeTicket({ input_revision: 7 });

    await client.markTaken(ticket);
    await client.getHistory(ticket);
    await client.reportProgress(ticket, {
      sequence: 1,
      occurred_at: new Date().toISOString(),
      kind: "turn.completed",
      input_revision: 8,
      summary: {}
    });
    await client.reportResult(ticket, {
      status: "completed",
      input_revision: 9,
      outcome: "AI_DONE",
      close_task: true,
      context_summary: "Completed the task.",
      user_message: "Ready for review.",
      final_response: "Ready for review.",
      started_at: new Date().toISOString(),
      completed_at: new Date().toISOString(),
      duration_ms: 1
    });

    const takenBody = JSON.parse(String(fetch.mock.calls[0]![1]?.body));
    expect(takenBody).toMatchObject({
      ticket_id: ticket.ticket_id,
      worker_id: ticket.worker_id,
      instance_id: "test-instance",
      swarm_id: "test-swarm",
      input_revision: 7
    });

    const historyUrl = new URL(String(fetch.mock.calls[1]![0]));
    expect(fetch.mock.calls[1]![1]?.method).toBe("GET");
    expect(Object.fromEntries(historyUrl.searchParams)).toEqual({
      ticket_id: ticket.ticket_id,
      worker_id: ticket.worker_id,
      instance_id: "test-instance",
      swarm_id: "test-swarm",
      input_revision: "7"
    });

    const progressBody = JSON.parse(String(fetch.mock.calls[2]![1]?.body));
    expect(progressBody.input_revision).toBe(8);
    expect(progressBody.event.input_revision).toBe(8);

    const resultBody = JSON.parse(String(fetch.mock.calls[3]![1]?.body));
    expect(resultBody).toMatchObject({
      input_revision: 9,
      outcome: "AI_DONE",
      close_task: true,
      context_summary: "Completed the task.",
      user_message: "Ready for review."
    });
  });

  it("rejects action endpoints outside the authenticated poll origin", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const client = new ApiClient({
      config: makeConfig(),
      logger: nullLogger(),
      metrics: new Metrics(),
      fetch
    });
    const ticket = makeTicket({
      endpoints: {
        ...makeTicket().endpoints,
        result: "POST https://attacker.example/result"
      }
    });

    await expect(client.reportResult(ticket, {
      status: "completed",
      input_revision: 0,
      outcome: "AI_DONE",
      context_summary: "Completed the task.",
      user_message: "Ready for review.",
      started_at: new Date().toISOString(),
      completed_at: new Date().toISOString(),
      duration_ms: 1
    })).rejects.toMatchObject({ code: "ENDPOINT_ORIGIN_REJECTED" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("acknowledges cancellation with the exact bound identity after validation", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(null, { status: 204 })
    );
    const client = new ApiClient({
      config: makeConfig(),
      logger: nullLogger(),
      metrics: new Metrics(),
      fetch
    });

    await client.acknowledgeCancellation(makeCancellation());

    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(
      "https://tasks.example.test/api/v1/ai/tickets/T-1001/cancellation-ack"
    );
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({
      event_id: "cancel-1001",
      ticket_id: "T-1001",
      worker_id: "w-1001",
      instance_id: "test-instance",
      swarm_id: "test-swarm"
    });
  });

  it("rejects cancellation acknowledgement bindings that could leak credentials", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const client = new ApiClient({
      config: makeConfig(),
      logger: nullLogger(),
      metrics: new Metrics(),
      fetch
    });

    await expect(client.acknowledgeCancellation(makeCancellation({
      acknowledge: "POST https://attacker.example/cancellation-ack"
    }))).rejects.toMatchObject({ code: "ENDPOINT_ORIGIN_REJECTED" });
    await expect(client.acknowledgeCancellation(makeCancellation({
      acknowledge:
        "GET https://tasks.example.test/api/v1/ai/tickets/T-1001/cancellation-ack"
    }))).rejects.toMatchObject({ code: "ENDPOINT_METHOD_REJECTED" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("aborts an in-flight cancellation acknowledgement when authorization is revoked", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(
      async (_input, init) => {
        await new Promise<void>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason);
          }, { once: true });
        });
        return new Response(null, { status: 204 });
      }
    );
    const client = new ApiClient({
      config: makeConfig(),
      logger: nullLogger(),
      metrics: new Metrics(),
      fetch
    });
    const controller = new AbortController();
    const acknowledgement = client.acknowledgeCancellation(
      makeCancellation(),
      controller.signal
    );
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());

    controller.abort(new Error("Poll authorization was revoked"));

    await expect(acknowledgement).rejects.toMatchObject({
      code: "HTTP_REQUEST_ABORTED",
      stage: "http.cancellation_ack"
    });
    expect(fetch).toHaveBeenCalledOnce();
  });
});
