import { describe, expect, it } from "vitest";
import { sanitizedCodexEnvironment } from "../src/adapters/codex/environment.js";

describe("sanitizedCodexEnvironment", () => {
  it("keeps Codex auth and tools while removing the task API credential", () => {
    const result = sanitizedCodexEnvironment({
      API_KEY: "task-secret",
      TMATRIX_SECURITY_OPENAI_API_KEY: "legacy-classifier-secret",
      TMATRIX_CONVERSATION_LEASE: "ancestor-lease",
      TMATRIX_CONVERSATION_CGROUP: "/sys/fs/cgroup/ancestor",
      CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "private-parent-value",
      CONFIG_PATH: "/home/person/.config/tmatrix/engine.json",
      TMATRIX_CONTROL_FILE: "/home/person/.config/tmatrix/bridge.json",
      TMATRIX_CONTROL_PORT: "40123",
      TMATRIX_SOURCE_SETTINGS_FILE: "/home/person/.config/tmatrix/config.json",
      TMATRIX_CLAUDE_PATH: "/opt/claude/bin/claude",
      TMATRIX_AGY_PATH: "/opt/agy/bin/agy",
      TMATRIX_CLAUDE_TERMINAL: "1",
      OPENAI_API_KEY: "codex-secret",
      PATH: "/usr/bin",
      UNSET: undefined
    });

    expect(result).toEqual({
      OPENAI_API_KEY: "codex-secret",
      PATH: "/usr/bin",
      TMATRIX_CLAUDE_PATH: "/opt/claude/bin/claude",
      TMATRIX_AGY_PATH: "/opt/agy/bin/agy",
      TMATRIX_CLAUDE_TERMINAL: "1"
    });
  });
});
