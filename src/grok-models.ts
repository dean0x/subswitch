import { GROK_MODEL_PATTERN } from "./grok-contract.js";

export const GROK_MODEL_QUALIFIER = "grok:";

/** The family name selects the first row. */
export const GROK_MODELS = [
  { id: "grok-4.7", contextWindow: 256_000, efforts: [] },
  { id: "grok-4.6", contextWindow: 256_000, efforts: [] },
  { id: "grok-4.5", contextWindow: 256_000, efforts: [] },
] as const;

export const isGrokModelId = (value: unknown): value is string =>
  typeof value === "string" && GROK_MODEL_PATTERN.test(value);

/**
 * The model that a name after `grok:` selects. A name of the Grok form can be unlisted:
 * the program confirms each model before the first prompt.
 */
export const resolveGrokModelId = (name: string): string | undefined => {
  if (name === "grok") return GROK_MODELS[0].id;
  return isGrokModelId(name) ? name : undefined;
};

export const grokRouteReport = (enabled: boolean) => ({
  state: enabled ? "on" as const : "off" as const,
  modelCount: enabled ? GROK_MODELS.length : 0,
});
