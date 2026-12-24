import type { AcpSessionUsage } from "./acp-conversation.js";
import { ACP_TOKEN_BYTES, type AcpUsage } from "./acp-usage.js";
import type { CursorHostToParent } from "./cursor-host-protocol.js";

/** The raw counts of the SDK. The input includes the cache reads and the cache writes. */
type CursorCounts = Extract<CursorHostToParent, { kind: "usage" }>["counts"];

/** The output of one reply. The covered part is in a count of the SDK. */
interface ReplyOutput {
  readonly counted: number;
  readonly visibleBytes: number;
  readonly coveredBytes: number;
  readonly hiddenBytes: number;
}
interface RunCounts {
  readonly sum: CursorCounts;
  /** No count of this run had a negative part. */
  readonly valid: boolean;
  readonly countedSteps: number;
  readonly lastStep: number;
  readonly finishedStep: number;
  /** A model call started, and no count or output of it is here. */
  readonly callOpen: boolean;
  readonly record?: AcpSessionUsage & Required<Pick<AcpSessionUsage, "cacheReadTokens" | "cacheWriteTokens">>;
}

const NO_OUTPUT: ReplyOutput = { counted: 0, visibleBytes: 0, coveredBytes: 0, hiddenBytes: 0 };
const NO_COUNTS: CursorCounts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const NEW_RUN: RunCounts = { sum: NO_COUNTS, valid: true, countedSteps: 0, lastStep: 0, finishedStep: 0, callOpen: true };

const tokensOf = (bytes: number): number => Math.ceil(bytes / ACP_TOKEN_BYTES);
const openBytes = ({ visibleBytes, coveredBytes, hiddenBytes }: ReplyOutput): number => visibleBytes - coveredBytes + hiddenBytes;
const newInput = ({ input, cacheRead, cacheWrite }: CursorCounts): number => input - cacheRead - cacheWrite;
const add = (a: CursorCounts, b: CursorCounts): CursorCounts => ({
  input: a.input + b.input, output: a.output + b.output,
  cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite,
});

/**
 * The numbers of one chat. The count of a model call comes only after its tools end, so each number is
 * the last count and an estimate of all bytes after it.
 */
export const createCursorSessionUsage = (toolBytes: number, carriedTokens: number) => {
  let spentBefore = carriedTokens;
  /** The size of the context at the last count, and the bytes that came after it. */
  let contextTokens = 0;
  let inputBytes = 0;
  let finishedOutputBytes = 0;
  /** The results of the last finished step. The count of that step does not include them. */
  let resultBytes = 0;
  let unsentBytes = toolBytes;
  /** The engine asks for the numbers of a reply before the run gets its input. */
  let inputWaits = true;
  let output = NO_OUTPUT;
  /** The reply that ended with tool calls. The engine reads its last numbers after the window closes. */
  let toolReply: ReplyOutput | undefined;
  let run: RunCounts | undefined;

  const outputBytes = (): number => finishedOutputBytes + openBytes(output);
  const context = (): number => contextTokens + tokensOf(inputBytes + outputBytes());

  const readRecord = (counts: RunCounts, completed: boolean, total?: CursorCounts): NonNullable<RunCounts["record"]> => {
    // The total has each model call of the run, so it replaces the sum.
    const known = total ?? counts.sum;
    const rest = total === undefined ? { input: tokensOf(inputBytes), output: tokensOf(outputBytes()) } : { input: 0, output: 0 };
    const exact = newInput(known) >= 0 && (total !== undefined || (completed && counts.valid && !counts.callOpen
      && counts.countedSteps === counts.lastStep && rest.output === 0));
    return {
      inputTokens: Math.max(0, newInput(known)) + rest.input, outputTokens: known.output + rest.output,
      cacheReadTokens: known.cacheRead, cacheWriteTokens: known.cacheWrite, source: exact ? "acp" : "estimate",
    };
  };
  /** All tokens of the chat, with no cache reads. */
  const spent = (): number => {
    if (run === undefined) return spentBefore;
    const { inputTokens, outputTokens, cacheWriteTokens } = run.record ?? readRecord(run, false);
    return spentBefore + inputTokens + outputTokens + cacheWriteTokens;
  };

  return {
    spent,
    lastStep: (): number => run?.lastStep ?? 0,
    runOutput: (): number => run === undefined ? 0 : run.sum.output + tokensOf(outputBytes()),
    /** Call this before the engine asks for the first numbers of a new prompt. */
    expectPrompt(): void {
      contextTokens = context();
      inputBytes = 0;
      finishedOutputBytes = 0;
      output = NO_OUTPUT;
      toolReply = undefined;
      inputWaits = true;
    },
    startRun(promptBytes: number): void {
      spentBefore = spent();
      run = NEW_RUN;
      inputBytes = promptBytes + unsentBytes;
      unsentBytes = 0;
      inputWaits = false;
    },
    endRun(completed: boolean, total?: CursorCounts): void {
      if (run !== undefined) run = { ...run, record: readRecord(run, completed, total) };
    },
    /** Text and tool input. The engine counts the same bytes. */
    visible(bytes: number): void { output = { ...output, visibleBytes: output.visibleBytes + bytes }; },
    hidden(bytes: number): void { output = { ...output, hiddenBytes: output.hiddenBytes + bytes }; },
    startStep(step: number): void {
      if (run !== undefined) run = { ...run, lastStep: Math.max(run.lastStep, step) };
    },
    /** The call window is closed. All output from now on belongs to the next reply. */
    finishStep(step: number): void {
      if (run !== undefined) run = { ...run, finishedStep: step };
      finishedOutputBytes += openBytes(output);
      resultBytes = 0;
      toolReply = output;
      output = NO_OUTPUT;
    },
    answered(bytes: number): void {
      toolReply = undefined;
      inputBytes += bytes;
      resultBytes += bytes;
      if (run !== undefined) run = { ...run, callOpen: true };
    },
    counted(step: number, counts: CursorCounts): void {
      if (run === undefined) return;
      const ofThisReply = step > run.finishedStep;
      run = {
        ...run, sum: add(run.sum, counts), valid: run.valid && newInput(counts) >= 0,
        countedSteps: run.countedSteps + 1, lastStep: Math.max(run.lastStep, step), callOpen: run.callOpen && !ofThisReply,
      };
      contextTokens = counts.input + counts.output;
      finishedOutputBytes = 0;
      inputBytes = ofThisReply ? 0 : resultBytes;
      if (ofThisReply) {
        output = { ...output, counted: output.counted + counts.output, coveredBytes: output.visibleBytes, hiddenBytes: 0 };
      }
    },
    /** The input is the size of the context now, cached tokens included. */
    reply(estimate: AcpUsage): AcpUsage {
      // A reply with a tool call has output. So no output means that the engine starts the reply after it.
      const resultsWait = toolReply !== undefined && estimate.outputTokens === 0;
      const { counted, coveredBytes, hiddenBytes } = resultsWait ? output : toolReply ?? output;
      const waits = inputWaits || resultsWait;
      const outputTokens = counted + Math.max(0, estimate.outputTokens - tokensOf(coveredBytes)) + tokensOf(hiddenBytes);
      return {
        inputTokens: context() + (waits ? tokensOf(unsentBytes) + estimate.inputTokens : 0), outputTokens,
        source: !waits && outputTokens === counted && inputBytes + outputBytes() === 0 ? "acp" : "estimate",
      };
    },
    final: (estimate: AcpUsage): AcpSessionUsage => run === undefined ? estimate : run.record ?? readRecord(run, false),
  };
};
export type CursorSessionUsage = ReturnType<typeof createCursorSessionUsage>;
