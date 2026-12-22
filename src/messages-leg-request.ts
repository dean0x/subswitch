import { systemReminder } from "./anthropic-parse.js";
import type { AnthropicMessage, AnthropicRequest } from "./anthropic-wire-types.js";
import { selectEffortId, type Effort } from "./effort.js";
import { isPlainObject } from "./plain-object.js";
import { reasoningKey } from "./reasoning-key.js";
import { readToolSearch, toolReferenceName, toolReferenceText } from "./tool-search.js";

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

/** Give the model a text for each tool reference in a tool result. */
const mapResult = (block: Block, listed: ReadonlySet<string>): Block => {
  const parts = block["content"];
  if (block["type"] !== "tool_result" || !Array.isArray(parts)) return block;
  return { ...block, content: parts.map((part: unknown) => {
    const name = toolReferenceName(part);
    return name === undefined ? part : { type: "text", text: toolReferenceText(name, listed) };
  }) };
};

/** Discard client thinking and prepend cached thinking. Omit an empty turn. */
const mapMessage = (message: AnthropicMessage, listed: ReadonlySet<string>,
  replay: (toolId: string) => readonly MessagesThinkingBlock[] | undefined): AnthropicMessage | undefined => {
  if (typeof message.content === "string") return message;
  const kept = message.content.filter((block) => !isThinking(block)).map((block) => mapResult(block, listed));
  const toolId = message.role === "assistant" ? firstToolUseId(kept) : undefined;
  const cached = toolId === undefined ? undefined : replay(toolId);
  const content = cached === undefined ? kept : [...cached, ...kept];
  return content.length === 0 ? undefined : { ...message, content };
};

/**
 * Add a system message as text at the end of the user turn before it. A separate user turn would give two user
 * turns in a row, and a provider can refuse them.
 */
const addSystemText = (messages: AnthropicMessage[], { content }: AnthropicMessage): void => {
  const text = systemReminder(content);
  if (text === undefined) return;
  const cacheControl = typeof content === "string" ? undefined : content.findLast((block) => Object.hasOwn(block, "cache_control"))?.["cache_control"];
  const reminder = { type: "text", text, ...(cacheControl === undefined ? {} : { cache_control: cacheControl }) };
  const last = messages.at(-1);
  if (last?.role !== "user") {
    messages.push({ role: "user", content: [reminder] });
    return;
  }
  const before = typeof last.content === "string" ? [{ type: "text", text: last.content }] : last.content;
  messages[messages.length - 1] = { ...last, content: [...before, reminder] };
};

/** `display` tells Claude how to show its thinking. This leg never shows the thinking of the provider. */
const mapThinking = (thinking: unknown): unknown => {
  if (!isPlainObject(thinking)) return thinking;
  const { display: _display, ...fields } = thinking;
  return fields;
};

/** Build the upstream body from a parsed request without a change to the client request. */
export const buildMessagesRequest = (request: AnthropicRequest, options: MessagesRequestOptions) => {
  const { conversationKey, getThinking, effort: effortPolicy } = options;
  const replay = (toolId: string): readonly MessagesThinkingBlock[] | undefined =>
    conversationKey === undefined ? undefined : getThinking(reasoningKey(conversationKey, toolId));
  // Client metadata can name the client account, so it stays local.
  // Context management is a beta field. This leg does not send the client's beta header, so the field stays local too.
  const { metadata: _metadata, context_management: _contextManagement, output_config, tools: clientTools, tool_choice, thinking, ...fields } = request;
  let outputConfig = output_config;
  let droppedEffort: string | undefined;
  if (effortPolicy !== undefined && output_config !== undefined) {
    const { effort, ...outputFields } = output_config;
    const wire = selectEffortId(effortPolicy.ids, effortPolicy.default, effort);
    droppedEffort = wire.dropped;
    outputConfig = effort === undefined || droppedEffort !== undefined ? outputFields : { ...outputFields, effort: wire.id };
  }
  const { offered, listed } = readToolSearch(clientTools ?? [], request.messages);
  const tools = offered.map(({ defer_loading: _deferred, ...tool }) => tool);
  const messages: AnthropicMessage[] = [];
  for (const message of request.messages) {
    if (message.role === "system") addSystemText(messages, message);
    else {
      const mapped = mapMessage(message, listed, replay);
      if (mapped !== undefined) messages.push(mapped);
    }
  }
  // Both client modes use the same upstream stream. The runner folds it for a JSON reply.
  const body: MessagesRequestBody = {
    ...fields, ...(outputConfig === undefined ? {} : { output_config: outputConfig }),
    ...(thinking === undefined ? {} : { thinking: mapThinking(thinking) }),
    ...(tools.length === 0 ? {} : { tools, ...(tool_choice === undefined ? {} : { tool_choice }) }),
    model: options.model, messages, stream: true,
  };
  return { body, droppedEffort };
};
