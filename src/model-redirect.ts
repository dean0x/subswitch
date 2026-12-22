import { z } from "zod";
import { claudeModel } from "./claude-models.js";
import {
  ClaudeCatalogIdSchema, MAX_MODEL_FALLBACKS, MAX_MODEL_REDIRECTS, ModelFallbackTriggersSchema,
  ModelRedirectKeySchema, ModelRedirectSourceSchema, ModelRedirectTargetSchema, withCredential,
  type Config, type CredentialKindTable, type ModelRedirectConfig, type ProviderRuntimeConfig,
} from "./config.js";
import {
  buildRoutingTable, MODEL_REGISTRY, PROVIDER_IDS, resolveModel,
  type AliasesByProvider, type ModelEntry, type ProviderId, type RoutingTable,
} from "./models.js";
import { err, ok, type Result } from "./result.js";
import type { Route } from "./router.js";

type ResolvedTarget = {
  readonly provider: ProviderId;
  readonly id: string;
  readonly metered: boolean;
  readonly ollamaOff?: true;
};

export type FallbackTarget = ResolvedTarget & { readonly marker: string };

type ActiveRedirect = FallbackTarget & {
  readonly kind: "on";
  readonly source: string;
};

type PrimaryConfig = Extract<ModelRedirectConfig, { primary: string }>;
type Triggers = PrimaryConfig["triggers"];

export type PrimaryRedirect = {
  readonly kind: "primary";
  readonly source: string;
  readonly marker: string;
  readonly fallbacks: readonly FallbackTarget[];
  readonly triggers: Triggers;
  readonly claudeModel?: string;
};

type RewriteRedirect = {
  readonly kind: "rewrite";
  readonly source: string;
  readonly marker: string;
  readonly claudeModel: string;
};

type DeadRedirect = {
  readonly kind: "dead";
  readonly source: string;
  readonly target: string;
};

type ActiveRule = ActiveRedirect | PrimaryRedirect;
type ResolvedRule = ActiveRule | DeadRedirect;
type RedirectMatch = ActiveRule | RewriteRedirect;
type RedirectRule = ResolvedRule | ({ readonly kind: "off"; readonly source: string } & (
  | { readonly target: string }
  | { readonly primary: PrimaryConfig["primary"]; readonly fallbackCount: number; readonly triggers: Triggers; readonly claudeModel?: string }
));

export interface RedirectTable {
  readonly rules: readonly RedirectRule[];
  readonly uncatalogued: readonly string[];
  readonly match: (model: string) => RedirectMatch | undefined;
}

// Derive every key from the closed provider list. No configured alias enters this table.
const NO_ALIASES = Object.fromEntries(PROVIDER_IDS.map(id => [id, {}])) as AliasesByProvider;

const METERED: CredentialKindTable<boolean> = {
  "oauth-file": () => false,
  "api-key": () => true,
  "plan-key": () => true,
  removed: () => false,
  // REDIRECTABLE refuses a CLI sign-in target before this table; that sign-in is a subscription sign-in.
  "cli-signin": () => false,
  "acp-cli": () => false,
  local: () => false,
};

export const isMeteredCredential = (credential: ProviderRuntimeConfig): boolean => withCredential(credential, METERED);

// A CLI sign-in route keeps its own model and paid-model checks. No redirect plan or live check covers it.
const REDIRECTABLE: CredentialKindTable<boolean> = {
  "oauth-file": () => true,
  "api-key": () => true,
  "plan-key": () => false,
  removed: () => false,
  "cli-signin": () => false,
  "acp-cli": () => false,
  local: () => true,
};

const FALLBACK_CAPABLE: CredentialKindTable<boolean> = {
  "oauth-file": () => true,
  "api-key": () => true,
  "plan-key": () => false,
  removed: () => false,
  "cli-signin": () => false,
  "acp-cli": () => false,
  local: () => true,
};

type ProviderConfigAccessor = (id: ProviderId) => ProviderRuntimeConfig;

const REDIRECT_ERROR_MESSAGES = {
  target_unqualified: "target must be qualified as provider:model",
  target_unresolved: "target does not resolve to a model",
  target_provider_mismatch: "target resolves to a different provider",
  target_removed: "target route was removed",
  provider_inactive: "target provider is inactive",
  fallback_unsupported: "target does not support fallback",
  redirect_unsupported: "target provider does not accept redirects",
  metered_opt_in_required: "target requires metered:true",
  duplicate_target: "duplicate fallback target",
} as const;

type RedirectErrorCode = keyof typeof REDIRECT_ERROR_MESSAGES;
type TargetErrorCode = Exclude<RedirectErrorCode, "duplicate_target">;
type RedirectError = { readonly code: RedirectErrorCode; readonly fallbackIndex?: number };

const resolveTarget = (
  target: string,
  meteredOptIn: true | undefined,
  routing: RoutingTable,
  providerConfig: ProviderConfigAccessor,
  fallback: boolean,
): Result<ResolvedTarget, TargetErrorCode> => {
  const colon = target.indexOf(":");
  const prefix = target.slice(0, colon);
  const provider = PROVIDER_IDS.find(id => id === prefix);
  if (colon < 1 || colon === target.length - 1 || provider === undefined)
    return err("target_unqualified");

  const resolution = resolveModel(routing, target);
  if (resolution.kind !== "resolved") return err("target_unresolved");
  if (resolution.target.provider !== provider) return err("target_provider_mismatch");

  const runtime = providerConfig(provider);
  if (runtime.kind === "removed") return err("target_removed");
  const localOff = !runtime.active && runtime.kind === "local";
  if (!runtime.active && !localOff) return err("provider_inactive");
  if (fallback && !withCredential(runtime, FALLBACK_CAPABLE)) return err("fallback_unsupported");
  if (!fallback && !withCredential(runtime, REDIRECTABLE)) return err("redirect_unsupported");
  const metered = isMeteredCredential(runtime);
  if (metered && meteredOptIn !== true) return err("metered_opt_in_required");

  return ok({ provider, id: resolution.target.id, metered,
    ...(localOff ? { ollamaOff: true } : {}),
  });
};

const withMarker = (source: string, target: ResolvedTarget): FallbackTarget => ({
  ...target, marker: `${source}->${target.provider}:${target.id}`,
});

const claudeModelField = (id: string | undefined): { readonly claudeModel?: string } =>
  id === undefined ? {} : { claudeModel: id };

const resolveRule = (
  source: string,
  rule: ModelRedirectConfig,
  routing: RoutingTable,
  providerConfig: ProviderConfigAccessor,
): Result<ResolvedRule, RedirectError> => {
  if ("target" in rule) {
    const result = resolveTarget(rule.target, rule.metered, routing, providerConfig, false);
    if (result.ok) return ok({ kind: "on", source, ...withMarker(source, result.value) });
    if (result.error === "target_removed") return ok({ kind: "dead", source, target: rule.target });
    return err({ code: result.error });
  }

  const fallbacks: FallbackTarget[] = [];
  for (const [index, entry] of rule.fallbacks.entries()) {
    const result = resolveTarget(entry.target, entry.metered, routing, providerConfig, true);
    if (!result.ok) return err({ code: result.error, fallbackIndex: index });
    const target = withMarker(source, result.value);
    if (fallbacks.some(previous => previous.provider === target.provider && previous.id === target.id))
      return err({ code: "duplicate_target", fallbackIndex: index });
    fallbacks.push(target);
  }
  return ok({
    kind: "primary", source, marker: `${source}->${rule.primary}`, fallbacks, triggers: rule.triggers,
    ...claudeModelField(rule.claudeModel),
  });
};

/** Resolve a parsed rule regardless of its enabled flag. Share the registry lookup across rules. */
export const createRedirectRuleResolver = (
  providerConfig: ProviderConfigAccessor,
  registry: readonly ModelEntry[] = MODEL_REGISTRY,
) => {
  let routing: RoutingTable | undefined;
  return (source: string, rule: ModelRedirectConfig): Result<ResolvedRule, RedirectError> => {
    routing ??= buildRoutingTable(registry, NO_ALIASES).table;
    return resolveRule(source, rule, routing, providerConfig);
  };
};

const formatRedirectError = (source: string, { code, fallbackIndex }: RedirectError): string => {
  const path = fallbackIndex === undefined ? `modelRedirects.${source}` : `modelRedirects.${source}.fallbacks.${fallbackIndex}`;
  return `${path}: ${REDIRECT_ERROR_MESSAGES[code]}`;
};

export const buildRedirectTable = (
  config: Config,
  providerConfig: ProviderConfigAccessor,
  registry: readonly ModelEntry[] = MODEL_REGISTRY,
): Result<RedirectTable, readonly string[]> => {
  const rules: RedirectRule[] = [];
  const uncatalogued: string[] = [];
  const errors: string[] = [];
  const active = new Map<string, ActiveRule>();
  const rewrites = new Map<string, RewriteRedirect>();
  const resolve = createRedirectRuleResolver(providerConfig, registry);

  for (const [source, rule] of Object.entries(config.modelRedirects)) {
    const claudeModelId = "primary" in rule ? rule.claudeModel : undefined;
    if (claudeModelId === undefined && claudeModel(source) === undefined) uncatalogued.push(source);
    if (!rule.enabled) {
      if ("target" in rule) {
        rules.push({ kind: "off", source, target: rule.target });
      } else {
        rules.push({
          kind: "off", source, primary: rule.primary, fallbackCount: rule.fallbacks.length, triggers: rule.triggers,
          ...claudeModelField(claudeModelId),
        });
        if (claudeModelId !== undefined) {
          rewrites.set(source, { kind: "rewrite", source, claudeModel: claudeModelId, marker: `${source}->${rule.primary}` });
        }
      }
      continue;
    }
    const result = resolve(source, rule);
    if (!result.ok) {
      errors.push(formatRedirectError(source, result.error));
      continue;
    }
    rules.push(result.value);
    if (result.value.kind !== "dead") active.set(source, result.value);
  }

  if (errors.length > 0) return err(errors);
  return ok({ rules, uncatalogued, match: model => active.get(model) ?? rewrites.get(model) });
};

export const redirectTargets = (rule: RedirectRule): readonly FallbackTarget[] => {
  if (rule.kind === "primary") return rule.fallbacks;
  return rule.kind === "on" ? [rule] : [];
};

type Verdict = "dispatch" | "refuse";

export const fallbackVerdict = (target: FallbackTarget, decision: Route): Verdict =>
  decision.kind === "provider" && decision.provider === target.provider ? "dispatch" : "refuse";

export const redirectVerdict = (rule: RedirectMatch | undefined, decision: Route): Verdict => {
  if (rule === undefined) return "dispatch";
  if (rule.kind === "on") return fallbackVerdict(rule, decision);
  return decision.kind === "anthropic" ? "dispatch" : "refuse";
};

export const RedirectSummarySchema = z.array(z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("on"),
    source: ModelRedirectSourceSchema,
    provider: z.enum(PROVIDER_IDS),
    id: ModelRedirectTargetSchema,
    metered: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal("off"),
    source: ModelRedirectSourceSchema,
    target: ModelRedirectTargetSchema,
  }),
  z.strictObject({
    kind: z.literal("dead"),
    source: ModelRedirectSourceSchema,
    target: ModelRedirectTargetSchema,
  }),
  z.strictObject({
    kind: z.literal("primary"),
    source: ModelRedirectKeySchema,
    claudeModel: ClaudeCatalogIdSchema.optional(),
    enabled: z.boolean(),
    fallbacks: z.int().min(1).max(MAX_MODEL_FALLBACKS),
    triggers: ModelFallbackTriggersSchema.optional(),
    state: z.enum(["ready", "retry", "cooldown", "probing"]).optional(),
  }),
])).max(MAX_MODEL_REDIRECTS).readonly();

type RedirectSummary = z.output<typeof RedirectSummarySchema>;
export type PrimaryRedirectState = NonNullable<Extract<RedirectSummary[number], { kind: "primary" }>["state"]>;

export const nonDefaultTriggers = (triggers: Triggers | undefined): Triggers | undefined =>
  triggers !== undefined && triggers.length > 1 ? triggers : undefined;

const summaryTriggers = (triggers: Triggers): { readonly triggers?: Triggers } => {
  const configured = nonDefaultTriggers(triggers);
  return configured === undefined ? {} : { triggers: configured };
};

export const redirectSummary = (table: RedirectTable, readiness?: (source: string) => PrimaryRedirectState): RedirectSummary =>
  table.rules.map(rule => {
    if (rule.kind === "primary") return {
      kind: "primary", source: rule.source, enabled: true, fallbacks: rule.fallbacks.length,
      ...claudeModelField(rule.claudeModel),
      ...summaryTriggers(rule.triggers),
      ...(readiness === undefined ? {} : { state: readiness(rule.source) }),
    };
    if (rule.kind === "off") {
      if ("target" in rule) return { kind: "off", source: rule.source, target: rule.target };
      return {
        kind: "primary", source: rule.source, enabled: false, fallbacks: rule.fallbackCount,
        ...claudeModelField(rule.claudeModel), ...summaryTriggers(rule.triggers),
      };
    }
    if (rule.kind === "dead") return rule;
    const { kind, source, provider, id, metered } = rule;
    return { kind, source, provider, id, metered };
  });
