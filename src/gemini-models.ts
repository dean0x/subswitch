// The agy capture shows generation for hydrogen-high only.
// The Subswitch live check for the three high IDs did not pass on 2026-12-06.
export const GEMINI_MODELS: readonly string[] = [
  "gemini-4-hydrogen-low",
  "gemini-4-hydrogen-medium",
  "gemini-4-hydrogen-high",
  "gemini-4-hydrogen-xhigh",
  "gemini-4-neon-high",
  "gemini-4-neon-xhigh",
  "gemini-4-carbon-low",
  "gemini-4-carbon-medium",
  "gemini-4-carbon-high",
];

/** Each short name selects the fixed high effort. */
export const GEMINI_FAMILY_BY_ID: ReadonlyMap<string, string> = new Map([
  ["gemini-4-hydrogen-high", "hydrogen"],
  ["gemini-4-neon-high", "neon"],
  ["gemini-4-carbon-high", "carbon"],
]);
