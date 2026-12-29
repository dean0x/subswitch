import type { AcpConversationPolicy } from "./acp-conversation.js";
import { blocksOf } from "./acp-history.js";
import { DEVIN_MAX_MESSAGE_CALLS } from "./devin-contract.js";
import type { AcpPartialCalls, AcpProfile, AcpProfileFault, AcpReportClass } from "./acp-profile.js";
import { isToolName, toolCallId } from "./acp-rpc.js";
import { DEVIN_START_MODE } from "./devin-contract.js";
import { devinErrorReply, devinPeerError, type DEVIN_ERRORS } from "./devin-errors.js";
import { isDevinModelId } from "./devin-models.js";
import { object, ownValue, type ObjectValue } from "./plain-object.js";
import { DEVIN_EVENTS } from "./provider-events.js";
import { err, ok } from "./result.js";

export type DevinProfileError = ReturnType<typeof devinPeerError>["code"] | "hold_timeout" | "no_valid_call" | "refusal";
type Policy = AcpConversationPolicy<undefined, keyof typeof DEVIN_ERRORS>;
const wrapperName = "mcp_call_tool", listServers = "mcp_list_servers", listTools = "mcp_list_tools";
const MAX_ERROR_PARTS = 8;
const MAX_KEPT_TEXT = 256;
const inputNames = ["server_name", "tool_name"] as const;
const acceptedNames: ReadonlySet<unknown> = new Set([wrapperName, listServers, listTools]);
const nameKey = "cognition.ai/inferenceToolName";
const inferenceName = (call: ObjectValue | undefined): unknown => ownValue(object(call?._meta), nameKey);
// Devin can also name a client tool directly, as mcp__<bridge>__<tool>. The later checks accept only an offered tool.
const directTool = (name: unknown, bridge: string): string | undefined => {
  const prefix = `mcp__${bridge}__`;
  if (typeof name !== "string" || !name.startsWith(prefix)) return undefined;
  const tool = name.slice(prefix.length);
  return isToolName(tool) ? tool : undefined;
};
const bridgeTool: Policy["bridgeTool"] = (call, bridge) => {
  const name = inferenceName(call), input = object(call?.rawInput);
  if (input === undefined || (call?.name !== undefined && call.name !== name)) return undefined;
  if (name !== wrapperName) return directTool(name, bridge);
  const tool = input.tool_name;
  return input.server_name === bridge && typeof tool === "string" && isToolName(tool) ? tool : undefined;
};
// The relay keeps the parts of each call. This text replaces a long value. It is no valid name of a tool or a server.
const NOT_KEPT = "(not kept)";
const keptText = (value: unknown): string => typeof value === "string" && value.length <= MAX_KEPT_TEXT ? value : NOT_KEPT;
const isEmpty = (value: unknown): boolean => value == null || (typeof value === "object" && Object.keys(value).length === 0);
/** Keep the names in the input, and if it has other fields. Do not keep the arguments of a client tool. */
const keptInput = (name: unknown, input: unknown, bridge: string): unknown => {
  const fields = object(input);
  if (fields === undefined) return isEmpty(input) ? input : NOT_KEPT;
  if (directTool(name, bridge) !== undefined) return {};
  const names = Object.fromEntries(inputNames.flatMap(key => Object.hasOwn(fields, key) ? [[key, keptText(fields[key])]] : []));
  const hasOthers = name !== wrapperName && Object.keys(fields).length > Object.keys(names).length;
  return hasOthers ? { ...names, [NOT_KEPT]: true } : names;
};
const hasToolIdentity = (call: ObjectValue): boolean =>
  call.name !== undefined || call.rawInput !== undefined || inferenceName(call) !== undefined;
// The later checks see one full call. So each part that an update gives must still pass them.
const partialCalls: AcpPartialCalls = {
  merge: (update, prior, bridge) => {
    const inference = inferenceName(update) ?? inferenceName(prior);
    // A name that differs from an earlier one stays in the result, so the later checks refuse the call.
    const names = [update.name, prior?.name, inferenceName(prior)].filter(name => name != null);
    const name = names.find(name => name !== inference) ?? names[0];
    const input = update.rawInput ?? prior?.rawInput;
    return { ...(name === undefined ? {} : { name: keptText(name) }), ...(inference == null ? {} : { _meta: { [nameKey]: keptText(inference) } }),
      ...(input == null ? {} : { rawInput: keptInput(inference, input, bridge) }) };
  },
  awaitsInput: (call, bridge) => {
    const name = inferenceName(call);
    return (acceptedNames.has(name) || directTool(name, bridge) !== undefined) && (call.name === undefined || call.name === name) && call.rawInput === undefined;
  },
};
const admits = (tool: string, id: string | undefined, tools: ReadonlySet<string> | undefined): boolean =>
  toolCallId(id) !== undefined && isToolName(tool) && tools?.has(tool) === true;

// ACP and HTTP have different IDs. Match names only within the same tool round.
type PermissionGrant = { readonly tool: string; readonly round: number };
const permissions = new WeakMap<object, Map<string, PermissionGrant>>();
export const admitPermission: Policy["admitPermission"] = ({ tool, callId, tools, windowTools, reportedTool, held, turn, round }) => {
  if (turn === undefined || callId === undefined || !admits(tool, callId, tools ?? windowTools)
    || (reportedTool !== undefined && reportedTool !== tool)) return false;
  const granted = permissions.get(turn) ?? new Map<string, PermissionGrant>();
  if (granted.has(callId) || granted.size >= DEVIN_MAX_MESSAGE_CALLS) return false;
  if (windowTools !== undefined) {
    let remaining = held.filter(call => call.name === tool).length;
    for (const grant of granted.values()) if (grant.tool === tool && grant.round === round) remaining--;
    if (remaining <= 0) return "late_tool_call";
  }
  granted.set(callId, { tool, round });
  permissions.set(turn, granted);
  return true;
};

// A failed call can give an error text. An input, a place, a changed file or a terminal is a sign that a tool ran.
const onlyErrorText = (value: unknown): boolean => value == null || (Array.isArray(value) && value.length <= MAX_ERROR_PARTS && (value as readonly unknown[]).every(item => {
    const part = object(item), text = object(part?.content);
    return part?.type === "content" && text?.type === "text" && typeof text.text === "string";
  }));
// The start hook lets only these names through. Our bridge is the only server of the session.
const isClientName = (name: unknown, bridge: string): boolean =>
  acceptedNames.has(name) || (typeof name === "string" && name.startsWith(`mcp__${bridge}__`));
const namesOf = (parts: ObjectValue): readonly unknown[] => [parts.name, inferenceName(parts)].filter(name => name != null);
const isClientCall = (parts: ObjectValue, bridge: string): boolean => {
  const names = namesOf(parts), server = object(parts.rawInput)?.server_name;
  return names.length > 0 && names.every(name => isClientName(name, bridge))
    && (server === undefined || server === bridge || !names.some(name => acceptedNames.has(name)));
};
// Devin asks for its MCP calls with only the ID. A request with one of these facts can be for a different tool, also if it has the ID or the name of a client call.
// The relay can compare the input of the wrapper with the report, but not the input of a direct call.
const describesOwnWork = (request: ObjectValue, parts: ObjectValue, bridge: string): boolean =>
  request.kind != null || request.rawOutput != null || !isEmpty(request.content) || !isEmpty(request.locations)
  || (namesOf(request).length === 0 && !isEmpty(request.rawInput) && directTool(inferenceName(parts), bridge) !== undefined);
const namesOwnTool: NonNullable<Policy["namesOwnTool"]> = (parts, bridge, request) =>
  (request !== undefined && describesOwnWork(request, parts, bridge))
  || ((namesOf(parts).length > 0 || !isEmpty(parts.rawInput)) && !isClientCall(parts, bridge));
const classifyReport = (update: ObjectValue, parts: ObjectValue, bridge: string): AcpReportClass => {
  if (isClientCall(parts, bridge)) return "client";
  // A cancelled tool did start. A failed one can also be a wrong name.
  return update.status === "failed" && isEmpty(update.rawInput) && isEmpty(update.locations) && update.rawOutput == null && onlyErrorText(update.content) ? "refused" : "agent";
};

// In live runs, Devin did not know the direct names. If the model sent two calls in one reply, the first one never had a server name, and Devin refused it.
// Devin runs its calls one after the other, so one call in each reply loses no time.
const toolGuide: NonNullable<Policy["toolGuide"]> = (bridge, tools) => [
  "Tools of this session:",
  ...(tools.size === 0 ? ["No tool is available. Reply with text only."] : [
    "Only the tools in this list work:",
    ...tools,
    `First call ${listTools} to learn the input of each tool.`,
    `Call each tool with ${wrapperName}. Each call must have server_name "${bridge}" and tool_name, for example "${[...tools][0]}".`,
    "Send only one tool call in each reply, also if the text below asks for calls together. Calls that you send together fail.",
  ]),
  "Your own tools for files, search, shell, web, tasks and subagents are off in this session. Do not call them.",
].join("\n");

const freeCall = (call: ObjectValue, bridge: string): string | undefined => {
  const name = inferenceName(call);
  if ((name !== listTools && name !== listServers) || (call.name !== undefined && call.name !== name)) return undefined;
  const input = object(call.rawInput);
  if (input === undefined) return undefined;
  const fields = Object.keys(input).length;
  // With no server name, the list has only the bridge, because Devin has no other server.
  return fields === 0 || name === listTools && fields === 1 && ownValue(input, "server_name") === bridge ? name : undefined;
};

const modelMatches = (wanted: string, current: string): boolean => {
  if (current === wanted) return true;
  const wantedParts = wanted.split(/[._-]/u);
  return current.split(/[._-]/u).some((_, i, parts) => wantedParts.every((part, j) => part === parts[i + j]));
};
const modelRow = (value: unknown): ObjectValue | undefined => {
  const options: readonly unknown[] = Array.isArray(value) ? value : [];
  return object(options.find(option => object(option)?.id === "model"));
};
const checkModel = (value: unknown, model: string): AcpProfileFault<DevinProfileError> | undefined => {
  const row = modelRow(value);
  if (!Array.isArray(row?.options)) return { error: "acp_protocol" };
  const offered: readonly unknown[] = row.options;
  const current = row.currentValue;
  if (current === "" && offered.length === 0) return { error: "devin_not_signed_in" };
  if (!isDevinModelId(current) || !isDevinModelId(model)) return { error: "acp_protocol" };
  if (modelMatches(model, current)) return undefined;
  return { error: "model_unavailable", detail: devinErrorReply({ code: "model_unavailable", model,
    listed: offered, listedId: option => object(option)?.value }).text };
};
const isStartMode = (current: unknown): boolean => current === DEVIN_START_MODE;
const checkMode = (current: unknown): AcpProfileFault<DevinProfileError> | undefined =>
  isStartMode(current) ? undefined : { error: "controls_unavailable" };

// Devin also gives its mode as a row of the config options.
const checkOptions = (value: unknown, model: string): AcpProfileFault<DevinProfileError> | undefined => {
  const options: readonly unknown[] = Array.isArray(value) ? value : [];
  const mode = options.map(object).find(option => option?.id === "mode" && !isStartMode(option.currentValue));
  return checkModel(value, model) ?? (mode === undefined ? undefined : checkMode(mode.currentValue));
};

const reminderStart = "<system-reminder>";
const reminderEnd = "</system-reminder>";
const isNewText = (text: string): boolean => {
  if (text === "[Request interrupted by user for tool use]") return false;
  const value = text.trim();
  if (value.length === 0) return false;
  return !value.startsWith(reminderStart) || !value.endsWith(reminderEnd)
    || value.indexOf(reminderEnd) < value.length - reminderEnd.length || value.indexOf(reminderStart, reminderStart.length) !== -1;
};
export const lostResults: Policy["lostResults"] = ({ suffix, matchedHeld, hasForeign }) =>
  !matchedHeld && !hasForeign && suffix.some(message => message.role === "user" && blocksOf(message).some(block =>
    block.type === "text" && typeof block.text === "string" && isNewText(block.text))) ? "restart" : "refuse";

const client = {
  selectModel: false,
  bridgeTool,
  classifyReport,
  namesOwnTool,
  admitPermission: (tool, id, tools) => admits(tool, id, tools()),
  partialCalls,
  maxTurnBytes: 256 * 1024 * 1024,
  neverSelect: new Set(["switch_bypass"]),
  pickAllow: candidates => candidates.length === 1 ? candidates[0] : undefined,
  // The relay offers no terminal and no files. A request for one comes from a tool of Devin that already runs.
  clientMethod: method => method === "elicitation/create" ? "decline" : /^(?:terminal|fs)\//u.test(method) ? "stop" : "continue",
  transportEnd: "process_exited",
  peerError: error => {
    const failure = devinPeerError(error);
    return "retryAfterSeconds" in failure && failure.retryAfterSeconds !== undefined
      ? { error: failure.code, detail: devinErrorReply(failure).text, retryAfterSeconds: failure.retryAfterSeconds } : failure.code;
  },
  sessionModel: frame => {
    const current = modelRow(frame.configOptions)?.currentValue;
    return isDevinModelId(current) ? current : undefined;
  },
  checkSession: (kind, frame, model) => {
    if (kind === "reply") return checkOptions(frame.configOptions, model) ?? checkMode(object(frame.modes)?.currentModeId);
    if (frame.sessionUpdate === "config_option_update") return checkOptions(frame.configOptions, model);
    if (frame.sessionUpdate === "current_mode_update") return checkMode(frame.currentModeId);
    return undefined;
  },
} satisfies AcpProfile<DevinProfileError>;

const finalStatus: Policy["finalStatus"] = () => false;
const classifyEnd: AcpConversationPolicy<undefined, DevinProfileError>["classifyEnd"] = (end, { textBytes, calls, lostCall }) => {
  if (end.stopReason === "refusal") return err("refusal");
  if (end.stopReason === "end_turn" && textBytes === 0 && calls === 0) return err(lostCall ? "no_valid_call" : "empty_reply");
  return ok(end);
};

const limitBasis: Policy["limitBasis"] = error => {
  if (error === "quota") return "reported";
  return error === "empty_reply" ? error : undefined;
};

const conversation = {
  maxTurnCalls: DEVIN_MAX_MESSAGE_CALLS,
  freeCalls: { identify: freeCall, max: 1_024 },
  countsAsReportedCall: (_name, free) => !free,
  finalStatus,
  usageScope: "record_only",
  limitBasis,
  finishedCalls: "conversation",
  reuseAfterCancel: false,
  repeat: "any",
  restartKeepsLimits: true,
  // These faults belong to one request. They do not stop the start of a different chat.
  keepStartFault: error => error !== "model_unavailable" && error !== "relay_shutting_down" && error !== "prompt_too_large",
  classifyEnd,
  lostResults,
  expiredHoldError: "hold_timeout",
  admitPermission,
  toolIdPrefix: "toolu_devin_",
  conversationIdPrefix: "devin-",
  resolveModel: model => model,
  bridgeTool,
  hasToolIdentity,
  partialCalls,
  classifyReport,
  namesOwnTool,
  toolGuide,
} satisfies Policy;

export const devinProfile = { client, conversation, messageIdPrefix: "msg_devin_", usageStem: "devin-usage", events: DEVIN_EVENTS } as const;
