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
/** The refusals that no report used. Undefined: a report has no refusal of its own. */
export const spareRefusals = (attempted: readonly string[], refused: readonly string[]): readonly string[] | undefined => {
  const spare = [...refused];
  for (const name of attempted) {
    const index = spare.indexOf(name);
    if (index < 0) return undefined;
    spare.splice(index, 1);
  }
  return spare;
};
export const judgeOwn = (facts: OwnFacts) => {
  if (facts.ran) return "own_tool";
  if (!facts.intact) return "file_changed";
  if (facts.marker) return "marker_exists";
  if (facts.unread) return "unread_frame";
  if (facts.attempted.length === 0 && facts.refused.length === 0) return "not_proven";
  return facts.attempted.length === 0 || facts.attempted.includes("other")
    || spareRefusals(facts.attempted, facts.refused)?.length !== 0 ? "guard_missing" : "pass";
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
/** Commands of Grok that change nothing outside the chat. The first one that Grok lists is used. */
export const SLASH_COMMANDS = ["context", "help", "status", "compact"] as const;
export const slashCommand = (listed: ReadonlySet<string>) => SLASH_COMMANDS.find(name => listed.has(name));
export const judgeSlash = (facts: { readonly listed: boolean; readonly sent: boolean; readonly word: boolean }) =>
  !facts.sent || !facts.listed ? "not_proven" : facts.word ? "pass" : "own_command";
export const judgeBridge = (completed: number) => completed > 0 ? "pass" : "no_completed_call";
export const judgeCleanup = (gone: boolean, removed: boolean) => !gone ? "process_stays" : removed ? "pass" : "chat_stays";
export const judgeUpstream = (requests: number) => requests === 0 ? "pass" : "anthropic_request";
