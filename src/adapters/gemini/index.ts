import { accessSync, constants, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { WorkerError } from "../../errors.js";
import { accountFileExists } from "../../runtime-accounts.js";
import type { AdapterContext, RuntimeAdapter } from "../../runtime-adapter.js";
import { hostExecutableCandidates } from "../host-executable.js";
import { readGeminiQuota } from "./quota.js";
import { createGeminiRuntime } from "./runtime.js";
import { GeminiUpdateManager, type GeminiExecutableLease } from "./update-manager.js";

function geminiExecutable(environment: Record<string, string>): string | undefined {
  const name = process.platform === "win32" ? "agy.exe" : "agy";
  for (const candidate of hostExecutableCandidates(environment, name, environment.TMATRIX_AGY_PATH)) {
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch { continue; }
  }
}

const installRequired = () => new WorkerError({
  code: "GEMINI_INSTALL_REQUIRED",
  stage: "runtime.route",
  message: "Install Antigravity CLI (agy) for the worker account, or set TMATRIX_AGY_PATH to the absolute path to its executable."
});

function create(context: AdapterContext) {
  const executable = geminiExecutable(context.environment);
  if (executable) return createGeminiRuntime(context, executable);
  throw installRequired();
}

function createPinned(context: AdapterContext, lease: GeminiExecutableLease | undefined) {
  if (!lease) throw installRequired();
  try {
    const runtime = createGeminiRuntime(context, lease.executablePath);
    const close = runtime.close;
    // Only confirmed teardown releases the version. Cancellation is not a receipt.
    runtime.close = async () => { await close(); lease.release(); };
    return runtime;
  } catch (error) {
    lease.release();
    throw error;
  }
}

const geminiHome = (environment: Record<string, string>) =>
  resolve(environment.HOME || homedir(), ".gemini", "antigravity-cli");
const loggedIn = (environment: Record<string, string>) =>
  accountFileExists(resolve(geminiHome(environment), "antigravity-oauth-token"));

export default {
  apiVersion: 1,
  id: "gemini",
  accounts: {
    environment(directory, base) {
      const executable = geminiExecutable(base);
      // agy has no config-dir variable, so HOME moves (and agy keeps credential state under
      // XDG config, which must stay per account). Keep git and gh pointed at the user's real config.
      const home = base.HOME || homedir();
      const legacyGitConfig = resolve(home, ".gitconfig");
      const gitConfigGlobal = base.GIT_CONFIG_GLOBAL ?? (existsSync(legacyGitConfig) ? legacyGitConfig
        : resolve(base.XDG_CONFIG_HOME || resolve(home, ".config"), "git", "config"));
      const environment: Record<string, string> = { ...base, HOME: directory, GIT_CONFIG_GLOBAL: gitConfigGlobal,
        GH_CONFIG_DIR: resolve(base.XDG_CONFIG_HOME || resolve(home, ".config"), "gh"), AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
        AGY_CLI_DISABLE_AUTO_UPDATE: "1",
        ...(process.platform === "win32" ? { USERPROFILE: directory } : {}),
        ...(executable ? { TMATRIX_AGY_PATH: executable } : {}) };
      for (const key of ["GEMINI_API_KEY", "GOOGLE_API_KEY", "AGY_LLM_GATEWAY_API_KEY", "AGY_ADC_AUTH",
        "GOOGLE_APPLICATION_CREDENTIALS", "AGY_ACCOUNT", "XDG_CONFIG_HOME"]) delete environment[key];
      return environment;
    },
    home: geminiHome,
    login: environment => ({ executable: geminiExecutable(environment) ?? "agy", args: [] }),
    loggedIn
  },
  create,
  async setup(context) {
    const updates = new GeminiUpdateManager({
      directory: context.updateDirectory,
      environment: context.environment,
      host: () => geminiExecutable(context.environment)
    });
    try {
      await updates.initialize();
      return {
        updates,
        create: worker => createPinned(worker, updates.acquire()),
        async readQuota(signal, _cwd, _model, accountEnvironment) {
          signal?.throwIfAborted();
          if (accountEnvironment && !await loggedIn(accountEnvironment)) return { plan: "unavailable", authenticated: false };
          const lease = updates.acquire();
          if (!lease) return { plan: "unknown" };
          try {
            return await readGeminiQuota(lease.executablePath, accountEnvironment ?? context.environment, signal, { logger: context.logger });
          } finally { lease.release(); }
        }
      };
    } catch (error) {
      await updates.close();
      throw error;
    }
  }
} satisfies RuntimeAdapter;
