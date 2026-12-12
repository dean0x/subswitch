// Model registry and resolver for subswitch.
import { isTogetherModelId, TOGETHER_MODELS } from "./together-models.js";
import { KIMI_MODELS } from "./kimi-models.js";
import { CURSOR_MODEL_QUALIFIER, CURSOR_SHORT_NAMES, isCursorModelId } from "./cursor-models.js";
import { CURSOR_ERRORS } from "./cursor-errors.js";
import { GEMINI_FAMILY_BY_ID, GEMINI_MODELS } from "./gemini-models.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Closed tuple of all supported provider identifiers. Codex stays first; a new id goes last. */
export const PROVIDER_IDS = ["codex", "together", "kimi", "gemini", "cursor"] as const;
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
  /** Optional model-specific set of accepted Responses reasoning efforts. */
  readonly reasoningEfforts?: readonly string[];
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
}

/** Result of buildRoutingTable — table plus diagnostic lists. */
export interface RoutingTableBuild {
  readonly table: RoutingTable;
  /** Aliases rejected because their key or target is a reserved Anthropic name (PF-007). */
  readonly rejectedAliases: readonly { readonly alias: string; readonly target: string }[];
  /**
   * Aliases whose target is NOT in the registry (forward-compat: the router still routes them,
   * but the target won't appear in model rows and is invisible to diagnostics without this list).
   * Doctor surfaces these as a warning so the user knows the alias may resolve to nothing useful.
   */
  readonly danglingAliases: readonly { readonly alias: string; readonly target: string; readonly provider: ProviderId }[];
  /** Families claimed by more than one provider. */
  readonly ambiguousFamilies: readonly {
    readonly family: string;
    readonly providers: readonly ProviderId[];
  }[];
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
 * - invalid_qualified: a malformed Together or Cursor id, or an unlisted Gemini-qualified name.
 * - unknown_qualifier: name looks like provider:id but the prefix is not in PROVIDER_IDS.
 *   Distinguishable from unresolved so Phase D can emit "unknown provider 'X'" vs "unknown model".
 */
export type ModelResolution =
  | { readonly kind: "resolved"; readonly target: ResolvedModel }
  | { readonly kind: "ambiguous"; readonly name: string; readonly providers: readonly ProviderId[] }
  | { readonly kind: "unresolved" }
  | { readonly kind: "invalid_qualified"; readonly provider?: "gemini" }
  | { readonly kind: "unknown_qualifier"; readonly qualifier: string };

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

/**
 * The canonical model registry defines the exact IDs for routing.
 * Do not delete entries. Mark them `retired` to keep existing pins valid.
 * The relay sends an exact pin to its provider, not to Anthropic.
 * The provider determines if the model still accepts requests.
 */
export const MODEL_REGISTRY: readonly ModelEntry[] = [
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
  ...TOGETHER_MODELS.map(({ id, family }): ModelEntry => ({
    id, gen: [1], provider: "together",
    ...(family !== undefined ? { family } : {}),
  })),
  ...KIMI_MODELS.map(({ id, family, gen, reasoningEfforts }): ModelEntry => ({
    id, gen: gen ?? [], provider: "kimi", reasoningEfforts,
    ...(family !== undefined ? { family } : {}),
  })),
  ...GEMINI_MODELS.map((id): ModelEntry => {
    const family = GEMINI_FAMILY_BY_ID.get(id);
    return family === undefined
      ? { id, gen: [], provider: "gemini" }
      : { id, family, gen: [4], provider: "gemini" };
  }),
];

// ---------------------------------------------------------------------------
// Reasoning effort vocabulary
// ---------------------------------------------------------------------------

/**
 * Effort values the Codex backend accepts for `reasoning.effort` when a registry
 * entry declares no narrower set of its own. Its 400 error enumerates exactly this
 * set (verified live 2026-07-21).
 *
 * THE vocabulary — declared once, next to the registry it describes. A registry
 * entry's `reasoningEfforts` narrows this set; nothing else may re-spell it, because
 * a literal duplicated across files drifts the moment one copy is updated (PF-014).
 */
export const DEFAULT_REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** Widened membership view of DEFAULT_REASONING_EFFORTS — derived, never re-spelled. */
const DEFAULT_REASONING_EFFORT_SET: ReadonlySet<string> = new Set(DEFAULT_REASONING_EFFORTS);

/**
 * The accepted effort vocabulary for one model.
 *
 * TOTAL: returns the entry's own `reasoningEfforts` when it declares one, otherwise
 * `DEFAULT_REASONING_EFFORTS`. Never returns undefined, so the caller makes a single
 * positive membership test rather than branching between two authorities.
 *
 * @param registry Model registry (pass MODEL_REGISTRY in production).
 * @param model    MUST be the CANONICAL registry id, never an alias or family name.
 *                 An alias misses the `find` and falls back to the default set, which
 *                 silently WIDENS validation for a model that declares a narrower one
 *                 (e.g. `astra` would accept `none`, which `gpt-6-astra` rejects).
 *                 `handleMessages` in codex-handler.ts substitutes the canonical id before
 *                 calling translateRequest, which guarantees this precondition. (applies ADR-007)
 */
export const reasoningEffortsForModel = (
  registry: readonly ModelEntry[],
  model: string,
): readonly string[] => registry.find((entry) => entry.id === model)?.reasoningEfforts ?? DEFAULT_REASONING_EFFORTS;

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

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Compare two generation tuples element-wise.
 * Returns positive if a is newer, negative if b is newer, 0 on exact tie.
 *
 * Numeric element comparison — NOT string comparison.
 * [5,10] > [5,6] and [6,0] > [5,99]; longer tuple wins on equal prefix ([5,6,1] > [5,6]).
 * On exact tie the caller must keep the first-declared winner (do NOT update on 0).
 *
 * noUncheckedIndexedAccess: every element read uses ?? 0.
 */
export const compareGen = (a: readonly number[], b: readonly number[]): number => {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const ai = a[i] ?? 0;
    const bi = b[i] ?? 0;
    if (ai !== bi) return ai - bi;
  }
  return 0;
};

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
 * The claims map omits reserved families. The router and display use it for bare names.
 * A claim from two providers is contested. The router does not resolve it by bare name.
 */
const selectFamilyWinners = (registry: readonly ModelEntry[]): FamilySelection => {
  const byProvider = new Map<ProviderId, Map<string, ModelEntry>>();

  for (const entry of registry) {
    if (entry.family === undefined || entry.preview === true || entry.retired === true) continue;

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
      if (isReservedAnthropicName(family)) continue;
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

/**
 * Flat family → winning entry view, keeping ONLY uniquely-claimed families.
 *
 * Derived from the claims map rather than recomputed, so "which families are
 * routable by bare name" has exactly one answer. A contested family is dropped
 * here for the same reason resolveModel returns `ambiguous` for it: the bare name
 * does not route, so nothing may display it as though it did.
 */
const flattenUniqueFamilies = (
  claims: ReadonlyMap<string, FamilyClaim>,
): ReadonlyMap<string, ModelEntry> => {
  const unique = new Map<string, ModelEntry>();
  for (const [family, claim] of claims) {
    if (claim.kind === "unique") unique.set(family, claim.entry);
  }
  return unique;
};

/** One effective alias declaration, with its declaring provider and PF-007 verdict. */
interface AliasDeclaration {
  readonly alias: string;
  readonly target: string;
  /** The provider whose config block declared it — the fallback when the target is unknown. */
  readonly provider: ProviderId;
  /** True when the key or the target is a reserved Anthropic name (PF-007). */
  readonly reserved: boolean;
}

/**
 * Effective per-provider alias declarations, in PROVIDER_IDS order then key order.
 *
 * Own-property guard (Object.hasOwn) — a raw bracket read on a JSON-parsed object
 * returns inherited properties (e.g. `obj["constructor"]` returns Object) which would
 * silently misroute. First provider wins on a duplicate key.
 *
 * `reserved` marks PF-007 rejections so the router and the display layer classify
 * identically. Deduplication applies only to non-reserved keys: a reserved declaration
 * never binds the name, so a later provider's reserved declaration of the same name is
 * still a distinct rejection worth reporting.
 */
const collectAliasDeclarations = (
  aliasesByProvider: AliasesByProvider,
): readonly AliasDeclaration[] => {
  const declarations: AliasDeclaration[] = [];
  const bound = new Set<string>();

  for (const provider of PROVIDER_IDS) {
    const providerAliases = aliasesByProvider[provider];
    for (const alias of Object.keys(providerAliases)) {
      if (!Object.hasOwn(providerAliases, alias)) continue;
      const target = providerAliases[alias];
      if (target === undefined) continue;

      const reserved = isReservedAnthropicName(alias) || isReservedAnthropicName(target);
      if (!reserved) {
        if (bound.has(alias)) continue; // first provider wins on duplicate keys
        bound.add(alias);
      }
      declarations.push({ alias, target, provider, reserved });
    }
  }

  return declarations;
};

// ---------------------------------------------------------------------------
// Routing table builder (Phase B)
// ---------------------------------------------------------------------------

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
 * @param registry        Model registry (pass MODEL_REGISTRY in production).
 * @param aliasesByProvider Per-provider alias maps. Required key for every ProviderId
 *                          so the type system enforces completeness when providers are added.
 */
export const buildRoutingTable = (
  registry: readonly ModelEntry[],
  aliasesByProvider: AliasesByProvider,
): RoutingTableBuild => {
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
  const byId = new Map<string, ProviderId>();
  for (const entry of registry) {
    if (isReservedAnthropicName(entry.id)) continue;
    if (!byId.has(entry.id)) {
      byId.set(entry.id, entry.provider);
    }
  }

  // --- 3. Family derivation (THE rule lives in selectFamilyWinners) ---
  // The per-provider partition makes a contested family detectable rather than
  // silently arbitrated; the collapsed claims map is derived from it in the same pass.
  // The display layer reads these same two views — see buildAliasRows.
  const { byProvider: perProviderFamilyBest, claims } = selectFamilyWinners(registry);

  const byFamily = new Map<string, FamilyResolution>();
  const ambiguousFamilies: { readonly family: string; readonly providers: readonly ProviderId[] }[] = [];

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
  const byQualified = new Map<string, ResolvedModel>();

  // All registry ids as "provider:id"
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
  const declarations = collectAliasDeclarations(aliasesByProvider);

  for (const { alias, target, provider, reserved } of declarations) {
    // PF-007: a reserved key would route main-thread traffic to Codex; a reserved target
    // becomes routable via the alias map, which decideRoute's exact-membership check
    // would then match.
    if (reserved || (provider === "together" && byId.get(target) !== provider)) {
      rejectedAliases.push({ alias, target });
      continue;
    }

    // Build ResolvedModel from the target. If the target is a known registry entry,
    // carry its family. Otherwise assume it belongs to the declaring provider
    // (forward-compat: unknown ids may land when the registry catches up).
    const targetEntry = registry.find((e) => e.id === target);
    const targetProvider = byId.get(target) ?? provider;
    const model: ResolvedModel =
      targetEntry?.family !== undefined
        ? { id: target, provider: targetProvider, family: targetEntry.family }
        : { id: target, provider: targetProvider };
    byAlias.set(alias, model);

    // Track dangling aliases (target not in registry).
    // The router still routes them (forward-compat), but they are invisible to
    // buildModelRows and buildAliasRows disagrees with the router on enabled state.
    if (!byId.has(target)) {
      danglingAliases.push({ alias, target, provider });
    }
  }

  // Qualifying an alias must preserve its explicit override, including a family
  // override such as sol. Exact registry IDs remain pinned in either spelling.
  for (const { alias, provider, reserved } of declarations) {
    if (!reserved && byAlias.has(alias) && !byId.has(alias))
      byQualified.set(`${provider}:${alias}`, byAlias.get(alias)!);
  }
  // An explicit declaration authorizes this target ID, not every unknown model.
  // Keep registry pins, actual aliases (including qualified ones) and family
  // defaults ahead of target-only names. Aliases still resolve exactly one hop.
  for (const { alias, target, provider } of danglingAliases) {
    const model = byAlias.get(alias)!;
    if (!byAlias.has(target) && !byFamily.has(target) && !byQualified.has(target))
      byAlias.set(target, model);
    const qualified = `${provider}:${target}`;
    if (!byQualified.has(qualified)) byQualified.set(qualified, model);
  }

  const table: RoutingTable = {
    byId,
    byFamily,
    byQualified,
    byAlias,
  };

  return { table, rejectedAliases, danglingAliases, ambiguousFamilies, reservedNameEntries, unknownReasoningEfforts };
};

// ---------------------------------------------------------------------------
// Request-time resolver (Phase B)
// ---------------------------------------------------------------------------

const INVALID_QUALIFIED_MODEL_ERRORS = {
  cursor: CURSOR_ERRORS.bad_id,
  together: {
    status: 400, type: "invalid_request_error", headers: {},
    text: "Invalid model id after the together: qualifier.",
  },
  gemini: {
    status: 400, type: "invalid_request_error", headers: {},
    text: "Invalid model id after the gemini: qualifier.",
  },
} as const;

/** Return a fixed reply for an invalid_qualified resolution without using the id. */
export const invalidQualifiedModelError = (name: string | undefined) => {
  if (name?.startsWith(CURSOR_MODEL_QUALIFIER)) return INVALID_QUALIFIED_MODEL_ERRORS.cursor;
  if (name?.startsWith("gemini:")) return INVALID_QUALIFIED_MODEL_ERRORS.gemini;
  return INVALID_QUALIFIED_MODEL_ERRORS.together;
};

/**
 * Resolve a model name to a concrete destination using a pre-built routing table.
 *
 * The server uses this resolver when no model redirect matches.
 * The router accepts the result and does not match model names.
 *
 * The Cursor qualifier owns its namespace. It does not use registry ids or aliases. A fixed Cursor short name
 * (CURSOR_SHORT_NAMES) maps to its target id before the Cursor id check.
 * For all other model names, resolution follows these rules:
 *
 * 1. Exact id in byId → resolved. Canonical ids ALWAYS win; no alias can hijack one.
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
    const id = CURSOR_SHORT_NAMES.get(typed) ?? typed;
    if (!isCursorModelId(id)) return { kind: "invalid_qualified" };
    return { kind: "resolved", target: { id, provider: "cursor" } };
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
  const familyWinners = flattenUniqueFamilies(selectFamilyWinners(registry).claims);

  const rows: AliasTableRow[] = [];
  const coveredAliases = new Set<string>();
  const coveredCanonicals = new Set<string>();

  // Config alias declarations first (they shadow derived aliases of the same name).
  for (const declaration of collectAliasDeclarations(aliasesByProvider)) {
    // PF-007 rejections are dropped by the router, so they must not appear here as
    // routable rows — that is exactly the display↔routing divergence this module avoids.
    if (declaration.reserved) continue;

    const { alias, target, provider: declaringProvider } = declaration;
    const entry = registry.find((e) => e.id === target);
    // A dangling target has no registry entry, so its generation is genuinely unknown
    // and its provider is the one that declared it — matching the router's own
    // forward-compat rule (`byId.get(target) ?? provider`).
    const genStr = entry !== undefined ? entry.gen.join(".") : "?";
    const provider: ProviderId = entry?.provider ?? declaringProvider;
    // Enabled: if the target is in the registry, use its retired flag. If not (dangling),
    // enabled=true because the router still routes it via forward-compat (unknown target
    // is assumed to belong to the declaring provider and is treated as routable).
    const enabled = entry !== undefined ? entry.retired !== true : true;
    rows.push({ alias, canonical: target, provider, gen: genStr, enabled, source: "config" });
    coveredAliases.add(alias);
    coveredCanonicals.add(target);
  }

  // Derived family aliases (skip any alias already covered by a config declaration).
  // A family winner IS a registry entry, so gen and provider are read straight off it —
  // there is no "target missing from the registry" case to fall back from.
  for (const [family, entry] of familyWinners) {
    if (coveredAliases.has(family)) continue;
    rows.push({
      alias: family,
      canonical: entry.id,
      provider: entry.provider,
      gen: entry.gen.join("."),
      enabled: true,
      source: "derived",
    });
    coveredAliases.add(family);
    coveredCanonicals.add(entry.id);
  }

  // Direct rows for non-retired models with no alias coverage
  for (const entry of registry) {
    if (entry.retired === true || coveredCanonicals.has(entry.id)) continue;
    coveredCanonicals.add(entry.id);
    rows.push({
      alias: "",
      canonical: entry.id,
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
  const familyWinners = flattenUniqueFamilies(selectFamilyWinners(registry).claims);

  // Collect aliases per model id
  const aliasesByModel = new Map<string, AliasEntry[]>();
  for (const entry of registry) {
    aliasesByModel.set(entry.id, []);
  }

  // Config alias declarations first. PF-007 rejections are skipped for the same reason
  // buildAliasRows skips them: the router does not bind them, so nothing may show them.
  const configAliases = new Set<string>();
  for (const { alias, target, reserved } of collectAliasDeclarations(aliasesByProvider)) {
    if (reserved) continue;
    configAliases.add(alias);
    const list = aliasesByModel.get(target);
    if (list !== undefined) list.push({ name: alias, source: "config" });
  }

  // Derived family aliases (skip if shadowed by a config declaration with the same name)
  for (const [family, entry] of familyWinners) {
    if (configAliases.has(family)) continue;
    const list = aliasesByModel.get(entry.id);
    if (list !== undefined) list.push({ name: family, source: "derived" });
  }

  return registry.map((entry) => {
    const aliases = aliasesByModel.get(entry.id) ?? [];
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
}

/**
 * Format a human-readable, colorless alias table.
 * Callers wrap with their own display logic (picocolors, indentation, etc.).
 *
 * Columns: alias → canonical  provider  gen:X.Y  enabled|disabled  (derived)|(config)|(direct)
 */
export const formatModelsReport = (input: FormatModelsReportInput): readonly string[] => {
  const rows = buildAliasRows(input.registry, input.aliasesByProvider);
  if (rows.length === 0) return [];

  const aliasWidth = rows.reduce((acc, r) => Math.max(acc, r.alias.length), 0);
  const canonWidth = rows.reduce((acc, r) => Math.max(acc, r.canonical.length), 0);
  const providerWidth = rows.reduce((acc, r) => Math.max(acc, r.provider.length), 0);
  const genWidth = rows.reduce((acc, r) => Math.max(acc, `gen:${r.gen}`.length), 0);
  const statusWidth = rows.reduce((acc, r) => Math.max(acc, (r.enabled ? "enabled" : "disabled").length), 0);

  return rows.map((r) => {
    const alias = r.alias.padEnd(aliasWidth);
    const canon = r.canonical.padEnd(canonWidth);
    const provider = r.provider.padEnd(providerWidth);
    const gen = `gen:${r.gen}`.padEnd(genWidth);
    const status = (r.enabled ? "enabled" : "disabled").padEnd(statusWidth);
    const source = r.source === "derived" ? "(derived)" : r.source === "config" ? "(config)" : "(direct)";
    return `${alias}  →  ${canon}  ${provider}  ${gen}  ${status}  ${source}`;
  });
};
