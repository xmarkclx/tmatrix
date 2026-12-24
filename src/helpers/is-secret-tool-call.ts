/*
 * Tzu Do's `send_secret` takes the secret itself as an argument, so the console must not
 * print its input. Runtimes name MCP tools differently (`mcp__server__send_secret`,
 * `server/send_secret`) or wrap them in a generic call that names the tool in a field.
 */
const SECRET_TOOL = /(?:^|__|\/|:|\.|_)send_secret$/;

export function isSecretToolCall(name: string, input: Record<string, unknown> = {}): boolean {
  return SECRET_TOOL.test(name) || Object.entries(input).some(([key, value]) =>
    /tool/i.test(key) && typeof value === "string" && SECRET_TOOL.test(value));
}
