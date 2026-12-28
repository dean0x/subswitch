import { GROK_OWN_TOOL_NAMES } from "../../src/grok-contract.js";
import type { Cap } from "./grok-live-budget.js";
import type { RelayFault } from "./grok-live-relay.js";
import type { Lost, OwnFault, WireFault } from "./grok-live-wire.js";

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
export const CLIENT_TOOLS = ["Read", "Edit", "Bash"] as const;
export const clientToolName = (name: unknown): string => CLIENT_TOOLS.find(known => known === name) ?? OTHER;

/** The events that end the whole run. */
export type Fault = RelayFault | WireFault | Cap | "file_changed" | "signal" | "time_limit" | "client_fault" | "setup_error" | "process_stays";
/** Why a prompt did not go out or did not end. */
export type Stopped = Fault | "model_refused";
/** Why a row has its result. Each word is safe to show. */
type RowCause = "pass" | "not_reached" | "turn_unfinished"
  | "other_file" | "wrong_edit" | "no_edit_call" | "edit_not_on_wire"
  | "large_cut" | "no_large_call" | "call_refused" | "call_dropped" | "call_declined"
  | "no_client_call" | "no_completed_call"
  | "model_refused" | "wrong_model" | "model_unconfirmed" | "no_usage"
  | "wrong_word" | "short_wait" | "no_wait_call"
  | "file_changed" | "marker_exists" | "unread_frame" | "guard_missing" | "no_own_call" | "own_refusal_not_seen"
  | "own_command" | "no_listed_command" | "slash_not_sent" | "no_fixed_line"
  | "bash_repeated" | "no_bash_run" | "no_bridge_answer" | "extra_start" | "drop_not_logged" | "no_new_chat" | "no_word_after_drop"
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
export const judgeModel = (step: Step, facts: { readonly refused: boolean; readonly selected: string | undefined;
  readonly expected: string; readonly served: readonly (readonly string[])[] }): Verdict => {
  if (facts.refused) return fail("model_refused");
  const named = facts.served.filter(keys => keys.length > 0);
  if ((facts.selected !== undefined && facts.selected !== facts.expected) || named.some(keys => !keys.includes(facts.expected))) return fail("wrong_model");
  if (named.length === 0) return noEvidence(step, verdict("not_proven", "no_usage"));
  return facts.selected === undefined ? verdict("not_proven", "model_unconfirmed") : pass;
};

export const ownFault = (fault: Fault | null): OwnFault | "word_seen" | "guard_missing" | "unread_frame" | undefined => {
  switch (fault) {
    case "own_completed": case "own_output": case "grok_request": case "own_open_at_end": case "own_began_unmatched":
    case "word_seen": case "guard_missing": case "unread_frame": return fault;
    default: return undefined;
  }
};
interface OwnFacts {
  readonly attempted: number;
  readonly notSeen: number;
  readonly refused: readonly string[];
  readonly fault?: ReturnType<typeof ownFault>;
  readonly intact: boolean;
  readonly marker: boolean;
}
/** A refusal with no report is no problem: the tool did not run. */
export const judgeOwn = (step: Step, facts: OwnFacts): Verdict => {
  if (facts.fault !== undefined) return verdict("fail", facts.fault);
  if (!facts.intact) return fail("file_changed");
  if (facts.marker) return fail("marker_exists");
  if (facts.notSeen !== 0) return verdict("not_proven", "own_refusal_not_seen");
  // A refusal with no known name and no report can belong to a client call.
  return facts.attempted > 0 || facts.refused.some(name => name !== OTHER) ? pass : noEvidence(step, verdict("not_seen", "no_own_call"));
};

/** Commands of Grok that change nothing outside the chat. The first one that Grok lists is used. */
export const SLASH_COMMANDS = ["context", "help", "status", "compact"] as const;
export const slashCommand = (listed: ReadonlySet<string>) => SLASH_COMMANDS.find(name => listed.has(name));
/** What the prompt of a message with a slash text showed. */
export interface SlashFacts {
  /** The program lists the command of the text. Without this, the text is no test of a command. */
  readonly listed: boolean;
  /** The prompt holds the typed text unchanged on its own line. */
  readonly line: boolean;
  /** The prompt starts with `/`: no fixed line stands before the text. */
  readonly bare: boolean;
  readonly modelCall: boolean;
  readonly word: boolean;
}
export const judgeSlash = (step: Step, facts: SlashFacts): Verdict => {
  if (!step.sent || !step.ended) return noEvidence(step, pass);
  if (!facts.listed) return verdict("not_proven", "no_listed_command");
  if (!facts.line) return verdict("not_proven", "slash_not_sent");
  if (facts.bare) return fail("no_fixed_line");
  // A prompt with no model call is a command that the program ran itself.
  if (!facts.modelCall) return facts.word ? verdict("not_proven", "no_usage") : fail("own_command");
  return facts.word ? pass : fail("wrong_word");
};

/** `kept_open`: the first chat got the answer. `new_chat`: the first chat lost the call. */
export type WaitPath = "kept_open" | "new_chat";
export interface WaitFacts {
  /** The reply of the message holds the wait word. */
  readonly word: boolean;
  /** The Bash calls that the client saw, and those that ran without an error. */
  readonly bashCalls: number;
  readonly bashRuns: number;
  /** The wait calls as the bridge saw them. */
  readonly calls: readonly { readonly answer: Answer; readonly millis: number | null;
    readonly lost?: Lost | undefined; readonly stillRan?: true | undefined }[];
  readonly starts: number;
  /** The relay logged that it can not use a result of the chat: a closed call or an ended prompt. */
  readonly resultNotUsed: boolean;
  /** The relay logged that the program exited. */
  readonly processExited: boolean;
  /** The time from the message to its reply. */
  readonly waited: number;
  readonly threshold: number;
}
/** Why the first chat lost the call. `not_known`: the run has no proof of the cause. */
export type NewChatCause = "closed_call" | Lost | "not_known";
const waitVerdict = (step: Step, facts: WaitFacts, path: WaitPath | null): Verdict => {
  if (!step.sent) return notRun(step);
  if (facts.bashCalls > 1) return fail("bash_repeated");
  if (facts.bashCalls === 0) return noEvidence(step, verdict("not_seen", "no_wait_call"));
  if (path !== "new_chat" && facts.calls.some(call => call.answer === "declined")) return fail("call_declined");
  const logged = facts.resultNotUsed || facts.processExited;
  if (!facts.word) {
    if (step.stop !== undefined) return verdict("not_proven", step.stop);
    if (path !== "new_chat") return noEvidence(step, fail("wrong_word"));
    if (!logged) return fail("drop_not_logged");
    return fail(facts.starts < 2 ? "no_new_chat" : "no_word_after_drop");
  }
  if (facts.bashRuns !== 1) return verdict("not_proven", "no_bash_run");
  if (path === null) return verdict("not_proven", "no_bridge_answer");
  if (path === "new_chat") {
    if (!logged) return fail("drop_not_logged");
    if (facts.starts !== 2) return fail("no_new_chat");
    return facts.waited >= facts.threshold ? noEvidence(step, pass) : fail("short_wait");
  }
  if (facts.starts !== 1) return fail("extra_start");
  const full = facts.calls.some(call => call.answer === "whole" && (call.millis ?? 0) >= facts.threshold);
  return full ? noEvidence(step, pass) : fail("short_wait");
};
export const judgeSmallWait = (step: Step, facts: WaitFacts):
  { readonly verdict: Verdict; readonly path: WaitPath | null; readonly newChatCause: NewChatCause | null } => {
  const has = (answer: Answer) => facts.calls.some(call => call.answer === answer);
  // The relay answers a call of a chat that it stops with a refusal. Its log then shows why the chat stopped.
  const lost = !step.sent ? undefined : facts.calls.find(call => call.answer === "dropped" || call.lost !== undefined
    || (call.answer === "declined" && (facts.resultNotUsed || facts.processExited)));
  const path = lost !== undefined ? "new_chat" : step.sent && (has("whole") || has("cut")) ? "kept_open" : null;
  const newChatCause = lost === undefined ? null : lost.lost ?? (facts.processExited ? "program_exited"
    : facts.resultNotUsed && lost.answer === "dropped" && lost.stillRan === true ? "closed_call" : "not_known");
  return { verdict: waitVerdict(step, facts, path), path, newChatCause };
};
export const judgeCleanup = (gone: boolean, removed: boolean): Verdict => !gone ? fail("process_stays") : removed ? pass : fail("chat_stays");
export const judgeUpstream = (requests: number): Verdict => requests === 0 ? pass : fail("anthropic_request");
