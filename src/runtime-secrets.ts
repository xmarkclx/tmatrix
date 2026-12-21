import { chmod, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Private folder for files that hold live tokens, such as agent MCP configs.
 * It sits under the TMatrix state directory (owner-only), never in a shared
 * temp directory or on a process command line. Each folder name carries the
 * daemon PID so a later daemon can remove folders a killed one left behind.
 */
export function runtimeSecretsRoot(environment: NodeJS.ProcessEnv = process.env): string {
  if (environment.TMATRIX_RUNTIME_SECRETS_DIR) return resolve(environment.TMATRIX_RUNTIME_SECRETS_DIR);
  return resolve(environment.XDG_STATE_HOME || join(homedir(), ".local", "state"), "tmatrix", "runtime");
}

export async function createSecretDirectory(prefix: string, root = runtimeSecretsRoot()): Promise<string> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);
  return mkdtemp(join(root, `${prefix}-${process.pid}-`));
}

/** Removes folders whose daemon is gone. Safe to run at every start. */
export async function sweepStaleSecretDirectories(root = runtimeSecretsRoot(), alive = processAlive): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const entry of entries) {
    const pid = Number(/^[a-z0-9-]+?-(\d+)-[A-Za-z0-9]{6}$/.exec(entry)?.[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid || alive(pid)) continue;
    await rm(join(root, entry), { recursive: true, force: true }).catch(() => undefined);
    removed.push(entry);
  }
  return removed;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
