/*
 * Tzu Do's `send_secret` takes the secret itself as an argument, so the console must not
 * print its input. Runtimes name MCP tools differently (`mcp__server__send_secret`,
 * `server/send_secret`) or wrap them in a generic call that names the tool in a field.
 */
const SECRET_TOOL = /(?:^|__|\/|:|\.|_)send_secret$/;

export const TOOL_PAYLOAD_REDACTED = "[redacted]";

export function secretToolName(name: string | undefined, input: Record<string, unknown> = {}): string | undefined {
  if (name !== undefined && SECRET_TOOL.test(name)) return name;
  for (const [key, value] of Object.entries(input)) {
    if (/tool/i.test(key) && typeof value === "string" && SECRET_TOOL.test(value)) return "send_secret";
  }
}
