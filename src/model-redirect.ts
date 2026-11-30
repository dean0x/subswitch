import { z } from "zod";
import { claudeModel } from "./claude-models.js";
import {
  MAX_MODEL_FALLBACKS, MAX_MODEL_REDIRECTS, ModelRedirectSourceSchema, ModelRedirectTargetSchema, withCredential,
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
};

export type FallbackTarget = ResolvedTarget & { readonly marker: string };

type ActiveRedirect = FallbackTarget & {
  readonly kind: "on";
  readonly source: string;
};

export type PrimaryRedirect = {
  readonly kind: "primary";
  readonly source: string;
  readonly marker: string;
  readonly fallbacks: readonly FallbackTarget[];
};

type ActiveRule = ActiveRedirect | PrimaryRedirect;
type PrimaryConfig = Extract<ModelRedirectConfig, { primary: string }>;
type RedirectRule = ActiveRule | ({ readonly kind: "off"; readonly source: string } & (
  | { readonly target: string }
  | { readonly primary: PrimaryConfig["primary"]; readonly fallbackCount: number }
));

export interface RedirectTable {
  readonly rules: readonly RedirectRule[];
  readonly uncatalogued: readonly string[];
  readonly match: (model: string) => ActiveRule | undefined;
}

// Derive every key from the closed provider list. No configured alias enters this table.
const NO_ALIASES = Object.fromEntries(PROVIDER_IDS.map(id => [id, {}])) as AliasesByProvider;

const METERED: CredentialKindTable<boolean> = {
  "oauth-file": () => false,
  "api-key": () => true,
  "native-keychain": () => false,
  // REDIRECTABLE refuses a CLI sign-in target before this table; that sign-in is a subscription sign-in.
  "cli-signin": () => false,
};

// A CLI sign-in route keeps its own model and paid-model checks. No redirect plan or live check covers it.
const REDIRECTABLE: CredentialKindTable<boolean> = {
  "oauth-file": () => true,
  "api-key": () => true,
  "native-keychain": () => true,
  "cli-signin": () => false,
};

const FALLBACK_CAPABLE: CredentialKindTable<boolean> = {
  "oauth-file": () => true,
  "api-key": () => true,
  "native-keychain": () => false,
  "cli-signin": () => false,
};

type ProviderConfigAccessor = (id: ProviderId) => ProviderRuntimeConfig;

const resolveTarget = (
  target: string,
  meteredOptIn: true | undefined,
  routing: RoutingTable,
  providerConfig: ProviderConfigAccessor,
  fallback: boolean,
): Result<ResolvedTarget, string> => {
  const colon = target.indexOf(":");
  const prefix = target.slice(0, colon);
  const provider = PROVIDER_IDS.find(id => id === prefix);
  if (colon < 1 || colon === target.length - 1 || provider === undefined)
    return err("target must be qualified as provider:model");

  const resolution = resolveModel(routing, target);
  if (resolution.kind !== "resolved") return err("target does not resolve to a model");
  if (resolution.target.provider !== provider) return err("target resolves to a different provider");

  const runtime = providerConfig(provider);
  if (!runtime.active) return err("target provider is inactive");
  if (fallback && !withCredential(runtime, FALLBACK_CAPABLE)) return err("target does not support fallback");
  if (!fallback && !withCredential(runtime, REDIRECTABLE)) return err("target provider does not accept redirects");
  const metered = withCredential(runtime, METERED);
  if (metered && meteredOptIn !== true) return err("target requires metered:true");

  return ok({ provider, id: resolution.target.id, metered });
};

const withMarker = (source: string, target: ResolvedTarget): FallbackTarget => ({
  ...target, marker: `${source}->${target.provider}:${target.id}`,
});

const resolveRule = (
  source: string,
  rule: ModelRedirectConfig,
  routing: RoutingTable,
  providerConfig: ProviderConfigAccessor,
): Result<ActiveRule, string> => {
  const path = `modelRedirects.${source}`;
  if ("target" in rule) {
    const result = resolveTarget(rule.target, rule.metered, routing, providerConfig, false);
    return result.ok ? ok({ kind: "on", source, ...withMarker(source, result.value) }) : err(`${path}: ${result.error}`);
  }

  const fallbacks: FallbackTarget[] = [];
  for (const [index, entry] of rule.fallbacks.entries()) {
    const entryPath = `${path}.fallbacks.${index}`;
    const result = resolveTarget(entry.target, entry.metered, routing, providerConfig, true);
    if (!result.ok) return err(`${entryPath}: ${result.error}`);
    const target = withMarker(source, result.value);
    if (fallbacks.some(previous => previous.provider === target.provider && previous.id === target.id))
      return err(`${entryPath}: duplicate fallback target`);
    fallbacks.push(target);
  }
  return ok({ kind: "primary", source, marker: `${source}->${rule.primary}`, fallbacks });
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
  let routing: RoutingTable | undefined;

  for (const [source, rule] of Object.entries(config.modelRedirects)) {
    if (claudeModel(source) === undefined) uncatalogued.push(source);
    if (!rule.enabled) {
      rules.push("target" in rule ? { kind: "off", source, target: rule.target }
        : { kind: "off", source, primary: rule.primary, fallbackCount: rule.fallbacks.length });
      continue;
    }
    routing ??= buildRoutingTable(registry, NO_ALIASES).table;
    const result = resolveRule(source, rule, routing, providerConfig);
    if (!result.ok) {
      errors.push(result.error);
      continue;
    }
    rules.push(result.value);
    active.set(source, result.value);
  }

  if (errors.length > 0) return err(errors);
  return ok({ rules, uncatalogued, match: model => active.get(model) });
};

export const redirectTargets = (rule: RedirectRule): readonly FallbackTarget[] => {
  if (rule.kind === "primary") return rule.fallbacks;
  return rule.kind === "on" ? [rule] : [];
};

type Verdict = "dispatch" | "refuse";

export const fallbackVerdict = (target: FallbackTarget, decision: Route): Verdict =>
  decision.kind === "provider" && decision.provider === target.provider ? "dispatch" : "refuse";

export const redirectVerdict = (rule: ActiveRule | undefined, decision: Route): Verdict => {
  if (rule === undefined) return "dispatch";
  if (rule.kind === "primary") return decision.kind === "anthropic" ? "dispatch" : "refuse";
  return fallbackVerdict(rule, decision);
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
    kind: z.literal("primary"),
    source: ModelRedirectSourceSchema,
    enabled: z.boolean(),
    fallbacks: z.int().min(1).max(MAX_MODEL_FALLBACKS),
    state: z.enum(["ready", "retry", "cooldown", "probing"]).optional(),
  }),
])).max(MAX_MODEL_REDIRECTS).readonly();

type RedirectSummary = z.output<typeof RedirectSummarySchema>;
export type PrimaryRedirectState = NonNullable<Extract<RedirectSummary[number], { kind: "primary" }>["state"]>;

export const redirectSummary = (table: RedirectTable, readiness?: (source: string) => PrimaryRedirectState): RedirectSummary =>
  table.rules.map(rule => {
    if (rule.kind === "primary") return {
      kind: "primary", source: rule.source, enabled: true, fallbacks: rule.fallbacks.length,
      ...(readiness === undefined ? {} : { state: readiness(rule.source) }),
    };
    if (rule.kind === "off") {
      if ("target" in rule) return { kind: "off", source: rule.source, target: rule.target };
      return { kind: "primary", source: rule.source, enabled: false, fallbacks: rule.fallbackCount };
    }
    const { kind, source, provider, id, metered } = rule;
    return { kind, source, provider, id, metered };
  });
