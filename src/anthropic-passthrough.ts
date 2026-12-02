import type { IncomingMessage, ServerResponse } from "node:http";
import { toAnthropicErrorBody } from "./errors.js";
import { createRawHttpForwarder, type PassthroughOptions as RawOptions, type ForwardedBody, type LimitReplyHooks } from "./raw-http-passthrough.js";

export type { ForwardedBody, LimitReplyStatus, Takeover } from "./raw-http-passthrough.js";
export type PassthroughOptions = Omit<RawOptions, "errorBody" | "logPath" | "events" | "preserveOverrideHeaderLines">;
export type AnthropicForwardHooks = LimitReplyHooks;
export type AnthropicForwarder = ((req: IncomingMessage, res: ServerResponse, body?: ForwardedBody,
  hooks?: AnthropicForwardHooks, rawHeaders?: readonly string[]) => void) & { close?(): void };

/** Existing Claude-facing transport, with its original errors and connect-only timeout. */
export const createAnthropicForwarder = (options: PassthroughOptions): AnthropicForwarder => {
  const raw = createRawHttpForwarder({
    ...options,
    preserveOverrideHeaderLines: true,
    limitContext: options.limitContext ?? { provider: "claude", product: "anthropic-unknown", protocol: "messages" },
    errorBody: (message) => toAnthropicErrorBody("api_error", message),
    logPath: (req) => req.url ?? "/",
    events: { timeout: "anthropic_upstream_timeout", error: "anthropic_upstream_error" },
  });
  const forward: AnthropicForwarder = (req, res, body, hooks, rawHeaders) =>
    raw(req, res, body, undefined, rawHeaders, hooks && {
      onLimitReply: hooks.onLimitReply, limitReplyStatuses: hooks.limitReplyStatuses,
    });
  return Object.assign(forward, { close: raw.close });
};
