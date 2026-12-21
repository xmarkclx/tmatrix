import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as cgroups from "../src/conversation-cgroup.js";
import * as recovery from "../src/conversation-recovery.js";
import { ConversationStore } from "../src/conversation-store.js";
import { conversationContext } from "../src/helpers/conversation-context.js";
import { makeTicket } from "./helpers.js";

const directories: string[] = [];
const namespace = "https://tasks.example.test";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const ticket = makeTicket({ task_id: "canonical-task", ticket_id: "first-ticket" });

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "aiworker-conversation-test-"));
  directories.push(directory);
  return { directory, store: new ConversationStore({ directory, namespace }) };
}

afterEach(async () => { await Promise.all(directories.splice(0).map((directory) => rm(directory, { force: true, recursive: true }))); });

describe("durable context changes", () => {
  const dates = { createdAt: "2026-11-21T00:00:00Z", updatedAt: "2026-11-21T00:00:00Z" };
  const journal = { id: "entry", content: "Check the release notes.", ...dates };
  const reply = { id: "reply", authorName: "AI worker", isAI: true, content: "The build is ready.",
    continuationContext: "The staged archive still needs verification.", ...dates };
  const root = { id: "root", parentId: null, projectId: "release", title: "Root", description: "Plan the release." };
  const parent = { id: "parent", parentId: "root", projectId: "release", title: "Parent", description: "Stage the release." };
  const thread = "context-thread";

  async function track(initial: unknown) {
    const { store } = await setup();
    await store.rememberContext(ticket, thread, conversationContext(initial));
    return async (next: unknown, expected: Record<string, unknown>) => {
      const context = conversationContext(next);
      expect(await store.contextChanges(ticket, thread, context)).toEqual(expected);
      await store.rememberContext(ticket, thread, context);
    };
  }

  it("tracks ancestor title and description independently even when comments and journals carry the title", async () => {
    const markedParent = { ...parent, contextComments: [reply], contextJournalEntries: [journal] };
    const advance = await track({ ancestor_tasks: [root, markedParent] });
    const renamed = { ...markedParent, title: "New parent title" };
    await advance({ ancestor_tasks: [root, renamed] }, {
      "ancestor_tasks.parent.title": { ancestorTaskId: "parent", title: "New parent title" }
    });
    await advance({ ancestor_tasks: [root, { ...renamed, description: "Verify the staged release." }] }, {
      "ancestor_tasks.parent.description": { ancestorTaskId: "parent", title: "New parent title", description: "Verify the staged release." }
    });
  });

  it("tracks marking, editing and unmarking a single ancestor comment or journal entry", async () => {
    const snapshot = (contextComments: typeof reply[], contextJournalEntries: typeof journal[]) => ({
      ancestor_tasks: [root, { ...parent, contextComments, contextJournalEntries }]
    });
    const advance = await track(snapshot([], []));
    const owner = { ancestorTaskId: "parent", ancestorTitle: "Parent" };
    const editedReply = { ...reply, continuationContext: "The archive passed verification.", updatedAt: "2026-11-22T00:00:00Z" };
    const editedJournal = { ...journal, content: "Review the final release notes.", updatedAt: "2026-11-23T00:00:00Z" };
    await advance(snapshot([reply], []), { "ancestor_tasks.parent.comment.reply": { ...owner, ...reply } });
    await advance(snapshot([reply], [journal]), { "ancestor_tasks.parent.journal.entry": { ...owner, ...journal } });
    await advance(snapshot([editedReply], [journal]), { "ancestor_tasks.parent.comment.reply": { ...owner, ...editedReply } });
    await advance(snapshot([editedReply], [editedJournal]), { "ancestor_tasks.parent.journal.entry": { ...owner, ...editedJournal } });
    await advance(snapshot([], [editedJournal]), { "ancestor_tasks.parent.comment.reply": { removed: true } });
    await advance(snapshot([], []), { "ancestor_tasks.parent.journal.entry": { removed: true } });
    await advance(snapshot([], []), {});
  });

  it("tracks ancestor order and clears it when the final ancestor is removed", async () => {
    const advance = await track({ ancestor_tasks: [parent, root] });
    await advance({ ancestor_tasks: [root, parent] }, { "ancestor_tasks.order": ["root", "parent"] });
    await advance({ ancestor_tasks: [root] }, {
      "ancestor_tasks.order": ["root"],
      "ancestor_tasks.parent.title": { removed: true },
      "ancestor_tasks.parent.description": { removed: true }
    });
    await advance({ ancestor_tasks: [] }, {
      "ancestor_tasks.order": [],
      "ancestor_tasks.root.title": { removed: true },
      "ancestor_tasks.root.description": { removed: true }
    });
    await advance({ ancestor_tasks: [] }, {});
    await advance({ ancestor_tasks: null }, {});
  });

  const project = { id: "release", name: "Release", description: "Release work", context: "Check the archive.", projectPath: "/release" };

  it.each([
    { source: "personal_context_journal_entries", key: "personal_context_journal.entry" },
    { source: "task_context_journal_entries", key: "task.context_journal.entry" }
  ])("tracks individual entries in $source", async ({ source, key }) => {
    const advance = await track({});
    const edited = { ...journal, content: "Verify the archive.", updatedAt: "2026-11-22T00:00:00Z" };
    await advance({ [source]: [journal] }, { [key]: journal });
    await advance({ [source]: [edited] }, { [key]: edited });
    await advance({ [source]: [] }, { [key]: { removed: true } });
    await advance({}, {});
  });

  it.each(["task_project", "context_project", "ancestor_projects", "all project roles"])(
    "tracks project journal changes independently of the base in %s", async (role) => {
      const snapshot = (entries?: typeof journal[]) => {
        const value = entries ? { ...project, contextJournalEntries: entries } : project;
        if (role === "all project roles") return { task_project: value, context_project: value, ancestor_projects: [value] };
        return { [role]: role === "ancestor_projects" ? [value] : value };
      };
      const advance = await track(snapshot());
      const key = "project_context_journal.release.entry";
      const owner = { projectId: "release", projectName: "Release" };
      const edited = { ...journal, content: "Verify the release notes.", updatedAt: "2026-11-22T00:00:00Z" };
      await advance(snapshot([journal]), { [key]: { ...owner, ...journal } });
      await advance(snapshot([edited]), { [key]: { ...owner, ...edited } });
      await advance(snapshot([]), { [key]: { removed: true } });
      await advance(snapshot(), {});
    });

  it("migrates a coarse saved ancestor hash without a removal or an initial empty order delta", async () => {
    const { directory, store } = await setup();
    const reloaded = new ConversationStore({ directory, namespace });
    await store.rememberContext(ticket, thread, { ancestor_tasks: [], global_context: "Original." });
    expect(await reloaded.contextChanges(ticket, thread, conversationContext({ ancestor_tasks: [], global_context: "Changed." })))
      .toEqual({ global_context: "Changed." });
    expect(await reloaded.contextChanges(ticket, thread, conversationContext({ ancestor_tasks: null, global_context: "Original." })))
      .toEqual({});
    await store.rememberContext(ticket, thread, { ancestor_tasks: [root] });
    const granular = conversationContext({ ancestor_tasks: [root] });
    expect(await reloaded.contextChanges(ticket, thread, granular)).toEqual({
      ancestor_tasks: { replaced: true },
      "ancestor_tasks.order": ["root"],
      "ancestor_tasks.root.title": { ancestorTaskId: "root", title: "Root" },
      "ancestor_tasks.root.description": { ancestorTaskId: "root", title: "Root", description: "Plan the release." }
    });
    expect(await reloaded.contextChanges(ticket, thread, conversationContext({ ancestor_tasks: [] }))).toEqual({
      ancestor_tasks: { replaced: true },
      "ancestor_tasks.order": []
    });
    await reloaded.rememberContext(ticket, thread, granular);
    expect(await store.contextChanges(ticket, thread, granular)).toEqual({});
  });

  it("normalizes safe numeric IDs on ancestors, comments, and project journals", async () => {
    const numericProject = { ...project, id: 7, contextJournalEntries: [{ ...journal, id: 11 }] };
    const numericRoot = { ...root, id: 42, contextComments: [{ ...reply, id: 99 }], contextJournalEntries: [{ ...journal, id: 12 }] };
    const advance = await track({ task_project: numericProject, ancestor_tasks: [numericRoot] });
    await advance({
      task_project: { ...numericProject, contextJournalEntries: [{ ...journal, id: 11, content: "Updated project note." }] },
      ancestor_tasks: [{ ...numericRoot, title: "Renamed 42", contextComments: [], contextJournalEntries: [{ ...journal, id: 12 }] }]
    }, {
      "project_context_journal.7.11": { projectId: "7", projectName: "Release", ...journal, id: "11", content: "Updated project note." },
      "ancestor_tasks.42.title": { ancestorTaskId: "42", title: "Renamed 42" },
      "ancestor_tasks.42.comment.99": { removed: true }
    });
  });
});

describe("ConversationStore", () => {
  it("persists one active conversation per task across restarts", async () => {
    const { directory, store } = await setup();
    await store.remember(ticket, "thread-original");
    await store.bindResult(ticket, "thread-original", { success: true, comment_id: "100" });
    const other = makeTicket({ task_id: ticket.task_id, ticket_id: "other-root" });
    await store.remember(other, "thread-sibling");
    await store.bindResult(other, "thread-sibling", { success: true, comment_id: "200" });
    const reloaded = new ConversationStore({ directory, namespace });
    const reply = makeTicket({ task_id: ticket.task_id, ticket_id: "new-reply", thread_anchor_comment_id: "100" });
    expect(await reloaded.resolve(reply, { comments: [{ id: "200", replyToCommentId: null }] })).toBe("thread-sibling");
    expect(await reloaded.resolve(makeTicket({ ...reply, thread_anchor_comment_id: "200" }), {})).toBe("thread-sibling");
    expect(await reloaded.resolve(makeTicket({ task_id: ticket.task_id, ticket_id: "another-root" }), {})).toBe("thread-sibling");
    expect(await reloaded.resolve(makeTicket({ ...reply, task_id: "different-task" }), {})).toBeUndefined();
    expect(await new ConversationStore({ directory, namespace: "https://other.example.test" }).resolve(reply, {})).toBeUndefined();
  });

  it("recovers legacy ticket and reply mappings without a task-level route", async () => {
    const { store, directory } = await setup();
    await store.remember(ticket, "thread-original");
    const file = join(directory, hash(namespace), `${hash(String(ticket.task_id))}.json`);
    const legacy = JSON.parse(await readFile(file, "utf8"));
    delete legacy.activeThread;
    await writeFile(file, JSON.stringify(legacy));
    expect(await store.resolve(ticket, {})).toBe("thread-original");
    await store.bindResult(ticket, "thread-original", { success: true, result_comment_id: "100" });
    const reply = makeTicket({ task_id: ticket.task_id, ticket_id: "reply", thread_anchor_comment_id: "102" });
    expect(await store.resolve(reply, { comments: [
      { id: "102", replyToCommentId: "101", isAI: false }, { id: "101", replyToCommentId: "100", isAI: false }
    ] })).toBe("thread-original");
    expect(await store.resolve(reply, { comments: [{ id: "102", replyToCommentId: "102" }] })).toBeUndefined();
  });

  it("refuses a server route to a conversation this task never had, such as another task's session", async () => {
    const { store } = await setup();
    const other = makeTicket({ ...ticket, ticket_id: "other-ticket", task_id: "other-task" });
    await store.remember(other, "other-task-thread");
    await store.remember(ticket, "own-thread");
    const reply = makeTicket({ ...ticket, ticket_id: "new", conversation: store.reference("other-task-thread") });
    expect(await store.resolve(reply, {})).toBeUndefined();
    expect(await store.resolve({ ...reply, conversation: store.reference("never-seen") }, {})).toBeUndefined();
    expect(await store.resolve({ ...reply, conversation: store.reference("own-thread") }, {})).toBe("own-thread");
  });

  it("prefers the server task route and rejects foreign stores or runtimes", async () => {
    const { store, directory } = await setup();
    await store.remember(ticket, "local-old");
    for (const [thread, comment] of [["server-current", "100"], ["history-newer", "200"]]) {
      await store.bindResult(ticket, thread!, { success: true, comment_id: comment });
    }
    const conversation = store.reference("server-current");
    const reply = makeTicket({ ...ticket, ticket_id: "new", conversation });
    expect(await store.resolve(reply, {})).toBe("server-current");
    expect(await store.resolve(reply, { conversation: store.reference("history-newer") })).toBe("history-newer");
    expect(await store.resolve({ ...reply, conversation: { ...conversation, scope: "foreign-store" } }, {})).toBeUndefined();
    expect(await store.resolve({ ...reply, conversation: { ...conversation, runtime: "another-runtime" } }, {})).toBeUndefined();
    await store.bindResult(ticket, "legacy-current", { success: true, comment_id: "300" });
    expect(await store.resolve({ ...reply, thread_anchor_comment_id: "300" }, { conversation: null })).toBe("legacy-current");
    const reloaded = new ConversationStore({ directory, namespace });
    expect(reloaded.reference("server-current")).toEqual(conversation);
    await store.remember(ticket, "replacement", "server-current");
    expect(await reloaded.resolve(reply, {})).toBe("replacement");
  });

  it("follows confirmed replacements from old comments without changing their mappings", async () => {
    const { store } = await setup();
    await store.remember(ticket, "thread-old");
    await store.bindResult(ticket, "thread-old", { success: true, comment_id: "100" });
    await store.remember(ticket, "thread-new", "thread-old");
    await store.bindResult(ticket, "unrelated-thread", { success: true, comment_id: "100" });
    expect(await store.resolve(makeTicket({ task_id: ticket.task_id, ticket_id: "reply", thread_anchor_comment_id: "100" }), {})).toBe("thread-new");
  });

  it("does not bind cancelled or unconfirmed results or unsafe numeric IDs", async () => {
    const { store } = await setup();
    await store.bindResult(ticket, "cancelled-thread", { success: true, cancelled: true, comment_id: "100" });
    await store.bindResult(ticket, "unknown-thread", { comment_id: "100" });
    await store.bindResult(ticket, "unsafe-thread", { success: true, comment_id: Number.MAX_SAFE_INTEGER + 1 });
    expect(await store.resolve(makeTicket({ task_id: ticket.task_id, ticket_id: "reply", thread_anchor_comment_id: "100" }), {})).toBeUndefined();
  });

  it("writes only private IDs atomically and preserves concurrent updates", async () => {
    const { directory, store } = await setup();
    await Promise.all(Array.from({ length: 12 }, (_, index) => store.remember(makeTicket({ task_id: ticket.task_id, ticket_id: `ticket-${index}` }), `thread-${index}`)));
    const folder = join(directory, hash(namespace));
    const file = join(folder, `${hash(String(ticket.task_id))}.json`);
    const data = JSON.parse(await readFile(file, "utf8"));
    expect(Object.keys(data.tickets)).toHaveLength(12);
    expect(await readdir(folder)).toHaveLength(1);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(folder)).mode & 0o777).toBe(0o700);
    expect(data).not.toHaveProperty("instructions");
    await writeFile(file, "invalid saved metadata");
    await expect(store.resolve(ticket, {})).rejects.toMatchObject({ code: "CONVERSATION_STATE_INVALID" });
  });

  it("waits across store instances, supports cancellation, and releases idempotently", async () => {
    const { directory, store } = await setup();
    const release = await store.acquire(ticket);
    const second = new ConversationStore({ directory, namespace });
    const abort = new AbortController();
    const blocked = second.acquire(ticket, abort.signal);
    abort.abort(new Error("cancelled while waiting"));
    await expect(blocked).rejects.toBeDefined();
    const next = second.acquire(ticket);
    await release();
    const releaseNext = await next;
    await release();
    await releaseNext();
    const after = await store.acquire(ticket);
    await after();
  });

  it("leaves a dead daemon lock intact until runtime teardown is verified", async () => {
    const { directory, store } = await setup();
    const release = await store.acquire(ticket);
    const lock = join(directory, hash(namespace), `${hash(String(ticket.task_id))}.json.lock`);
    await release();
    // This PID is above Linux pid_max and cannot be a current process.
    await symlink(JSON.stringify({ pid: 2147483647, host: hostname(), token: "00000000-0000-4000-8000-000000000000" }), lock);
    await expect(store.acquire(ticket)).rejects.toMatchObject({ code: "CONVERSATION_OWNER_LOST" });
    const owner = JSON.parse(await readlink(lock));
    expect(owner.pid).toBe(2147483647);
    await release();
    expect(JSON.parse(await readlink(lock)).token).toBe(owner.token);
  });

  const currentBoot = { machine: "a".repeat(32), boot: "11111111-1111-4111-8111-111111111111" };
  const oldBoot = { ...currentBoot, boot: "22222222-2222-4222-8222-222222222222" };
  async function locked(owner: Record<string, unknown>) {
    const { directory } = await setup();
    const store = new ConversationStore({ directory, namespace, bootIdentity: async () => currentBoot });
    const release = await store.acquire(ticket);
    const path = join(directory, hash(namespace), `${hash(String(ticket.task_id))}.json.lock`);
    await release();
    const encoded = JSON.stringify({ pid: 2147483647, host: hostname(), token: "00000000-0000-4000-8000-000000000000", ...owner });
    await symlink(encoded, path);
    return { store, directory, path, encoded };
  }

  it("migrates a same-host preboot legacy lock automatically and preserves its route", async () => {
    const { store } = await locked({ pid: process.pid });
    await store.remember(ticket, "legacy-route");
    const evidence = vi.spyOn(recovery, "legacyLockPredatesBoot").mockResolvedValue(true);
    try {
      const lease = await store.acquire(ticket);
      expect(lease.recovered).toBe(true);
      expect(await store.resolve(ticket, {})).toBe("legacy-route");
      await lease();
    } finally { evidence.mockRestore(); }
  });

  it("retains a tracked lease when orphan teardown cannot be verified", async () => {
    const { store, path, encoded } = await locked({ identity: currentBoot, tracking: 1, start: "42" });
    const teardown = vi.spyOn(recovery, "stopLeaseProcesses").mockResolvedValue(false);
    try {
      await expect(store.acquire(ticket)).rejects.toMatchObject({ code: "CONVERSATION_OWNER_LOST" });
      expect(await readlink(path)).toBe(encoded);
      expect(teardown).toHaveBeenCalledWith("00000000-0000-4000-8000-000000000000", undefined, "42");
    } finally { teardown.mockRestore(); }
  });

  it("retains a cgroup lease when kernel teardown fails", async () => {
    const token = "00000000-0000-4000-8000-000000000000";
    const group = `/sys/fs/cgroup/fictional.service/tmatrix-lease-${token}`;
    const { store, path, encoded } = await locked({ identity: currentBoot, tracking: 2, start: "42", cgroup: group });
    const teardown = vi.spyOn(cgroups, "stopLeaseCgroup").mockResolvedValue(false);
    try {
      await expect(store.acquire(ticket)).rejects.toMatchObject({ code: "CONVERSATION_OWNER_LOST" });
      expect(await readlink(path)).toBe(encoded);
      expect(teardown).toHaveBeenCalledWith(group, token, undefined);
    } finally { teardown.mockRestore(); }
  });

  it.skipIf(process.platform !== "linux")("retries failed lease cleanup before releasing ownership", async () => {
    const { directory } = await setup();
    const allocation = vi.spyOn(cgroups, "createLeaseCgroup").mockImplementation(async token => `/sys/fs/cgroup/fictional.service/tmatrix-lease-${token}`);
    const teardown = vi.spyOn(cgroups, "stopLeaseCgroup").mockResolvedValue(false);
    try {
      const store = new ConversationStore({ directory, namespace, trackRuntime: true, bootIdentity: async () => currentBoot });
      const release = await store.acquire(ticket);
      const path = join(directory, hash(namespace), `${hash(String(ticket.task_id))}.json.lock`);
      await expect(release()).rejects.toMatchObject({ code: "CONVERSATION_OWNER_LOST" });
      expect(JSON.parse(await readlink(path)).tracking).toBe(2);
      teardown.mockResolvedValue(true);
      await release();
      await expect(readlink(path)).rejects.toMatchObject({ code: "ENOENT" });
      await release();
      expect(teardown).toHaveBeenCalledTimes(2);
    } finally { allocation.mockRestore(); teardown.mockRestore(); }
  });

  it.skipIf(process.platform !== "linux")("removes an unused allocation when acquisition fails", async () => {
    const { store, directory } = await setup();
    const held = await store.acquire(ticket);
    const allocation = vi.spyOn(cgroups, "createLeaseCgroup").mockImplementation(async token => `/sys/fs/cgroup/fictional.service/tmatrix-lease-${token}`);
    const teardown = vi.spyOn(cgroups, "stopLeaseCgroup").mockResolvedValue(true);
    try {
      const contender = new ConversationStore({ directory, namespace, trackRuntime: true, bootIdentity: async () => currentBoot });
      const abort = new AbortController();
      const pending = contender.acquire(ticket, abort.signal);
      await vi.waitFor(() => expect(allocation).toHaveBeenCalled());
      abort.abort();
      await expect(pending).rejects.toBeDefined();
      expect(teardown).toHaveBeenCalledTimes(1);
    } finally { allocation.mockRestore(); teardown.mockRestore(); await held(); }
  });

  it("automatically recovers after a verified reboot even when the old PID is reused", async () => {
    const { store, path } = await locked({ pid: process.pid, identity: oldBoot });
    await store.remember(ticket, "preserved-thread");
    const release = await store.acquire(ticket);
    expect(JSON.parse(await readlink(path)).identity).toEqual(currentBoot);
    expect(await store.resolve(ticket, {})).toBe("preserved-thread");
    await release();
  });

  it("requires explicit teardown confirmation for legacy and same-boot dead owners", async () => {
    for (const identity of [undefined, currentBoot, { ...oldBoot, machine: "b".repeat(32) }]) {
      const { store, path, encoded } = await locked({ identity });
      await expect(store.acquire(ticket)).rejects.toMatchObject({ code: "CONVERSATION_OWNER_LOST" });
      await expect(store.recover(String(ticket.task_id))).rejects.toMatchObject({ code: "CONVERSATION_OWNER_LOST" });
      expect(await readlink(path)).toBe(encoded);
      expect(await store.recover(String(ticket.task_id), true)).toBe(true);
      expect(await store.recover(String(ticket.task_id), true)).toBe(false);
      const release = await store.acquire(ticket);
      await release();
    }
  });

  it("refuses live, foreign, malformed, and inaccessible owners even with confirmation", async () => {
    for (const owner of [{ pid: process.pid }, { host: "foreign-host" }, { pid: -1 }, { token: "invalid" }]) {
      const { store, path, encoded } = await locked(owner);
      await expect(store.recover(String(ticket.task_id), true)).rejects.toMatchObject({ code: "CONVERSATION_BUSY" });
      expect(await readlink(path)).toBe(encoded);
    }
    const { store, path, encoded } = await locked({});
    const probe = vi.spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error("denied"), { code: "EPERM" }); });
    try {
      await expect(store.recover(String(ticket.task_id), true)).rejects.toMatchObject({ code: "CONVERSATION_BUSY" });
      expect(await readlink(path)).toBe(encoded);
    } finally { probe.mockRestore(); }
  });

  it("fails closed without boot evidence and for non-symlink locks", async () => {
    const { directory, path, encoded } = await locked({ identity: oldBoot });
    const store = new ConversationStore({ directory, namespace, bootIdentity: async () => undefined });
    await expect(store.acquire(ticket)).rejects.toMatchObject({ code: "CONVERSATION_OWNER_LOST" });
    expect(await readlink(path)).toBe(encoded);
    await unlink(path);
    await writeFile(path, encoded);
    await expect(store.recover(String(ticket.task_id), true)).rejects.toMatchObject({ code: "CONVERSATION_BUSY" });
    expect(await readFile(path, "utf8")).toBe(encoded);
  });

  it("serializes competing recovery and preserves a replacement owner's lease", async () => {
    const { store, path } = await locked({ identity: oldBoot });
    const results = await Promise.allSettled(Array.from({ length: 12 }, () => store.recover(String(ticket.task_id))));
    expect(results.some((result) => result.status === "fulfilled" && result.value)).toBe(true);
    const release = await store.acquire(ticket);
    const replacement = await readlink(path);
    await expect(store.recover(String(ticket.task_id), true)).rejects.toMatchObject({ code: "CONVERSATION_BUSY" });
    expect(await readlink(path)).toBe(replacement);
    await release();
  });

  it("leaves the lease intact when another recovery is active or interrupted", async () => {
    const { store, path, encoded } = await locked({ identity: oldBoot });
    await mkdir(`${path}.recovery`);
    await expect(store.acquire(ticket)).rejects.toMatchObject({ code: "CONVERSATION_RECOVERY_BUSY" });
    await expect(store.recover(String(ticket.task_id), true)).rejects.toMatchObject({ code: "CONVERSATION_RECOVERY_BUSY" });
    expect(await readlink(path)).toBe(encoded);
  });

  it("restores exact ancestry from authenticated private handoff metadata without raw logs", async () => {
    const { directory } = await setup();
    const store = new ConversationStore({ directory, namespace, referenceKey: "fictional-reference-key" });
    const summary = store.attachContext(ticket, "thread-from-handoff", "Saved useful operational context.");
    const reply = makeTicket({ task_id: ticket.task_id, ticket_id: "reply", thread_anchor_comment_id: "100" });
    const history = { inherited_context: { sourceCommentId: "100", content: summary } };
    expect(await store.resolve(reply, history)).toBe("thread-from-handoff");
    expect(summary).not.toContain("fictional-reference-key");
    const rotated = new ConversationStore({ directory, namespace, referenceKey: "rotated-fictional-key" });
    expect(await rotated.resolve(reply, {})).toBe("thread-from-handoff");
  });

  it("rejects unauthenticated, cross-task, cross-origin, and wrong-ancestor markers", async () => {
    const { directory } = await setup();
    const store = new ConversationStore({ directory, namespace, referenceKey: "fictional-reference-key" });
    const summary = store.attachContext(ticket, "thread-from-handoff", "context");
    const reply = makeTicket({ task_id: ticket.task_id, ticket_id: "reply", thread_anchor_comment_id: "100" });
    expect(await store.resolve(reply, { inherited_context: { sourceCommentId: "101", content: summary } })).toBeUndefined();
    expect(await store.resolve(reply, { inherited_context: { sourceCommentId: "100", content: summary.replace("v1:", "v1:A") } })).toBeUndefined();
    const history = { inherited_context: { sourceCommentId: "100", content: summary } };
    expect(await store.resolve(makeTicket({ ...reply, task_id: "other-task" }), history)).toBeUndefined();
    expect(await new ConversationStore({ directory, namespace: "different-origin", referenceKey: "fictional-reference-key" }).resolve(reply, history)).toBeUndefined();
    expect(await new ConversationStore({ directory, namespace, referenceKey: "wrong-key" }).resolve(reply, history)).toBeUndefined();
  });

  it("does not cross an unmapped AI ancestor to an older known conversation", async () => {
    const { store } = await setup();
    await store.bindResult(ticket, "old-thread", { success: true, comment_id: "100" });
    const reply = makeTicket({ task_id: ticket.task_id, ticket_id: "reply", thread_anchor_comment_id: "102" });
    expect(await store.resolve(reply, { comments: [
      { id: "102", replyToCommentId: "101", isAI: true }, { id: "101", replyToCommentId: "100", isAI: false }
    ] })).toBeUndefined();
  });

  it("authenticates same-ticket root requeues and replaces old markers within the API bound", async () => {
    const { directory } = await setup();
    const store = new ConversationStore({ directory, namespace, referenceKey: "fictional-reference-key" });
    const previous = store.attachContext(ticket, "older-thread", "saved context");
    const current = store.attachContext(ticket, "current-thread", `${previous}\n${"x".repeat(100_000)}`);
    expect(current.length).toBeLessThanOrEqual(100_000);
    expect(current.match(/tmatrix-conversation/g)).toHaveLength(1);
    expect(await store.resolve(ticket, { inherited_context: { sourceCommentId: "100", content: current } })).toBe("current-thread");
    expect(await store.resolve(makeTicket({ task_id: ticket.task_id, ticket_id: "another-root" }), { inherited_context: { sourceCommentId: "100", content: current } })).toBe("current-thread");
  });
});
