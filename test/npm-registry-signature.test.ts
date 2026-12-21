import { afterEach, describe, expect, it, vi } from "vitest";
import {
  NPM_REGISTRY_KEYS, signedNpmIntegrity, verifyNpmRegistrySignature
} from "../src/adapters/npm-registry-signature.js";
import { registrySignatures, testRegistryKeys } from "./fixtures/npm-registry.js";

// Published by registry.npmjs.org for @openai/codex@0.179.0-linux-x64.
const published = {
  name: "@openai/codex",
  version: "0.179.0-linux-x64",
  integrity: "sha512-4+3scHuHLyLkwveuIEifTvBeNJq+P66Y1S/e/b6DhJ07egobs0yjfLqDt4eLgrKHqGjjZOZGPC7D6ExlGWBMqA==",
  signatures: [{
    keyid: "SHA256:DhQ8wR5APBvFHLF/+Tc+AYvPOdTpcIDqOhxsBHRwC7U",
    sig: "MEQCICetijbOEc6RgYFGMnVnkEbyUSu1F7T95q3r75mIEuNaAiBPefSJO7SeZni2+zMY2jZTUgP/u77sCSwqFDYLKv03AA=="
  }]
};
const otherIntegrity = `sha512-${Buffer.alloc(64, 1).toString("base64")}`;

afterEach(() => { vi.unstubAllGlobals(); });

describe("npm registry signatures", () => {
  it("accepts a real registry signature under the pinned npm key", () => {
    expect(() => verifyNpmRegistrySignature(published.name, published.version, published.integrity,
      published.signatures, NPM_REGISTRY_KEYS)).not.toThrow();
  });

  it.each([
    ["a different integrity", { integrity: otherIntegrity }],
    ["a different version", { version: "0.179.1-linux-x64" }],
    ["a different package", { name: "@openai/codex-fork" }],
    ["no signatures", { signatures: undefined }],
    ["an unpinned key id", { signatures: [{ ...published.signatures[0], keyid: "SHA256:unknown" }] }],
    ["a malformed signature", { signatures: [{ ...published.signatures[0], sig: "not-a-signature" }] }]
  ])("rejects %s", (_name, change) => {
    const value = { ...published, ...change };
    expect(() => verifyNpmRegistrySignature(value.name, value.version, value.integrity, value.signatures, NPM_REGISTRY_KEYS))
      .toThrow("no valid npm registry signature");
  });

  it("returns only the integrity the registry signed for the exact version", async () => {
    const name = "@anthropic-ai/claude-code-linux-x64";
    const fetchMock = vi.fn(async (_url: string | URL, _init?: RequestInit) => Response.json({
      name, version: "2.1.300", dist: { integrity: otherIntegrity, signatures: registrySignatures(name, "2.1.300", otherIntegrity) }
    }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(signedNpmIntegrity(name, "2.1.300", testRegistryKeys, AbortSignal.timeout(5000))).resolves.toBe(otherIntegrity);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(`https://registry.npmjs.org/${name}/2.1.300`);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ redirect: "error" });

    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      name, version: "2.1.300", dist: { integrity: published.integrity, signatures: registrySignatures(name, "2.1.300", otherIntegrity) }
    })));
    await expect(signedNpmIntegrity(name, "2.1.300", testRegistryKeys, AbortSignal.timeout(5000)))
      .rejects.toThrow("no valid npm registry signature");
  });
});
