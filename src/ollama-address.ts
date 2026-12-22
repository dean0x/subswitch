import { isIPv4 } from "node:net";
import { err, ok } from "./result.js";
import type { Result } from "./result.js";

export type OllamaAddress =
  | { readonly host: string; readonly port: number; readonly family: 4 }
  | { readonly host: "::1"; readonly port: number; readonly family: 6 };

export function formatOllamaAddress({ host, port, family }: OllamaAddress): string {
  return family === 6 ? `[${host}]:${port}` : `${host}:${port}`;
}

// Require a literal before a URL or socket API can change its form.
const ADDRESS = /^(127\.[0-9.]+|\[::1\]):([1-9][0-9]{0,4})$/;
const MAX_ADDRESS_LENGTH = "127.255.255.255:65535".length;

export function parseOllamaAddress(input: unknown): Result<OllamaAddress, "invalid_address"> {
  if (typeof input !== "string" || input.length > MAX_ADDRESS_LENGTH) return err("invalid_address");
  const [, host, portText] = ADDRESS.exec(input) ?? [];
  if (host === undefined || portText === undefined) return err("invalid_address");
  const port = Number(portText);
  if (port < 1 || port > 65_535) return err("invalid_address");
  if (host === "[::1]") return ok({ host: "::1", port, family: 6 });
  // Node checks the full dotted quad and each octet.
  if (!isIPv4(host)) return err("invalid_address");
  return ok({ host, port, family: 4 });
}
