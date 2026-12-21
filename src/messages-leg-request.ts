import type { AnthropicMessage, AnthropicRequest } from "./anthropic-wire-types.js";
import { selectEffortId, type Effort } from "./effort.js";
import { isPlainObject } from "./plain-object.js";
import { reasoningKey } from "./reasoning-key.js";

/** Upstream thinking stays on the server and returns only to the same leg. */
export type MessagesThinkingBlock =
  | { readonly type: "thinking"; readonly thinking: string; readonly signature?: string }
  | { readonly type: "redacted_thinking"; readonly data: string };

export interface MessagesRequestOptions {
  /** The canonical model id. */
  readonly model: string;
  readonly conversationKey?: string;
  readonly getThinking: (key: string) => readonly MessagesThinkingBlock[] | undefined;
  readonly effort?: { readonly ids: Readonly<Partial<Record<Effort, string>>>; readonly default: string };
}

export type MessagesRequestBody = Readonly<Record<string, unknown>> & {
  readonly model: string;
  readonly stream: true;
  readonly messages: readonly AnthropicMessage[];
};

type Block = Readonly<Record<string, unknown>>;

const isThinking = (block: Block): boolean => block["type"] === "thinking" || block["type"] === "redacted_thinking";

/** Check the shape of a cached block before replay. */
export const isMessagesThinkingBlock = (value: unknown): value is MessagesThinkingBlock => {
  if (!isPlainObject(value)) return false;
  if (value["type"] === "redacted_thinking") return typeof value["data"] === "string";
  return value["type"] === "thinking" && typeof value["thinking"] === "string" &&
    (value["signature"] === undefined || typeof value["signature"] === "string");
};

const firstToolUseId = (content: readonly Block[]): string | undefined => {
  const id = content.find((block) => block["type"] === "tool_use")?.["id"];
  return typeof id === "string" && id !== "" ? id : undefined;
};

/** Discard client thinking and prepend cached thinking. Omit an empty turn. */
const mapMessage = (message: AnthropicMessage, replay: (toolId: string) => readonly MessagesThinkingBlock[] | undefined):
  AnthropicMessage | undefined => {
  if (typeof message.content === "string") return message;
  const kept = message.content.filter((block) => !isThinking(block));
  const toolId = message.role === "assistant" ? firstToolUseId(kept) : undefined;
  const cached = toolId === undefined ? undefined : replay(toolId);
  const content = cached === undefined ? kept : [...cached, ...kept];
  return content.length === 0 ? undefined : { ...message, content };
};

/** Build the upstream body from a parsed request without a change to the client request. */
export const buildMessagesRequest = (request: AnthropicRequest, options: MessagesRequestOptions) => {
  const { conversationKey, getThinking, effort: effortPolicy } = options;
  const replay = (toolId: string): readonly MessagesThinkingBlock[] | undefined =>
    conversationKey === undefined ? undefined : getThinking(reasoningKey(conversationKey, toolId));
  // Client metadata can name the client account, so it stays local.
  const { metadata: _metadata, output_config, ...fields } = request;
  let outputConfig = output_config;
  let droppedEffort: string | undefined;
  if (effortPolicy !== undefined && output_config !== undefined) {
    const { effort, ...outputFields } = output_config;
    const wire = selectEffortId(effortPolicy.ids, effortPolicy.default, effort);
    droppedEffort = wire.dropped;
    outputConfig = effort === undefined || droppedEffort !== undefined ? outputFields : { ...outputFields, effort: wire.id };
  }
  const messages = request.messages.flatMap((message) => mapMessage(message, replay) ?? []);
  // Both client modes use the same upstream stream. The runner folds it for a JSON reply.
  const body: MessagesRequestBody = {
    ...fields, ...(outputConfig === undefined ? {} : { output_config: outputConfig }),
    model: options.model, messages, stream: true,
  };
  return { body, droppedEffort };
};
