import type { AnthropicRequest } from "./anthropic-wire-types.js";
import { KIMI_DEFAULT_EFFORT, KIMI_EFFORT_IDS } from "./kimi-models.js";
import { buildMessagesRequest, type MessagesRequestOptions } from "./messages-leg-request.js";

export { isMessagesThinkingBlock as isKimiThinkingBlock } from "./messages-leg-request.js";
export type { MessagesRequestBody as KimiRequestBody, MessagesThinkingBlock as KimiThinkingBlock } from "./messages-leg-request.js";

export type KimiRequestOptions = Omit<MessagesRequestOptions, "effort">;

export const buildKimiRequest = (request: AnthropicRequest, options: KimiRequestOptions) =>
  buildMessagesRequest(request, { ...options, effort: { ids: KIMI_EFFORT_IDS, default: KIMI_DEFAULT_EFFORT } });
