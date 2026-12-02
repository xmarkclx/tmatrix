import { readdir, readFile, readlink, stat } from "node:fs/promises";

/** Size and modification time of each regular file a process group's descendants write their output to. */
export type OutputSnapshot = ReadonlyMap<string, string>;

/**
 * Reads where the descendants of `leader` send stdout and stderr. A background
 * command that is still working keeps writing there; one that is blocked does not.
 * Returns undefined where processes cannot be inspected (anything but Linux).
 */
export async function outputSnapshot(leader: number): Promise<OutputSnapshot | undefined> {
  if (process.platform !== "linux") return undefined;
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

  const snapshot = new Map<string, string>();
  for (const pid of descendants) {
    for (const fd of [1, 2]) {
      const path = await readlink(`/proc/${pid}/fd/${fd}`).catch(() => undefined);
      if (!path?.startsWith("/")) continue;
      const file = await stat(path).catch(() => undefined);
      if (file?.isFile()) snapshot.set(path, `${file.size}:${file.mtimeMs}`);
    }
  }
  return snapshot;
}

function changed(previous: OutputSnapshot, current: OutputSnapshot): boolean {
  for (const [path, state] of current) if (previous.get(path) !== state) return true;
  return false;
}

export type IdleReason = "quiet" | "limit";

/**
 * Calls `onIdle` once a runtime that has already replied has gone a full `quietMs`
 * without its background processes writing any output, or `limitMs` after it
 * replied. Without a snapshot (unsupported platform) only the quiet window applies.
 */
export function watchOutputActivity(options: {
  quietMs: number;
  limitMs: number;
  snapshot: () => Promise<OutputSnapshot | undefined>;
  onIdle: (reason: IdleReason) => void;
}): { cancel(): void } {
  const started = performance.now();
  let cancelled = false;
  let timer: NodeJS.Timeout | undefined;
  let previous: OutputSnapshot | undefined;
  const read = () => options.snapshot().catch(() => undefined);

  const check = async () => {
    const current = await read();
    if (cancelled) return;
    if (performance.now() - started >= options.limitMs) return options.onIdle("limit");
    if (!previous || !current || !changed(previous, current)) return options.onIdle("quiet");
    previous = current;
    timer = setTimeout(() => void check(), options.quietMs);
  };

  void read().then(initial => {
    if (cancelled) return;
    previous = initial;
    timer = setTimeout(() => void check(), options.quietMs);
  });
  return { cancel() { cancelled = true; clearTimeout(timer); } };
}
