/** TMatrix settings adapters read to find or launch a runtime. Every other TMATRIX_* value stays with the daemon. */
const RUNTIME_SETTINGS = new Set(["TMATRIX_CLAUDE_PATH", "TMATRIX_AGY_PATH", "TMATRIX_CLAUDE_TERMINAL"]);

export function sanitizedCodexEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  const sanitized = Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)
  );
  // API_KEY authenticates the daemon to the task app. It must not enter the agent process.
  delete sanitized.API_KEY;
  // Daemon-only settings: config and control-file locations, the local control port, source IDs,
  // and secrets such as TMATRIX_SECURITY_OPENAI_API_KEY. Each run also receives its own lease
  // tag (TMATRIX_CONVERSATION_LEASE) and must never inherit an ancestor run's.
  delete sanitized.CONFIG_PATH;
  for (const key of Object.keys(sanitized)) {
    if (key.startsWith("TMATRIX_") && !RUNTIME_SETTINGS.has(key)) delete sanitized[key];
  }
  // App Server receives an honest public clientInfo identity. Never inherit a
  // private originator override from a shell, desktop app, or parent process.
  delete sanitized.CODEX_INTERNAL_ORIGINATOR_OVERRIDE;
  return sanitized;
}
