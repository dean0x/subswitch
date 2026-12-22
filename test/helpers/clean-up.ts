import type { TestContext } from "node:test";

type Context = Pick<TestContext, "after">;
type Step = () => unknown;
const stepsOf = new WeakMap<Context, Step[]>();

/**
 * Run the newest step first, so a relay closes before the removal of its folder. Run each step, also after a fault.
 * Node runs `t.after` hooks oldest first, and skips the rest after a fault.
 */
export const cleanUp = (t: Context, step: Step): void => {
  const known = stepsOf.get(t);
  if (known !== undefined) { known.push(step); return; }
  const steps = [step];
  stepsOf.set(t, steps);
  t.after(async () => {
    const faults: unknown[] = [];
    for (const run of steps.toReversed()) {
      try { await run(); }
      catch (fault) { faults.push(fault); }
    }
    if (faults.length > 0) throw new AggregateError(faults, `Clean-up faults: ${faults.map(String).join("; ")}`);
  });
};
