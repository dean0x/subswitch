import { randomUUID } from "node:crypto";
import { AnthropicRequestSchema } from "./anthropic-wire-types.js";
import { estimateTokens } from "./codex-request.js";
import { aggregateFrames } from "./codex-response.js";
import { deriveConversationKey } from "./conversation-key.js";
import type { ProxyError } from "./errors.js";
import type { Logger } from "./logger.js";
import { buildMessagesRequest, isMessagesThinkingBlock, type MessagesRequestOptions } from "./messages-leg-request.js";
import { createMessagesSseTranslator, type MessagesErrorDecision, type MessagesStreamOptions } from "./messages-leg-stream.js";
import type { ProviderId } from "./models.js";
import type { ProviderCredential } from "./provider-auth.js";
import type { ProviderEvents } from "./provider-events.js";
import type { ProviderHandler } from "./provider-handler.js";
import { respondJson, respondProxyError } from "./provider-transport.js";
import type { ReasoningCache } from "./reasoning-cache.js";
import { runTranslatedLeg, type TranslatedLegOptions } from "./translated-leg.js";

type RunnerOptions<P extends ProviderId> = TranslatedLegOptions<ProviderCredential<P>>;
type RunnerBounds = Pick<TranslatedLegOptions<unknown>, "requestTimeoutMs" | "streamIdleTimeoutMs" | "maxAggregateBytes">;

export interface MessagesLegOptions<P extends ProviderId> extends Pick<MessagesStreamOptions, "unknownStopReason" | "errorFrame"> {
  readonly name: string;
  readonly url: string;
  readonly bounds: RunnerBounds & { readonly maxSseEventBytes: number; readonly maxTurnBytes: number };
  readonly countAggregateUtf8Bytes?: true;
  readonly logger: Logger;
  readonly auth: RunnerOptions<NoInfer<P>>["auth"];
  /** Each leg owns its cache. It stores only the thinking from that leg. */
  readonly cache: Pick<ReasoningCache, "get" | "put">;
  readonly fetchImpl: typeof fetch;
  readonly events: Pick<ProviderEvents<NoInfer<P>>, keyof RunnerOptions<P>["events"] | "translateWarning">;
  readonly buildHeaders: RunnerOptions<NoInfer<P>>["buildHeaders"];
  readonly renderUpstreamError: RunnerOptions<P>["renderUpstreamError"];
  readonly upstreamErrorLog?: NonNullable<RunnerOptions<P>["upstreamErrorLog"]>;
  readonly jsonReplyError: NonNullable<RunnerOptions<P>["renderJsonResponse"]>;
  readonly replyErrors: MessagesStreamOptions["replyErrors"];
  readonly aggregateId: P;
  readonly rejectToolChoice?: { readonly code: string; readonly event: `${NoInfer<P>}_${string}`; readonly error: ProxyError };
  readonly effort?: NonNullable<MessagesRequestOptions["effort"]>;
}

export const createMessagesLegHandler = <P extends ProviderId>(deps: MessagesLegOptions<P>): ProviderHandler => {
  const { name, url, bounds, logger, auth, cache, fetchImpl, events, buildHeaders, renderUpstreamError,
    jsonReplyError, replyErrors, aggregateId, rejectToolChoice, effort, unknownStopReason, errorFrame, countAggregateUtf8Bytes } = deps;
  const getThinking: MessagesRequestOptions["getThinking"] = (key) => {
    const blocks = cache.get(key);
    return blocks?.every(isMessagesThinkingBlock) === true ? blocks : undefined;
  };

  return {
    async handleMessages(_req, res, _rawBody, parsedBody, canonicalModel, options) {
      const parsed = AnthropicRequestSchema.safeParse(parsedBody);
      if (!parsed.success) {
        respondProxyError(res, { kind: "translate", message: "request body is not a valid messages request" });
        return;
      }
      const model = options?.logLabel ?? parsed.data.model;
      if (rejectToolChoice !== undefined && parsed.data.tool_choice?.["type"] === "tool") {
        const { code, event, error } = rejectToolChoice;
        logger.log("warn", event, { model, errorCode: code });
        respondProxyError(res, error);
        return;
      }
      const request = { ...parsed.data, model: canonicalModel };
      const conversationKey = deriveConversationKey(request);
      const { body, droppedEffort } = buildMessagesRequest(request, {
        model: canonicalModel, getThinking,
        ...(effort === undefined ? {} : { effort }), ...(conversationKey === undefined ? {} : { conversationKey }),
      });
      if (droppedEffort !== undefined) {
        logger.log("warn", "unsupported_effort_dropped", { provider: aggregateId, effort: droppedEffort });
      }

      let diagnostics: ReturnType<typeof createMessagesSseTranslator>["diagnostics"] | undefined;
      let decision: MessagesErrorDecision | undefined;
      const outcome = await runTranslatedLeg(res, {
        handOff: options?.handOff,
        url, name, model, body, wantStream: request.stream === true,
        requestTimeoutMs: bounds.requestTimeoutMs, streamIdleTimeoutMs: bounds.streamIdleTimeoutMs,
        maxAggregateBytes: bounds.maxAggregateBytes, logger, events, auth, fetchImpl,
        ...(countAggregateUtf8Bytes === undefined ? {} : { countAggregateUtf8Bytes }),
        ...(errorFrame === undefined ? {} : { aggregateErrorReply: () => decision ?? { status: 502 } }),
        redirect: "error", abortOnResponseTimeout: true, upstreamErrorLog: deps.upstreamErrorLog ?? "type",
        buildHeaders, renderUpstreamError, renderJsonResponse: jsonReplyError,
        createTranslator: () => {
          const stream = createMessagesSseTranslator({
            name, replyErrors, unknownStopReason,
            ...(errorFrame === undefined ? {} : {
              errorFrame, onErrorDecision: (reply: MessagesErrorDecision) => { decision ??= reply; },
            }),
            model: canonicalModel, seed: randomUUID(), maxEventBytes: bounds.maxSseEventBytes,
            maxTurnBytes: bounds.maxTurnBytes, conversationKey, putThinking: (key, blocks) => cache.put(key, blocks),
          });
          diagnostics = stream.diagnostics;
          return stream;
        },
        aggregateFrames: (frames) => aggregateFrames(frames, aggregateId),
      });
      for (const warning of diagnostics?.().warnings ?? []) logger.log("warn", events.translateWarning, { model, errorCode: warning });
      return outcome;
    },
    handleCountTokens(_req, res, rawBody) {
      respondJson(res, 200, JSON.stringify({ input_tokens: estimateTokens(rawBody) }));
    },
  };
};
