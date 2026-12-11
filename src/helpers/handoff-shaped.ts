/**
 * True for text that is, or tries to be, a structured handoff. Such text can
 * carry the private context_summary, so it is never posted as commentary even
 * when it fails handoff validation.
 */
export function handoffShaped(text: string): boolean {
  if (/"(?:context_summary|user_message|outcome)"\s*:/.test(text)) return true;
  const body = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "").trim();
  if (!body.startsWith("{")) return false;
  try { return typeof JSON.parse(body) === "object"; } catch { return false; }
}
