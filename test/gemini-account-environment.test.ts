import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import gemini from "../src/adapters/gemini/index.js";

describe("Gemini account environment", () => {
  it("isolates the agy login but keeps git and gh on the user's real config", () => {
    const environment = gemini.accounts!.environment("/accounts/gemini/work", {
      HOME: "/home/me", PATH: "/usr/bin", XDG_CONFIG_HOME: "/home/me/.config", GEMINI_API_KEY: "secret"
    });
    expect(environment.HOME).toBe("/accounts/gemini/work");
    expect(environment.GIT_CONFIG_GLOBAL).toBe("/home/me/.config/git/config");
    expect(environment.GH_CONFIG_DIR).toBe("/home/me/.config/gh");
    expect(environment.XDG_CONFIG_HOME).toBeUndefined();
    expect(environment.GEMINI_API_KEY).toBeUndefined();
    expect(environment.PATH).toBe("/usr/bin");
  });

  it("reads an XDG-only Git config and keeps an explicit global config", () => {
    const root = mkdtempSync(join(tmpdir(), "tmatrix-gemini-git-config-"));
    const home = join(root, "home");
    const xdg = join(root, "xdg");
    const gitDirectory = join(xdg, "git");
    mkdirSync(gitDirectory, { recursive: true });
    try {
      const xdgConfig = join(gitDirectory, "config");
      execFileSync("git", ["config", "--file", xdgConfig, "user.name", "XDG fixture"]);
      const environment = gemini.accounts!.environment(join(root, "account"), {
        HOME: home, XDG_CONFIG_HOME: xdg, PATH: process.env.PATH ?? ""
      });
      const actual = execFileSync("git", ["config", "--global", "user.name"], {
        env: { ...environment, GIT_CONFIG_NOSYSTEM: "1" }, encoding: "utf8"
      }).trim();
      expect(actual).toBe("XDG fixture");

      const explicitConfig = join(root, "explicit-config");
      execFileSync("git", ["config", "--file", explicitConfig, "user.name", "Explicit fixture"]);
      const explicitEnvironment = gemini.accounts!.environment(join(root, "account"), {
        HOME: home, XDG_CONFIG_HOME: xdg, GIT_CONFIG_GLOBAL: explicitConfig
      });
      const explicit = execFileSync("git", ["config", "--global", "user.name"], {
        env: { ...explicitEnvironment, GIT_CONFIG_NOSYSTEM: "1" }, encoding: "utf8"
      }).trim();
      expect(explicit).toBe("Explicit fixture");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
