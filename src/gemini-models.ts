import { selectEffortId, type Effort } from "./effort.js";

interface GeminiTier {
  readonly id: string;
  readonly family: string;
  readonly efforts: Readonly<Partial<Record<Effort, string>> & Record<"high", string>>;
}

// Wire IDs come from the agy / Code Assist catalog. The agy capture shows generation for hydrogen-high only.
// The Subswitch live check for the three high IDs did not pass on 2026-12-06.
export const GEMINI_TIERS: readonly GeminiTier[] = [
  // https://aistudio.google.com/docs/models (checked 2026-12-12): Gemini 4 Hydrogen.
  { id: "gemini-4-hydrogen", family: "hydrogen", efforts: {
    low: "gemini-4-hydrogen-low", medium: "gemini-4-hydrogen-medium",
    high: "gemini-4-hydrogen-high", xhigh: "gemini-4-hydrogen-xhigh",
  } },
  // https://aistudio.google.com/docs/models (checked 2026-12-12): Gemini 4 Neon.
  { id: "gemini-4-neon", family: "neon", efforts: {
    high: "gemini-4-neon-high", xhigh: "gemini-4-neon-xhigh",
  } },
  // https://aistudio.google.com/docs/models (checked 2026-12-12): Gemini 4 Carbon.
  { id: "gemini-4-carbon", family: "carbon", efforts: {
    low: "gemini-4-carbon-low", medium: "gemini-4-carbon-medium", high: "gemini-4-carbon-high",
  } },
];

/** Fixed-effort IDs that the resolver recognizes for the removed route. */
export const GEMINI_MODELS: readonly string[] = GEMINI_TIERS.flatMap(({ efforts }) => Object.values(efforts));

const tiersById = new Map(GEMINI_TIERS.map(tier => [tier.id, tier]));

export const resolveGeminiEffort = (model: string, effort: unknown) => {
  const tier = tiersById.get(model);
  return tier === undefined ? { id: model, dropped: undefined } : selectEffortId(tier.efforts, tier.efforts.high, effort);
};
