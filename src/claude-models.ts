/** Model catalog for Claude destinations. */
import { compareGen, MODEL_REGISTRY, type ModelEntry } from "./models.js";
/** The reasoning efforts every catalogued Claude model accepts on `output_config.effort`. */
export const CLAUDE_REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

/**
 * One Claude destination. Every capability field is REQUIRED, so a new model
 * cannot be catalogued without deciding each one.
 * Values come from platform.claude.com (latest additions checked 2026-12-25).
 */
interface ClaudeModel {
  readonly id: string;
  readonly family: string;
  readonly gen: readonly number[];
  /** The Messages API `max_tokens` ceiling. */
  readonly maxOutputTokens: number;
  /** Adaptive thinking cannot be switched off: `thinking: {type: "disabled"}` is a 400. */
  readonly thinkingAlwaysOn: boolean;
  /** Accepts `tool_choice` `{type: "any"}` / `{type: "tool"}`; when false both are a 400. */
  readonly forcedToolChoice: boolean;
}

export const CLAUDE_MODELS: readonly ClaudeModel[] = [
  // Released 2026-12-21. https://platform.claude.com/docs/en/models/opus-5-6/migration-guide
  // `disabled` thinking and forced tool choice are rejected.
  {
    id: "claude-opus-5-6",
    family: "opus",
    gen: [5, 6],
    maxOutputTokens: 128_000,
    thinkingAlwaysOn: true,
    forcedToolChoice: false,
  },
  // Released 2026-12-21. https://platform.claude.com/docs/en/models/sonnet-5-6/migration-guide
  // `disabled` thinking and forced tool choice are rejected.
  {
    id: "claude-sonnet-5-6",
    family: "sonnet",
    gen: [5, 6],
    maxOutputTokens: 128_000,
    thinkingAlwaysOn: true,
    forcedToolChoice: false,
  },
  // Released 2026-11-09. https://platform.claude.com/docs/en/models/fable-5-2/overview
  // Always-on thinking; forced tool use (`any` and `tool`) returns a 400.
  {
    id: "claude-fable-5-2",
    family: "fable",
    gen: [5, 2],
    maxOutputTokens: 128_000,
    thinkingAlwaysOn: true,
    forcedToolChoice: false,
  },
  // https://platform.claude.com/docs/en/models/sonnet-5-5/whats-new-sonnet-5-5
  // `disabled` thinking and forced tool choice are rejected. `between_tools`
  // still permits thinking between calls, so it cannot honour effort `none`.
  {
    id: "claude-sonnet-5-5",
    family: "sonnet",
    gen: [5, 5],
    maxOutputTokens: 128_000,
    thinkingAlwaysOn: true,
    forcedToolChoice: false,
  },
  // https://platform.claude.com/docs/en/models/haiku-5-5/overview
  // Unlike Sonnet 5.5, Haiku accepts disabled thinking and forced tool choice.
  {
    id: "claude-haiku-5-5",
    family: "haiku",
    gen: [5, 5],
    maxOutputTokens: 128_000,
    thinkingAlwaysOn: false,
    forcedToolChoice: true,
  },
  {
    id: "claude-sonnet-5",
    family: "sonnet",
    gen: [5],
    maxOutputTokens: 128_000,
    thinkingAlwaysOn: false,
    forcedToolChoice: true,
  },
  {
    id: "claude-opus-5",
    family: "opus",
    gen: [5],
    maxOutputTokens: 128_000,
    thinkingAlwaysOn: false,
    forcedToolChoice: true,
  },
  {
    id: "claude-opus-5-5",
    family: "opus",
    gen: [5, 5],
    maxOutputTokens: 128_000,
    thinkingAlwaysOn: true,
    forcedToolChoice: false,
  },
  {
    id: "claude-fable-5",
    family: "fable",
    gen: [5],
    maxOutputTokens: 128_000,
    thinkingAlwaysOn: true,
    forcedToolChoice: true,
  },
  {
    id: "claude-fable-5-1",
    family: "fable",
    gen: [5, 1],
    maxOutputTokens: 128_000,
    thinkingAlwaysOn: true,
    forcedToolChoice: false,
  },
];

/** The catalog entry for a canonical id; undefined for an alias-bridged target the catalog does not know. */
export const claudeModel = (id: string): ClaudeModel | undefined => CLAUDE_MODELS.find((model) => model.id === id);

/** Longest client-supplied model name echoed back in an error message. */
const DISPLAY_NAME_MAX_CHARS = 64;
/** Characters a model name legitimately contains; anything else becomes `?`. */
const UNSAFE_MODEL_NAME_CHARS = /[^A-Za-z0-9._:[\]-]/g;

/**
 * A client-supplied model name made safe to echo in an error message: bounded, and with
 * control characters, whitespace, quotes, backticks and markup replaced by `?`, so a crafted
 * name can neither forge log or terminal output nor smuggle markup into the reply.
 */
export const displayModelName = (name: string): string =>
  name.length > DISPLAY_NAME_MAX_CHARS
    ? `${name.slice(0, DISPLAY_NAME_MAX_CHARS).replace(UNSAFE_MODEL_NAME_CHARS, "?")}...`
    : name.replace(UNSAFE_MODEL_NAME_CHARS, "?");

/** Escape regex metacharacters so a registry name matches literally (e.g. the `.` in `gpt-5.6-sol`). */
const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Reserve registry names for both keys and targets of `codexIngress.claude.aliases`.
 * Derive the names from the registry so a new family cannot become a Claude alias.
 *
 * The three fixed arms have no registry counterpart and stay literal:
 * - `gpt-`, `o1`/`o3`/`o4`: OpenAI's naming space, including ids the registry does not list yet.
 * - `codex:`: the provider-qualified form, reserved whatever follows it.
 *
 * Registry names match exactly or with a variant suffix (`sol`, `sol[1m]`) — never as the
 * prefix of a longer word, so `solaris` stays available to the Claude leg.
 *
 * Exported so a test can build a predicate over a synthetic registry and prove the
 * derivation is live; production callers use the module-level `isOpenaiModelName`.
 *
 * TOTAL: never throws. PURE: depends only on its argument.
 */
export const buildOpenaiModelNamePredicate = (registry: readonly ModelEntry[]): ((name: string) => boolean) => {
  const names = [
    ...new Set(registry.flatMap((entry) => (entry.family !== undefined ? [entry.id, entry.family] : [entry.id]))),
  ].filter((name) => name.length > 0);
  // Appended only when the registry declares names: an empty alternation arm matches the
  // empty prefix of EVERY name, which would reserve the entire namespace against the Claude leg.
  const registryArm = names.length > 0 ? `|(?:${names.map(escapeRegExp).join("|")})(?:$|\\[)` : "";
  const pattern = new RegExp(`^(?:gpt-|o[134](?:-|$)|codex:${registryArm})`, "i");
  return (name: string): boolean => pattern.test(name);
};

/** Built once at module load from the canonical registry. */
export const isOpenaiModelName: (name: string) => boolean = buildOpenaiModelNamePredicate(MODEL_REGISTRY);

export const validClaudeAlias = (name: string, target: string): boolean =>
  !isOpenaiModelName(name) && !isOpenaiModelName(target) && target.startsWith("claude-");

export function claudeResolver(aliases: Readonly<Record<string, string>>) {
  const names = new Map<string, string>();
  const rejectedAliases: string[] = [];
  const families = new Map<string, ClaudeModel>();
  for (const model of CLAUDE_MODELS) {
    names.set(model.id, model.id);
    names.set(`claude:${model.id}`, model.id);
    const current = families.get(model.family);
    if (!current || compareGen(model.gen, current.gen) > 0) families.set(model.family, model);
  }
  for (const model of families.values()) {
    names.set(model.family, model.id);
    names.set(`claude:${model.family}`, model.id);
  }
  for (const [name, target] of Object.entries(aliases)) {
    if (!validClaudeAlias(name, target)) {
      rejectedAliases.push(name);
      continue;
    }
    names.set(name, target);
    names.set(target, target);
    names.set(`claude:${name}`, target);
  }
  // Canonical IDs retain precedence over aliases, matching the forward resolver.
  for (const id of [
    ...CLAUDE_MODELS.map((model) => model.id),
    ...Object.entries(aliases)
      .filter(([name, target]) => validClaudeAlias(name, target))
      .map(([, target]) => target),
  ]) {
    names.set(id, id);
    names.set(`claude:${id}`, id);
  }
  return Object.assign((name: string): string | undefined => names.get(name), { rejectedAliases });
}
