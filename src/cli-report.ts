import { withCredential, type CredentialKindTable, type ProviderRuntimeConfig, type RoutingDestination } from "./config.js";
import type { RedirectTable, redirectSummary } from "./model-redirect.js";
import type { ProviderId } from "./models.js";
import { GEMINI_TERMS } from "./gemini-constants.js";

const BANNER_HOST: CredentialKindTable<string> = {
  "api-key": ({ baseUrl }) => new URL(baseUrl).hostname,
  "native-keychain": ({ baseUrl }) => new URL(baseUrl).hostname,
  "oauth-file": ({ baseUrl }) => {
    try {
      return new URL(baseUrl).hostname;
    } catch {
      return baseUrl;
    }
  },
  "cli-signin": () => "Cursor CLI",
};

export const formatProviderBanner = (id: ProviderId, modelCount: number, credential: ProviderRuntimeConfig): string => {
  let suffix = "  (not turned on)";
  if (credential.active) {
    const host = withCredential(credential, BANNER_HOST);
    suffix = host !== "" ? `  → ${host}` : "";
  }
  const terms = id === "gemini" && credential.active ? `\n  ${GEMINI_TERMS}` : "";
  return `  ${id.padEnd(8)}  ${modelCount} model${modelCount === 1 ? "" : "s"}${suffix}${terms}`;
};

type RedirectEntry = ReturnType<typeof redirectSummary>[number] | RedirectTable["rules"][number];

const formatPrimary = (source: string, count: number, enabled: boolean): string =>
  `${source} (${count} fallback${count === 1 ? "" : "s"}${enabled ? "" : ", off"})`;

const formatTarget = ({ provider, id, metered }: { provider: ProviderId; id: string; metered: boolean }): string =>
  `${provider}:${id}${metered ? " (metered)" : ""}`;

export const formatRedirectRule = (entry: RedirectEntry): string => {
  if (entry.kind === "primary") {
    if ("enabled" in entry) return formatPrimary(entry.source, entry.fallbacks, entry.enabled);
    return `${entry.source} → anthropic; fallbacks: ${entry.fallbacks.map(formatTarget).join(", ")}`;
  }
  if (entry.kind === "off") {
    if ("target" in entry) return `${entry.source} → ${entry.target} (off)`;
    return formatPrimary(entry.source, entry.fallbackCount, false);
  }
  return `${entry.source} → ${formatTarget(entry)}`;
};

export const formatRedirectBanner = (entry: RedirectEntry): string => `  redirect  ${formatRedirectRule(entry)}`;

export const modelProviderRows = (destinations: readonly RoutingDestination[]) =>
  destinations.map(({ id, displayName, routing }) => ({ id, displayName, routing }));
