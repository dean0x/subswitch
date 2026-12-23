import { ServerResponse, type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { openaiErrorBody, SYNTHESIZED_HEADER, SYNTHESIZED_MARKER } from "./errors.js";

export function isRemovedCodexPath(path: string): boolean {
  const pathname = path.split("?", 1)[0];
  return pathname === "/codex" || (pathname?.startsWith("/codex/") ?? false);
}

export function codexRemovalBody(): string {
  return openaiErrorBody(
    "Subswitch no longer gives Claude models to the Codex CLI. Restart Codex. If this message comes again, run: subswitch doctor.",
    "subswitch_codex_client_removed",
  );
}

export function rejectCodexUpgrade(req: IncomingMessage, socket: Duplex, status: number, body: string): void {
  if (socket.destroyed) return;
  const response = new ServerResponse(req);
  response.assignSocket(req.socket);
  response.once("finish", () => socket.end());
  socket.resume();
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
    connection: "close",
    [SYNTHESIZED_HEADER]: SYNTHESIZED_MARKER,
  });
  response.end(body);
}

export function clientArgumentError(client: string | undefined): string | undefined {
  if (client === "codex" || client === "all" || client === "both") {
    return "Subswitch no longer gives Claude models to the Codex CLI. Use --client claude-code, or omit --client.";
  }
  if (client !== undefined && client !== "claude-code") return "client must be claude-code";
}
