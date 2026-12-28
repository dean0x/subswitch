export const LIMITS = { starts: 2, prompts: 4, modelCalls: 40, totalMs: 1_200_000,
  turnMs: 150_000, waitMs: 960_000, holdMs: 605_000, hookSeconds: 900,
  bytes: 4 * 1024 * 1024, versions: 2, selfTests: 12 } as const;
/** The time values of one run. `threshold` is the least time of the wait command that proves the long wait. */
export interface RunTimes { readonly hold: number; readonly threshold: number; readonly total: number; readonly turn: number; readonly wait: number;
  readonly reply: number }
const LIVE_TIMES: RunTimes = { hold: LIMITS.holdMs, threshold: 600_000, total: LIMITS.totalMs, turn: LIMITS.turnMs, wait: LIMITS.waitMs, reply: LIMITS.waitMs };
const SHORT_TIMES: RunTimes = { hold: 100, threshold: 50, total: 24_000, turn: 18_000, wait: 18_000, reply: 15_000 };
/** Only a rehearsal can have the short times. */
export const runTimes = (dry: boolean, fullWait = false): RunTimes => dry && !fullWait ? SHORT_TIMES : LIVE_TIMES;

export type Cap = "starts_cap" | "prompts_cap" | "model_calls_cap" | "versions_cap" | "selfTests_cap";

/** Lower caps for a rehearsal. A value above the fixed cap has no effect. */
export type LowerCaps = Partial<Record<"starts" | "prompts" | "modelCalls", number>>;

type Meter = { estimate: number; exact: number };
export const createBudget = (stop: (reason: Cap) => void, lower: LowerCaps = {}) => {
  const lowest = (kind: keyof LowerCaps) => Math.min(LIMITS[kind], lower[kind] ?? LIMITS[kind]);
  const caps = { ...LIMITS, starts: lowest("starts"), prompts: lowest("prompts"), modelCalls: lowest("modelCalls") };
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
