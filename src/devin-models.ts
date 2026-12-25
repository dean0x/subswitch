export const DEVIN_MODEL_QUALIFIER = "devin:";

export const isDevinModelId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);

const provenance = {
  source: "devin models list",
  checkedOn: "2026-12-23",
  cliVersion: "3000.18.2",
  billing: "unknown",
} as const;

/** The CLI resolves each family to a model. A provider name comes after its own families. */
export const DEVIN_FAMILIES = [
  { id: "swe", ...provenance },
  { id: "fable", ...provenance },
  { id: "opus", ...provenance },
  { id: "sonnet", ...provenance },
  { id: "gemini", ...provenance },
  { id: "gpt", ...provenance },
  { id: "claude", ...provenance },
] as const;

export const devinRouteReport = (enabled: boolean) => ({
  state: enabled ? "on" as const : "off" as const,
  modelCount: enabled ? DEVIN_FAMILIES.length : 0,
});
