import { generateKeyPairSync, sign } from "node:crypto";
import type { NpmRegistryKey } from "../../src/adapters/npm-registry-signature.js";

// A throwaway registry key standing in for npm's pinned signing key.
const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });

export const testRegistryKeys: NpmRegistryKey[] = [{
  keyid: "SHA256:fixture-registry-key",
  key: publicKey.export({ type: "spki", format: "der" }).toString("base64")
}];

/** dist.signatures as the registry would publish them for this package. */
export function registrySignatures(name: string, version: string, integrity: string) {
  return [{
    keyid: testRegistryKeys[0]!.keyid,
    sig: sign("sha256", Buffer.from(`${name}@${version}:${integrity}`), privateKey).toString("base64")
  }];
}
