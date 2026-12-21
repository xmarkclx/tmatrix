import { verify } from "node:crypto";

/**
 * npm registry ECDSA P-256 signing keys (https://registry.npmjs.org/-/npm/v1/keys),
 * pinned so a mirror, proxy or intercepted connection cannot substitute
 * package metadata. If npm rotates keys, runtime updates fail closed until
 * this list is refreshed; the current runtime stays selected. Callers pass
 * these keys explicitly so tests can substitute their own.
 */
export const NPM_REGISTRY_KEYS: readonly NpmRegistryKey[] = [{
  keyid: "SHA256:DhQ8wR5APBvFHLF/+Tc+AYvPOdTpcIDqOhxsBHRwC7U",
  key: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEY6Ya7W++7aUPzvMTrezH6Ycx3c+HOKYCcNGybJZSCJq/fd7Qa8uuAKtdIkUQtQiEKERhAmE5lMMJhP8OkDOa2g=="
}];

export interface NpmRegistryKey {
  keyid: string;
  /** Base64 DER SubjectPublicKeyInfo. */
  key: string;
}

const REGISTRY = "https://registry.npmjs.org";
const METADATA_LIMIT = 1024 * 1024;

/** Require a registry signature over `${name}@${version}:${integrity}` from a pinned key. */
export function verifyNpmRegistrySignature(
  name: string, version: string, integrity: string, signatures: unknown, keys: readonly NpmRegistryKey[]
): void {
  const message = Buffer.from(`${name}@${version}:${integrity}`);
  const signed = Array.isArray(signatures) && signatures.some((entry: unknown) => {
    if (!entry || typeof entry !== "object") return false;
    const { keyid, sig } = entry as Record<string, unknown>;
    const key = keys.find(candidate => candidate.keyid === keyid);
    if (!key || typeof sig !== "string") return false;
    try {
      return verify("sha256", message, { key: Buffer.from(key.key, "base64"), format: "der", type: "spki" }, Buffer.from(sig, "base64"));
    } catch {
      return false;
    }
  });
  if (!signed) throw new Error(`${name}@${version} has no valid npm registry signature`);
}

/** Fetch one exact version's metadata and return its registry-signed SHA-512 integrity. */
export async function signedNpmIntegrity(
  name: string, version: string, keys: readonly NpmRegistryKey[], signal: AbortSignal
): Promise<string> {
  const response = await fetch(`${REGISTRY}/${name}/${version}`, { signal, redirect: "error" });
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (!response.ok || declared > METADATA_LIMIT) {
    await response.body?.cancel();
    throw new Error(`npm registry request for ${name}@${version} failed`);
  }
  const text = await response.text();
  if (text.length > METADATA_LIMIT) throw new Error(`npm registry metadata for ${name}@${version} is too large`);
  const metadata: unknown = JSON.parse(text);
  const record = metadata && typeof metadata === "object" ? metadata as Record<string, unknown> : {};
  const dist = record.dist && typeof record.dist === "object" ? record.dist as Record<string, unknown> : {};
  if (record.name !== name || record.version !== version || typeof dist.integrity !== "string" || !dist.integrity.startsWith("sha512-")) {
    throw new Error(`Invalid npm registry metadata for ${name}@${version}`);
  }
  verifyNpmRegistrySignature(name, version, dist.integrity, dist.signatures, keys);
  return dist.integrity;
}
