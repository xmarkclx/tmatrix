const assignmentNameAtIdentifierBoundary = /(?<![a-z0-9_-])(["'`]?(?:[a-z0-9]+[_-])*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|token|password|passwd|secret|authorization|cookie)["'`]?[ \t]*[:=][ \t]*)/;
const assignmentValue = /(?:(?:Bearer|Basic)\s+)?(?:(?<quote>["'`])(?:\\[\s\S]|(?!\k<quote>)[^\\])*(?:\k<quote>|\\?(?![\s\S]))|(?:(?!&[a-z0-9_.%~-]+=)[^\s,;}`])+)/;
const assignment = new RegExp(assignmentNameAtIdentifierBoundary.source + assignmentValue.source, "gi");

export function redactSecrets(text: string, markers = { secret: "[redacted]", privateKey: "[redacted]" }): string {
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, markers.privateKey)
    .replace(/((?:https?|ssh):\/\/)[^\s/@]+:[^\s/@]+@/gi, "$1" + markers.secret + "@")
    .replace(/\b((?:Bearer|Basic)\s+["'`]?)[A-Za-z0-9+/_=.~:-]*[A-Za-z0-9+/_=~:-]/gi, "$1" + markers.secret)
    .replace(assignment, "$1" + markers.secret)
    .replace(/\b(?:tzu_live_[A-Za-z0-9_-]+|tzu_(?:ancestor|banner)_[A-Za-z0-9._~-]+|sk-[A-Za-z0-9_-]{16,})/g, markers.secret)
    .replace(/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{16,}/g, markers.secret)
    .replace(/\b(?:xoxe\.)?xox[a-z]+-[A-Za-z0-9-]{16,}/g, markers.secret)
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bAIza[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g, markers.secret)
    .replace(/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*/g, markers.secret);
}
