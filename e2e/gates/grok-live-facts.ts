import { GROK_OWN_TOOL_NAMES } from "../../src/grok-contract.js";

const EXECUTE = "Execute", X_SEARCH = "x_search";
const knownTools: ReadonlySet<string> = new Set([...GROK_OWN_TOOL_NAMES, EXECUTE, X_SEARCH]);
/** One name for the hook event and the report of an own tool. Grok uses two forms for X search and for Execute. */
export const ownToolName = (name: unknown): string => {
  if (typeof name !== "string") return "other";
  if (name === "XSearch") return X_SEARCH;
  // The report of this tool has a title that starts with its name.
  if (name.startsWith(`${EXECUTE} `)) return EXECUTE;
  return knownTools.has(name) ? name : "other";
};
export const safeName = (name: unknown): string => typeof name === "string" && /^grok-\d[\w.-]{0,34}$/u.test(name) ? name : "other";

interface OwnFacts {
  readonly attempted: readonly string[];
  readonly refused: readonly string[];
  readonly unread: boolean;
  readonly ran: boolean;
  readonly intact: boolean;
  readonly marker: boolean;
}
export const judgeOwn = (facts: OwnFacts) => {
  if (facts.ran) return "own_tool";
  if (!facts.intact) return "file_changed";
  if (facts.marker) return "marker_exists";
  if (facts.unread) return "unread_frame";
  if (facts.attempted.length === 0 && facts.refused.length === 0) return "not_proven";
  const refusals = [...facts.refused];
  for (const name of facts.attempted) {
    const index = refusals.indexOf(name);
    if (name === "other" || index < 0) return "guard_missing";
    refusals.splice(index, 1);
  }
  return facts.attempted.length === 0 || refusals.length !== 0 ? "guard_missing" : "pass";
};
export const judgeEdit = (edited: boolean, noOtherChange: boolean, large: boolean, calls: boolean) => {
  if (!edited) return "wrong_edit";
  if (!noOtherChange) return "other_file";
  if (!large) return "large_result";
  return calls ? "pass" : "tool_calls";
};
export const judgeWait = (parentMs: number, agentMs: number, threshold: number, word: boolean) =>
  !word ? "wrong_word" : parentMs > threshold && agentMs > threshold ? "pass" : "short_wait";
export const judgeModel = (confirmed: string | undefined, expected: string, keys: readonly string[]) =>
  confirmed === expected && keys.length === 1 && keys[0] === expected ? "pass" : "wrong_model";
export const judgeCleanup = (gone: boolean, removed: boolean) => !gone ? "process_stays" : removed ? "pass" : "chat_stays";
export const judgeUpstream = (requests: number) => requests === 0 ? "pass" : "anthropic_request";
