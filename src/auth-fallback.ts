import { claudeModel, claudeResolver } from "./claude-models.js";
import { authFallbackSource, isRemovedProvider, type Config } from "./config.js";
import { authFallbackCatalogId, type Logger } from "./logger.js";
import type { ModelResolution, ProviderId } from "./models.js";

type ClaudeFallbackTarget =
  | { readonly kind: "catalog"; readonly id: string }
  | { readonly kind: "family"; readonly name: "opus" | "sonnet" | "haiku" };

type AuthFallbackIdentity = { readonly model: string } | { readonly entry: number };

export interface AuthFallbackEntry {
  readonly target: ClaudeFallbackTarget;
  readonly identity: AuthFallbackIdentity;
}

export type AuthFallbackTable = ReadonlyMap<string, AuthFallbackEntry>;

export const THINKING_DECLINE_NOTE = "The switch to Claude did not run because the conversation holds thinking blocks.";

const parseTarget = (name: string): ClaudeFallbackTarget | undefined => {
  if (name === "opus" || name === "sonnet" || name === "haiku") return { kind: "family", name };
  const model = claudeModel(name);
  return model === undefined ? undefined : { kind: "catalog", id: model.id };
};

const resolveClaudeFamily = claudeResolver({});

/** Resolve at use without user aliases or redirects. */
export const resolveTarget = (target: ClaudeFallbackTarget): string | undefined => {
  const id = target.kind === "catalog" ? target.id : resolveClaudeFamily(target.name);
  return id === undefined ? undefined : claudeModel(id)?.id;
};

export function buildAuthFallbackTable(config: Config,
  resolve: (name: string) => ModelResolution, active: (provider: ProviderId) => boolean,
  logger: Logger): AuthFallbackTable {
  const entries = new Map<string, AuthFallbackEntry>();
  // The config loader verifies the key set and caps it at 64 entries.
  for (const [index, key] of config.authFallbackOrder.entries()) {
    const rule = config.authFallbacks[key];
    if (rule === undefined) continue;
    const resolution = resolve(key);
    const entry = index + 1;
    if (resolution.kind !== "resolved") {
      logger.log("warn", "auth_fallback_ignored", { entry, reason: "unknown_model" });
      continue;
    }
    const { id, provider } = resolution.target;
    const model = authFallbackCatalogId(id, provider);
    const identity: AuthFallbackIdentity = model === undefined ? { entry } : { model };
    const source = authFallbackSource(config, provider);
    if (source === "ignored") {
      logger.log("warn", "auth_fallback_ignored", { ...identity, reason: "local_provider" });
      continue;
    }
    // The loader accepts a saved key of such a route. A removed route has the off reason below.
    if (source === "refused" && !isRemovedProvider(provider)) {
      logger.log("warn", "auth_fallback_ignored", { ...identity, reason: "source_not_allowed" });
      continue;
    }
    if (isRemovedProvider(provider) || !active(provider)) {
      logger.log("warn", "auth_fallback_ignored", { ...identity, reason: "provider_off" });
      continue;
    }
    const target = parseTarget(rule.claudeModel);
    if (target === undefined) {
      logger.log("warn", "auth_fallback_ignored", { ...identity, reason: "not_claude" });
      continue;
    }
    entries.set(key, { target, identity });
  }
  return entries;
}
