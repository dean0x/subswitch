// Model registry and resolver for subswitch.
import { isTogetherModelId, TOGETHER_MODELS } from "./together-models.js";
import { KIMI_MODELS } from "./kimi-models.js";
import { CURSOR_FAMILIES, CURSOR_FAMILY_WINNERS, CURSOR_MODEL_QUALIFIER, isCursorModelId, resolveCursorModelId } from "./cursor-models.js";
import { CURSOR_ERRORS } from "./cursor-errors.js";
import { AGY_MODEL_QUALIFIER } from "./agy-contract.js";
import { AGY_ERRORS } from "./agy-errors.js";
import { DEVIN_ERRORS } from "./devin-errors.js";
import { DEVIN_MODEL_QUALIFIER, isDevinModelId } from "./devin-models.js";
import { GROK_ERRORS } from "./grok-errors.js";
import { GROK_MODEL_QUALIFIER, resolveGrokModelId } from "./grok-models.js";
import { GEMINI_MODELS, GEMINI_TIERS } from "./gemini-models.js";
import { DEFAULT_REASONING_EFFORTS, EFFORTS } from "./effort.js";
import { compareGen } from "./model-gen.js";
import { ZAI_MODELS } from "./zai-models.js";
import { OLLAMA_ERRORS } from "./ollama-errors.js";
import { OLLAMA_MODEL_QUALIFIER, ollamaModelNameKind, parseOllamaModelId } from "./ollama-models.js";

export { DEFAULT_REASONING_EFFORTS, compareGen };

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Closed tuple of all supported provider identifiers. Codex stays first; a new id goes last. */
export const PROVIDER_IDS = ["codex", "together", "kimi", "gemini", "cursor", "zai", "agy", "ollama", "devin", "grok"] as const;
/**
 * Discriminator for provider-specific handler dispatch. A closed union ensures
 * `Record<ProviderId, ProviderHandler>` is a compile-time completeness proof
 * (added in later phases) — a defaulted or optional discriminator would allow
 * silent gaps that only surface at runtime.
 */
export type ProviderId = (typeof PROVIDER_IDS)[number];

/**
 * Per-provider alias record: provider id → alias name → canonical model id.
 *
 * Aliased here to eliminate the triple-nested spelling
 * `Readonly<Record<ProviderId, Readonly<Record<string, string>>>>` that appeared
 * verbatim at six call sites — a depth violation of the project's "limit indirection
 * depth" rule (CPLX-04). Exported so config.ts can use the same alias for its
 * `aliasesByProvider()` return type without a secondary spelling.
 */
export type AliasesByProvider = Readonly<Record<ProviderId, Readonly<Record<string, string>>>>;

export interface ModelEntry {
  readonly id: string;
  /**
   * Provider this model belongs to. Required — not optional, not defaulted.
   * A closed union against PROVIDER_IDS makes the handler dispatch table a
   * compile-time completeness proof in later phases.
   */
  readonly provider: ProviderId;
  /**
   * Family alias key (e.g. "sol", "terra", "luna"). Omit the key entirely for
   * entries with no family alias (e.g. gpt-5.5).
   *
   * exactOptionalPropertyTypes is on — never write `family: undefined`.
   */
  readonly family?: string;
  readonly gen: readonly number[];
  readonly contextWindow?: number;
  /** Optional model-specific set of accepted Responses reasoning efforts. */
  readonly reasoningEfforts?: readonly string[];
  /** Route only by a provider-qualified name. */
  readonly qualifiedOnly?: true;
  /** Preview models are excluded from alias derivation but still routable by exact id. */
  readonly preview?: boolean;
  /** Retired models are excluded from alias derivation and from the default routable set. */
  readonly retired?: boolean;
}

// ---------------------------------------------------------------------------
// Routing table types (Phase B — additive, wired in Phase C/D)
// ---------------------------------------------------------------------------

/**
 * A fully-resolved model destination. Carries id + provider so the caller can
 * dispatch to the right handler and log `route=codex:messages:gpt-6.2-sol`.
 * family is optional (omitted for entries with no family field).
 */
export interface ResolvedModel {
  readonly id: string;
  readonly provider: ProviderId;
  readonly family?: string;
}

/**
 * Per-family routing decision.
 * - unique: exactly one provider claims this family → routable by bare name.
 * - ambiguous: two or more providers claim it → caller must use a qualified name.
 */
export type FamilyResolution =
  | { readonly kind: "unique"; readonly model: ResolvedModel }
  | { readonly kind: "ambiguous"; readonly providers: readonly ProviderId[] };

/** Immutable routing table built once at startup by buildRoutingTable. */
export interface RoutingTable {
  /** Maps each unreserved canonical id to its provider. */
  readonly byId: ReadonlyMap<string, ProviderId>;
  /** Resolution for each unreserved family (unique or ambiguous). */
  readonly byFamily: ReadonlyMap<string, FamilyResolution>;
  /** Qualified registry IDs, family defaults, configured aliases and declared targets. */
  readonly byQualified: ReadonlyMap<string, ResolvedModel>;
  /** Configured aliases and otherwise-unclaimed declared targets (own-property guarded). */
  readonly byAlias: ReadonlyMap<string, ResolvedModel>;
  /** Unqualified alias keys local to the cursor: namespace. */
  readonly cursorAliases: ReadonlyMap<string, string>;
  readonly devinAliases: ReadonlyMap<string, string>;
  /** Providers whose qualifier accepts only entries in the qualified lookup. */
  readonly closedQualifiers: ReadonlySet<ProviderId>;
}

interface FamilyProviders {
  readonly family: string;
  readonly providers: readonly ProviderId[];
}

/** Result of buildRoutingTable — table plus diagnostic lists. */
export interface RoutingTableBuild {
  readonly table: RoutingTable;
  /** Aliases with a reserved key or target, a `devin:`, `grok:` or foreign closed prefix, or an unlisted Together target. */
  readonly rejectedAliases: readonly { readonly alias: string; readonly target: string }[];
  readonly shadowedAliases: readonly AliasShadow[];
  /**
   * Aliases whose target is NOT in the registry (forward-compat: the router still routes them,
   * but the target won't appear in model rows and is invisible to diagnostics without this list).
   * Doctor surfaces these as a warning so the user knows the alias may resolve to nothing useful.
   */
  readonly danglingAliases: readonly { readonly alias: string; readonly target: string; readonly provider: ProviderId }[];
  /** Families claimed by more than one provider. */
  readonly ambiguousFamilies: readonly FamilyProviders[];
  /** Cursor families with a native registry name claim. */
  readonly shadowedCursorFamilies: readonly FamilyProviders[];
  /** Registry entries whose id or family is a reserved Anthropic name (self-check). */
  readonly reservedNameEntries: readonly string[];
  /**
   * Registry entries declaring a `reasoningEfforts` value outside DEFAULT_REASONING_EFFORTS,
   * with only the offending values listed.
   *
   * `reasoningEfforts` is meant to NARROW the backend vocabulary, so a value the backend
   * never accepts is a typo (`"xhig"` for `"xhigh"`). The effect is silent: the model simply
   * stops accepting an effort it should accept, and the request degrades to the backend
   * default with a warning that names the request, not the registry. Reported as data
   * rather than thrown — buildRoutingTable is total.
   */
  readonly unknownReasoningEfforts: readonly { readonly id: string; readonly efforts: readonly string[] }[];
}

/**
 * Resolution outcome returned by resolveModel.
 *
 * - resolved: name mapped to a concrete destination.
 * - ambiguous: family name claimed by multiple providers; caller should error with provider list.
 * - unresolved: name not found.
 * - invalid_qualified: a malformed Together, Cursor or Ollama id, or an unlisted name in a closed qualifier.
 * - unknown_qualifier: name looks like provider:id but the prefix is not in PROVIDER_IDS.
 *   Distinguishable from unresolved so Phase D can emit "unknown provider 'X'" vs "unknown model".
 */
export type ModelResolution =
  | { readonly kind: "resolved"; readonly target: ResolvedModel }
  | { readonly kind: "ambiguous"; readonly name: string; readonly providers: readonly ProviderId[] }
  | { readonly kind: "unresolved" }
  | { readonly kind: "invalid_qualified"; readonly provider?: ProviderId }
  | { readonly kind: "unknown_qualifier"; readonly qualifier: string };

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

const AGY_MODELS: readonly ModelEntry[] = [
  ...GEMINI_MODELS.map((id): ModelEntry => ({ id, gen: [], provider: "agy", qualifiedOnly: true })),
  ...GEMINI_TIERS.map(({ id, efforts }): ModelEntry => ({
    id, gen: [4], provider: "agy", qualifiedOnly: true, reasoningEfforts: Object.keys(efforts),
  })),
];

/**
 * The canonical model registry defines the exact IDs for routing.
 * Do not delete entries. Mark them `retired` to keep existing pins valid.
 * The relay sends an exact pin to its provider, not to Anthropic.
 * The provider determines if the model still accepts requests.
 */
export const MODEL_REGISTRY: readonly ModelEntry[] = [
  // https://developers.openai.com/api/docs/models/gpt-6.3-astra (checked 2026-12-12).
  // Astra has 1,050,000 context and 128,000 max output tokens. The Codex default context is 272,000.
  {
    id: "gpt-6.3-astra",
    provider: "codex",
    family: "astra",
    gen: [6, 3],
    contextWindow: 1_050_000,
    reasoningEfforts: EFFORTS,
  },
  // Checked 2026-11-18. Both models have 1,050,000 context and 128,000 max output tokens.
  // https://developers.openai.com/api/docs/models/gpt-6.2-sol
  // https://developers.openai.com/api/docs/models/gpt-6.2-astra
  // The API rejects effort `none`; the pages give no per-model effort list.
  // Use the Codex effort set from https://learn.chatgpt.com/docs/models, without client-only Ultra.
  // `xhigh` and `max` are not confirmed per model for 6.2. This set is not live-verified.
  // The pages list Astra and Sol in ChatGPT Work and Codex on supported plans and clients.
  {
    id: "gpt-6.2-sol",
    provider: "codex",
    family: "sol",
    gen: [6, 2],
    reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
  },
  {
    id: "gpt-6.2-astra",
    provider: "codex",
    family: "astra",
    gen: [6, 2],
    reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
  },
  // https://developers.openai.com/api/docs/models/gpt-6.1-terra lists none/low/medium/high/xhigh/max.
  // Omit `none`: the Codex catalog does not list it, and Claude Code subagent frontmatter cannot send it.
  // The Codex catalog lists a client minimum of 0.159.0.
  // The relay check passed on 2026-12-06 with its default user agent, codex_cli_rs/0.144.6.
  // It verified a streamed tool call with the declared argument and a linked tool result.
  // It also verified the exact final answer and a completed terminal event.
  {
    id: "gpt-6.1-terra",
    provider: "codex",
    family: "terra",
    gen: [6, 1],
    reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
  },
  // Released 2026-09-29. Older Sol IDs remain routable by exact ID.
  // https://developers.openai.com/api/docs/models/gpt-6.1-sol
  {
    id: "gpt-6.1-sol",
    provider: "codex",
    family: "sol",
    gen: [6, 1],
    reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
  },
  {
    id: "gpt-6-astra",
    provider: "codex",
    family: "astra",
    gen: [6],
    // Five values, deliberately. test/fixtures/native/codex-0.153.3-model.json advertises a
    // sixth (`ultra`) and is NOT evidence for adding it: that fixture is the native Codex
    // CLI's own model catalog, captured on the reverse-ingress leg, not the /responses HTTP
    // leg this registry validates. The rest of the tree agrees on five — reverse-adapter
    // rejects `ultra` with `unsupported_reasoning_effort`, and README's "Effort control"
    // section and src/claude-models.ts both document five. Adding `ultra` here would make
    // this leg forward a value the other leg rejects. There is deliberately no
    // registry-vs-fixture equality test: the two describe different legs and must be free
    // to disagree. (avoids PF-004, PF-023)
    reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
  },
  // GPT-6 Sol and Luna (released 2026-09-22). Gen [6] beats [5, 6].
  // Family aliases select the newest generation; older entries remain routable by exact id.
  //
  // Five efforts, for the same reason as Astra above. The Codex catalog lists
  // low/medium/high/xhigh/max for both; Sol's catalog also shows a client-only `ultra`
  // that the Codex client sends as `max` on the wire, so it is not a /responses value.
  // `none` and `minimal` appear in the API docs but not in the Codex catalog for either
  // model. A direct Codex backend probe (2026-09-26) rejected `minimal` with a 400 and
  // accepted `none`. `none` is still deliberately not registered: the Codex catalog does
  // not list it and Claude Code subagent frontmatter cannot send it, so a follow-up may
  // add it. An unregistered effort degrades to the backend default with a warning instead
  // of risking an upstream 400. (avoids PF-004, PF-023)
  {
    id: "gpt-6-sol",
    provider: "codex",
    family: "sol",
    gen: [6],
    reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
  },
  {
    id: "gpt-6-luna",
    provider: "codex",
    family: "luna",
    gen: [6],
    reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
  },
  // The Codex picker removed these IDs on 2026-12-02. Both completed a live request on 2026-12-06.
  { id: "gpt-5.6-sol", provider: "codex", family: "sol", gen: [5, 6], retired: true },
  { id: "gpt-5.6-terra", provider: "codex", family: "terra", gen: [5, 6], retired: true },
  { id: "gpt-5.6-luna", provider: "codex", family: "luna", gen: [5, 6] },
  // Retired from ChatGPT/Codex on 2026-10-14.
  { id: "gpt-5.5", provider: "codex", gen: [5, 5], retired: true },
  ...TOGETHER_MODELS.map(({ id, family, removedOn }): ModelEntry => ({
    id, gen: [1], provider: "together",
    ...(family !== undefined ? { family } : {}),
    ...(removedOn !== undefined ? { retired: true } : {}),
  })),
  ...KIMI_MODELS.map(({ id, family, gen, reasoningEfforts, retired }): ModelEntry => ({
    id, gen: gen ?? [], provider: "kimi", reasoningEfforts,
    ...(family !== undefined ? { family } : {}),
    ...(retired === true ? { retired } : {}),
  })),
  ...GEMINI_MODELS.map((id): ModelEntry => ({ id, gen: [], provider: "gemini" })),
  ...GEMINI_TIERS.map(({ id, family, efforts }): ModelEntry => ({
    id, family, gen: [4], provider: "gemini", reasoningEfforts: Object.keys(efforts),
  })),
  ...ZAI_MODELS,
  ...AGY_MODELS,
];

// ---------------------------------------------------------------------------
// Reasoning effort vocabulary
// ---------------------------------------------------------------------------

/** Widened membership view of DEFAULT_REASONING_EFFORTS — derived, never re-spelled. */
const DEFAULT_REASONING_EFFORT_SET: ReadonlySet<string> = new Set(DEFAULT_REASONING_EFFORTS);

/**
 * The accepted effort vocabulary for one model.
 *
 * Use the entry's `reasoningEfforts` if it has one. Known entries without a list
 * keep the backend defaults. An unregistered ID accepts only the shared effort axis.
 *
 * @param registry Model registry (pass MODEL_REGISTRY in production).
 * @param model    MUST be the CANONICAL registry id, never an alias or family name.
 *                 `handleMessages` in codex-handler.ts passes the canonical ID to translateRequest.
 */
export const reasoningEffortsForModel = (
  registry: readonly ModelEntry[],
  model: string,
): readonly string[] => {
  const entry = registry.find((row) => row.id === model);
  return entry === undefined ? EFFORTS : entry.reasoningEfforts ?? DEFAULT_REASONING_EFFORTS;
};

// ---------------------------------------------------------------------------
// Anthropic-leg model names
// ---------------------------------------------------------------------------

/**
 * Names Claude Code treats as Anthropic models — the `model:` values its docs list for
 * subagents and its model-alias table (code.claude.com/docs/en/sub-agents and
 * /docs/en/model-config, checked 2026-09-26). Two arms:
 *
 * Prefix arm — generation and variant suffixes are covered too (`sonnet[1m]`,
 * `opusplan`, `claude-3-7-sonnet-…`):
 * - `inherit`: Claude Code's "inherit parent model" sentinel.
 * - `sonnet`, `opus`, `haiku`: Claude tier short-names (`opus` also covers `opusplan`).
 * - `claude-`: any Claude model id.
 *
 * Word arm — the exact word, or the word followed by a `[…]` variant suffix
 * (`fable[1m]`), never the prefix of a longer name, so `bestie` or `fabled` stay
 * available as Codex alias keys:
 * - `fable`: the Fable tier alias.
 * - `best`: resolves to Fable where available, otherwise Opus.
 *
 * `default` is deliberately absent: Claude Code documents it as a value that clears a
 * model override ("not itself a model alias"), not as a subagent `model:` value.
 */
// The prefix arm stays prefix-based (not exact) so variant tier names like `sonnet[1m]`
// or `opusplan` are also caught. An exact match would let such names slip through
// config validation and reopen the main-thread→Codex misroute hole (PF-007). The word
// arm is exact because `best` and `fable` are ordinary English prefixes.
const ANTHROPIC_NAME_RE = /^(?:inherit|sonnet|opus|haiku|claude-)|^(?:fable|best)(?:$|\[)/i;

/**
 * True when the default routing table reserves the bare name for Anthropic.
 *
 * The registry exposes reserved IDs and families only with a provider qualifier.
 * A model redirect rule in the user config can move the main session on purpose.
 *
 * `config.ts` refuses bare reserved names as alias keys or targets.
 * `agent-scan.ts` skips these names so doctor does not flag Claude subagents.
 */
export const isReservedAnthropicName = (name: string): boolean => ANTHROPIC_NAME_RE.test(name);

/**
 * Number of routable (non-retired) models for the given provider in a registry.
 *
 * Extracted from two byte-identical inline filter expressions that previously
 * appeared in server.ts (health endpoint) and cli.ts (serve banner) — applies
 * ADR-006 exactly once rather than two independent spellings. (CPLX-02/ARCH-10/PERF-08)
 *
 * Hoisted to module scope: MODEL_REGISTRY is compiled-in data, so callers that
 * always pass MODEL_REGISTRY get a deterministic result with no per-call allocation.
 */
export const routableModelCount = (registry: readonly ModelEntry[], provider: ProviderId): number =>
  registry.filter((e) => e.provider === provider && e.retired !== true).length;

/** Report admission, not sign-in or readiness. Count only the compiled agy IDs. */
export const agyRouteReport = (enabled: boolean) => ({
  state: enabled ? "on" as const : "off" as const,
  modelCount: enabled ? AGY_MODELS.length : 0,
});

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Registry entry → routing destination.
 *
 * `family` is spread conditionally rather than assigned: exactOptionalPropertyTypes is
 * on, so an entry with no family must omit the key entirely rather than set it to
 * `undefined`. Every ResolvedModel built from an entry goes through here so that rule
 * is stated once.
 */
const toResolvedModel = (entry: ModelEntry): ResolvedModel => ({
  id: entry.id,
  provider: entry.provider,
  ...(entry.family !== undefined ? { family: entry.family } : {}),
});

/**
 * Global claim on a bare family name, derived from the per-provider partition.
 *
 * Carries the winning ModelEntry (not just its id) so consumers read `gen` and
 * `provider` straight off it. Handing back an id instead forces every consumer to
 * re-find the entry in the registry and invent a fallback for the miss — and those
 * fallbacks are unreachable, because a winner is by construction a registry entry.
 */
type FamilyClaim =
  | { readonly kind: "unique"; readonly entry: ModelEntry }
  | { readonly kind: "contested"; readonly providers: readonly ProviderId[] };

/** Both views of family derivation, produced together by selectFamilyWinners. */
interface FamilySelection {
  /**
   * Per-provider partition: provider → family → winning entry.
   * byQualified needs this — "codex:sol" must resolve even when "sol" is contested,
   * because qualifying is precisely the mechanism for disambiguating a contest.
   */
  readonly byProvider: ReadonlyMap<ProviderId, ReadonlyMap<string, ModelEntry>>;
  /** Collapsed view: family → unique winner, or the list of contesting providers. */
  readonly claims: ReadonlyMap<string, FamilyClaim>;
}

/**
 * THE family selection rule. One implementation, no exceptions.
 *
 * Per provider, per family: the entry with the highest `gen` wins. Preview and
 * retired entries never win a family alias (they stay routable by exact id).
 * First-declared wins on an exact gen tie — the update guard is `> 0`, NEVER
 * `>= 0`, because `>= 0` silently makes the LAST-declared entry win.
 *
 * The per-provider map includes reserved families for qualified lookup.
 * The claims map omits reserved families and qualified-only winners.
 * A claim from two providers is contested. The router does not resolve it by bare name.
 */
export const selectFamilyWinners = (registry: readonly ModelEntry[]): FamilySelection => {
  const byProvider = new Map<ProviderId, Map<string, ModelEntry>>();

  for (const entry of registry) {
    if (entry.provider === "agy" || entry.family === undefined || entry.preview === true || entry.retired === true) continue;

    let familyBest = byProvider.get(entry.provider);
    if (familyBest === undefined) {
      familyBest = new Map<string, ModelEntry>();
      byProvider.set(entry.provider, familyBest);
    }

    const current = familyBest.get(entry.family);
    if (current === undefined || compareGen(entry.gen, current.gen) > 0) {
      // Strictly greater: new entry is newer. Exact tie (0): first-declared stays.
      familyBest.set(entry.family, entry);
    }
  }

  const claims = new Map<string, FamilyClaim>();
  for (const [provider, familyBest] of byProvider) {
    for (const [family, entry] of familyBest) {
      if (entry.qualifiedOnly || isReservedAnthropicName(family)) continue;
      const existing = claims.get(family);
      if (existing === undefined) {
        claims.set(family, { kind: "unique", entry });
      } else {
        const providers =
          existing.kind === "unique" ? [existing.entry.provider, provider] : [...existing.providers, provider];
        claims.set(family, { kind: "contested", providers });
      }
    }
  }

  return { byProvider, claims };
};

/** Use only unique bare claims and qualified-only winners in both displays. */
const displayFamilyWinners = ({ claims, byProvider }: FamilySelection): ReadonlyMap<string, ModelEntry> => {
  const winners = new Map<string, ModelEntry>();
  for (const [family, claim] of claims) {
    if (claim.kind === "unique") winners.set(family, claim.entry);
  }
  for (const [provider, families] of byProvider) {
    for (const [family, entry] of families) {
      if (entry.qualifiedOnly) winners.set(`${provider}:${family}`, entry);
    }
  }
  return winners;
};

const displayCanonical = (entry: ModelEntry): string =>
  entry.qualifiedOnly ? `${entry.provider}:${entry.id}` : entry.id;

interface AliasDeclaration {
  readonly alias: string;
  readonly target: string;
  readonly provider: ProviderId;
  readonly rejected: boolean;
  readonly keyPinned: boolean;
  readonly foreignTarget: boolean;
  readonly targetEntry: ModelEntry | undefined;
}

interface AliasShadow {
  readonly alias: string;
  readonly target: string;
  readonly provider: ProviderId;
  readonly reason: "exact_id" | "registry_target" | "cursor_family";
}

export const aliasShadowDetail: Readonly<Record<AliasShadow["reason"], string>> = {
  exact_id: "shadowed by an exact model ID",
  registry_target: "target shadows an ID in another registry; alias stays on Gemini",
  cursor_family: "alias takes precedence over the bare Cursor family",
};

const registryIds = (registry: readonly ModelEntry[]): ReadonlyMap<string, ModelEntry> => {
  const ids = new Map<string, ModelEntry>();
  for (const entry of registry) {
    if (entry.provider !== "cursor" && !entry.qualifiedOnly && !isReservedAnthropicName(entry.id) && !ids.has(entry.id)) ids.set(entry.id, entry);
  }
  return ids;
};

const closedQualifiersFor = (registry: readonly ModelEntry[]): ReadonlySet<ProviderId> =>
  new Set(registry.filter(entry => entry.qualifiedOnly).map(entry => entry.provider));

const closedQualifierIn = (qualifiers: ReadonlySet<ProviderId>, name: string): ProviderId | undefined => {
  for (const provider of qualifiers) {
    if (name.startsWith(`${provider}:`)) return provider;
  }
  return undefined;
};

/** Return the closed provider whose qualifier starts this name or name head. */
export const closedQualifierOf = (table: RoutingTable, name: string): ProviderId | undefined =>
  closedQualifierIn(table.closedQualifiers, name);

/**
 * Effective per-provider alias declarations, in PROVIDER_IDS order then key order.
 *
 * Own-property guard (Object.hasOwn) — a raw bracket read on a JSON-parsed object
 * returns inherited properties (e.g. `obj["constructor"]` returns Object) which would
 * silently misroute. First provider wins on a duplicate key.
 *
 * Share the verdict with both display builders. A reserved declaration does not
 * claim its name. Other declarations retain the first-provider rule.
 */
const collectAliasDeclarations = (
  ids: ReadonlyMap<string, ModelEntry>, aliasesByProvider: AliasesByProvider, closedQualifiers: ReadonlySet<ProviderId>,
): readonly AliasDeclaration[] => {
  const declarations: AliasDeclaration[] = [];
  const bound = new Set<string>();

  for (const provider of PROVIDER_IDS) {
    if (provider === "cursor" || provider === "agy" || provider === "devin") continue;
    const providerAliases = aliasesByProvider[provider];
    for (const alias of Object.keys(providerAliases)) {
      if (!Object.hasOwn(providerAliases, alias)) continue;
      const target = providerAliases[alias];
      if (target === undefined) continue;

      // A target also creates a routable name and can cover a direct row in the text report.
      const reserved = [alias, target].some(name => {
        const qualifier = closedQualifierIn(closedQualifiers, name);
        return isReservedAnthropicName(name) || name.startsWith(DEVIN_MODEL_QUALIFIER) || name.startsWith(GROK_MODEL_QUALIFIER)
          || (qualifier !== undefined && qualifier !== provider);
      });
      if (!reserved) {
        if (bound.has(alias)) continue; // first provider wins on duplicate keys
        bound.add(alias);
      }
      const entry = ids.get(target);
      // A foreign ID was an unregistered Gemini target before that ID entered the registry.
      const foreignTarget = provider === "gemini" && entry !== undefined && entry.provider !== provider;
      declarations.push({ alias, target, provider, foreignTarget, keyPinned: ids.has(alias),
        rejected: reserved || (provider === "together" && entry?.provider !== provider),
        targetEntry: foreignTarget ? undefined : entry });
    }
  }

  return declarations;
};

// ---------------------------------------------------------------------------
// Routing table builder (Phase B)
// ---------------------------------------------------------------------------

const CURSOR_FAMILY_NAMES = new Set(CURSOR_FAMILIES.map(({ family }) => family));

/**
 * Build an immutable routing table from the registry and per-provider alias maps.
 *
 * TOTAL: never throws. Problems are reported as data in the returned build object.
 * PURE: no I/O, no credential checks, no filesystem, no clock. Deterministic.
 *
 * Credential state is deliberately NOT an input. Routing must not depend on whether
 * a provider is configured — gating on credentials would turn a 401 "run codex login"
 * into an opaque 404, collapsing two distinguishable failure modes into one.
 *
 * @param entries         Model registry (pass MODEL_REGISTRY in production).
 * @param aliasesByProvider Per-provider alias maps. Required key for every ProviderId
 *                          so the type system enforces completeness when providers are added.
 */
export const buildRoutingTable = (
  entries: readonly ModelEntry[],
  aliasesByProvider: AliasesByProvider,
  { cursorFamilies = false }: { readonly cursorFamilies?: boolean } = {},
): RoutingTableBuild => {
  const registry = entries.filter(({ provider }) => provider !== "cursor" && provider !== "agy" && provider !== "devin");
  const closedQualifiers = closedQualifiersFor(entries);
  // --- 1. Registry self-check ---
  // Report reserved ids and families. Only qualified lookups expose those names.
  // Also report efforts outside DEFAULT_REASONING_EFFORTS. A model can only narrow that set.
  const reservedNameEntries: string[] = [];
  const unknownReasoningEfforts: { readonly id: string; readonly efforts: readonly string[] }[] = [];
  for (const entry of registry) {
    if (isReservedAnthropicName(entry.id) || (entry.family !== undefined && isReservedAnthropicName(entry.family))) {
      reservedNameEntries.push(entry.id);
    }
    if (entry.reasoningEfforts !== undefined) {
      const unknown = entry.reasoningEfforts.filter((effort) => !DEFAULT_REASONING_EFFORT_SET.has(effort));
      if (unknown.length > 0) unknownReasoningEfforts.push({ id: entry.id, efforts: unknown });
    }
  }

  // --- 2. byId: unreserved registry ids (including retired and preview) ---
  // Retired entries stay in byId so a pin on a retired id keeps routing and gets the
  // upstream's own error naming the provider, rather than silently dropping through.
  const ids = registryIds(registry);
  const byId = new Map([...ids].map(([id, entry]) => [id, entry.provider]));

  // --- 3. Family derivation (THE rule lives in selectFamilyWinners) ---
  // The per-provider partition makes a contested family detectable rather than
  // silently arbitrated; the collapsed claims map is derived from it in the same pass.
  // The display layer reads these same two views — see buildAliasRows.
  const { byProvider: perProviderFamilyBest, claims } = selectFamilyWinners(registry);

  const byFamily = new Map<string, FamilyResolution>();
  const ambiguousFamilies: FamilyProviders[] = [];

  for (const [family, claim] of claims) {
    if (claim.kind === "unique") {
      byFamily.set(family, { kind: "unique", model: toResolvedModel(claim.entry) });
    } else {
      byFamily.set(family, { kind: "ambiguous", providers: claim.providers });
      ambiguousFamilies.push({ family, providers: claim.providers });
    }
  }

  // --- 4. byQualified: "provider:id" and "provider:family" lookups ---
  // Supports rule-3 qualified resolution at request time without re-splitting names.
  // Only the compiled tier data can add to the agy namespace.
  const byQualified = new Map<string, ResolvedModel>(AGY_MODELS.map(entry =>
    [`${AGY_MODEL_QUALIFIER}${entry.id}`, toResolvedModel(entry)]));
  for (const { family, id } of GEMINI_TIERS) {
    const target = byQualified.get(`${AGY_MODEL_QUALIFIER}${id}`);
    if (target !== undefined) byQualified.set(`${AGY_MODEL_QUALIFIER}${family}`, target);
  }

  // All other registry ids as "provider:id"
  for (const entry of registry) {
    const qualified = `${entry.provider}:${entry.id}`;
    if (!byQualified.has(qualified)) {
      byQualified.set(qualified, toResolvedModel(entry));
    }
  }

  // Per-provider family winners as "provider:family" (ALL families — contested and unique alike).
  //
  // A qualified name explicitly states its provider, so a contested family is not ambiguous
  // in this context: "codex:pro" unambiguously means the codex provider's pro-family winner.
  // Skipping contested families here inverts the feature — qualifying is precisely the
  // mechanism for disambiguating a contested family, and omitting these entries means the
  // 400 "qualify with provider:name (e.g. codex:sol)" advice leads straight to unresolved.
  for (const [provider, providerMap] of perProviderFamilyBest) {
    for (const [family, entry] of providerMap) {
      const qualified = `${provider}:${family}`;
      if (!byQualified.has(qualified)) {
        byQualified.set(qualified, toResolvedModel(entry));
      }
    }
  }

  // A removed Together model keeps its short name. The Together handler then names the models that work.
  // Without this step the name goes to Anthropic, and a redirect rule with the name refuses the config.
  for (const entry of registry) {
    if (entry.provider !== "together" || entry.retired !== true || entry.family === undefined) continue;
    const model = toResolvedModel(entry);
    if (!byFamily.has(entry.family)) byFamily.set(entry.family, { kind: "unique", model });
    const qualified = `together:${entry.family}`;
    if (!byQualified.has(qualified)) byQualified.set(qualified, model);
  }

  // --- 5. byAlias: effective alias declarations (prototype-pollution guarded) ---
  // Iteration order, the own-property guard and the first-provider-wins rule all live in
  // collectAliasDeclarations — the display layer reads the same list, so the two cannot
  // disagree about which declarations are effective or which are PF-007 rejections.
  // Alias resolution is exactly ONE hop. "a → b" where b is itself an alias does NOT
  // chase to b's target. Without this bound, the first person wanting a→b→id writes
  // an unbounded loop with a cycle risk. (Project rule: every loop has an explicit bound.)
  const byAlias = new Map<string, ResolvedModel>();
  const rejectedAliases: { readonly alias: string; readonly target: string }[] = [];
  const danglingAliases: { readonly alias: string; readonly target: string; readonly provider: ProviderId }[] = [];
  const shadowedAliases: AliasShadow[] = [];
  const targetOnly: AliasDeclaration[] = [];
  const declarations = collectAliasDeclarations(ids, aliasesByProvider, closedQualifiers);

  for (const declaration of declarations) {
    const { alias, target, provider, rejected, keyPinned, foreignTarget, targetEntry } = declaration;
    if (rejected) {
      rejectedAliases.push({ alias, target });
      continue;
    }
    // A configured alias keeps priority over a Cursor family.
    if (keyPinned) shadowedAliases.push({ alias, target, provider, reason: "exact_id" });
    else if (foreignTarget) shadowedAliases.push({ alias, target, provider, reason: "registry_target" });
    else if (CURSOR_FAMILY_WINNERS.has(alias) && !byFamily.has(alias))
      shadowedAliases.push({ alias, target, provider, reason: "cursor_family" });

    byAlias.set(alias, targetEntry === undefined ? { id: target, provider } : toResolvedModel(targetEntry));
    if (targetEntry === undefined) {
      targetOnly.push(declaration);
      if (!foreignTarget) danglingAliases.push({ alias, target, provider });
    }
  }

  // Qualifying an alias must preserve its explicit override, including a family
  // override such as sol. Exact registry IDs remain pinned in either spelling.
  for (const { alias, provider, rejected, keyPinned } of declarations) {
    const model = byAlias.get(alias);
    if (!rejected && !keyPinned && model !== undefined) byQualified.set(`${provider}:${alias}`, model);
  }
  // An explicit declaration authorizes this target ID, not every unknown model.
  // Keep registry pins, actual aliases (including qualified ones) and family
  // defaults ahead of target-only names. Aliases still resolve exactly one hop.
  for (const { alias, target, provider } of targetOnly) {
    const model = byAlias.get(alias)!;
    if (!byId.has(target) && !byAlias.has(target) && !byFamily.has(target) && !byQualified.has(target))
      byAlias.set(target, model);
    const qualified = `${provider}:${target}`;
    if (!byQualified.has(qualified)) byQualified.set(qualified, model);
  }

  const qualifiedAliases = (provider: "cursor" | "devin", validId: (name: string) => boolean) => {
    const aliases = new Map<string, string>();
    for (const [alias, target] of Object.entries(aliasesByProvider[provider])) {
      if ([alias, target].some(name => isReservedAnthropicName(name) || !validId(name))) {
        rejectedAliases.push({ alias, target });
      } else {
        aliases.set(alias, target);
      }
    }
    return aliases;
  };
  const cursorAliases = qualifiedAliases("cursor", isCursorModelId);
  const devinAliases = qualifiedAliases("devin", isDevinModelId);

  // Register bare Cursor claims last. Native claims and legacy aliases keep priority.
  const shadowedCursorFamilies: FamilyProviders[] = [];
  if (cursorFamilies) {
    for (const family of CURSOR_FAMILY_NAMES) {
      if (isReservedAnthropicName(family)) continue;
      const exact = byId.get(family);
      const native = byFamily.get(family);
      if (exact !== undefined) {
        shadowedCursorFamilies.push({ family, providers: [exact] });
      } else if (native !== undefined) {
        const providers = native.kind === "unique" ? [native.model.provider] : native.providers;
        shadowedCursorFamilies.push({ family, providers });
      } else {
        const winner = CURSOR_FAMILY_WINNERS.get(family);
        if (winner !== undefined) byFamily.set(family, { kind: "unique", model: { id: winner.id, provider: "cursor" } });
      }
    }
  }

  const table: RoutingTable = { byId, byFamily, byQualified, byAlias, cursorAliases, devinAliases, closedQualifiers };

  return { table, rejectedAliases, shadowedAliases, danglingAliases, ambiguousFamilies, shadowedCursorFamilies,
    reservedNameEntries, unknownReasoningEfforts };
};

// ---------------------------------------------------------------------------
// Request-time resolver (Phase B)
// ---------------------------------------------------------------------------

const INVALID_QUALIFIED_MODEL_ERRORS = {
  agy: AGY_ERRORS.bad_id,
  devin: DEVIN_ERRORS.bad_id,
  grok: GROK_ERRORS.bad_id,
  cursor: CURSOR_ERRORS.bad_id,
  ollama: { ...OLLAMA_ERRORS.invalid_id, headers: {} },
  together: {
    status: 400, type: "invalid_request_error", headers: {},
    text: "Invalid model id after the together: qualifier.",
  },
} as const;

/** Return a fixed reply for an invalid_qualified resolution without using the id. */
export const invalidQualifiedModelError = (name: string | undefined, provider?: ProviderId) => {
  if (provider === "ollama" && name !== undefined && ollamaModelNameKind(name) === "near_miss") {
    return { ...OLLAMA_ERRORS.invalid_qualifier, headers: {} };
  }
  if (provider === undefined) {
    if (name?.startsWith(CURSOR_MODEL_QUALIFIER)) return INVALID_QUALIFIED_MODEL_ERRORS.cursor;
    return INVALID_QUALIFIED_MODEL_ERRORS.together;
  }
  if (provider === "agy" || provider === "cursor" || provider === "together" || provider === "ollama" || provider === "devin"
    || provider === "grok") {
    return INVALID_QUALIFIED_MODEL_ERRORS[provider];
  }
  return { ...INVALID_QUALIFIED_MODEL_ERRORS.together, text: `Invalid model id after the ${provider}: qualifier.` };
};

/**
 * Resolve a model name to a concrete destination using a pre-built routing table.
 *
 * The server uses this resolver when no model redirect matches.
 * The router accepts the result and does not match model names.
 *
 * The Cursor qualifier owns its namespace. It uses only Cursor aliases, one hop.
 * A Cursor family maps to its newest included version before the ID check.
 * The agy qualifier accepts only compiled tier IDs, family names and fixed-effort IDs.
 * The Grok qualifier accepts the family name and names of the Grok form. It has no aliases.
 * The Ollama qualifier owns its namespace and does not consult the registry or aliases.
 * For all other model names, resolution follows these rules:
 *
 * 1. Exact id in byId → resolved. Canonical ids ALWAYS win; no alias can hijack one.
 *    Gemini and closed qualifiers resolve only through their own qualified lookup.
 * 2. Configured alias or otherwise-unclaimed declared target → resolved (one hop).
 * 3. Qualified "provider:id" → look up the name for a known provider.
 *    For Together only, accept an unlisted id if it matches the grammar.
 *    An invalid Together id returns invalid_qualified. An unknown prefix returns unknown_qualifier.
 * 4. Family lookup → unique claimant: resolved; contested: ambiguous.
 * 5. Otherwise → unresolved.
 *
 * Colon hazard: rule 1 fires before qualified parsing, so a registry id that legitimately
 * contains a colon (e.g. "llama3:8b") wins without ever reaching rule 3.
 */
export const resolveModel = (table: RoutingTable, name: string): ModelResolution => {
  if (name.startsWith(CURSOR_MODEL_QUALIFIER)) {
    const typed = name.slice(CURSOR_MODEL_QUALIFIER.length);
    if (!isCursorModelId(typed)) return { kind: "invalid_qualified" };
    const id = resolveCursorModelId(table.cursorAliases.get(typed) ?? typed);
    return { kind: "resolved", target: { id, provider: "cursor" } };
  }

  if (name.startsWith(AGY_MODEL_QUALIFIER)) {
    const target = table.byQualified.get(name);
    return target === undefined ? { kind: "invalid_qualified", provider: "agy" } : { kind: "resolved", target };
  }

  if (name.startsWith(DEVIN_MODEL_QUALIFIER)) {
    const typed = name.slice(DEVIN_MODEL_QUALIFIER.length);
    if (!isDevinModelId(typed)) return { kind: "invalid_qualified", provider: "devin" };
    return { kind: "resolved", target: { provider: "devin", id: table.devinAliases.get(typed) ?? typed } };
  }

  if (name.startsWith(GROK_MODEL_QUALIFIER)) {
    const id = resolveGrokModelId(name.slice(GROK_MODEL_QUALIFIER.length));
    return id === undefined ? { kind: "invalid_qualified", provider: "grok" } : { kind: "resolved", target: { provider: "grok", id } };
  }

  const ollamaName = ollamaModelNameKind(name);
  if (ollamaName === "near_miss") return { kind: "invalid_qualified", provider: "ollama" };
  if (ollamaName === "exact") {
    const canonical = parseOllamaModelId(name.slice(OLLAMA_MODEL_QUALIFIER.length));
    return canonical.ok
      ? { kind: "resolved", target: { id: canonical.value, provider: "ollama" } }
      : { kind: "invalid_qualified", provider: "ollama" };
  }

  // Rule 1: exact id — ALWAYS wins (ADR-005)
  const exactProvider = table.byId.get(name);
  if (exactProvider !== undefined) {
    // Look up the full ResolvedModel from byQualified (carries family if present).
    const qualified = `${exactProvider}:${name}`;
    const fullModel = table.byQualified.get(qualified);
    const model: ResolvedModel =
      fullModel !== undefined ? fullModel : { id: name, provider: exactProvider };
    return { kind: "resolved", target: model };
  }

  // A Gemini qualifier can select only a Gemini target, even when a different provider declares the name as an alias.
  if (name.startsWith("gemini:")) {
    const target = table.byQualified.get(name);
    return target?.provider === "gemini" ? { kind: "resolved", target } : { kind: "invalid_qualified", provider: "gemini" };
  }

  const closedProvider = closedQualifierOf(table, name);
  if (closedProvider !== undefined) {
    const target = table.byQualified.get(name);
    return target?.provider === closedProvider
      ? { kind: "resolved", target }
      : { kind: "invalid_qualified", provider: closedProvider };
  }

  // Rule 2: alias (Map built with Object.hasOwn — prototype-pollution safe at build time)
  // Alias resolution is exactly ONE hop: if target is itself an alias we do NOT follow it.
  const aliasModel = table.byAlias.get(name);
  if (aliasModel !== undefined) {
    return { kind: "resolved", target: aliasModel };
  }

  // Rule 3: qualified "provider:id" or "provider:family"
  // A split counts as qualified ONLY when the prefix is a member of PROVIDER_IDS.
  // This prevents "llama3:8b" from being parsed as provider "llama3".
  const colonIndex = name.indexOf(":");
  if (colonIndex !== -1) {
    const prefix = name.slice(0, colonIndex);
    if ((PROVIDER_IDS as readonly string[]).includes(prefix)) {
      const qualifiedModel = table.byQualified.get(name);
      if (qualifiedModel !== undefined) {
        return { kind: "resolved", target: qualifiedModel };
      }
      if (prefix === "together") {
        const id = name.slice(colonIndex + 1);
        if (!isTogetherModelId(id)) return { kind: "invalid_qualified" };
        return { kind: "resolved", target: { id, provider: prefix } };
      }
      return { kind: "unresolved" };
    }
    // Unknown prefix — not a provider name → distinguishable from "model not found" (F5)
    return { kind: "unknown_qualifier", qualifier: prefix };
  }

  // Rule 4: family
  const familyResolution = table.byFamily.get(name);
  if (familyResolution !== undefined) {
    if (familyResolution.kind === "unique") {
      return { kind: "resolved", target: familyResolution.model };
    }
    return { kind: "ambiguous", name, providers: familyResolution.providers };
  }

  // Rule 5: unresolved
  return { kind: "unresolved" };
};

// ---------------------------------------------------------------------------
// Report formatting — model-centric and alias-centric views
// ---------------------------------------------------------------------------

/** An alias entry attached to a ModelRow (name + how it was derived). */
export interface AliasEntry {
  readonly name: string;
  readonly source: "derived" | "config";
}

/**
 * Model-centric row: one entry per registry model, with all aliases attached.
 * Used for JSON output (models --json) and parity testing.
 *
 * exactOptionalPropertyTypes: family and gen use conditional spreads so the
 * field is truly absent (not undefined) when unknown.
 */
export interface ModelRow {
  readonly id: string;
  readonly provider: ProviderId;
  readonly aliases: readonly AliasEntry[];
  /** Present when the registry entry has a family key. */
  readonly family?: string;
  /** Present when the generation is known (always for registry entries); absent means unknown. */
  readonly gen?: readonly number[];
  /**
   * Present only when the registry entry NARROWS the effort vocabulary; absent means
   * DEFAULT_REASONING_EFFORTS applies. Absent is therefore meaningful, so the key is
   * omitted rather than filled with the default set — emitting the default would make
   * every row claim a narrowing it does not have, and would restate a vocabulary that
   * already has exactly one home (PF-014).
   */
  readonly reasoningEfforts?: readonly string[];
  /** True when the model is not retired. */
  readonly routable: boolean;
  /** Always-present boolean — consumers write `if (m.preview)` with no `?? false`. */
  readonly preview: boolean;
  /** Always-present boolean — consumers write `if (m.retired)` with no `?? false`. */
  readonly retired: boolean;
  /** Always "registry" for MODEL_REGISTRY entries. */
  readonly source: "registry";
}

/** Alias-centric row: one entry per alias or one direct row per aliasless model. */
export interface AliasTableRow {
  /** Empty string for "direct" rows (models with no alias coverage). */
  readonly alias: string;
  readonly canonical: string;
  readonly provider: ProviderId;
  /**
   * Display generation string: dot-joined gen tuple (e.g. "5.6", "5.5"),
   * `""` when the gen tuple is empty, or `"?"` when the canonical is absent
   * from the registry (dangling alias target).
   */
  readonly gen: string;
  /** True for non-retired models. */
  readonly enabled: boolean;
  readonly source: "derived" | "config" | "direct";
}

/**
 * Build alias-centric rows for human-readable table display.
 *
 * One row per alias (config declarations first, then derived family aliases), plus
 * one "direct" row per non-retired model that has no alias coverage.
 *
 * Invariant with buildModelRows: the alias names in every ModelRow correspond
 * exactly to the non-direct AliasTableRows that share the same canonical.
 */
export const buildAliasRows = (
  registry: readonly ModelEntry[],
  aliasesByProvider: AliasesByProvider,
): readonly AliasTableRow[] => {
  // Same rule, same claims, same declaration list the router reads — see buildRoutingTable.
  const familyWinners = displayFamilyWinners(selectFamilyWinners(registry));
  const declarations = collectAliasDeclarations(registryIds(registry), aliasesByProvider, closedQualifiersFor(registry));

  const rows: AliasTableRow[] = [];
  const coveredAliases = new Set<string>();
  const coveredCanonicals = new Set<string>();

  // Config alias declarations first (they shadow derived aliases of the same name).
  for (const { alias, target, provider, rejected, keyPinned, targetEntry } of declarations) {
    if (rejected || keyPinned) continue;
    rows.push({ alias, canonical: target, provider: targetEntry?.provider ?? provider,
      gen: targetEntry?.gen.join(".") ?? "?", enabled: targetEntry?.retired !== true, source: "config" });
    coveredAliases.add(alias);
    if (targetEntry !== undefined) coveredCanonicals.add(`${targetEntry.provider}:${target}`);
  }

  // Derived family aliases (skip any alias already covered by a config declaration).
  // A family winner IS a registry entry, so gen and provider are read straight off it —
  // there is no "target missing from the registry" case to fall back from.
  for (const [family, entry] of familyWinners) {
    if (coveredAliases.has(family)) continue;
    const canonical = displayCanonical(entry);
    rows.push({
      alias: family,
      canonical,
      provider: entry.provider,
      gen: entry.gen.join("."),
      enabled: true,
      source: "derived",
    });
    coveredAliases.add(family);
    coveredCanonicals.add(canonical);
  }

  // Direct rows for non-retired models with no alias coverage
  for (const entry of registry) {
    const canonical = displayCanonical(entry);
    if (entry.retired === true || coveredCanonicals.has(canonical)) continue;
    coveredCanonicals.add(canonical);
    rows.push({
      alias: "",
      canonical,
      provider: entry.provider,
      gen: entry.gen.join("."),
      enabled: true,
      source: "direct",
    });
  }

  return rows;
};

/**
 * Build model-centric rows for JSON output and parity testing.
 *
 * One row per registry entry. Aliases include all config declarations pointing to
 * this model (source: "config") and all derived family aliases where this model
 * is the family winner (source: "derived"). Order within aliases: config first.
 *
 * Invariant with buildAliasRows: the alias names on each ModelRow correspond
 * exactly to the non-direct AliasTableRows that share the same canonical.
 */
export const buildModelRows = (
  registry: readonly ModelEntry[],
  aliasesByProvider: AliasesByProvider,
): readonly ModelRow[] => {
  // Same rule, same claims, same declaration list the router reads — see buildRoutingTable.
  const familyWinners = displayFamilyWinners(selectFamilyWinners(registry));
  const declarations = collectAliasDeclarations(registryIds(registry), aliasesByProvider, closedQualifiersFor(registry));

  // Key by registry row so providers with the same wire id do not share aliases.
  const aliasesByModel = new Map<ModelEntry, AliasEntry[]>();
  for (const entry of registry) {
    aliasesByModel.set(entry, []);
  }

  const configAliases = new Set<string>();
  for (const { alias, targetEntry, rejected, keyPinned } of declarations) {
    if (rejected || keyPinned) continue;
    configAliases.add(alias);
    if (targetEntry !== undefined) aliasesByModel.get(targetEntry)?.push({ name: alias, source: "config" });
  }

  // Derived family aliases (skip if shadowed by a config declaration with the same name)
  for (const [family, entry] of familyWinners) {
    if (configAliases.has(family)) continue;
    const list = aliasesByModel.get(entry);
    if (list !== undefined) list.push({ name: family, source: "derived" });
  }

  return registry.map((entry) => {
    const aliases = aliasesByModel.get(entry) ?? [];
    const row: ModelRow = {
      id: entry.id,
      provider: entry.provider,
      aliases,
      ...(entry.family !== undefined ? { family: entry.family } : {}),
      ...(entry.gen.length > 0 ? { gen: entry.gen } : {}),
      ...(entry.reasoningEfforts !== undefined ? { reasoningEfforts: entry.reasoningEfforts } : {}),
      routable: entry.retired !== true,
      preview: entry.preview === true,
      retired: entry.retired === true,
      source: "registry",
    };
    return row;
  });
};

/** Input for formatModelsReport. Config-free so cli.ts and doctor.ts can call without circular imports. */
export interface FormatModelsReportInput {
  readonly registry: readonly ModelEntry[];
  readonly aliasesByProvider: AliasesByProvider;
  readonly isRemoved?: (id: ProviderId) => boolean;
  readonly isDisabled?: (id: ProviderId) => boolean;
}

/**
 * Format a human-readable, colorless alias table.
 * Callers wrap with their own display logic (picocolors, indentation, etc.).
 *
 * Columns: alias → canonical  provider  gen:X.Y  enabled|disabled|removed  (derived)|(config)|(direct)
 */
export const formatModelsReport = (input: FormatModelsReportInput): readonly string[] => {
  const rows = buildAliasRows(input.registry, input.aliasesByProvider).map(row => {
    if (input.isRemoved?.(row.provider)) return { ...row, status: "removed" };
    return { ...row, status: row.enabled && !input.isDisabled?.(row.provider) ? "enabled" : "disabled" };
  });
  if (rows.length === 0) return [];

  const aliasWidth = rows.reduce((acc, r) => Math.max(acc, r.alias.length), 0);
  const canonWidth = rows.reduce((acc, r) => Math.max(acc, r.canonical.length), 0);
  const providerWidth = rows.reduce((acc, r) => Math.max(acc, r.provider.length), 0);
  const genWidth = rows.reduce((acc, r) => Math.max(acc, `gen:${r.gen}`.length), 0);
  const statusWidth = rows.reduce((acc, r) => Math.max(acc, r.status.length), 0);

  return rows.map((r) => {
    const alias = r.alias.padEnd(aliasWidth);
    const canon = r.canonical.padEnd(canonWidth);
    const provider = r.provider.padEnd(providerWidth);
    const gen = `gen:${r.gen}`.padEnd(genWidth);
    const status = r.status.padEnd(statusWidth);
    const source = r.source === "derived" ? "(derived)" : r.source === "config" ? "(config)" : "(direct)";
    return `${alias}  →  ${canon}  ${provider}  ${gen}  ${status}  ${source}`;
  });
};
