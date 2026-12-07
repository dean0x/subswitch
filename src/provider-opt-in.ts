import type { ServerResponse } from "node:http";
import { toAnthropicErrorBody } from "./errors.js";
import type { ProviderHandler } from "./provider-handler.js";
import { respondJson } from "./provider-transport.js";

/**
 * The local reply for a provider whose `providers.<key>` block is not in the user
 * configuration or in a file selected with SUBSWITCH_CONFIG.
 *
 * Every request, count_tokens included, gets the same local 400. The reply uses
 * a user hint or names the block to add. The handler reads no credential, file,
 * network, request or request body.
 */
export const notOptedInBody = (displayName: string, key: string, hint?: string): string => {
  const detail = hint === undefined
    ? `Add a "providers.${key}" block to the user configuration, ` +
      "or to a file selected with SUBSWITCH_CONFIG, then restart subswitch."
    : hint.replaceAll("{id}", () => key);
  return toAnthropicErrorBody("invalid_request_error", `${displayName} is not turned on. ${detail}`);
};

export const notOptedInHandler = (
  displayName: string, key: string, hint?: string,
): ProviderHandler & { readonly reply: (res: ServerResponse) => void } => {
  const body = notOptedInBody(displayName, key, hint);
  const reply = (res: ServerResponse): void => respondJson(res, 400, body);
  return {
    reply,
    handleMessages: async (_req, res) => { reply(res); },
    handleCountTokens: (_req, res) => { reply(res); },
  };
};
