import type { KimiProviderConfig } from "./config.js";
import { upstreamStatusToAnthropicError } from "./errors.js";
import { kimiIdentityHeaders } from "./kimi-constants.js";
import { KIMI_FORCED_TOOL_CHOICE } from "./kimi-errors.js";
import { KIMI_DEFAULT_EFFORT, KIMI_EFFORT_IDS } from "./kimi-models.js";
import type { KimiAuth } from "./kimi-native-auth.js";
import { KIMI_REPLY_ERRORS } from "./kimi-stream.js";
import type { Logger } from "./logger.js";
import { createMessagesLegHandler } from "./messages-leg.js";
import type { ProviderCredential } from "./provider-auth.js";
import { KIMI_EVENTS } from "./provider-events.js";
import type { ProviderHandler } from "./provider-handler.js";
import type { ReasoningCache } from "./reasoning-cache.js";

export interface KimiHandlerDeps {
  readonly provider: KimiProviderConfig;
  readonly logger: Logger;
  readonly auth: KimiAuth;
  /** The Kimi thinking of each tool turn, for the replay to Kimi only. */
  readonly cache: ReasoningCache;
  readonly fetchImpl: typeof fetch;
}

const ANTHROPIC_VERSION = "2023-06-01";
/**
 * The anthropic-beta values that Kimi gets. The list starts empty. A value joins it only
 * after a live check shows that Kimi accepts it. A client beta value never reaches Kimi.
 */
const KIMI_ANTHROPIC_BETA: readonly string[] = [];
const RETRY_AFTER = /^\d{1,6}$/;

const kimiHeaders = (deviceId: string, credential: ProviderCredential<"kimi">): Record<string, string> => ({
  ...kimiIdentityHeaders(deviceId),
  authorization: credential.authHeaders["authorization"] ?? "",
  "content-type": "application/json",
  accept: "text/event-stream",
  "anthropic-version": ANTHROPIC_VERSION,
  ...(KIMI_ANTHROPIC_BETA.length > 0 ? { "anthropic-beta": KIMI_ANTHROPIC_BETA.join(",") } : {}),
});

/** A fixed reply for each status. The Kimi body is not read into the reply. Only a retry-after of digits passes. */
const renderUpstreamError = (status: number, _detail: string, headers: Headers) => {
  const mapped = upstreamStatusToAnthropicError(status);
  const retryAfter = headers.get("retry-after");
  return {
    ...mapped, message: KIMI_REPLY_ERRORS[mapped.type],
    headers: retryAfter !== null && RETRY_AFTER.test(retryAfter) ? { "retry-after": retryAfter } : {},
  };
};

export const createKimiHandler = (deps: KimiHandlerDeps): ProviderHandler => {
  const { provider, logger, auth, cache, fetchImpl } = deps;
  // The base URL of the Kimi CLI ends in /coding/v1, so the Messages path adds no /v1.
  const url = `${provider.baseUrl.replace(/\/+$/, "")}/messages?beta=true`;
  return createMessagesLegHandler({
    name: "Kimi", url, logger, auth, cache, fetchImpl, events: KIMI_EVENTS,
    bounds: {
      requestTimeoutMs: provider.requestTimeoutMs, streamIdleTimeoutMs: provider.streamIdleTimeoutMs,
      maxAggregateBytes: provider.maxAggregateBytes, maxSseEventBytes: provider.maxSseEventBytes,
      maxTurnBytes: provider.reasoningCache.maxTurnBytes,
    },
    buildHeaders: (credential) => kimiHeaders(auth.deviceId, credential),
    renderUpstreamError,
    jsonReplyError: () => ({ status: 502, type: "api_error", message: "Kimi returned a JSON reply to a stream request." }),
    replyErrors: KIMI_REPLY_ERRORS, unknownStopReason: "end_turn", countAggregateUtf8Bytes: true,
    aggregateId: "kimi", rejectToolChoice: KIMI_FORCED_TOOL_CHOICE,
    effort: { ids: KIMI_EFFORT_IDS, default: KIMI_DEFAULT_EFFORT },
  });
};
