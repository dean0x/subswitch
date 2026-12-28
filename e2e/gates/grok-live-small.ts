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

/** A turn that the program left open when it closed its call. It has no reply, so it has no usage. */
export const closedCall = (turn: Turn): boolean => !turn.ended && turn.tools.some(call => call.answer === "dropped");

export const smallWait = (step: Step, turns: readonly Turn[], facts: { readonly word: boolean; readonly bash: { readonly calls: number; readonly runs: number };
  readonly starts: number; readonly resultNotUsed: number; readonly waited: number; readonly threshold: number }) => {
  const calls = turns.flatMap(turn => turn.tools.filter(call => call.probe === "wait"));
  const { verdict, path } = judgeSmallWait(step, { word: facts.word, bashCalls: facts.bash.calls, bashRuns: facts.bash.runs, starts: facts.starts,
    dropLogged: facts.resultNotUsed > 0, waited: facts.waited, threshold: facts.threshold,
    calls: calls.flatMap(({ answer, millis }) => answer === null ? [] : [{ answer, millis }]) });
  const signs = calls.flatMap(call => call.signs === undefined ? [] : [call.signs]);
  return { verdict, report: { waitPath: path, waitedMs: Math.round(facts.waited), droppedAfterMs: calls.find(call => call.answer === "dropped")?.millis ?? null,
    resultNotUsed: facts.resultNotUsed, bashUse: facts.bash,
    signs: { eventStream: signs.some(row => row.eventStream), progressToken: signs.some(row => row.progressToken),
      progress: signs.reduce((sum, row) => sum + row.progress, 0), comment: signs.reduce((sum, row) => sum + row.comment, 0) } } };
};
