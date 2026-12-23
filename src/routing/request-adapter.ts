import { translateRequest } from "../codex-request.js";
import { AnthropicRequestSchema } from "../anthropic-wire-types.js";
import { STABLE_DISPLAYS, withoutBetaFields } from "../beta-fields.js";
import type { ClaudeCache } from "../claude-cache.js";
import { ReasoningCache } from "../reasoning-cache.js";
import { object } from "../plain-object.js";
import { readToolSearch, withReferenceText, type ToolResultContent } from "../tool-search.js";
import { validateTargetCapabilities } from "./target-capabilities.js";
import { validatesNativeThinking } from "./destination-catalog.js";
import { foreignThinking, recordedThinking, rememberThinking, sameThinking, thinkingSignature } from "./signed-thinking.js";
import { StagedCache } from "./replay-cache.js";
import {
  type PortableTranscript,
} from "./portable-history.js";
import {
  RoutingError,
  type AccessProfile,
  type Item,
  type RouteTarget,
  type WireProtocol,
} from "./routing-types.js";

interface RequestAdaptation {
  profile: AccessProfile;
  target: RouteTarget;
  body: Item;
  protocol: WireProtocol;
  transcript: PortableTranscript;
  stage: ClaudeCache;
  owner: string;
  conversation: string;
  sessionId: string;
  priorOwner?: string | undefined;
  /** Only the dispatcher may authorize native imports on a single-target route. */
  allowNativeThinkingReplay?: boolean | undefined;
}

/** Product parameters and ingress codecs; no auth, network, output, or route selection. */
export function adaptRequest(request: RequestAdaptation): {
  outbound: Item;
} {
  const {
    profile: p,
    target: t,
    protocol,
    transcript,
    stage,
    owner,
    conversation,
    sessionId,
    priorOwner,
  } = request;
  validateTargetCapabilities(
    p,
    t,
    request.body,
    transcript.tools.length > 0,
  );
  let body: Item = {
    ...request.body,
    model: t.model,
  };
  const switched = priorOwner !== undefined && priorOwner !== owner;
  const nativeImport = request.allowNativeThinkingReplay === true &&
    validatesNativeThinking(p) && protocol === "messages" && !switched;
  if (Array.isArray(body["messages"])) {
    for (const message of body["messages"]) {
      const m = object(message);
      if (!Array.isArray(m?.["content"])) continue;
      for (const block of m["content"]) {
        const b = object(block);
        if (b?.["type"] === "thinking" || b?.["type"] === "redacted_thinking") {
          const signature = thinkingSignature(b);
          const recorded =
            typeof signature === "string"
              ? recordedThinking(stage, signature, owner, conversation)
              : undefined;
          if (signature === undefined)
            throw new RoutingError("foreign_opaque_state", 409);
          if (recorded) {
            if (!sameThinking(b, recorded))
              throw new RoutingError("foreign_opaque_state", 409);
          } else {
            if (!nativeImport || foreignThinking(stage, signature, owner, conversation))
              throw new RoutingError("foreign_opaque_state", 409);
            // Anthropic validates cold history. Emitted provenance permits only its original
            // scope; failed/cancelled attempts never publish imported scoped blocks.
            if (!(stage instanceof StagedCache)) throw new RoutingError("invalid_replay_stage", 500);
            rememberThinking(stage, owner, conversation, b);
          }
        }
      }
    }
  }
  // Target-owned opaque history is separate from portable text/tools. Cross-target reasoning
  // portability is disabled pending exact provider evidence.
  if (switched && transcript.hasThinking)
    throw new RoutingError("continuity_unavailable", 409);
  // Check thinking and continuity before system instruction placement.
  if (protocol === "messages")
    body = withoutBetaFields(normalizeToolSearch(normalizeMessagesInstructions(body)), STABLE_DISPLAYS);
  let outbound: Item = body;
  if (protocol === "responses") {
    const parsed = AnthropicRequestSchema.safeParse(body);
    if (!parsed.success) throw new RoutingError("invalid_routed_messages");
    // Unknown/multimodal content is refused before a legacy translator could drop it.
    class ScopedReasoning extends ReasoningCache {
      constructor() {
        super(1, 1);
      }
      override get(id: string): readonly unknown[] | undefined {
        return stage.get("snapshot", `reasoning:${owner}:${conversation}:${id}`)
          ?.input;
      }
    }
    const translated = translateRequest(
      parsed.data,
      new ScopedReasoning(),
      conversation,
    );
    if (
      !translated.ok ||
      translated.value.warnings.some((w) => w !== "unsupported_effort_dropped")
    )
      throw new RoutingError("continuity_unavailable", 409);
    outbound = translated.value.body;
  }
  outbound = { ...outbound, model: t.model, stream: true };
  // Client metadata stays with its origin vendor, even if the wire protocol matches.
  if (p.provider !== "claude") delete outbound["metadata"];
  if (protocol === "responses") {
    delete outbound["previous_response_id"];
    delete outbound["conversation"];
    delete outbound["background"];
    delete outbound["generate"];
    delete outbound["client_metadata"];
    outbound["store"] = false;
    outbound["reasoning"] = { effort: t.effort };
    if (p.product === "chatgpt-codex") outbound["prompt_cache_key"] = sessionId;
  } else {
    outbound["output_config"] = {
      ...object(outbound["output_config"]),
      effort: t.effort,
    };
  }
  return { outbound };
}

/** A routed target gets the found tools as plain tools, and the result of a tool search as text. */
function normalizeToolSearch(body: Item): Item {
  const messages = body["messages"] as Item[];
  const tools = body["tools"] as (Item & { name: string })[] | undefined;
  const { offered, listed } = readToolSearch(tools ?? [], messages);
  const plain = (block: Item): Item =>
    block["type"] === "tool_result" && Array.isArray(block["content"])
      ? { ...block, content: withReferenceText(block["content"] as ToolResultContent, listed) }
      : block;
  return {
    ...body,
    ...(tools === undefined
      ? {}
      : { tools: offered.map(({ defer_loading: _, ...tool }) => tool) }),
    messages: messages.map((message) =>
      Array.isArray(message["content"])
        ? { ...message, content: (message["content"] as Item[]).map(plain) }
        : message,
    ),
  };
}

/** Move leading system entries to `system`. Keep later entries in place unchanged. The target decides whether to accept them. */
function normalizeMessagesInstructions(body: Item): Item {
  const messages = body["messages"] as Item[];
  const system: Item[] =
    typeof body["system"] === "string"
      ? [{ type: "text", text: body["system"] }]
      : Array.isArray(body["system"])
        ? ([...body["system"]] as Item[])
        : [];
  const history: Item[] = [];
  let hasSystemMessages = false;
  for (const message of messages) {
    if (message["role"] !== "system" || history.length) {
      history.push(message);
      continue;
    }
    hasSystemMessages = true;
    system.push(
      ...(typeof message["content"] === "string"
        ? [{ type: "text", text: message["content"] }]
        : (message["content"] as Item[])),
    );
  }
  return hasSystemMessages ? { ...body, system, messages: history } : body;
}
