import type { CursorChatOptions } from "./cursor-host-connection.js";
import { EFFORTS, type Effort } from "./effort.js";
import { compareGen } from "./model-gen.js";

/** Each prefix that selects the Cursor route. Printed model names use the first one. */
const CURSOR_MODEL_QUALIFIERS = ["cursor:", "grok-build:"] as const;
export const [CURSOR_MODEL_QUALIFIER, CURSOR_ALIAS_QUALIFIER] = CURSOR_MODEL_QUALIFIERS;

/** Split a typed name that starts with a Cursor prefix. The ID is not checked, and it can be empty. */
export const splitCursorModelName = (name: string): { readonly qualifier: string; readonly id: string } | undefined => {
  const qualifier = CURSOR_MODEL_QUALIFIERS.find((prefix) => name.startsWith(prefix));
  return qualifier === undefined ? undefined : { qualifier, id: name.slice(qualifier.length) };
};

const CURSOR_MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export const isCursorModelId = (id: string): boolean => CURSOR_MODEL_ID_PATTERN.test(id);

export type CursorBilling = "included" | "included-quota" | "paid-only";
export interface CursorBillingRecord {
  readonly billing: CursorBilling;
  readonly verified: boolean;
}

type SdkParams = Readonly<Record<string, string>>;
interface CursorVariant {
  /** The complete set. The SDK gives its own default to an absent param, and that default can cost more. */
  readonly params: SdkParams;
  /** The account list has this flag on the variant. The SDK turns on max mode only if the catalog has it too. */
  readonly maxMode?: true;
}

export interface CursorVersion extends CursorBillingRecord {
  readonly family: string;
  /** The SDK model has the same ID. */
  readonly id: string;
  readonly gen: readonly number[];
  readonly efforts: Readonly<Partial<Record<Effort, string>>>;
  readonly defaultEffort: Effort | null;
  readonly defaultId: string;
  /** One SDK variant for each compiled ID. An ID that is not here is unknown. */
  readonly variants: Readonly<Record<string, CursorVariant>>;
  readonly contextWindow: number;
  readonly source: { readonly url: string; readonly sdkVersion: string; readonly checkedOn: string;
    readonly billing: CursorBilling | undefined };
}

const source = (billing: CursorBilling, slug: string) => ({
  billing, url: `https://docs.grok.com/build/agents-window/models/${slug}`,
  sdkVersion: "1.6.1", checkedOn: "2026-12-12",
});

const TO_HIGH = ["low", "medium", "high"] as const;
const TO_XHIGH = [...TO_HIGH, "xhigh"] as const;
type EffortIds = Readonly<Partial<Record<Effort, string>>>;
const effortIds = (efforts: readonly Effort[], prefix: string, suffix = ""): EffortIds =>
  Object.fromEntries(efforts.map((effort) => [effort, `${prefix}-${effort}${suffix}`]));

/** Give each ID of an effort map its SDK variant. The SDK has three names for the effort param. */
const variantsOf = (
  ids: EffortIds, effortParam: "effort" | "reasoning" | "reasoning_effort", params: SdkParams, mode: Pick<CursorVariant, "maxMode"> = {},
): CursorVersion["variants"] => Object.fromEntries(
  Object.entries(ids).map(([effort, id]) => [id, { params: { ...params, [effortParam]: effort }, ...mode }]),
);

const GROK_4_7 = effortIds(TO_XHIGH, "grok-4.7");
const GROK_4_6 = effortIds(TO_XHIGH, "cursor-grok-4.6");
const GROK_4_5 = effortIds(TO_HIGH, "cursor-grok-4.5");
const OPUS_5_5 = effortIds(EFFORTS, "claude-opus-5-5");
const OPUS_5 = effortIds(TO_HIGH, "claude-opus-5");
const OPUS_5_THINKING = effortIds(EFFORTS, "claude-opus-5-thinking");
const SONNET_5_5 = effortIds(EFFORTS, "claude-sonnet-5-5");
const FABLE_5_2 = effortIds(EFFORTS, "claude-fable-5-2");
const HAIKU_5_5 = effortIds(EFFORTS, "claude-haiku-5-5");
const ASTRA_6_3 = effortIds(EFFORTS, "gpt-6.3-astra");
const CARBON_4 = effortIds(TO_HIGH, "gemini-4-carbon");
const NEON_4 = effortIds(TO_XHIGH, "gemini-4-neon");
const MAX_MODE = { maxMode: true } as const;

// Billing follows the current plans. The SDK does not report legacy Other Models coverage.
export const CURSOR_FAMILIES: readonly CursorVersion[] = [
  {
    family: "composer", id: "composer-2.5", gen: [2, 5], efforts: {}, defaultEffort: null, defaultId: "composer-2.5",
    variants: { "composer-2.5": { params: { fast: "false" } }, "composer-2.5-fast": { params: { fast: "true" } } },
    contextWindow: 200_000, billing: "included", verified: true, source: source("included", "cursor-composer-2-5"),
  },
  {
    family: "grok", id: "grok-4.7", gen: [4, 7], efforts: GROK_4_7, defaultEffort: "high", defaultId: "grok-4.7-high",
    variants: {
      ...variantsOf(GROK_4_7, "reasoning_effort", { context: "256k", fast: "false" }),
      ...variantsOf(effortIds(TO_XHIGH, "grok-4.7", "-fast"), "reasoning_effort", { context: "256k", fast: "true" }),
    },
    contextWindow: 256_000, billing: "included", verified: true, source: source("included", "grok-4-7"),
  },
  {
    family: "grok", id: "grok-4.6", gen: [4, 6], efforts: GROK_4_6, defaultEffort: "high", defaultId: "cursor-grok-4.6-high",
    variants: {
      ...variantsOf(GROK_4_6, "effort", { fast: "false" }),
      ...variantsOf(effortIds(TO_XHIGH, "cursor-grok-4.6", "-fast"), "effort", { fast: "true" }),
    },
    contextWindow: 256_000, billing: "included", verified: true, source: source("included", "grok-4-6"),
  },
  {
    family: "grok", id: "grok-4.5", gen: [4, 5], efforts: GROK_4_5, defaultEffort: "high", defaultId: "cursor-grok-4.5-high",
    variants: {
      ...variantsOf(GROK_4_5, "effort", { fast: "false" }),
      ...variantsOf(effortIds(TO_HIGH, "cursor-grok-4.5", "-fast"), "effort", { fast: "true" }),
    },
    contextWindow: 256_000, billing: "included", verified: true, source: source("included", "grok-4-5"),
  },
  {
    family: "opus", id: "claude-opus-5-5", gen: [5, 5], efforts: OPUS_5_5, defaultEffort: "high", defaultId: "claude-opus-5-5-high",
    variants: {
      ...variantsOf(OPUS_5_5, "effort", { context: "300k", fast: "false" }),
      ...variantsOf(effortIds(EFFORTS, "claude-opus-5-5", "-fast"), "effort", { context: "300k", fast: "true" }, MAX_MODE),
    },
    contextWindow: 300_000, billing: "paid-only", verified: true, source: source("paid-only", "claude-opus-5-5"),
  },
  {
    family: "opus", id: "claude-opus-5", gen: [5], defaultEffort: "high", defaultId: "claude-opus-5-high",
    // The SDK has the efforts xhigh and max only with thinking.
    efforts: { ...OPUS_5_THINKING, ...OPUS_5 },
    variants: {
      ...variantsOf(OPUS_5, "effort", { thinking: "false", context: "300k", fast: "false" }),
      ...variantsOf(OPUS_5_THINKING, "effort", { thinking: "true", context: "300k", fast: "false" }),
    },
    contextWindow: 300_000, billing: "paid-only", verified: true, source: source("paid-only", "claude-opus-5"),
  },
  {
    family: "sonnet", id: "claude-sonnet-5-5", gen: [5, 5], efforts: SONNET_5_5, defaultEffort: "high", defaultId: "claude-sonnet-5-5-high",
    variants: variantsOf(SONNET_5_5, "reasoning_effort", { context: "300k" }),
    contextWindow: 300_000, billing: "paid-only", verified: true, source: source("paid-only", "claude-sonnet-5-5"),
  },
  {
    family: "fable", id: "claude-fable-5-2", gen: [5, 2], efforts: FABLE_5_2, defaultEffort: "high", defaultId: "claude-fable-5-2-high",
    variants: {
      ...variantsOf(FABLE_5_2, "effort", { context: "300k", fast: "false" }),
      ...variantsOf(effortIds(EFFORTS, "claude-fable-5-2", "-fast"), "effort", { context: "300k", fast: "true" }, MAX_MODE),
    },
    contextWindow: 300_000, billing: "paid-only", verified: true, source: source("paid-only", "claude-fable-5-2"),
  },
  {
    family: "haiku", id: "claude-haiku-5-5", gen: [5, 5], efforts: HAIKU_5_5, defaultEffort: "high", defaultId: "claude-haiku-5-5-high",
    variants: {
      ...variantsOf(HAIKU_5_5, "reasoning_effort", { thinking: "false", context: "300k" }),
      ...variantsOf(effortIds(EFFORTS, "claude-haiku-5-5-thinking"), "reasoning_effort", { thinking: "true", context: "300k" }),
    },
    contextWindow: 300_000, billing: "paid-only", verified: true, source: source("paid-only", "claude-haiku-5-5"),
  },
  {
    family: "astra", id: "gpt-6.3-astra", gen: [6, 3], efforts: ASTRA_6_3, defaultEffort: "high", defaultId: "gpt-6.3-astra-high",
    variants: {
      ...variantsOf(ASTRA_6_3, "reasoning", { context: "272k", fast: "false" }),
      ...variantsOf(effortIds(EFFORTS, "gpt-6.3-astra", "-fast"), "reasoning", { context: "272k", fast: "true" }),
    },
    contextWindow: 272_000, billing: "paid-only", verified: true, source: source("paid-only", "gpt-6-3-astra"),
  },
  {
    family: "carbon", id: "gemini-4-carbon", gen: [4], efforts: CARBON_4, defaultEffort: "high", defaultId: "gemini-4-carbon-high",
    variants: variantsOf(CARBON_4, "reasoning_effort", { context: "300k" }),
    contextWindow: 300_000, billing: "paid-only", verified: true, source: source("paid-only", "gemini-4-carbon"),
  },
  {
    family: "neon", id: "gemini-4-neon", gen: [4], efforts: NEON_4, defaultEffort: "high", defaultId: "gemini-4-neon-high",
    variants: variantsOf(NEON_4, "reasoning_effort", { context: "300k" }),
    contextWindow: 300_000, billing: "paid-only", verified: true, source: source("paid-only", "gemini-4-neon"),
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

const byCompiledId = new Map(CURSOR_FAMILIES.flatMap((version) =>
  Object.entries(version.variants).map(([id, variant]) => [id, { version, variant }] as const)));

export const cursorBilling = (id: string): CursorBillingRecord | undefined => byCompiledId.get(id)?.version;
/** Each version lists its default first. */
export const CURSOR_POOL_MODEL_IDS: ReadonlySet<string> = new Set(CURSOR_FAMILIES.filter(isCursorPoolBilling)
  .flatMap(({ defaultId, variants }) => [defaultId, ...Object.keys(variants)]));

export type CursorSdkSelection = CursorChatOptions["model"];
const sdkParams = (params: SdkParams): CursorSdkSelection["params"] => Object.entries(params).map(([id, value]) => ({ id, value }));

/** Give the SDK model and all its params for one compiled ID. */
export const cursorSdkSelection = (id: string): CursorSdkSelection | undefined => {
  const found = byCompiledId.get(id);
  return found && { id: found.version.id, params: sdkParams(found.variant.params) };
};

/** The value of CURSOR_SDK_LOCAL_MODEL_CATALOG_JSON: only the variants that this table offers, with no alias and no default. */
export const CURSOR_SDK_CATALOG_JSON = JSON.stringify(CURSOR_FAMILIES.map(({ id, variants }) => ({
  id, displayName: id,
  variants: Object.entries(variants).map(([name, { params, maxMode }]) =>
    ({ params: sdkParams(params), displayName: name, ...(maxMode === undefined ? {} : { isMaxMode: maxMode }) })),
})));

const versions = new Map(CURSOR_FAMILIES.map((version) => [version.id, version]));
export const CURSOR_FAMILY_WINNERS = selectCursorFamilyWinners(CURSOR_FAMILIES);

export const resolveCursorModelId = (name: string, families = CURSOR_FAMILY_WINNERS): string =>
  families.get(name)?.id ?? name;

export interface CursorModelLookups {
  readonly version: (id: string) => Pick<CursorVersion, "defaultId" | "efforts"> | undefined;
  readonly billing: typeof cursorBilling;
}

export interface CursorSdkLookups extends CursorModelLookups {
  readonly selection: typeof cursorSdkSelection;
}

export const cursorModelLookups: CursorSdkLookups = {
  version: (id) => versions.get(id),
  billing: cursorBilling,
  selection: cursorSdkSelection,
};

/** Classify a final compiled ID. Unknown and unverified IDs do not qualify as paid IDs. */
export const cursorBillingState = (record: CursorBillingRecord | undefined): "pool" | "paid-only" | "unverified" => {
  if (isCursorPoolBilling(record)) return "pool";
  return record?.verified === true && record.billing === "paid-only" ? "paid-only" : "unverified";
};

/** Use the default compiled ID for policy reports that have no request effort. */
export const cursorDefaultId = (id: string): string => versions.get(id)?.defaultId ?? id;
