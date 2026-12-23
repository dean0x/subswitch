export const DEVIN_MODEL_QUALIFIER = "devin:";

export const isDevinModelId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);

const provenance = {
  source: "https://docs.devin.ai/cli/models",
  checkedOn: "2026-12-22",
  cliVersion: "3000.17.27",
  billing: "unknown",
} as const;

/** The CLI resolves each family to a model. */
export const DEVIN_FAMILIES = [
  { id: "opus", ...provenance },
  { id: "sonnet", ...provenance },
  { id: "swe", ...provenance },
  { id: "codex", ...provenance },
  { id: "gemini", ...provenance },
] as const;
