import type { ZaiProviderConfig } from "./config.js";
import type { Logger } from "./logger.js";
import { createMessagesLegHandler } from "./messages-leg.js";
import type { ProviderAuth } from "./provider-auth.js";
import { ZAI_EVENTS } from "./provider-events.js";
import type { ReasoningCache } from "./reasoning-cache.js";
import { SUBSWITCH_NAME, SUBSWITCH_VERSION } from "./version.js";
import { ZAI_DISPLAY_NAME } from "./zai-constants.js";
import { logZaiError, renderZaiJsonResponse, renderZaiUpstreamError, zaiErrorFrame, ZAI_REPLY_ERRORS } from "./zai-errors.js";

interface ZaiHandlerDeps {
  readonly provider: ZaiProviderConfig;
  readonly logger: Logger;
  readonly auth: ProviderAuth<"zai">;
  readonly cache: ReasoningCache;
  readonly fetchImpl: typeof fetch;
}

export const createZaiHandler = ({ provider, logger, auth, cache, fetchImpl }: ZaiHandlerDeps) => {
  const logReply = <T extends Parameters<typeof logZaiError>[1]>(reply: T): T => {
    logZaiError(logger, reply);
    return reply;
  };
  return createMessagesLegHandler({
    name: ZAI_DISPLAY_NAME, url: `${provider.baseUrl.replace(/\/+$/, "")}/v1/messages`,
    logger, auth, cache, fetchImpl, events: ZAI_EVENTS,
    bounds: {
      requestTimeoutMs: provider.requestTimeoutMs, streamIdleTimeoutMs: provider.streamIdleTimeoutMs,
      maxAggregateBytes: provider.maxAggregateBytes, maxSseEventBytes: provider.maxSseEventBytes,
      maxTurnBytes: provider.reasoningCache.maxTurnBytes,
    },
    buildHeaders: ({ authHeaders }) => ({
      authorization: authHeaders["authorization"] ?? "",
      "content-type": "application/json",
      accept: "text/event-stream",
      "anthropic-version": "2023-06-01",
      "user-agent": `${SUBSWITCH_NAME}/${SUBSWITCH_VERSION}`,
    }),
    upstreamErrorLog: "none",
    renderUpstreamError: (...args) => logReply(renderZaiUpstreamError(...args)),
    jsonReplyError: (...args) => logReply(renderZaiJsonResponse(...args)),
    errorFrame: (data) => logReply(zaiErrorFrame(data)),
    replyErrors: ZAI_REPLY_ERRORS, unknownStopReason: "error", countAggregateUtf8Bytes: true,
    aggregateId: "zai",
  });
};
