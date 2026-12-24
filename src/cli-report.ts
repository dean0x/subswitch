import { directRequestable, directProviderState, isRemovedProvider, providerConfigFor, providerState, withCredential, type Config, type LoadConfigResult, type CredentialKindTable, type ProviderRuntimeConfig, type RoutingDestination } from "./config.js";
import { CURSOR_ALIAS_QUALIFIER, CURSOR_FAMILIES, CURSOR_MODEL_QUALIFIER, CURSOR_POOL_MODEL_IDS, cursorBillingState } from "./cursor-models.js";
import {
  createRedirectRuleResolver, nonDefaultTriggers, redirectTargets,
  type PrimaryRedirect, type RedirectTable, type redirectSummary,
} from "./model-redirect.js";
import { agyRouteReport, MODEL_REGISTRY, routableModelCount, type ProviderId } from "./models.js";

import { CONTROL_CHARS } from "./logger.js";
import { redactCredentials } from "./errors.js";
import { ZAI_TERMS_NOTICE } from "./zai-constants.js";

const BANNER_HOST: CredentialKindTable<string> = {
  "api-key": ({ baseUrl }) => new URL(baseUrl).hostname,
  "plan-key": ({ baseUrl }) => new URL(baseUrl).hostname,
  removed: () => "",
  "oauth-file": ({ baseUrl }) => {
    try {
      return new URL(baseUrl).hostname;
    } catch {
      return baseUrl;
    }
  },
  "cli-signin": () => "Cursor CLI",
  "acp-cli": () => "agy CLI",
  local: () => "local",
};

export const formatProviderBanner = (
  id: ProviderId, modelCount: number, credential: ProviderRuntimeConfig, state?: ReturnType<typeof providerState>["kind"],
): string => {
  let suffix = state === "auto" ? "  (auto)" : "  (not turned on)";
  if (state === "removed") {
    suffix = "  (removed)";
  } else if (credential.active) {
    const host = withCredential(credential, BANNER_HOST);
    suffix = host !== "" ? `  → ${host}` : "";
  }
  return `  ${id.padEnd(8)}  ${modelCount} model${modelCount === 1 ? "" : "s"}${suffix}`;
};

const cursorBannerCount = (allowPaidModels: boolean): number => CURSOR_FAMILIES.filter((version) => {
  const billing = cursorBillingState(version);
  return billing === "pool" || (billing === "paid-only" && allowPaidModels);
}).length;

/** Use only config, compiled versions and the saved local model count. */
export const formatServeProviderBanner = (config: Config, id: ProviderId, ollamaCount = 0): string => {
  const state = directProviderState(config, id);
  const credential = providerConfigFor(config, id);
  if (id === "ollama") return formatProviderBanner(id, state.requestable ? ollamaCount : 0, credential, state.kind);
  if (state.kind === "removed") {
    const row = formatProviderBanner(id, 0, credential, state.kind);
    const keys = id === "gemini" ? config.ignoredGeminiKeys : undefined;
    return keys === undefined ? row : `${row}; ignored keys: ${keys.map(key => `providers.gemini.${key}`).join(", ")}`;
  }
  let count: number;
  switch (id) {
    case "agy": count = agyRouteReport(state.requestable).modelCount; break;
    case "cursor": count = state.requestable ? cursorBannerCount(config.providers.cursor.allowPaidModels) : 0; break;
    default: count = routableModelCount(MODEL_REGISTRY, id);
  }
  // A metered redirect has its own line. This line reports the direct route.
  return formatProviderBanner(id, count, { ...credential, active: credential.active && state.requestable }, state.kind);
};

export const serveTermsNotice = (config: Config): string | undefined =>
  directRequestable(config, "zai") ? `  zai terms: ${ZAI_TERMS_NOTICE}` : undefined;

export const displayConfigPath = (path: string): string =>
  redactCredentials(path.replace(CONTROL_CHARS, "").replace(/[\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, ""));

export function codexConfigNotices(result: LoadConfigResult): string[] {
  return (result.ignoredCodexIngress ?? []).flatMap(({ path, earlierAddressKeys, usesClaudeAlias, hasOtherSettings }) => {
    const notices: string[] = [];
    if (usesClaudeAlias) {
      notices.push("codexIngress.claude.aliases still applies to routes with a Claude target. Write the claude-* model ID in the route. A later version stops reading this key.");
      if (!hasOtherSettings) return notices;
    }
    const from = displayConfigPath(path);
    const retired = usesClaudeAlias ? "The other codexIngress settings are" : "codexIngress is";
    const setting = usesClaudeAlias ? "them" : "it";
    if (earlierAddressKeys.length === 0) {
      notices.push(`${retired} not used any more. You can remove ${setting} from ${from}.`);
      return notices;
    }
    const subject = usesClaudeAlias ? "They still have" : "It still has";
    const addresses = earlierAddressKeys.length === 1 ? "an earlier Codex address" : "earlier Codex addresses";
    const needed = earlierAddressKeys.length === 1 ? "that address" : "those addresses";
    const keys = earlierAddressKeys.map(key => `codexIngress.${key}`).join(" and ");
    notices.push(`${retired} not used any more. ${subject} ${addresses} in ${keys}. Remove ${setting} from ${from} only when you do not need ${needed}.`);
    return notices;
  });
}

function retiredRouteNotices(result: LoadConfigResult): string[] {
  const notices = (result.codexOnlyRoutes ?? []).map(name => `Route ${name} is not used: it lists only the codex client.`);
  if (result.hasMixedRouteClients) notices.push("Routes that list both clients apply only to claude-code.");
  return notices;
}

export function retiredConfigNotices(result: LoadConfigResult): string[] {
  return [...codexConfigNotices(result), ...retiredRouteNotices(result)];
}

/** Doctor text for a key that still loads and has no effect on the route. It never shows the path. */
export const cursorBinaryPathNotice = ({ providers: { cursor } }: Config): string | undefined =>
  cursor.binaryPath === undefined ? undefined : "The Cursor route does not use providers.cursor.binaryPath. You can remove this key.";

type RedirectEntry = ReturnType<typeof redirectSummary>[number] | RedirectTable["rules"][number];

const formatPrimary = (source: string, count: number, enabled: boolean): string =>
  `${source} (${count} fallback${count === 1 ? "" : "s"}${enabled ? "" : ", off"})`;

const formatTarget = ({ provider, id, metered }: { provider: ProviderId; id: string; metered: boolean }): string =>
  `${provider}:${id}${metered ? " (metered)" : ""}`;

const formatTriggers = (triggers: PrimaryRedirect["triggers"] | undefined): string => {
  const configured = nonDefaultTriggers(triggers);
  return configured === undefined ? "" : `; triggers: ${configured.join(", ")}`;
};

export const formatRedirectRule = (entry: RedirectEntry): string => {
  if (entry.kind === "primary") {
    const triggers = formatTriggers(entry.triggers);
    if ("enabled" in entry) return formatPrimary(entry.source, entry.fallbacks, entry.enabled) + triggers;
    return `${entry.source} → anthropic; fallbacks: ${entry.fallbacks.map(formatTarget).join(", ")}${triggers}`;
  }
  if (entry.kind === "dead") return `${entry.source} → ${entry.target} (dead: route removed; turns stay on Claude)`;
  if (entry.kind === "off") {
    if ("target" in entry) return `${entry.source} → ${entry.target} (off)`;
    return formatPrimary(entry.source, entry.fallbackCount, false) + formatTriggers(entry.triggers);
  }
  return `${entry.source} → ${formatTarget(entry)}`;
};

export const formatRedirectBanner = (entry: RedirectEntry): string => `  redirect  ${formatRedirectRule(entry)}`;

export const modelProviderRows = (destinations: readonly RoutingDestination[]) =>
  destinations.map(destination => {
    const { id, displayName, routing } = destination;
    const row = { id, displayName, routing };
    if (routing !== "registry") return row;
    if (isRemovedProvider(id)) return { ...row, state: "removed" as const };
    return id === "agy" ? { ...row, ...agyRouteReport(destination.active) } : row;
  });

export const modelRedirectRows = (config: Config) => {
  const resolve = createRedirectRuleResolver(id => providerConfigFor(config, id));
  return Object.entries(config.modelRedirects).map(([source, rule]) => {
    const primary = "primary" in rule;
    const kind = primary ? "primary" : "target";
    const claudeModel = primary ? rule.claudeModel ?? null : null;
    const triggers = primary ? rule.triggers : [] as const;
    const { enabled } = rule;
    const row = { source, kind, claudeModel, enabled, triggers } as const;
    const result = resolve(source, rule);
    if (!result.ok && (enabled || result.error.code !== "target_removed")) {
      return { ...row, targets: [], status: "invalid", reason: result.error.code } as const;
    }

    const targets = result.ok ? redirectTargets(result.value).map(({ provider, id, metered }) => ({ provider, id, metered })) : [];
    if (!enabled) return { ...row, targets, status: "off", reason: "disabled" } as const;
    if (result.ok && result.value.kind === "dead") return { ...row, targets, status: "dead", reason: "route_removed" } as const;
    return { ...row, targets, status: "on", reason: "ok" } as const;
  });
};

export const cursorPolicy = ({ providers: { cursor } }: Config) => ({
  qualifier: CURSOR_MODEL_QUALIFIER,
  aliasQualifier: CURSOR_ALIAS_QUALIFIER,
  active: cursor.optedIn,
  allowPaidModels: cursor.allowPaidModels,
  basePool: [...CURSOR_POOL_MODEL_IDS],
});
