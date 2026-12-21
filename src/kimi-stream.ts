import type { AnthropicErrorType } from "./errors.js";
import { createMessagesSseTranslator, type MessagesStreamOptions } from "./messages-leg-stream.js";

/** The client text for each error type of a Kimi reply, for a status and for an error frame. */
export const KIMI_REPLY_ERRORS: { readonly [T in AnthropicErrorType]: string } = {
  invalid_request_error: "Kimi refused the request as not valid.",
  authentication_error: "Kimi refused the sign-in. Run `kimi login` in your own Terminal.",
  permission_error: "Kimi refused access for this sign-in.",
  not_found_error: "Kimi did not find the model or the endpoint.",
  request_too_large: "The request is too large for Kimi.",
  rate_limit_error: "Kimi refused the request because of a rate limit. Retry later.",
  api_error: "Kimi returned an error. Retry the request.",
};

export type KimiStreamOptions = Omit<MessagesStreamOptions, "name" | "replyErrors" | "unknownStopReason" | "errorFrame" | "onErrorDecision">;

export const createKimiSseTranslator = (options: KimiStreamOptions) =>
  createMessagesSseTranslator({ ...options, name: "Kimi", replyErrors: KIMI_REPLY_ERRORS, unknownStopReason: "end_turn" });
