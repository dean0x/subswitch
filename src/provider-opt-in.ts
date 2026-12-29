import type { ServerResponse } from "node:http";
import type { PROVIDER_ADMISSION } from "./config.js";
import type { ProviderId } from "./models.js";
import { toAnthropicErrorBody } from "./errors.js";
import { OLLAMA_ERRORS } from "./ollama-errors.js";
import type { ProviderHandler } from "./provider-handler.js";
import { respondJson } from "./provider-transport.js";

export const GEMINI_ROUTE_REMOVED_TEXT = "The Gemini route was removed. Subswitch no longer sends the agy sign-in. Use an agy: model with the agy route.";

/** Send the same local 400 for both endpoints. Read no request data. */
export const localBadRequestHandler = (text: string,
  headers?: Readonly<Record<string, string>>): ProviderHandler & { readonly reply: (res: ServerResponse) => void } => {
  const body = toAnthropicErrorBody("invalid_request_error", text);
  const reply = (res: ServerResponse): void => respondJson(res, 400, body, headers);
  return {
    reply,
    handleMessages: async (_req, res) => { reply(res); return undefined; },
    handleCountTokens: (_req, res) => { reply(res); },
  };
};

/** Append a user hint only to the off reply. */
export const notOptedInHandler = (displayName: string, key: string, hint?: string) => {
  const detail = hint === undefined ? "" : ` ${hint.replaceAll("{id}", () => key)}`;
  return localBadRequestHandler(`${displayName} is not turned on.${detail}`);
};

export const replyOllamaRuleOff = (res: ServerResponse, source: string): void => {
  respondJson(res, 400, toAnthropicErrorBody("invalid_request_error", `${OLLAMA_ERRORS.off.text} Model redirect rule: ${source}.`));
};

type Admission = typeof PROVIDER_ADMISSION;
type RemovedProvider = { [K in keyof Admission]: Admission[K] extends "removed" ? K : never }[keyof Admission];

/** The one text of each removed provider. */
export const REMOVED_ROUTE_TEXTS: Readonly<Record<RemovedProvider, string>> = {
  gemini: GEMINI_ROUTE_REMOVED_TEXT,
  cursor: "This name belongs to a route that was removed. Subswitch has only Grok models here. Select `grok:grok`.",
};

export const isRemovedRoute = (id: ProviderId): id is RemovedProvider => Object.hasOwn(REMOVED_ROUTE_TEXTS, id);

export const removedRouteHandlers = {
  gemini: localBadRequestHandler(REMOVED_ROUTE_TEXTS.gemini),
  cursor: localBadRequestHandler(REMOVED_ROUTE_TEXTS.cursor),
} satisfies Record<RemovedProvider, ProviderHandler>;
