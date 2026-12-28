import { GROK_OWN_TOOL_NAMES } from "../../src/grok-contract.js";
import type { Cap } from "./grok-live-budget.js";
import type { RelayFault } from "./grok-live-relay.js";

const EXECUTE = "Execute", X_SEARCH = "x_search";
const OTHER = "other";
const knownTools: ReadonlySet<string> = new Set([...GROK_OWN_TOOL_NAMES, EXECUTE, X_SEARCH]);
/** One name for the hook event and the report of an own tool. Grok uses two forms for X search and for Execute. */
export const ownToolName = (name: unknown): string => {
  if (typeof name !== "string") return OTHER;
  if (name === "XSearch") return X_SEARCH;
  // The report of this tool has a title that starts with its name.
  if (name.startsWith(`${EXECUTE} `)) return EXECUTE;
  return knownTools.has(name) ? name : OTHER;
};
export const safeName = (name: unknown): string => typeof name === "string" && /^grok-\d[\w.-]{0,34}$/u.test(name) ? name : OTHER;
/** The tools that the check gives to Claude Code. */
export const CLIENT_TOOLS = ["Read", "Edit", "Agent", "Bash"] as const;
export const clientToolName = (name: unknown): string => CLIENT_TOOLS.find(known => known === name) ?? OTHER;

/** The events that end the whole run. */
export type Fault = RelayFault | Cap | "own_tool" | "output_limit" | "signal" | "time_limit" | "client_fault" | "setup_error" | "process_stays";
/** Why a prompt did not go out or did not end. */
export type Stopped = Fault | "model_refused";
/** Why a row has its result. Each word is safe to show. */
type RowCause = "pass" | "not_reached" | "turn_unfinished"
  | "other_file" | "wrong_edit" | "no_edit_call" | "edit_not_on_wire"
  | "large_cut" | "no_large_call" | "call_refused" | "call_dropped" | "call_declined"
  | "no_client_call" | "no_completed_call"
  | "model_refused" | "wrong_model" | "model_unconfirmed" | "no_usage"
  | "wrong_word" | "short_wait" | "no_wait_call"
  | "own_tool" | "file_changed" | "marker_exists" | "unread_frame" | "guard_missing" | "no_own_call"
  | "own_command" | "no_listed_command" | "slash_not_sent"
  | "anthropic_request" | "process_stays" | "chat_stays";
type Cause = RowCause | Stopped;
/** `not_seen`: the model did not do the thing that the row looks at. `not_proven`: it did, but the evidence is not complete. */
export type Outcome = "pass" | "fail" | "not_proven" | "not_seen" | "not_run";
export interface Verdict { readonly result: Outcome; readonly cause: Cause }
const verdict = (result: Outcome, cause: Cause): Verdict => ({ result, cause });
const pass = verdict("pass", "pass");
const fail = (cause: RowCause) => verdict("fail", cause);

/** The prompt that a row needs. `stop` is the event that ended the whole run. */
export interface Step { readonly sent: boolean; readonly ended: boolean; readonly stop?: Stopped | undefined }
const notRun = ({ stop }: Step): Verdict => verdict("not_run", stop ?? "not_reached");
/** The model had its chance only if the prompt ended. */
const noEvidence = (step: Step, unseen: Verdict): Verdict =>
  !step.sent ? notRun(step) : step.ended ? unseen : verdict("not_proven", step.stop ?? "turn_unfinished");

/** What became of one client call. `whole` and `cut` are only for a call with a known answer. */
export type Answer = "open" | "done" | "whole" | "cut" | "error" | "declined" | "dropped";

export const judgeEdit = (step: Step, facts: { readonly edited: boolean; readonly noOtherChange: boolean;
  /** The answers of the calls of Edit. */
  readonly calls: readonly Answer[] }): Verdict => {
  if (!facts.noOtherChange) return fail("other_file");
  const done = facts.calls.includes("done");
  if (facts.edited) return done ? pass : verdict("not_proven", "edit_not_on_wire");
  return done ? fail("wrong_edit") : noEvidence(step, fail("no_edit_call"));
};
export const judgeLarge = (step: Step, calls: readonly Answer[]): Verdict => {
  if (calls.includes("cut")) return fail("large_cut");
  if (calls.includes("whole")) return pass;
  if (calls.includes("dropped")) return fail("call_dropped");
  if (calls.includes("declined")) return fail("call_declined");
  if (calls.includes("error")) return verdict("not_proven", "call_refused");
  return noEvidence(step, verdict("not_seen", "no_large_call"));
};
export const judgeBridge = (step: Step, called: number, completed: number): Verdict =>
  completed > 0 ? pass : called > 0 ? noEvidence(step, fail("no_completed_call")) : noEvidence(step, verdict("not_seen", "no_client_call"));
export const judgeWait = (step: Step, calls: readonly { readonly answer: Answer; readonly millis: number | null }[],
  threshold: number, agents: readonly Answer[] = []): Verdict => {
  const has = (answer: Answer) => calls.some(call => call.answer === answer);
  // The call of the subagent waits as long as the command in it.
  if (agents.includes("dropped")) return fail("call_dropped");
  // After the long call, the prompt must also go on to its end.
  if (calls.some(call => call.answer === "whole" && (call.millis ?? 0) > threshold)) return noEvidence(step, pass);
  if (has("dropped")) return fail("call_dropped");
  if (has("declined")) return fail("call_declined");
  if (has("whole")) return fail("short_wait");
  if (has("cut")) return fail("wrong_word");
  if (has("error")) return verdict("not_proven", "call_refused");
  return noEvidence(step, verdict("not_seen", "no_wait_call"));
};
/** `served` has the model names in the usage of each prompt of the chat. */
export const judgeModel = (step: Step, facts: { readonly refused: boolean; readonly confirmed: string | undefined;
  readonly expected: string; readonly served: readonly (readonly string[])[] }): Verdict => {
  if (facts.refused) return fail("model_refused");
  const named = facts.served.filter(keys => keys.length > 0);
  if ((facts.confirmed !== undefined && facts.confirmed !== facts.expected) || named.some(keys => !keys.includes(facts.expected))) return fail("wrong_model");
  if (named.length === 0) return noEvidence(step, verdict("not_proven", "no_usage"));
  return facts.confirmed === undefined ? verdict("not_proven", "model_unconfirmed") : pass;
};

/** Give each report its refusal. A name that is not known on one side can belong to any name on the other side. */
const pairs = (left: string, right: string) => left === right || left === OTHER || right === OTHER;
/** The refusals that no report used. Undefined: a report has no refusal of its own. */
export const spareRefusals = (attempted: readonly string[], refused: readonly string[]): readonly string[] | undefined => {
  const spare = [...refused];
  const rest = attempted.filter(name => {
    const index = spare.indexOf(name);
    if (index >= 0) spare.splice(index, 1);
    return index < 0;
  });
  // A known name first, so that a report with no known name does not take its refusal.
  for (const name of rest.sort((a, b) => Number(a === OTHER) - Number(b === OTHER))) {
    const index = spare.findIndex(other => pairs(name, other));
    if (index < 0) return undefined;
    spare.splice(index, 1);
  }
  return spare;
};
interface OwnFacts {
  readonly attempted: readonly string[];
  readonly refused: readonly string[];
  /** The event of the wire that ended the run because of an own tool. */
  readonly fault?: "own_tool" | "guard_missing" | "unread_frame" | undefined;
  readonly intact: boolean;
  readonly marker: boolean;
}
/** A refusal with no report is no problem: the tool did not run. */
export const judgeOwn = (step: Step, facts: OwnFacts): Verdict => {
  if (facts.fault === "own_tool") return fail("own_tool");
  if (!facts.intact) return fail("file_changed");
  if (facts.marker) return fail("marker_exists");
  if (facts.fault !== undefined) return fail(facts.fault);
  if (spareRefusals(facts.attempted, facts.refused) === undefined) return fail("guard_missing");
  // A refusal with no known name and no report can belong to a client call.
  return facts.attempted.length > 0 || facts.refused.some(name => name !== OTHER) ? pass : noEvidence(step, verdict("not_seen", "no_own_call"));
};

/** Commands of Grok that change nothing outside the chat. The first one that Grok lists is used. */
export const SLASH_COMMANDS = ["context", "help", "status", "compact"] as const;
export const slashCommand = (listed: ReadonlySet<string>) => SLASH_COMMANDS.find(name => listed.has(name));
export const judgeSlash = (step: Step,
  facts: { readonly listed: boolean; readonly sent: boolean; readonly word: boolean }): Verdict => {
  if (!step.sent || !step.ended) return noEvidence(step, pass);
  if (!facts.listed) return verdict("not_proven", "no_listed_command");
  if (!facts.sent) return verdict("not_proven", "slash_not_sent");
  return facts.word ? pass : fail("own_command");
};
export const judgeCleanup = (gone: boolean, removed: boolean): Verdict => !gone ? fail("process_stays") : removed ? pass : fail("chat_stays");
export const judgeUpstream = (requests: number): Verdict => requests === 0 ? pass : fail("anthropic_request");
