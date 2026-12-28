export const LIMITS = { starts: 2, prompts: 4, modelCalls: 40, totalMs: 1_200_000,
  turnMs: 150_000, waitMs: 960_000, holdMs: 605_000, hookSeconds: 900,
  bytes: 4 * 1024 * 1024, versions: 2, selfTests: 12 } as const;
/** The small mode: two slash messages, then the long wait. */
export const SMALL_LIMITS = { ...LIMITS, modelCalls: 12, totalMs: 960_000, turnMs: 90_000, waitMs: 750_000 } as const;
/** The time values of one run. `threshold` is the least time of the wait command that proves the long wait. */
export interface RunTimes { readonly hold: number; readonly threshold: number; readonly total: number; readonly turn: number; readonly wait: number;
  readonly reply: number }
const LIVE_TIMES: RunTimes = { hold: LIMITS.holdMs, threshold: 600_000, total: LIMITS.totalMs, turn: LIMITS.turnMs, wait: LIMITS.waitMs, reply: LIMITS.waitMs };
const SMALL_TIMES: RunTimes = { hold: SMALL_LIMITS.holdMs, threshold: 600_000, total: SMALL_LIMITS.totalMs, turn: SMALL_LIMITS.turnMs,
  wait: SMALL_LIMITS.waitMs, reply: SMALL_LIMITS.waitMs };
const SHORT_TIMES: RunTimes = { hold: 100, threshold: 50, total: 24_000, turn: 18_000, wait: 18_000, reply: 15_000 };
/** The hold is long enough for the fake program to close the call before the result, and for a sign of life. */
const SHORT_SMALL_TIMES: RunTimes = { ...SHORT_TIMES, hold: 1_500, threshold: 1_000 };
/** Only a rehearsal can have the short times. */
export const runTimes = (dry: boolean, fullWait = false, small = false): RunTimes => {
  if (dry && !fullWait) return small ? SHORT_SMALL_TIMES : SHORT_TIMES;
  return small ? SMALL_TIMES : LIVE_TIMES;
};

export type Cap = "starts_cap" | "prompts_cap" | "model_calls_cap" | "versions_cap" | "selfTests_cap";

/** Lower caps for a rehearsal. A value above the fixed cap has no effect. */
export type LowerCaps = Partial<Record<"starts" | "prompts" | "modelCalls", number>>;

type Meter = { estimate: number; exact: number };
type FixedCaps = Readonly<Record<"starts" | "prompts" | "modelCalls" | "versions" | "selfTests", number>>;
export const createBudget = (stop: (reason: Cap) => void, lower: LowerCaps = {}, fixed: FixedCaps = LIMITS) => {
  const lowest = (kind: keyof LowerCaps) => Math.min(fixed[kind], lower[kind] ?? fixed[kind]);
  const caps = { ...fixed, starts: lowest("starts"), prompts: lowest("prompts"), modelCalls: lowest("modelCalls") };
  const counts = { starts: 0, prompts: 0, versions: 0, selfTests: 0 };
  const meters: Meter[] = [];
  let stopped = false;
  const halt = (reason: Cap): false => {
    if (!stopped) { stopped = true; stop(reason); }
    return false;
  };
  const modelCalls = () => meters.reduce((sum, { estimate, exact }) => sum + Math.max(estimate, exact), 0);
  const check = () => { if (modelCalls() >= caps.modelCalls) halt("model_calls_cap"); };
  const admit = (kind: keyof typeof counts): boolean => {
    if (stopped) return false;
    if (counts[kind] >= caps[kind]) return halt(`${kind}_cap`);
    counts[kind]++;
    return true;
  };
  return {
    admit,
    begin: (): Meter | undefined => {
      if (!admit("prompts")) return undefined;
      const meter = { estimate: 1, exact: 0 };
      meters.push(meter);
      check();
      return stopped ? undefined : meter;
    },
    decision: (meter: Meter | undefined) => { if (meter !== undefined) { meter.estimate++; check(); } },
    finish: (meter: Meter | undefined, exact: number) => { if (meter !== undefined) { meter.exact = exact; check(); } },
    counts: () => ({ ...counts, modelCalls: modelCalls() }),
  };
};
