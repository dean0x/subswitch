import type { ModelEntry } from "./models.js";

export const ZAI_MODEL_QUALIFIER = "zai:";

export const ZAI_MODELS = [
  { id: "glm-5.4", provider: "zai", family: "glm", gen: [5, 4], qualifiedOnly: true },
  { id: "glm-5.3", provider: "zai", family: "glm", gen: [5, 3], qualifiedOnly: true },
  { id: "glm-5.3-flash", provider: "zai", family: "glm-flash", gen: [5, 3], qualifiedOnly: true },
] as const satisfies readonly ModelEntry[];
