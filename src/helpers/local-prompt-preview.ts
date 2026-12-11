import { redactSecrets } from "./redact-secrets.js";

/** A bounded, sanitized copy of prepared input for the authenticated local UI. */
export function localPromptPreview(value: string): { text: string; truncated: boolean; redacted: boolean } {
  const clean = value.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
  const sanitized = redactSecrets(clean, { secret: "[REDACTED]", privateKey: "[REDACTED PRIVATE KEY]" });
  const maxBytes = 16 * 1024;
  let end = sanitized.split("\n").slice(0, 200).join("\n").length;
  if (Buffer.byteLength(JSON.stringify(sanitized)) > maxBytes) {
    let low = 0;
    let high = end;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (Buffer.byteLength(JSON.stringify(sanitized.slice(0, mid))) <= maxBytes) low = mid;
      else high = mid - 1;
    }
    end = low;
    // Do not leave half of a Unicode surrogate pair at the boundary.
    if (end > 0 && /[\uD800-\uDBFF]/.test(sanitized[end - 1]!)) end--;
  }
  return { text: sanitized.slice(0, end), truncated: end < sanitized.length, redacted: sanitized !== clean };
}
