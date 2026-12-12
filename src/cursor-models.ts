import type { Effort } from "./effort.js";
import { compareGen } from "./model-gen.js";

export const CURSOR_MODEL_QUALIFIER = "cursor:";

const CURSOR_MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export const isCursorModelId = (id: string): boolean => CURSOR_MODEL_ID_PATTERN.test(id);

export type CursorBilling = "included" | "included-quota" | "paid-only";
export interface CursorBillingRecord {
  readonly billing: CursorBilling;
  readonly verified: boolean;
}

export interface CursorVersion extends CursorBillingRecord {
  readonly family: string;
  readonly id: string;
  readonly gen: readonly number[];
  readonly efforts: Readonly<Partial<Record<Effort, string>>>;
  readonly defaultEffort: Effort | null;
  readonly defaultId: string;
  readonly extraIds: readonly string[];
  readonly contextWindow: number;
  readonly source: { readonly url: string; readonly cliVersion: string; readonly checkedOn: string;
    readonly billing: CursorBilling | undefined };
}

const source = (billing: CursorBilling, slug: string) => ({
  billing, url: `https://docs.grok.com/build/agents-window/models/${slug}`,
  cliVersion: "2026.12.10-bbb5732", checkedOn: "2026-12-12",
});

// Billing follows the current plans. Legacy Other Models coverage cannot be detected by the CLI.
export const CURSOR_FAMILIES: readonly CursorVersion[] = [
  {
    family: "composer", id: "composer-2.5", gen: [2, 5], efforts: {}, defaultEffort: null, defaultId: "composer-2.5",
    extraIds: ["composer-2.5-fast"], contextWindow: 200_000,
    billing: "included", verified: true, source: source("included", "cursor-composer-2-5"),
  },
  {
    family: "grok", id: "grok-4.7", gen: [4, 7], defaultEffort: "high", defaultId: "grok-4.7-high",
    efforts: { low: "grok-4.7-low", medium: "grok-4.7-medium", high: "grok-4.7-high", xhigh: "grok-4.7-xhigh" },
    extraIds: ["grok-4.7-low-fast", "grok-4.7-medium-fast", "grok-4.7-high-fast", "grok-4.7-xhigh-fast"],
    contextWindow: 256_000, billing: "included", verified: true, source: source("included", "grok-4-7"),
  },
  {
    family: "grok", id: "grok-4.6", gen: [4, 6], defaultEffort: "high", defaultId: "cursor-grok-4.6-high",
    efforts: { low: "cursor-grok-4.6-low", medium: "cursor-grok-4.6-medium", high: "cursor-grok-4.6-high",
      xhigh: "cursor-grok-4.6-xhigh" },
    extraIds: ["cursor-grok-4.6-low-fast", "cursor-grok-4.6-medium-fast", "cursor-grok-4.6-high-fast", "cursor-grok-4.6-xhigh-fast"],
    contextWindow: 256_000, billing: "included", verified: true, source: source("included", "grok-4-6"),
  },
  {
    family: "grok", id: "grok-4.5", gen: [4, 5], defaultEffort: "high", defaultId: "cursor-grok-4.5-high",
    efforts: { low: "cursor-grok-4.5-low", medium: "cursor-grok-4.5-medium", high: "cursor-grok-4.5-high" },
    extraIds: ["cursor-grok-4.5-low-fast", "cursor-grok-4.5-medium-fast", "cursor-grok-4.5-high-fast"],
    contextWindow: 256_000, billing: "included", verified: true, source: source("included", "grok-4-5"),
  },
  {
    family: "opus", id: "claude-opus-5-5", gen: [5, 5], defaultEffort: "high", defaultId: "claude-opus-5-5-high",
    efforts: { low: "claude-opus-5-5-low", medium: "claude-opus-5-5-medium", high: "claude-opus-5-5-high",
      xhigh: "claude-opus-5-5-xhigh", max: "claude-opus-5-5-max" },
    extraIds: ["claude-opus-5-5-low-fast", "claude-opus-5-5-medium-fast", "claude-opus-5-5-high-fast",
      "claude-opus-5-5-xhigh-fast", "claude-opus-5-5-max-fast"],
    contextWindow: 300_000, billing: "paid-only", verified: true, source: source("paid-only", "claude-opus-5-5"),
  },
  {
    family: "opus", id: "claude-opus-5", gen: [5], defaultEffort: "high", defaultId: "claude-opus-5-high",
    efforts: { low: "claude-opus-5-low", medium: "claude-opus-5-medium", high: "claude-opus-5-high",
      xhigh: "claude-opus-5-xhigh", max: "claude-opus-5-max" },
    extraIds: ["claude-opus-5-thinking-low", "claude-opus-5-thinking-medium", "claude-opus-5-thinking-high",
      "claude-opus-5-thinking-xhigh", "claude-opus-5-thinking-max"],
    contextWindow: 300_000, billing: "paid-only", verified: true, source: source("paid-only", "claude-opus-5"),
  },
  {
    family: "sonnet", id: "claude-sonnet-5-5", gen: [5, 5], defaultEffort: "high", defaultId: "claude-sonnet-5-5-high",
    efforts: { low: "claude-sonnet-5-5-low", medium: "claude-sonnet-5-5-medium", high: "claude-sonnet-5-5-high",
      xhigh: "claude-sonnet-5-5-xhigh", max: "claude-sonnet-5-5-max" },
    extraIds: [], contextWindow: 200_000, billing: "paid-only", verified: true, source: source("paid-only", "claude-sonnet-5-5"),
  },
  {
    family: "fable", id: "claude-fable-5-2", gen: [5, 2], defaultEffort: "high", defaultId: "claude-fable-5-2-high",
    efforts: { low: "claude-fable-5-2-low", medium: "claude-fable-5-2-medium", high: "claude-fable-5-2-high",
      xhigh: "claude-fable-5-2-xhigh", max: "claude-fable-5-2-max" },
    extraIds: ["claude-fable-5-2-low-fast", "claude-fable-5-2-medium-fast", "claude-fable-5-2-high-fast",
      "claude-fable-5-2-xhigh-fast", "claude-fable-5-2-max-fast"],
    contextWindow: 300_000, billing: "paid-only", verified: true, source: source("paid-only", "claude-fable-5-2"),
  },
  {
    family: "haiku", id: "claude-haiku-5-5", gen: [5, 5], defaultEffort: "high", defaultId: "claude-haiku-5-5-high",
    efforts: { low: "claude-haiku-5-5-low", medium: "claude-haiku-5-5-medium", high: "claude-haiku-5-5-high",
      xhigh: "claude-haiku-5-5-xhigh", max: "claude-haiku-5-5-max" },
    extraIds: ["claude-haiku-5-5-thinking-low", "claude-haiku-5-5-thinking-medium", "claude-haiku-5-5-thinking-high",
      "claude-haiku-5-5-thinking-xhigh", "claude-haiku-5-5-thinking-max"],
    contextWindow: 300_000, billing: "paid-only", verified: true, source: source("paid-only", "claude-haiku-5-5"),
  },
  {
    family: "astra", id: "gpt-6.3-astra", gen: [6, 3], defaultEffort: "high", defaultId: "gpt-6.3-astra-high",
    efforts: { low: "gpt-6.3-astra-low", medium: "gpt-6.3-astra-medium", high: "gpt-6.3-astra-high",
      xhigh: "gpt-6.3-astra-xhigh", max: "gpt-6.3-astra-max" },
    extraIds: ["gpt-6.3-astra-low-fast", "gpt-6.3-astra-medium-fast", "gpt-6.3-astra-high-fast",
      "gpt-6.3-astra-xhigh-fast", "gpt-6.3-astra-max-fast"],
    contextWindow: 272_000, billing: "paid-only", verified: true, source: source("paid-only", "gpt-6-3-astra"),
  },
  {
    family: "carbon", id: "gemini-4-carbon", gen: [4], defaultEffort: "high", defaultId: "gemini-4-carbon-high",
    efforts: { low: "gemini-4-carbon-low", medium: "gemini-4-carbon-medium", high: "gemini-4-carbon-high" },
    extraIds: [], contextWindow: 200_000, billing: "paid-only", verified: true, source: source("paid-only", "gemini-4-carbon"),
  },
  {
    family: "neon", id: "gemini-4-neon", gen: [4], defaultEffort: "high", defaultId: "gemini-4-neon-high",
    efforts: { low: "gemini-4-neon-low", medium: "gemini-4-neon-medium", high: "gemini-4-neon-high", xhigh: "gemini-4-neon-xhigh" },
    extraIds: [], contextWindow: 200_000, billing: "paid-only", verified: true, source: source("paid-only", "gemini-4-neon"),
  },
];

export const isCursorPoolBilling = (record: CursorBillingRecord | undefined): boolean =>
  record?.verified === true && (record.billing === "included" || record.billing === "included-quota");

export const selectCursorFamilyWinners = (versions: readonly CursorVersion[]): ReadonlyMap<string, CursorVersion> => {
  const winners = new Map<string, CursorVersion>();
  for (const version of versions) {
    if (!isCursorPoolBilling(version)) continue;
    const current = winners.get(version.family);
    if (current === undefined || compareGen(version.gen, current.gen) > 0) winners.set(version.family, version);
  }
  return winners;
};

const byCliId = new Map<string, CursorBillingRecord>();
for (const version of CURSOR_FAMILIES) {
  for (const id of [version.defaultId, ...Object.values(version.efforts), ...version.extraIds]) {
    byCliId.set(id, version);
  }
}

export const cursorBilling = (id: string): CursorBillingRecord | undefined => byCliId.get(id);
export const CURSOR_POOL_MODEL_IDS: ReadonlySet<string> = new Set(
  [...byCliId].filter(([, record]) => isCursorPoolBilling(record)).map(([id]) => id),
);

const versions = new Map(CURSOR_FAMILIES.map((version) => [version.id, version]));
export const CURSOR_FAMILY_WINNERS = selectCursorFamilyWinners(CURSOR_FAMILIES);

export const resolveCursorModelId = (name: string, families = CURSOR_FAMILY_WINNERS): string =>
  families.get(name)?.id ?? name;

export interface CursorModelLookups {
  readonly version: (id: string) => Pick<CursorVersion, "defaultId" | "efforts"> | undefined;
  readonly billing: typeof cursorBilling;
}

export const cursorModelLookups: CursorModelLookups = {
  version: (id) => versions.get(id),
  billing: cursorBilling,
};

/** Classify a final CLI ID. Unknown and unverified IDs do not qualify as paid IDs. */
export const cursorBillingState = (record: CursorBillingRecord | undefined): "pool" | "paid-only" | "unverified" => {
  if (isCursorPoolBilling(record)) return "pool";
  return record?.verified === true && record.billing === "paid-only" ? "paid-only" : "unverified";
};

/** Use the default CLI ID for policy reports that have no request effort. */
export const cursorDefaultId = (id: string): string => versions.get(id)?.defaultId ?? id;
