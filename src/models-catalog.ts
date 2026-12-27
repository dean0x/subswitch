import { aliasesByProvider, directProviderState, enumerateDestinations, isRemovedProvider, type Config } from "./config.js";
import { CURSOR_FAMILIES, CURSOR_FAMILY_WINNERS, CURSOR_MODEL_QUALIFIER, cursorBilling, cursorBillingState,
  resolveCursorModelId, type CursorVersion } from "./cursor-models.js";
import { DEVIN_FAMILIES, DEVIN_MODEL_QUALIFIER, devinRouteReport } from "./devin-models.js";
import { EFFORTS, type Effort } from "./effort.js";
import { GEMINI_TIERS } from "./gemini-models.js";
import { GROK_MODEL_QUALIFIER, GROK_MODELS, grokRouteReport } from "./grok-models.js";
import { KIMI_DEFAULT_EFFORT, KIMI_EFFORTS } from "./kimi-models.js";
import { agyRouteReport, MODEL_REGISTRY, buildModelRows, buildRoutingTable, reasoningEffortsForModel, resolveModel,
  selectFamilyWinners, type AliasEntry, type ModelEntry, type ProviderId, type RoutingTable } from "./models.js";
import { formatOllamaAddress } from "./ollama-address.js";
import { ollamaSnapshotState, type readOllamaSnapshot } from "./ollama-snapshot.js";
import { err } from "./result.js";
import { TOGETHER_MODELS } from "./together-models.js";
import { SUBSWITCH_VERSION } from "./version.js";

interface PickerRow {
  readonly provider: ProviderId;
  readonly family: string | null;
  readonly bareName: string | null;
  readonly routedName: string;
  readonly modelLine: string;
  readonly resolvedId: string;
  readonly efforts: readonly Effort[];
  readonly defaultEffort: Effort | null;
  readonly contextWindow: number | null;
  readonly aliases: readonly AliasEntry[];
  readonly routable: boolean;
  readonly retired: boolean;
  readonly picker: boolean;
  readonly billing: CatalogBilling;
}

type CatalogBilling = "included" | "paid" | "unknown";

const MAX_CATALOG_ROWS = 1_024;
const MAX_CATALOG_BYTES = 256 * 1024;

// The Cursor billing record also selects the pool winners.
const CURSOR_CATALOG_BILLING = {
  pool: "included", "paid-only": "paid", unverified: "unknown",
} as const satisfies Record<ReturnType<typeof cursorBillingState>, CatalogBilling>;

const { byProvider } = selectFamilyWinners(MODEL_REGISTRY);
const registryRows = MODEL_REGISTRY.filter(({ provider, family, id }) =>
  family === undefined || (byProvider.get(provider)?.get(family)?.id ?? id) === id,
);
const registryIds = new Set(MODEL_REGISTRY.map(({ provider, id }) => `${provider}:${id}`));
const togetherWindows = new Map(TOGETHER_MODELS.map(({ id, contextWindow }) => [id, contextWindow]));
const geminiTiers = new Map(GEMINI_TIERS.map(tier => [tier.id, tier]));
const cursorIds = new Set(CURSOR_FAMILIES.map(({ id }) => id));

const cursorRows = new Map<string, CursorVersion>();
for (const row of CURSOR_FAMILIES) {
  // A family with no pool winner stays visible, but it has no routable family alias.
  if (!cursorRows.has(row.family)) cursorRows.set(row.family, CURSOR_FAMILY_WINNERS.get(row.family) ?? row);
}

const knownCursorId = (id: string): boolean => cursorIds.has(id) || cursorBilling(id) !== undefined;

const registryRow = (entry: ModelEntry, table: RoutingTable, aliases: readonly AliasEntry[], agyOn: boolean): PickerRow => {
  const { provider, id } = entry;
  const family = provider === "agy" ? geminiTiers.get(id)?.family : entry.family;
  const name = family ?? id;
  const qualified = `${provider}:${name}`;
  const bare = resolveModel(table, name);
  const bareName = bare.kind === "resolved" && bare.target.provider === provider &&
    registryIds.has(`${provider}:${bare.target.id}`) ? name : null;
  const route = resolveModel(table, qualified);
  const routedName = route.kind === "resolved" && route.target.provider === provider && route.target.id === id
    ? qualified : `${provider}:${id}`;
  const defaultEffort = geminiTiers.has(id) ? "high" : null;
  const accepted = provider === "codex" ? reasoningEffortsForModel(MODEL_REGISTRY, id) : (entry.reasoningEfforts ?? []);
  const retired = entry.retired === true;
  const routable = !retired && !isRemovedProvider(provider) && (provider !== "agy" || agyOn);
  return {
    provider, family: family ?? null, bareName, routedName, modelLine: bareName ?? routedName, resolvedId: id,
    efforts: provider === "kimi" ? KIMI_EFFORTS : EFFORTS.filter(effort => accepted.includes(effort)),
    defaultEffort: provider === "kimi" ? KIMI_DEFAULT_EFFORT : defaultEffort,
    contextWindow: entry.contextWindow ?? (provider === "together" ? togetherWindows.get(id) : undefined) ?? null,
    aliases, routable, retired, picker: family !== undefined && routable && entry.preview !== true,
    billing: "unknown",
  };
};

const cursorRow = (entry: CursorVersion, table: RoutingTable, configAliases: readonly AliasEntry[]): PickerRow => {
  const { family, id } = entry;
  const bare = resolveModel(table, family);
  const bareName = bare.kind === "resolved" && bare.target.provider === "cursor" ? family : null;
  const routedName = `${CURSOR_MODEL_QUALIFIER}${family}`;
  const routable = CURSOR_FAMILY_WINNERS.has(family);
  const aliases: readonly AliasEntry[] = bareName === null ? configAliases : [...configAliases, { name: bareName, source: "derived" }];
  return {
    provider: "cursor", family, bareName, routedName, modelLine: bareName ?? routedName, resolvedId: id,
    efforts: EFFORTS.filter(effort => entry.efforts[effort] !== undefined), defaultEffort: entry.defaultEffort,
    contextWindow: entry.contextWindow, aliases, routable, retired: false, picker: routable,
    billing: CURSOR_CATALOG_BILLING[cursorBillingState(entry)],
  };
};

export const routableOllamaModels = (snapshot?: ReturnType<typeof readOllamaSnapshot>) =>
  snapshot?.ok === true ? snapshot.value.rows.flatMap(({ evidence, verdict }) =>
    verdict.routable ? [{ name: evidence.key.canonicalName, numCtx: verdict.numCtx }] : []) : [];

/** Report compiled and saved capabilities without probes or credentials. */
export const buildPickerCatalog = (config: Config, snapshot?: ReturnType<typeof readOllamaSnapshot>) => {
  const aliases = aliasesByProvider(config);
  const { table, danglingAliases } = buildRoutingTable(MODEL_REGISTRY, aliases, { cursorFamilies: true });
  const byId = new Map(buildModelRows(MODEL_REGISTRY, aliases).map(row => [`${row.provider}:${row.id}`, row.aliases]));
  const cursorAliases = new Map<string, AliasEntry[]>();
  const danglingCursorAliases: (typeof danglingAliases)[number][] = [];
  for (const [alias, target] of table.cursorAliases) {
    const id = resolveCursorModelId(target);
    if (!knownCursorId(id)) {
      danglingCursorAliases.push({ alias, target, provider: "cursor" });
      continue;
    }
    const entry: AliasEntry = { name: alias, source: "config" };
    const list = cursorAliases.get(id);
    if (list === undefined) cursorAliases.set(id, [entry]);
    else list.push(entry);
  }
  const agyOn = directProviderState(config, "agy").requestable;
  const devinOn = directProviderState(config, "devin").requestable;
  const grokOn = directProviderState(config, "grok").requestable;
  const ollama = directProviderState(config, "ollama").requestable ? snapshot : undefined;
  const providers = enumerateDestinations(config).filter(row => row.routing === "registry").map(({ id }) => {
    const state = directProviderState(config, id);
    const row = { id, qualifier: `${id}:`, enabled: state.requestable };
    if (state.kind === "removed") return { ...row, state: state.kind };
    if (id === "agy") return { ...row, ...agyRouteReport(agyOn) };
    if (id === "devin") return { ...row, ...devinRouteReport(devinOn) };
    if (id === "grok") return { ...row, ...grokRouteReport(grokOn) };
    if (id === "cursor") return { ...row, allowPaidModels: config.providers.cursor.allowPaidModels };
    if (id === "ollama") return { ...row, ...ollamaSnapshotState(formatOllamaAddress(config.providers.ollama.address), ollama ?? err("absent")) };
    return row;
  });
  const families = [
    ...registryRows.map(row => registryRow(row, table, byId.get(`${row.provider}:${row.id}`) ?? [], agyOn)),
    ...[...cursorRows.values()].map(row => cursorRow(row, table, cursorAliases.get(row.id) ?? [])),
    ...(devinOn ? DEVIN_FAMILIES.map(({ id, billing }): PickerRow => {
      const routedName = `${DEVIN_MODEL_QUALIFIER}${id}`;
      return { provider: "devin", family: id, bareName: null, routedName, modelLine: routedName,
        resolvedId: table.devinAliases.get(id) ?? id, efforts: [], defaultEffort: null, contextWindow: null,
        aliases: [], routable: true, retired: false, picker: true, billing };
    }) : []),
    ...(grokOn ? GROK_MODELS.map(({ id, contextWindow, efforts }): PickerRow => {
      const routedName = `${GROK_MODEL_QUALIFIER}${id}`;
      return { provider: "grok", family: id, bareName: null, routedName, modelLine: routedName, resolvedId: id,
        efforts, defaultEffort: null, contextWindow, aliases: [], routable: true, retired: false, picker: true, billing: "unknown" };
    }) : []),
  ];
  const catalog = {
    kind: "models", schemaVersion: 4, subswitchVersion: SUBSWITCH_VERSION, client: "claude-code", providers,
    families, danglingAliases: [...danglingAliases, ...danglingCursorAliases],
  } as const;
  const local = routableOllamaModels(ollama);
  if (local.length === 0) return catalog;
  let bytes = Buffer.byteLength(JSON.stringify(catalog)) + 1;
  // Keep the compiled rows. Count each appended row, its comma and the final newline.
  for (const { name, numCtx } of local) {
    const routedName = `ollama:${name}`;
    const row: PickerRow = {
      provider: "ollama", family: null, bareName: null, routedName, modelLine: routedName, resolvedId: name,
      efforts: [], defaultEffort: null, contextWindow: numCtx, aliases: [],
      routable: true, retired: false, picker: true, billing: "included",
    };
    const added = Buffer.byteLength(JSON.stringify(row)) + (families.length === 0 ? 0 : 1);
    if (families.length >= MAX_CATALOG_ROWS || bytes + added > MAX_CATALOG_BYTES) break;
    families.push(row);
    bytes += added;
  }
  return catalog;
};
