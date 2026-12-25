import { createBudget, LIVE_CAPS, type Budget, type Caps, type RunCalls } from "./cursor-live-guard.js";
import { LIVE_MODEL, prepareScenario, SCENARIO_IDS, type Scenario, type WorkId } from "./cursor-live-scenarios.js";
import { OTHER_MODELS, prepareWork } from "./cursor-live-work.js";

export type LivePart = 1 | 2;
type Prepare = (folder: string) => Promise<Scenario>;

/** One row of the check. All sessions of a row share its caps and its time. */
export interface ScenarioPlan {
  readonly id: Scenario["id"];
  readonly timeoutMs: number;
  /** The most requests of one Claude Code session to the relay. */
  readonly requests: number;
  readonly budget: (whole: Budget) => Budget;
  readonly sessions: readonly Prepare[];
}
export interface PartPlan {
  /** Each part has its own go file and its own phrase, so a go of one part never starts the other part. */
  readonly goFile: string;
  readonly phrase: string;
  readonly timeoutMs: number;
  readonly budget: () => Budget;
  readonly scenarios: readonly ScenarioPlan[];
}

const MINUTE_MS = 60_000;
export const GO_FILE = "cursor-live.go";
export const WORK_CAPS: Caps = { sends: 18, modelCalls: 110 };

interface WorkRow { readonly caps: Caps; readonly run: RunCalls; readonly minutes?: number; readonly requests?: number; readonly sessions?: readonly Prepare[] }
/** The caps of each scenario of part 2, in the order of the run. */
export const WORK_ROWS: Readonly<Record<WorkId, WorkRow>> = {
  E1: { caps: { sends: 2, modelCalls: 10 }, run: { most: 8, least: 2 } },
  E2: { caps: { sends: 4, modelCalls: 14 }, run: { most: 5, least: 2 } },
  E3: { caps: { sends: 2, modelCalls: 6 }, run: { most: 3, least: 2 } },
  L6: { caps: { sends: 2, modelCalls: 14 }, run: { most: 7, least: 4 } },
  L5: { caps: { sends: 3, modelCalls: 44 }, run: { most: 40, least: 4 }, minutes: 12, requests: 60 },
  // The plan can refuse one of these models, so they come last.
  L4: { caps: { sends: 3, modelCalls: 12 }, run: { most: 4, least: 2 }, sessions: OTHER_MODELS.map((model): Prepare => (folder) => prepareWork("L4", folder, model)) },
};

export const LIVE_PARTS: Readonly<Record<LivePart, PartPlan>> = {
  1: {
    goFile: GO_FILE, timeoutMs: 15 * MINUTE_MS, budget: createBudget,
    phrase: `start the Cursor live check: ${LIVE_CAPS.sends} sends, ${LIVE_CAPS.modelCalls} model calls, ${LIVE_MODEL}, low effort`,
    scenarios: SCENARIO_IDS.map((id) => ({ id, timeoutMs: 4 * MINUTE_MS, requests: 24, budget: (whole) => whole,
      sessions: [(folder) => prepareScenario(id, folder)] })),
  },
  2: {
    goFile: "cursor-live-part2.go", timeoutMs: 40 * MINUTE_MS, budget: () => createBudget(WORK_CAPS, { most: 40, least: 2 }),
    phrase: `start the Cursor live check part 2: ${WORK_CAPS.sends} sends, ${WORK_CAPS.modelCalls} model calls, cursor models, low effort`,
    scenarios: (Object.entries(WORK_ROWS) as [WorkId, WorkRow][]).map(([id, { caps, run, minutes = 5, requests = 24, sessions }]) => ({
      id, timeoutMs: minutes * MINUTE_MS, requests, budget: (whole) => createBudget(caps, run, whole),
      sessions: sessions ?? [(folder) => prepareWork(id, folder)] })),
  },
};
