import type { IncomingMessage, ServerResponse } from "node:http";
import type { ProxyError } from "./errors.js";
import type { AuthFallbackLogTarget } from "./logger.js";
import type { ClassifiedFailure } from "./routing/routing-types.js";

/** Observe the failure without access to the response or the upstream body. */
export type UpstreamFailureObserver = (failure: ClassifiedFailure) => void;

export type LegOutcome = {
  readonly kind: "sign_in_failed";
  readonly reason: "credential_missing" | "credential_expired" | "upstream_auth";
  readonly error: ProxyError;
};

export type HandOff = { readonly mode: "take" } | { readonly mode: "report"; readonly note: string };

export interface ProviderMessageOptions {
  readonly observe?: UpstreamFailureObserver;
  readonly replyMode?: "fallback";
  readonly logLabel?: AuthFallbackLogTarget;
  readonly handOff?: HandOff;
}

/**
 * Contract every provider handler must satisfy.
 * Never forward client headers or client `thinking` or `redacted_thinking` blocks.
 * Check this contract with a `PROVIDER-ISOLATION` test in each provider leg test file.
 *
 * `handleMessages` receives the already-JSON-parsed body (`parsed: unknown`) so each
 * provider can apply its own schema without paying for a second JSON.parse call.
 *
 * Performance budget: JSON.parse on a 32 MiB body costs ~40 ms — 70–340× the
 * streaming translation overhead of a 5,000-frame response. Parsing at most once
 * per request is load-bearing, not cosmetic. (P4 contract)
 *
 * `rawBody` is kept alongside `parsed` for providers that forward the body untouched
 * (Content-Length preservation) and for `estimateTokens` (rawBody.length).
 */
export interface ProviderHandler {
  handleMessages(
    req: IncomingMessage,
    res: ServerResponse,
    rawBody: Buffer,
    parsed: unknown,
    canonicalModel: string,
    options?: ProviderMessageOptions,
  ): Promise<LegOutcome | undefined>;
  handleCountTokens(req: IncomingMessage, res: ServerResponse, rawBody: Buffer): void;
  close?(): Promise<void>;
}
