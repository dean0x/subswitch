export const LIMITS = { starts: 2, prompts: 4, modelCalls: 40, totalMs: 1_200_000,
  turnMs: 90_000, waitMs: 960_000, holdMs: 605_000, hookSeconds: 900,
  bytes: 4 * 1024 * 1024, versions: 2, selfTests: 12 } as const;
export type Cap = "starts_cap" | "prompts_cap" | "model_calls_cap" | "versions_cap" | "selfTests_cap";

type Meter = { estimate: number; exact: number };
export const createBudget = (stop: (reason: Cap) => void) => {
  const counts = { starts: 0, prompts: 0, versions: 0, selfTests: 0 };
  const meters: Meter[] = [];
  let stopped = false;
  const halt = (reason: Cap): false => {
    if (!stopped) { stopped = true; stop(reason); }
    return false;
  };
  const modelCalls = () => meters.reduce((sum, { estimate, exact }) => sum + Math.max(estimate, exact), 0);
  const check = () => { if (modelCalls() >= LIMITS.modelCalls) halt("model_calls_cap"); };
  const admit = (kind: keyof typeof counts): boolean => {
    if (stopped) return false;
    if (counts[kind] >= LIMITS[kind]) return halt(`${kind}_cap`);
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
