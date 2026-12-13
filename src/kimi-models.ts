import { EFFORTS, type Effort } from "./effort.js";

// The Kimi CLI declares these effort values and default (checked 2026-12-13).
export const KIMI_EFFORT_IDS = { low: "low", high: "high", max: "max" } as const satisfies Partial<Record<Effort, Effort>>;
export const KIMI_EFFORTS: readonly Effort[] = EFFORTS.filter(effort => Object.hasOwn(KIMI_EFFORT_IDS, effort));
export const KIMI_DEFAULT_EFFORT = KIMI_EFFORT_IDS.high;

/** One Kimi Code model. A family gives the model a short routing name. */
export interface KimiModel {
  readonly id: string;
  readonly family?: string;
  readonly gen?: readonly number[];
  readonly retired?: boolean;
  /** The effort values the model takes. Empty when the model has fixed thinking. */
  readonly reasoningEfforts: readonly string[];
}

// Source: https://www.kimi.com/code/docs/en/kimi-code/models.html (2026-10-28).
// The HTTP probes for kimi-for-coding passed on 2026-11-29.
// On 2026-12-06, k3.1-pro passed the live check. The account plan refused k3.1-pro-highspeed.
// No other model had a live check.
export const KIMI_MODELS: readonly KimiModel[] = [
  { id: "k3.1-pro", family: "kimi", gen: [3, 1], reasoningEfforts: KIMI_EFFORTS },
  { id: "k3.1-pro-highspeed", family: "kimi-highspeed", gen: [3, 1], reasoningEfforts: KIMI_EFFORTS },
  // https://www.kimi.com/code/docs/en/kimi-code/models.html (checked 2026-12-12): both leave the plan on 2026-12-18.
  { id: "k3", family: "kimi", gen: [3], reasoningEfforts: KIMI_EFFORTS, retired: true },
  { id: "k3-256k", reasoningEfforts: KIMI_EFFORTS, retired: true },
  { id: "kimi-for-coding", reasoningEfforts: KIMI_EFFORTS },
  // The Highspeed coding model has fixed thinking, not an adjustable effort.
  { id: "kimi-for-coding-highspeed", reasoningEfforts: [] },
];
