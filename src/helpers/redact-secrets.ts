const assignmentNameAtIdentifierBoundary = /(?<![a-z0-9_-])(["'`]?(?:[a-z0-9]+[_-])*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|token|password|passwd|secret|authorization|cookie)["'`]?[ \t]*[:=][ \t]*)/;
const assignmentValue = /(?:(?:Bearer|Basic)\s+)?(?:(?<quote>["'`])(?:\\[\s\S]|(?!\k<quote>)[^\\])*(?:\k<quote>|\\?(?![\s\S]))|(?:(?!&[a-z0-9_.%~-]+=)[^\s,;}`])+)/;
const assignment = new RegExp(assignmentNameAtIdentifierBoundary.source + assignmentValue.source, "gi");

export function redactSecrets(text: string, markers = { secret: "[redacted]", privateKey: "[redacted]" }): string {
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, markers.privateKey)
    // Credentials in any URL: https://user:pass@, postgres://user:pass@, redis://:pass@
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]*:[^\s/@]+@/gi, "$1" + markers.secret + "@")
    .replace(/\b((?:Bearer|Basic)\s+["'`]?)[A-Za-z0-9+/_=.~:-]*[A-Za-z0-9+/_=~:-]/gi, "$1" + markers.secret)
    .replace(assignment, "$1" + markers.secret)
    .replace(/\b(?:tzu_live_[A-Za-z0-9_-]+|tzu_(?:ancestor|banner)_[A-Za-z0-9._~-]+|sk-[A-Za-z0-9_-]{16,})/g, markers.secret)
    .replace(/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{16,}/g, markers.secret)
    // Notion, Figma, npm, GitLab, Hugging Face and Stripe tokens.
    .replace(/\b(?:ntn_[A-Za-z0-9]{40,}|secret_[A-Za-z0-9]{43}\b|figd_[A-Za-z0-9_-]{30,}|npm_[A-Za-z0-9]{36}\b|glpat-[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{30,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{20,})/g, markers.secret)
    .replace(/\b(?:xoxe\.)?xox[a-z]+-[A-Za-z0-9-]{16,}/g, markers.secret)
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bAIza[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g, markers.secret)
    .replace(/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*/g, markers.secret);
}

/** TMatrix's own signed conversation marker; it carries no secret and must reach the server intact. */
const CONVERSATION_MARKER = /<!-- tmatrix-conversation:v1:[A-Za-z0-9_-]+\.[a-f0-9]{64} -->/g;

/**
 * Redacts every string in an outbound payload (replies, handoffs, errors, task
 * edits, permission requests) before it leaves the machine.
 */
export function redactPayload<T>(value: T): T {
  if (typeof value === "string") {
    const markers = value.match(CONVERSATION_MARKER) ?? [];
    return value.split(CONVERSATION_MARKER).map(part => redactSecrets(part))
      .reduce((text, part, index) => text + (index ? markers[index - 1] : "") + part, "") as T;
  }
  if (Array.isArray(value)) return value.map(entry => redactPayload(entry)) as T;
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactPayload(entry)])) as T;
  }
  return value;
}
