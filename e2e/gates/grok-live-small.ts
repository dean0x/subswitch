/** The small mode of the Grok live check: a slash text in the first and in a later message, then the long wait. */
import type { GrokFakeStep } from "../../test/helpers/grok-fake-acp.js";
import type { Project } from "./grok-live-client.js";
import { judgeSmallWait, type Step } from "./grok-live-facts.js";
import type { Turn } from "./grok-live-wire.js";

export const SMALL_ROWS = ["slash_first", "slash_later", "wait", "anthropic", "cleanup"] as const;
export const SMALL_ORDER = ["slash_first", "slash_later", "wait"] as const;
/** Two commands that the live program listed. */
export const SMALL_COMMANDS = { slash_first: "compact", slash_later: "context" } as const;

export interface SmallScript {
  readonly first?: (project: Project) => readonly GrokFakeStep[];
  readonly later?: (project: Project) => readonly GrokFakeStep[];
  readonly wait?: (project: Project) => readonly GrokFakeStep[];
  /** The steps of the chat that starts after the program closed the call. */
  readonly renewed?: (project: Project) => readonly GrokFakeStep[];
}
/** The prompts of the fake program: of the first chat, and of a new chat after a closed call. */
export const smallSteps = (project: Project, script: SmallScript) => {
  const { command, word, slashWord, laterWord } = project;
  const call = { do: "call", tool: "Bash", input: { command, description: "Read the probe word" } } as const;
  return {
    first: [script.first?.(project) ?? [{ do: "say", text: slashWord }], script.later?.(project) ?? [{ do: "say", text: laterWord }],
      script.wait?.(project) ?? [call, { do: "say", text: word }]],
    renewed: [script.renewed?.(project) ?? [{ do: "say", text: word }]],
  } satisfies Record<string, readonly (readonly GrokFakeStep[])[]>;
};

/** A turn whose chat lost its call before the prompt had a reply. It has no usage. */
export const lostTurn = (turn: Turn): boolean => !turn.ended && turn.tools.some(call =>
  call.probe === "wait" && (call.answer === "dropped" || call.answer === "declined" || call.lost !== undefined));

export const smallWait = (step: Step, turns: readonly Turn[], facts: { readonly word: boolean; readonly bash: { readonly calls: number; readonly runs: number };
  readonly starts: number; readonly resultNotUsed: number; readonly processExited: number; readonly waited: number; readonly threshold: number }) => {
  const calls = turns.flatMap(turn => turn.tools.filter(call => call.probe === "wait"));
  const { verdict, path, newChatCause } = judgeSmallWait(step, { word: facts.word, bashCalls: facts.bash.calls, bashRuns: facts.bash.runs,
    starts: facts.starts, resultNotUsed: facts.resultNotUsed > 0, processExited: facts.processExited > 0, waited: facts.waited,
    threshold: facts.threshold, calls: calls.flatMap(({ answer, millis, lost, stillRan }) => answer === null ? [] : [{ answer, millis, lost, stillRan }]) });
  const lost = calls.find(call => call.answer === "dropped" || call.answer === "declined" || call.lost !== undefined);
  const signs = calls.flatMap(call => call.signs === undefined ? [] : [call.signs]);
  return { verdict, report: { waitPath: path, newChatCause, waitedMs: Math.round(facts.waited),
    droppedAfterMs: path === "new_chat" ? lost?.millis ?? null : null,
    resultNotUsed: facts.resultNotUsed, processExited: facts.processExited, bashUse: facts.bash,
    signs: { eventStream: signs.some(row => row.eventStream), progressToken: signs.some(row => row.progressToken),
      progress: signs.reduce((sum, row) => sum + row.progress, 0), comment: signs.reduce((sum, row) => sum + row.comment, 0) } } };
};
