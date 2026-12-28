import type { AcpConversationPolicy } from "./acp-conversation.js";
import type { AcpPartialCalls, AcpProfile, AcpProfileFault, AcpReportClass } from "./acp-profile.js";
import { isToolName, isToolReportLike, toolCallId } from "./acp-rpc.js";
import { admitPermission, lostResults } from "./devin-profile.js";
import { grokErrorReply, grokPeerError, type GROK_ERRORS } from "./grok-errors.js";
import { GROK_LOOKUP_TOOL, GROK_OWN_TOOL_NAMES } from "./grok-contract.js";
import { isGrokModelId } from "./grok-models.js";
import type { Logger } from "./logger.js";
import { object, ownValue, type ObjectValue } from "./plain-object.js";
import { GROK_EVENTS } from "./provider-events.js";
import { err, ok } from "./result.js";

export type GrokProfileError = ReturnType<typeof grokPeerError>["code"]
  | "empty_reply" | "hold_timeout" | "no_valid_call" | "prompt_blocked" | "refusal" | "tool_list_changed";
type Policy = AcpConversationPolicy<undefined, keyof typeof GROK_ERRORS>;

/** The names of the call reports: a call of a tool of a server, and the lookup of tools. */
const WRAPPER = "use_tool", LOOKUP = "search_tool";
const TOOL_META = "x.ai/tool";
/** `use_tool` can read its input from a local file that one of these keys names. */
const FILE_KEYS = ["file", "tool_input_file"] as const;
const MCP_PREFIX = "mcp__";
const MAX_MESSAGE_CALLS = 256;
const GROK_YIELD_HELD_AFTER_MS = 120_000;
const MAX_TRACKED_CALLS = 4_096;
const MAX_KEPT_TEXT = 256;
// The relay keeps the parts of each call. This text replaces a long value. It is no valid name of a tool or a server.
const NOT_KEPT = "(not kept)";

const stampOf = (call: ObjectValue | undefined): string | undefined => {
  const name = object(ownValue(object(call?._meta), TOOL_META))?.name;
  return typeof name === "string" ? name : undefined;
};
const nameOf = (call: ObjectValue | undefined): string | undefined =>
  stampOf(call) ?? (typeof call?.title === "string" ? call.title : undefined);
const isEmpty = (value: unknown): boolean => value == null || (typeof value === "object" && Object.keys(value).length === 0);

const bridgeTool: Policy["bridgeTool"] = (call, bridge) => {
  const input = object(call?.rawInput);
  if (nameOf(call) !== WRAPPER || input === undefined || FILE_KEYS.some(key => input[key] != null)) return undefined;
  const named = input.tool_name;
  if (typeof named !== "string") return undefined;
  // The program can write the name in the form of Claude Code.
  const full = named.startsWith(MCP_PREFIX) ? named.slice(MCP_PREFIX.length) : named;
  const prefix = `${bridge}__`, tool = full.slice(prefix.length);
  return full.startsWith(prefix) && isToolName(tool) ? tool : undefined;
};
const isClientCall = (call: ObjectValue, bridge: string): boolean =>
  nameOf(call) === LOOKUP || bridgeTool(call, bridge) !== undefined;

const keptText = (value: unknown): string => typeof value === "string" && value.length <= MAX_KEPT_TEXT ? value : NOT_KEPT;
/** Keep the name of the called tool and the sign of a file input. Do not keep the arguments. */
const keptInput = (input: unknown): unknown => {
  const fields = object(input);
  if (fields === undefined) return isEmpty(input) ? input : NOT_KEPT;
  const kept = Object.fromEntries(["tool_name", "tool_input", ...FILE_KEYS].flatMap(key => fields[key] == null ? []
    : [[key, key === "tool_name" ? keptText(fields[key]) : {}]]));
  return isEmpty(kept) && !isEmpty(fields) ? { [NOT_KEPT]: true } : kept;
};
const awaitsInput = (call: ObjectValue): boolean => nameOf(call) === WRAPPER && call.rawInput === undefined;
const partialCalls: AcpPartialCalls = {
  merge: (update, prior) => {
    // Without a stamp, a new title is the only evidence that the tool changed.
    const title = update.title ?? prior?.title;
    const stamp = stampOf(update) ?? stampOf(prior);
    const input = update.rawInput ?? prior?.rawInput;
    return { ...(title == null ? {} : { title: keptText(title) }),
      ...(stamp === undefined ? {} : { _meta: { [TOOL_META]: { name: keptText(stamp) } } }),
      ...(input == null ? {} : { rawInput: keptInput(input) }) };
  },
  awaitsInput,
};

// A refused call ends as `failed` and can have no name. A call that completed did run.
const classifyReport = (update: ObjectValue, parts: ObjectValue, bridge: string): AcpReportClass => {
  if (isClientCall(parts, bridge)) return "client";
  return update.status === "completed" ? "agent" : "refused";
};
// The program asks for no permission for a client call. A request with one of these facts describes different work.
const describesOwnWork = (request: ObjectValue): boolean =>
  (request.title != null && request.title !== WRAPPER) || request.kind != null || request.rawOutput != null
  || !isEmpty(request.content) || !isEmpty(request.locations);
const namesOwnTool: NonNullable<Policy["namesOwnTool"]> = (parts, bridge, request) =>
  (request !== undefined && describesOwnWork(request))
  || ((nameOf(parts) !== undefined || !isEmpty(parts.rawInput)) && !isClientCall(parts, bridge));

const admits = (tool: string, id: string | undefined, tools: ReadonlySet<string> | undefined): boolean =>
  toolCallId(id) !== undefined && isToolName(tool) && tools?.has(tool) === true;

const client = {
  authenticate: { methodId: "cached_token", _meta: { headless: true } },
  selectModel: true,
  bridgeTool,
  classifyReport,
  namesOwnTool,
  admitPermission: (tool, id, tools) => admits(tool, id, tools()),
  partialCalls,
  maxTurnBytes: 256 * 1024 * 1024,
  pickAllow: candidates => candidates.length === 1 ? candidates[0] : undefined,
  // The relay offers no terminal and no files. A request for one comes from a tool of Grok that already runs.
  clientMethod: method => method === "elicitation/create" ? "decline" : /^(?:terminal|fs)\//u.test(method) ? "stop" : "continue",
  transportEnd: "process_exited",
  peerError: (error, command) => {
    if (command === "authenticate") return "grok_not_signed_in";
    const { code } = grokPeerError(error);
    return command === "session/set_model" && code === "grok_error" ? "model_unavailable" : code;
  },
  // The leg has more error codes than the profile, so the code is only text here.
  // A listed model can fail the check too. The text must not list it as a choice.
  failureDetail: (error: string, model: string, listed: readonly string[]) => error === "model_unavailable"
    ? grokErrorReply({ code: "model_unavailable", model, listed: listed.filter(name => name !== model) }).text : undefined,
} satisfies AcpProfile<GrokProfileError>;

/** The ways to a server. A call through one of them still needs the guard. */
const PROVEN_NAMES: ReadonlySet<string> = new Set<string>([...GROK_OWN_TOOL_NAMES, LOOKUP, WRAPPER, GROK_LOOKUP_TOOL]);

/** Undefined: the frame has no tool list. An empty list proves nothing. */
const passingList = (frame: ObjectValue, bridge: string): boolean | undefined => {
  const tools = object(frame._meta)?.tools;
  if (tools == null) return undefined;
  const ours = (name: string) => name.startsWith(`${bridge}__`) || name.startsWith(`${MCP_PREFIX}${bridge}__`);
  return Array.isArray(tools) && tools.length > 0
    && (tools as readonly unknown[]).every(name => typeof name === "string" && (PROVEN_NAMES.has(name) || ours(name)));
};

const namedModel = (frame: ObjectValue): string | undefined => {
  const named = object(frame.models)?.currentModelId ?? frame.currentModelId;
  return typeof named === "string" ? named : undefined;
};

/** The names in a success reply to the model request. `clear`: each place for a name is empty or has a text. */
const modelReplyNames = (frame: ObjectValue): { readonly names: readonly string[]; readonly clear: boolean } | undefined => {
  const meta = ownValue(object(ownValue(frame, "_meta")), "model");
  const result = object(meta);
  if (result !== undefined && Object.hasOwn(result, "Err")) return undefined;
  const values = [
    ownValue(object(ownValue(frame, "models")), "currentModelId"),
    ownValue(frame, "currentModelId"),
    result !== undefined && Object.hasOwn(result, "Ok") ? result.Ok : meta,
  ].filter(value => value != null);
  const names = values.filter((name): name is string => typeof name === "string");
  return { names, clear: names.length === values.length };
};

/**
 * Check the model of one chat. Grok can name the model: in the reply, in an update or as the current model.
 * The protocol also permits a success reply with no name. This accepts a listed model if nothing names a different one after the session reply.
 */
const modelCheck = (logger: Pick<Logger, "log">) => {
  let current: string | undefined, told: string | undefined, selected: string | undefined;
  let listed = false, named = false;
  const unavailable = { error: "model_unavailable" } as const;
  return {
    /** The selected model, only if Grok named it. */
    named: () => named ? selected : undefined,
    check: (kind: "reply" | "model_reply" | "update", frame: ObjectValue, model: string, foreign: boolean):
    AcpProfileFault<GrokProfileError> | undefined => {
      if (kind === "model_reply") {
        const reply = modelReplyNames(frame);
        if (reply === undefined || !isGrokModelId(model) || reply.names.some(name => name !== model)) return unavailable;
        named = reply.names.length > 0 || (told ?? current) === model;
        if (!named && !(listed && reply.clear && told === undefined)) return unavailable;
        selected = model;
        logger.log("info", named ? GROK_EVENTS.modelConfirmed : GROK_EVENTS.modelAccepted, { model });
        return undefined;
      }
      const name = namedModel(frame);
      if (kind === "reply") {
        current = name;
        const rows = object(frame.models)?.availableModels;
        listed = Array.isArray(rows) && (rows as readonly unknown[]).some(row => object(row)?.modelId === model);
        return undefined;
      }
      if (name === undefined) return undefined;
      if (selected !== undefined) return name === selected ? undefined : unavailable;
      if (!foreign) told = name;
      return undefined;
    },
  };
};

const hasOutput = (value: unknown): boolean => value !== "" && !isEmpty(value);

/** Keep the state of each call. A later report can name nothing, so a client call stays known. */
const ownCalls = (bridge: string, takeRefusal: () => boolean, logger: Pick<Logger, "log">) => {
  type Call = { readonly parts: ObjectValue; readonly client: boolean; readonly own: boolean; readonly failed: boolean; readonly began: boolean };
  const calls = new Map<string, Call>();
  /** A call that the relay can not follow. It has no proof of a failed end. */
  let lost = false;
  let unmatched = false;
  return {
    observe: (update: ObjectValue, foreign: boolean): void => {
      const id = toolCallId(update.toolCallId);
      const prior = id === undefined ? undefined : calls.get(id);
      const parts = partialCalls.merge(update, prior?.parts, bridge);
      const client = isClientCall(parts, bridge);
      const failed = update.status == null ? prior?.failed === true : update.status === "failed";
      if (id === undefined || (prior === undefined && calls.size >= MAX_TRACKED_CALLS)) { lost ||= !client && !failed; return; }
      // A call with no name or no input can still become a client call. Each other call stays a call of Grok.
      const own = prior?.own === true || (!client && nameOf(parts) !== undefined && !awaitsInput(parts));
      if (update.status === "failed" && prior?.failed !== true && (own || !client) && (foreign || !takeRefusal())) {
        if (prior?.began === true) unmatched = true;
        else logger.log("info", GROK_EVENTS.ownCallUnmatched);
      }
      const began = prior?.began === true || update.status === "in_progress" || hasOutput(update.content) || hasOutput(update.rawOutput);
      calls.set(id, { parts, client, own, failed, began });
    },
    end: (): boolean => {
      const clean = !lost && !unmatched && [...calls.values()].every(call => call.failed || (call.client && !call.own));
      calls.clear();
      lost = false;
      unmatched = false;
      return clean;
    },
  };
};

/** The state of one chat: its model, its tool list and the calls of Grok. Each chat has its own. */
export const createGrokChecks = (bridge: string, logger: Pick<Logger, "log">, takeRefusal: () => boolean) => {
  const model = modelCheck(logger);
  const calls = ownCalls(bridge, takeRefusal, logger);
  let listPasses = false;
  let prompting = false;
  const checkSession: NonNullable<AcpProfile<GrokProfileError>["checkSession"]> = (kind, frame, wanted, foreign = false) => {
    if (kind === "update") {
      if (isToolReportLike(frame.sessionUpdate)) calls.observe(frame, foreign);
      const passes = passingList(frame, bridge);
      if (passes !== undefined) {
        if (prompting && !passes) return { error: "tool_list_changed" };
        if (!foreign) listPasses = passes;
      }
    }
    return model.check(kind, frame, wanted, foreign);
  };
  return {
    client: {
      checkSession,
      sessionModel: () => model.named(),
      // The usage can name the models that served the prompt. A different one is only logged.
      promptUsage: (reply, wanted) => {
        const usage = object(object(reply._meta)?.usage);
        if (Object.keys(object(usage?.modelUsage) ?? {}).some(name => name !== wanted)) {
          logger.log("info", GROK_EVENTS.modelDiffers, { model: wanted });
        }
        return usage;
      },
    } satisfies Pick<AcpProfile<GrokProfileError>, "checkSession" | "sessionModel" | "promptUsage">,
    /** True if the last tool list passes. From then on, a list that does not pass ends the chat. */
    admitPrompt: (): boolean => prompting ||= listPasses,
    /** At the end of a prompt, or before a stopped chat can resume: true if no report shows that an own tool ran. */
    endPrompt: calls.end,
  };
};

// The guide gives the exact form of a call. This saves lookups.
const toolGuide: NonNullable<Policy["toolGuide"]> = (bridge, tools) => {
  const names = [...tools].map(tool => `${bridge}__${tool}`);
  return [
    "Tools of this session:",
    ...(names.length === 0 ? ["No tool is available. Reply with text only."] : [
      "Only the tools in this list work:",
      ...names,
      `Call each tool with ${WRAPPER}. Set tool_name to a name from the list and tool_input to the arguments of the tool, for example tool_name "${names[0]}".`,
      `Write the arguments in tool_input, not in a file. To learn the input of a tool, look it up with ${LOOKUP}.`,
    ]),
    "Your own tools for files, search, shell, web, tasks and subagents are off in this session. Do not call them.",
  ].join("\n");
};

/** Grok runs a prompt that starts with "/" as its own command, and the model does not see it. */
const MESSAGE_PREFACE = "The conversation continues with the text below:";

const finalStatus: Policy["finalStatus"] = () => false;
/** The engine does not call this for a prompt that the client cancelled. */
const classifyEnd: AcpConversationPolicy<undefined, GrokProfileError>["classifyEnd"] = (end, { textBytes, calls, lostCall }) => {
  if (end.stopReason === "refusal") return err("refusal");
  if (textBytes === 0 && calls === 0) {
    // A hook or a rule of the user can block a message before the model sees it.
    if (end.stopReason === "cancelled") return err("prompt_blocked");
    if (end.stopReason === "end_turn") return err(lostCall ? "no_valid_call" : "empty_reply");
  }
  return ok(end);
};

const limitBasis: Policy["limitBasis"] = error => {
  if (error === "quota") return "reported";
  return error === "empty_reply" ? error : undefined;
};

const conversation = {
  maxTurnCalls: MAX_MESSAGE_CALLS,
  freeCalls: { identify: update => nameOf(update) === LOOKUP ? LOOKUP : undefined, max: 1_024 },
  countsAsReportedCall: (_name, free) => !free,
  finalStatus,
  usageScope: "record_only",
  limitBasis,
  finishedCalls: "conversation",
  reuseAfterCancel: false,
  repeat: "any",
  restartKeepsLimits: true,
  yieldHeldAfterMs: GROK_YIELD_HELD_AFTER_MS,
  // The program can close a long tool call. The client still runs the tool.
  resumeDroppedCalls: true,
  // An image or a document in a held chat keeps its own text.
  passRequestErrors: true,
  // These faults belong to one request or to one start. They do not stop the start of a different chat.
  keepStartFault: error => error !== "model_unavailable" && error !== "program_changed" && error !== "guard_timeout"
    && error !== "relay_shutting_down" && error !== "prompt_too_large",
  classifyEnd,
  lostResults,
  expiredHoldError: "hold_timeout",
  admitPermission,
  toolIdPrefix: "toolu_grok_",
  conversationIdPrefix: "grok-",
  resolveModel: model => model,
  bridgeTool,
  hasToolIdentity: call => nameOf(call) !== undefined || call.rawInput !== undefined,
  partialCalls,
  classifyReport,
  namesOwnTool,
  toolGuide,
  messagePreface: MESSAGE_PREFACE,
} satisfies Policy;

export const grokProfile = { client, conversation, messageIdPrefix: "msg_grok_", usageStem: "grok-usage", events: GROK_EVENTS } as const;
