import { z } from "zod";
import { claudeModel } from "./claude-models.js";
import {
  MAX_MODEL_REDIRECTS, ModelRedirectSourceSchema, ModelRedirectTargetSchema, withCredential,
  type Config, type CredentialKindTable, type ModelRedirectConfig, type ProviderRuntimeConfig,
} from "./config.js";
import {
  buildRoutingTable, MODEL_REGISTRY, PROVIDER_IDS, resolveModel,
  type AliasesByProvider, type ModelEntry, type ProviderId, type RoutingTable,
} from "./models.js";
import { err, ok, type Result } from "./result.js";
import type { Route } from "./router.js";

type ActiveRedirect = {
  readonly kind: "on";
  readonly source: string;
  readonly provider: ProviderId;
  readonly id: string;
  readonly metered: boolean;
  readonly marker: string;
};

type RedirectRule = ActiveRedirect | {
  readonly kind: "off";
  readonly source: string;
  readonly target: string;
};

export interface RedirectTable {
  readonly rules: readonly RedirectRule[];
  readonly uncatalogued: readonly string[];
  readonly match: (model: string) => ActiveRedirect | undefined;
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

type ProviderConfigAccessor = (id: ProviderId) => ProviderRuntimeConfig;

const resolveRedirect = (
  source: string,
  rule: ModelRedirectConfig,
  routing: RoutingTable,
  providerConfig: ProviderConfigAccessor,
): Result<ActiveRedirect, string> => {
  const { target } = rule;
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
  if (!withCredential(runtime, REDIRECTABLE)) return err("target provider does not accept redirects");
  const metered = withCredential(runtime, METERED);
  if (metered && rule.metered !== true) return err("target requires metered:true");

  const { id } = resolution.target;
  return ok({ kind: "on", source, provider, id, metered, marker: `${source}->${provider}:${id}` });
};

export const buildRedirectTable = (
  config: Config,
  providerConfig: ProviderConfigAccessor,
  registry: readonly ModelEntry[] = MODEL_REGISTRY,
): Result<RedirectTable, readonly string[]> => {
  const rules: RedirectRule[] = [];
  const uncatalogued: string[] = [];
  const errors: string[] = [];
  const active = new Map<string, ActiveRedirect>();
  let routing: RoutingTable | undefined;

  for (const [source, rule] of Object.entries(config.modelRedirects)) {
    if (claudeModel(source) === undefined) uncatalogued.push(source);
    if (!rule.enabled) {
      rules.push({ kind: "off", source, target: rule.target });
      continue;
    }
    routing ??= buildRoutingTable(registry, NO_ALIASES).table;
    const result = resolveRedirect(source, rule, routing, providerConfig);
    if (!result.ok) {
      errors.push(`modelRedirects.${source}: ${result.error}`);
      continue;
    }
    rules.push(result.value);
    active.set(source, result.value);
  }

  if (errors.length > 0) return err(errors);
  return ok({ rules, uncatalogued, match: model => active.get(model) });
};

export const redirectVerdict = (rule: ActiveRedirect | undefined, decision: Route): "dispatch" | "refuse" =>
  rule !== undefined && (decision.kind !== "provider" || decision.provider !== rule.provider) ? "refuse" : "dispatch";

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
])).max(MAX_MODEL_REDIRECTS).readonly();

export const redirectSummary = (table: RedirectTable): z.output<typeof RedirectSummarySchema> =>
  table.rules.map(rule => {
    if (rule.kind === "off") return { kind: rule.kind, source: rule.source, target: rule.target };
    const { kind, source, provider, id, metered } = rule;
    return { kind, source, provider, id, metered };
  });
