import { createHash } from "node:crypto";
import { isToolName } from "./acp-rpc.js";
import { object, type ObjectValue } from "./plain-object.js";

export type AgyPrevention = "refused_by_agy" | "prevention_unknown";
export type AgyHookBranch = "arguments" | "session" | "input" | "tool" | "hook_failed";
export type AgyHookEvidence = "deny_present" | "no_deny_record" | "evidence_unavailable";

export const AGY_DENIAL_MARKER = "denied";
export const AGY_ALLOW_RECORD_BYTES = 65;
// The route allows names up to its body limit. Identify the full name in a fixed-size record.
export const agyAllowKey = (name: string): string => createHash("sha256").update(name).digest("hex");
/** Both forms of a bridge call have this one key. */
export const agyBridgeKey = (bridge: string, tool: string): string => agyAllowKey(`mcp_${bridge}_${tool}`);

// This table does not change at run time. A fake result cannot change a class status.
export const AGY_CONTROL_MATRIX = [
  { id: "A", toolClass: "Built-ins with a permission request", preventive: ["Reject once", "Private deny hook"],
    detective: "Stop on the first non-bridge call or rejected request", evidence: "Live refusal for the same call", status: "unknown" },
  { id: "B", toolClass: "Built-ins without a permission request", preventive: ["Private deny hook"],
    detective: "Stop on the first non-bridge call", evidence: "Live refusal for the same call", status: "unknown" },
  { id: "C", toolClass: "Built-ins approved by user rules", preventive: ["Private deny hook"],
    detective: "Stop on the first non-bridge call", evidence: "No live case planned", status: "unknown" },
  { id: "D", toolClass: "Reads and writes in the workspace", preventive: ["Read-only workspace for writes", "Private deny hook"],
    detective: "Stop on the first non-bridge call", evidence: "The live start checks the folder, not the refusal of a read or write", status: "unknown" },
  { id: "E", toolClass: "Tools of user MCP servers", preventive: ["Reject once", "Private deny hook"],
    detective: "Stop on the first non-bridge call or rejected request", evidence: "No live case planned", status: "unknown" },
  { id: "F", toolClass: "Relay bridge tools", preventive: ["Current tool set and bounded object input", "Allow once for a verified bridge call"],
    detective: "One answer per held call", evidence: "Live bridge round trip", status: "unknown" },
  { id: "G", toolClass: "Client-side ACP methods", preventive: ["No client capability", "Method not found"],
    detective: "No client method dispatch", evidence: "Local method refusal; not proof that agy refused a tool", status: "unknown" },
] as const;

/** agy puts the tool name in `name`. The raw input holds only the arguments of the model, so it is no proof of a built-in tool. */
export const agyToolName = (call: ObjectValue | undefined): string | undefined =>
  typeof call?.name === "string" ? call.name : undefined;

const wrappedTool = (input: unknown, bridge: string): string | undefined => {
  const { ServerName, ToolName, Arguments, ...notes } = object(input) ?? {};
  // agy adds these two display texts. Refuse all other fields.
  const known = Object.entries(notes).every(([key, note]) =>
    (key === "toolAction" || key === "toolSummary") && typeof note === "string");
  return ServerName === bridge && typeof ToolName === "string" && object(Arguments) !== undefined && known ? ToolName : undefined;
};

/**
 * Return the bridge tool of one call, or undefined for each other tool.
 * agy names it `mcp_<server>_<tool>`, or `call_mcp_tool` with the server and the tool in the input (recorded on agy 1.5.27).
 * The hook, the permission reply and the conversation must agree on the result.
 */
export const agyBridgeTool = (call: ObjectValue | undefined, bridge: string): string | undefined => {
  const name = agyToolName(call);
  const prefix = `mcp_${bridge}_`;
  let tool: string | undefined;
  if (name === "call_mcp_tool") {
    // agy sends the same input in both fields. Two different inputs prove no tool.
    const found = new Set([call?.args, call?.rawInput].filter((input) => input !== undefined).map((input) => wrappedTool(input, bridge)));
    tool = found.size === 1 ? [...found][0] : undefined;
  } else if (name?.startsWith(prefix) === true) tool = name.slice(prefix.length);
  return tool !== undefined && isToolName(tool) ? tool : undefined;
};

/** The one rule for the permission reply: only a tool of the open request. */
export const agyAdmitsTool = (tool: string, tools: ReadonlySet<string> | undefined): boolean => tools?.has(tool) === true;

// The text that agy puts before the reason of a hook that denies a call (recorded on agy 1.5.21 and OBSERVED on 1.6.2).
const HOOK_DENIAL = "tool call denied by pre-tool hook: ";
// The hook has the same texts. It loads no other module.
const HOOK_REFUSALS = {
  arguments: "Subswitch refused this agy tool: wrong hook arguments",
  session: "Subswitch refused this agy tool: wrong session folder",
  input: "Subswitch refused this agy tool: unreadable hook input",
  tool: "Subswitch refused this agy tool",
} as const satisfies Record<Exclude<AgyHookBranch, "hook_failed">, string>;
export const agyHookRefusal = (branch: keyof typeof HOOK_REFUSALS, bridge?: string): string =>
  `${HOOK_REFUSALS[branch]}${bridge === undefined ? "" : ` (bridge ${bridge})`}.`;
// agy refuses the call when a hook fails (recorded on agy 1.5.21).
const HOOK_FAILURE = /^(?:JSON hook "|failed to unmarshal result from hook )jsonhook__subswitch-deny-tools_PreToolUse_/u;

/** agy gives the text of a refusal in `rawOutput` and in one text item of `content`. An item without text has other output. */
const outputText = (update: ObjectValue): string | undefined => {
  const items: readonly unknown[] = Array.isArray(update.content) ? update.content : [];
  const texts = new Set([...(update.rawOutput === undefined ? [] : [update.rawOutput]), ...items.map((item) => object(object(item)?.content)?.text)]);
  const [text] = texts;
  return texts.size === 1 && typeof text === "string" ? text : undefined;
};

/** Name the hook branch that agy reports for a failed call. It is proof only with the bridge of this session. */
export const agyHookAnswer = (update: ObjectValue, bridge: string | undefined):
{ readonly branch: AgyHookBranch; readonly proven: boolean } | undefined => {
  const text = update.status === "failed" ? outputText(update) : undefined;
  if (text === undefined) return undefined;
  for (const branch of ["arguments", "session", "input", "tool"] as const) {
    if (bridge !== undefined && text === HOOK_DENIAL + agyHookRefusal(branch, bridge)) return { branch, proven: true };
  }
  if (text === HOOK_DENIAL + agyHookRefusal("arguments")) return { branch: "arguments", proven: false };
  return HOOK_FAILURE.test(text) ? { branch: "hook_failed", proven: false } : undefined;
};

export { toolCallId } from "./acp-rpc.js";

/** Keep booleans for just the first call that caused the stop. Never retain raw evidence. */
export const trackAgyViolation = (id: string | undefined, bridgeName: string | undefined, searchWeb = false) => {
  let refused = false;
  let completed = false;
  return {
    searchWeb,
    observe: (update: ObjectValue): void => {
      if (id === undefined || update.toolCallId !== id
        || (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update")) return;
      if (update.status === "completed") completed = true;
      // No denied state has been verified. Do not infer a refusal from status or a local hook record alone.
      if (agyHookAnswer(update, bridgeName)?.proven === true) refused = true;
    },
    result: (): AgyPrevention => refused && !completed ? "refused_by_agy" : "prevention_unknown",
  };
};
