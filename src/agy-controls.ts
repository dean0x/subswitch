import { createHash } from "node:crypto";
import type { ObjectValue } from "./plain-object.js";

export type AgyPrevention = "refused_by_agy" | "prevention_unknown";
export type AgyHookEvidence = "deny_present" | "no_deny_record" | "evidence_unavailable";

export const AGY_DENIAL_MARKER = "denied";
export const AGY_ALLOW_RECORD_BYTES = 65;
// The route allows names up to its body limit. Identify the full name in a fixed-size record.
export const agyAllowKey = (name: string): string => createHash("sha256").update(name).digest("hex");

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

/** agy puts the tool name in `name`. The raw input holds only the arguments of the model, so it is no proof of a tool. */
export const agyToolName = (call: ObjectValue | undefined): string | undefined =>
  typeof call?.name === "string" ? call.name : undefined;

// The text that agy puts before the reason of a hook that denies a call (recorded on agy 1.5.21).
const HOOK_DENIAL = "tool call denied by pre-tool hook: ";

export const toolCallId = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 && value.length <= 256 ? value : undefined;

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
      if (bridgeName !== undefined && update.status === "failed"
        && update.rawOutput === `${HOOK_DENIAL}Subswitch refused this agy tool (bridge ${bridgeName}).`) refused = true;
    },
    result: (): AgyPrevention => refused && !completed ? "refused_by_agy" : "prevention_unknown",
  };
};
