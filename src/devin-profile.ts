import type { AcpConversationPolicy } from "./acp-conversation.js";
import { blocksOf } from "./acp-history.js";
import { ACP_FIXED_LIMITS } from "./acp-limits.js";
import { DEVIN_MAX_MESSAGE_CALLS } from "./devin-contract.js";
import type { AcpProfile, AcpProfileFault } from "./acp-profile.js";
import { isToolName, toolCallId } from "./acp-rpc.js";
import { DEVIN_START_MODE } from "./devin-contract.js";
import { devinErrorReply, devinPeerError, type DEVIN_ERRORS } from "./devin-errors.js";
import { isDevinModelId } from "./devin-models.js";
import { object, ownValue, type ObjectValue } from "./plain-object.js";
import { DEVIN_EVENTS } from "./provider-events.js";
import { err, ok } from "./result.js";

export type DevinProfileError = ReturnType<typeof devinPeerError>["code"] | "refusal";
type Policy = AcpConversationPolicy<undefined, keyof typeof DEVIN_ERRORS>;
const wrapperName = "mcp_call_tool";
const inferenceName = (call: ObjectValue | undefined): unknown =>
  ownValue(object(call?._meta), "cognition.ai/inferenceToolName");
const bridgeTool: Policy["bridgeTool"] = (call, bridge) => {
  if (inferenceName(call) !== wrapperName || (call?.name !== undefined && call.name !== wrapperName)) return undefined;
  const input = object(call?.rawInput);
  const tool = input?.tool_name;
  return input?.server_name === bridge && typeof tool === "string" && isToolName(tool) ? tool : undefined;
};
const hasToolIdentity = (call: ObjectValue): boolean =>
  call.name !== undefined || call.rawInput !== undefined || inferenceName(call) !== undefined;
const admits = (tool: string, id: string | undefined, tools: ReadonlySet<string> | undefined): boolean =>
  toolCallId(id) !== undefined && isToolName(tool) && tools?.has(tool) === true;

// ACP and HTTP have different IDs. Match names only within the same tool round.
type PermissionGrant = { readonly tool: string; readonly round: number };
const permissions = new WeakMap<object, Map<string, PermissionGrant>>();
const admitPermission: Policy["admitPermission"] = ({ tool, callId, tools, windowTools, reportedTool, held, turn, round }) => {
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

const freeCall = (call: ObjectValue, bridge: string): string | undefined => {
  const name = inferenceName(call);
  if (name !== "mcp_list_servers" && name !== "mcp_list_tools") return undefined;
  if (call.name !== undefined && call.name !== name) return undefined;
  const input = object(call.rawInput);
  if (input === undefined) return undefined;
  const fields = Object.keys(input).length;
  if (name === "mcp_list_servers") return fields === 0 ? name : undefined;
  return fields === 1 && ownValue(input, "server_name") === bridge ? name : undefined;
};

const modelMatches = (wanted: string, current: string): boolean => {
  if (current === wanted) return true;
  const wantedParts = wanted.split(/[._-]/u);
  return current.split(/[._-]/u).some((_, i, parts) => wantedParts.every((part, j) => part === parts[i + j]));
};
const checkModel = (value: unknown, model: string): AcpProfileFault<DevinProfileError> | undefined => {
  const options: readonly unknown[] = Array.isArray(value) ? value : [];
  const row = object(options.find(option => object(option)?.id === "model"));
  if (!Array.isArray(row?.options)) return { error: "acp_protocol" };
  const offered: readonly unknown[] = row.options;
  const current = row.currentValue;
  if (current === "" && offered.length === 0) return { error: "devin_not_signed_in" };
  if (!isDevinModelId(current) || !isDevinModelId(model)) return { error: "acp_protocol" };
  if (modelMatches(model, current)) return undefined;
  const listed = new Set<string>();
  for (let i = 0; i < offered.length && i < ACP_FIXED_LIMITS.maxAcpLineBytes && listed.size < 20; i++) {
    const id = object(offered[i])?.value;
    if (isDevinModelId(id)) listed.add(id);
  }
  return { error: "model_unavailable", detail: devinErrorReply({ code: "model_unavailable", model, listed: [...listed] }).text };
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
const lostResults: Policy["lostResults"] = ({ suffix, matchedHeld, hasForeign }) =>
  !matchedHeld && !hasForeign && suffix.some(message => message.role === "user" && blocksOf(message).some(block =>
    block.type === "text" && typeof block.text === "string" && isNewText(block.text))) ? "restart" : "refuse";

const client = {
  selectModel: false,
  bridgeTool,
  admitPermission: (tool, id, tools) => admits(tool, id, tools()),
  pendingIdentity: call => !hasToolIdentity(call),
  maxTurnBytes: 256 * 1024 * 1024,
  neverSelect: new Set(["switch_bypass"]),
  pickAllow: candidates => candidates.length === 1 ? candidates[0] : undefined,
  clientMethod: method => method === "elicitation/create" ? "decline" : "stop",
  transportEnd: "process_exited",
  peerError: error => {
    const failure = devinPeerError(error);
    return failure.code === "quota" && failure.retryAfterSeconds !== undefined
      ? { error: failure.code, detail: devinErrorReply(failure).text, retryAfterSeconds: failure.retryAfterSeconds } : failure.code;
  },
  checkSession: (kind, frame, model) => {
    if (kind === "reply") return checkOptions(frame.configOptions, model) ?? checkMode(object(frame.modes)?.currentModeId);
    if (frame.sessionUpdate === "config_option_update") return checkOptions(frame.configOptions, model);
    if (frame.sessionUpdate === "current_mode_update") return checkMode(frame.currentModeId);
    return undefined;
  },
} satisfies AcpProfile<DevinProfileError>;

const finalStatus: Policy["finalStatus"] = () => false;
const classifyEnd: AcpConversationPolicy<undefined, DevinProfileError>["classifyEnd"] = (end, { textBytes, calls }) => {
  if (end.stopReason === "refusal") return err("refusal");
  if (end.stopReason === "end_turn" && textBytes === 0 && calls === 0) return err("quota");
  return ok(end);
};

const conversation = {
  maxTurnCalls: DEVIN_MAX_MESSAGE_CALLS,
  freeCalls: { identify: freeCall, max: 1_024 },
  countsAsReportedCall: (_name, free) => !free,
  finalStatus,
  usageScope: "record_only",
  usageFailure: error => error === "quota" ? "quota" : "error",
  finishedCalls: "conversation",
  reuseAfterCancel: false,
  repeat: "any",
  restartKeepsLimits: true,
  keepStartFault: error => error !== "model_unavailable" && error !== "relay_shutting_down",
  classifyEnd,
  lostResults,
  admitPermission,
  toolIdPrefix: "toolu_devin_",
  conversationIdPrefix: "devin-",
  resolveModel: model => model,
  bridgeTool,
  hasToolIdentity,
  waitForToolIdentity: true,
} satisfies Policy;

export const devinProfile = { client, conversation, messageIdPrefix: "msg_devin_", usageStem: "devin-usage", events: DEVIN_EVENTS } as const;
