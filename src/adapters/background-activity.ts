import { readdir, readFile, readlink } from "node:fs/promises";

/**
 * What a runtime's background processes are doing after it has replied.
 * - `none`: nothing is left running.
 * - `stuck`: every process at the end of the tree is blocked reading its standard
 *   input, which nothing will ever write (e.g. `codex exec` started without `< /dev/null`).
 * - `working`: anything else, including long silent waits.
 * - `unknown`: processes cannot be inspected on this platform.
 */
export type BackgroundState = "none" | "stuck" | "working" | "unknown";

/** System call numbers that read a file descriptor, by CPU architecture. */
const READ_CALLS: Partial<Record<NodeJS.Architecture, ReadonlySet<number>>> = {
  x64: new Set([0, 17, 19]), // read, pread64, readv
  arm64: new Set([63, 65, 67]) // read, readv, pread64
};

/**
 * Inspects the descendants of `leader`: its process tree and the rest of its process group,
 * apart from the runtime's own stdio servers (MCP), which run for as long as it does.
 */
export async function backgroundState(leader: number): Promise<BackgroundState> {
  const readCalls = READ_CALLS[process.arch];
  if (process.platform !== "linux" || !readCalls) return "unknown";

  const processes = new Map<number, { parent: number; group: number }>();
  for (const entry of await readdir("/proc").catch(() => [])) {
    if (!/^\d+$/.test(entry)) continue;
    // Fields after the parenthesised command name: state, parent PID, process group.
    const fields = (await readFile(`/proc/${entry}/stat`, "utf8").catch(() => "")).split(") ").at(-1)?.split(" ");
    if (fields && fields.length > 2) processes.set(Number(entry), { parent: Number(fields[1]), group: Number(fields[2]) });
  }

  const descendants = new Set<number>();
  for (const [pid, { group }] of processes) if (group === leader && pid !== leader) descendants.add(pid);
  for (let grew = true; grew;) {
    grew = false;
    for (const [pid, { parent }] of processes) {
      if (pid !== leader && !descendants.has(pid) && (parent === leader || descendants.has(parent))) {
        descendants.add(pid);
        grew = true;
      }
    }
  }
  const servers = new Set<number>();
  for (const pid of descendants) {
    const { parent, group } = processes.get(pid)!;
    if (parent === leader && group === leader && await pipedStdio(pid)) servers.add(pid);
  }
  // A server's own children (`npm exec` -> `sh` -> `node`) go with it.
  const dropped = new Set(servers);
  for (let grew = true; grew;) {
    grew = false;
    for (const pid of descendants) {
      if (!dropped.has(pid) && dropped.has(processes.get(pid)!.parent)) {
        dropped.add(pid);
        grew = true;
      }
    }
  }
  for (const pid of dropped) descendants.delete(pid);
  if (descendants.size === 0) return "none";

  const parents = new Set([...descendants].map(pid => processes.get(pid)!.parent));
  for (const pid of descendants) {
    if (parents.has(pid)) continue; // Shells and wrappers just wait on their children.
    if (!await readingStdin(pid, readCalls)) return "working";
  }
  return "stuck";
}

/**
 * True when both standard input and output are pipes or sockets, which is how a stdio
 * server talks to its runtime. Claude Code and agy start tool commands in their own
 * process group, so those are never mistaken for servers even when they are piped.
 */
async function pipedStdio(pid: number): Promise<boolean> {
  for (const descriptor of [0, 1]) {
    const target = await readlink(`/proc/${pid}/fd/${descriptor}`).catch(() => "");
    if (!target.startsWith("pipe:") && !target.startsWith("socket:")) return false;
  }
  return true;
}

/** True when one of the process's threads is blocked in a read of file descriptor 0. */
async function readingStdin(pid: number, readCalls: ReadonlySet<number>): Promise<boolean> {
  for (const thread of await readdir(`/proc/${pid}/task`).catch(() => [])) {
    // "<call number> <first argument> ..." while blocked in a call; "running" or "-1 ..." otherwise.
    const [call, descriptor] = (await readFile(`/proc/${pid}/task/${thread}/syscall`, "utf8").catch(() => "")).split(" ");
    if (readCalls.has(Number(call)) && descriptor !== undefined && Number(descriptor) === 0) return true;
  }
  return false;
}

export type IdleReason = "none" | "stuck";

/**
 * After a runtime replies, checks its background processes every `intervalMs` and
 * calls `onIdle` once nothing is left running, or once they have been stuck on
 * standard input for two checks in a row. Working or uninspectable processes are
 * waited on for as long as they run.
 */
export function watchBackground(options: {
  intervalMs: number;
  state: () => Promise<BackgroundState>;
  onIdle: (reason: IdleReason) => void;
  onWaiting?: () => void;
}): { cancel(): void } {
  let cancelled = false;
  let timer: NodeJS.Timeout | undefined;
  let stuckBefore = false;
  let reportedWaiting = false;

  const check = async () => {
    const state = await options.state().catch((): BackgroundState => "unknown");
    if (cancelled) return;
    if (state === "none") return options.onIdle("none");
    if (state === "stuck" && stuckBefore) return options.onIdle("stuck");
    stuckBefore = state === "stuck";
    if (state === "working" && !reportedWaiting) {
      reportedWaiting = true;
      options.onWaiting?.();
    }
    timer = setTimeout(() => void check(), options.intervalMs);
  };

  timer = setTimeout(() => void check(), options.intervalMs);
  return { cancel() { cancelled = true; clearTimeout(timer); } };
}
