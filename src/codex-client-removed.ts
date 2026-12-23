export function clientArgumentError(client: string | undefined): string | undefined {
  if (client === "codex" || client === "all" || client === "both") {
    return "Subswitch no longer gives Claude models to the Codex CLI. Use --client claude-code, or omit --client.";
  }
  if (client !== undefined && client !== "claude-code") return "client must be claude-code";
}
