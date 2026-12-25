/**
 * Which assistant turns get their stored reasoning on the next request.
 * "tool-turns" replays a turn with tool calls. "every-turn" also replays a text-only
 * turn, but only when its text is an exact match of the stored answer.
 */
export type TogetherReasoningReplay = "off" | "tool-turns" | "every-turn";
/** The Chat Completions assistant message field that carries replayed reasoning. */
export type TogetherReasoningField = "reasoning_content" | "reasoning";

export interface TogetherCapabilities {
  readonly contextWindow: number | undefined;
  readonly maxOutputTokens: number | undefined;
  readonly images: boolean;
  readonly reasoningReplay: TogetherReasoningReplay;
  readonly reasoningField: TogetherReasoningField;
}

/** Which catalog facts a live check has confirmed. A false field is UNCONFIRMED. */
export interface TogetherConfirmation {
  readonly price: boolean;
  readonly images: boolean;
}

export interface TogetherModel extends TogetherCapabilities {
  /** Display name for reports and docs. Routing never reads it. */
  readonly name: string;
  readonly id: string;
  readonly family?: string;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  /** List price in USD per 1,000,000 input tokens. */
  readonly priceInPerMTokens: number;
  /** List price in USD per 1,000,000 output tokens. */
  readonly priceOutPerMTokens: number;
  readonly confirmed: TogetherConfirmation;
  /** Day in UTC on which Together stops the model on its serverless service. Subswitch does not offer a model with this date. */
  readonly removedOn?: string;
}

/** Output token cap for a Together request when the user config sets none. */
export const TOGETHER_DEFAULT_OUTPUT_CAP = 16_384;

// The ids, context windows and prices come from Together's public model pages.
// No live check has confirmed price or image support yet, so each row is UNCONFIRMED.
// Together states no max output value. Every row uses the Subswitch default output
// cap instead, and that value is UNCONFIRMED too.
// The removal dates come from https://docs.together.ai/docs/deprecations (checked 2026-12-25). That page names no
// replacement for the two models. Keep a removed row, so that its names still give a clear error.
const UNCONFIRMED: TogetherConfirmation = { price: false, images: false };

export const TOGETHER_MODELS: readonly TogetherModel[] = [
  {
    name: "Qwen3.8 Flash", id: "Qwen/Qwen3.8-Flash", family: "qwen3.8-flash",
    contextWindow: 1_000_000, maxOutputTokens: TOGETHER_DEFAULT_OUTPUT_CAP, images: true,
    reasoningReplay: "tool-turns", reasoningField: "reasoning_content",
    priceInPerMTokens: 0.15, priceOutPerMTokens: 0.47, confirmed: UNCONFIRMED,
    removedOn: "2027-01-04",
  },
  {
    // This model reads replayed reasoning from the "reasoning" field.
    name: "DeepSeek V4 Pro", id: "deepseek-ai/DeepSeek-V4-Pro-0813", family: "deepseek-v4-pro",
    contextWindow: 1_048_576, maxOutputTokens: TOGETHER_DEFAULT_OUTPUT_CAP, images: false,
    reasoningReplay: "tool-turns", reasoningField: "reasoning",
    priceInPerMTokens: 1.32, priceOutPerMTokens: 3.96, confirmed: UNCONFIRMED,
    removedOn: "2026-12-09",
  },
  {
    name: "DeepSeek V4.1 Flash", id: "deepseek-ai/DeepSeek-V4.1-Flash-1017", family: "deepseek-v4.1-flash",
    contextWindow: 1_000_000, maxOutputTokens: TOGETHER_DEFAULT_OUTPUT_CAP, images: true,
    reasoningReplay: "tool-turns", reasoningField: "reasoning_content",
    priceInPerMTokens: 0.30, priceOutPerMTokens: 1.20, confirmed: UNCONFIRMED,
  },
  {
    name: "GLM-5.3", id: "zai-org/GLM-5.3", family: "glm-5.3",
    contextWindow: 1_048_575, maxOutputTokens: TOGETHER_DEFAULT_OUTPUT_CAP, images: false,
    reasoningReplay: "tool-turns", reasoningField: "reasoning_content",
    priceInPerMTokens: 1.26, priceOutPerMTokens: 3.96, confirmed: UNCONFIRMED,
  },
  {
    name: "GLM-5.3 Flash", id: "zai-org/GLM-5.3-Flash", family: "glm-5.3-flash",
    contextWindow: 1_048_575, maxOutputTokens: TOGETHER_DEFAULT_OUTPUT_CAP, images: true,
    reasoningReplay: "tool-turns", reasoningField: "reasoning_content",
    priceInPerMTokens: 0.15, priceOutPerMTokens: 0.50, confirmed: UNCONFIRMED,
  },
  {
    // This model expects its reasoning back on every assistant turn, text-only turns too.
    name: "Kimi K3.1 Pro", id: "moonshotai/Kimi-K3.1-Pro",
    contextWindow: 1_048_576, maxOutputTokens: TOGETHER_DEFAULT_OUTPUT_CAP, images: true,
    reasoningReplay: "every-turn", reasoningField: "reasoning_content",
    priceInPerMTokens: 2.00, priceOutPerMTokens: 10.00, confirmed: UNCONFIRMED,
  },
];

/** The models that Subswitch offers. */
export const OFFERED_TOGETHER_MODELS: readonly TogetherModel[] = TOGETHER_MODELS.filter(({ removedOn }) => removedOn === undefined);

/** The names that work, for the error text and the doctor line. */
const OFFERED_TOGETHER_NAMES = OFFERED_TOGETHER_MODELS.map(({ family, id }) => `together:${family ?? id}`).join(", ");

/** The error text for a model after its removal day. Before that day, Together still serves the model. */
export const togetherRemovalText = (model: TogetherModel | undefined, now: number): string | undefined => {
  if (model?.removedOn === undefined || now < Date.parse(model.removedOn)) return undefined;
  return `Together removed ${model.name} on ${model.removedOn}. Use one of these model names: ${OFFERED_TOGETHER_NAMES}.`;
};

/** The advice in the doctor line for a retired pin. Only a Together model has a list of names. */
export const retiredPinAdvice = (id: string): string =>
  TOGETHER_MODELS.some((model) => model.id === id && model.removedOn !== undefined)
    ? `use one of these model names: ${OFFERED_TOGETHER_NAMES}`
    : "switch to an active model";

export const TOGETHER_DEFAULT_CAPABILITIES: TogetherCapabilities = {
  contextWindow: undefined,
  maxOutputTokens: undefined,
  // An unlisted model gets inline images. The upstream decides whether it supports them.
  images: true,
  reasoningReplay: "tool-turns",
  reasoningField: "reasoning_content",
};

const TOGETHER_MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/:-]*$/;
const MAX_TOGETHER_MODEL_ID_LENGTH = 200;

export const isTogetherModelId = (id: string): boolean =>
  id.length <= MAX_TOGETHER_MODEL_ID_LENGTH && TOGETHER_MODEL_ID_PATTERN.test(id);
