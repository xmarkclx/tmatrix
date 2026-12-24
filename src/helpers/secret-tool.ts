export const TOOL_PAYLOAD_REDACTED = "[redacted]";

export function isSecretTool(name: string | undefined): boolean {
  return name !== undefined && /(?:^|__|[.:/]|^mcp_.*_)send_secret$/.test(name);
}
