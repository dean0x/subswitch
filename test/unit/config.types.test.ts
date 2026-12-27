/**
 * Compile-time proofs for the resolved-config shape.
 *
 * There are no runtime assertions here — `npm run typecheck` is the gate, and it covers
 * this file because tsconfig.json includes `test/**\/*.ts`. Everything lives inside a
 * function that is never called, so the file contributes no test cases and executes
 * nothing under `node --test`.
 *
 * `@ts-expect-error` fails in BOTH directions: it errors if the line below it compiles
 * cleanly (the guarantee was lost), and the line itself errors if the guarantee holds
 * but the annotation is removed. That two-sidedness is what makes these lines a test
 * rather than a comment.
 */
import { DEFAULT_CODEX_USER_AGENT, withCredential, type Config, type ProviderConfigs, type CodexProviderConfig, type CredentialKindTable, type Credential } from "../../src/config.js";
import type { ProviderDeps } from "../../src/server.js";

// @ts-expect-error the removed Gemini route must not accept provider deps.
const removedProviderKey: keyof ProviderDeps = "gemini";
void removedProviderKey;

const credentialKindsRequireHandlers = (credential: Credential): string => {
  const existingKinds = {
    "oauth-file": (source: Extract<typeof credential, { kind: "oauth-file" }>) => source.authFile,
    "api-key": (source: Extract<typeof credential, { kind: "api-key" }>) => source.keySpec.envName,
    "plan-key": (source: Extract<typeof credential, { kind: "plan-key" }>) => source.keySpec.envName,
    "cli-signin": (source: Extract<typeof credential, { kind: "cli-signin" }>) => source.loginCommand,
    "acp-cli": (source: Extract<typeof credential, { kind: "acp-cli" }>) => {
      // @ts-expect-error the ACP CLI owns its sign-in; Subswitch has no auth file for it.
      void source.authFile;
      return source.binaryPath ?? source.kind;
    },
    local: (source: Extract<typeof credential, { kind: "local" }>) => source.kind,
  };
  // @ts-expect-error a table without a removed handler must not compile.
  const missingKind: CredentialKindTable<string> = existingKinds;
  void missingKind;

  const complete: CredentialKindTable<string> = {
    ...existingKinds,
    removed: (source) => {
      // @ts-expect-error a removed route has no upstream URL.
      void source.baseUrl;
      // @ts-expect-error a removed route has no sign-in command.
      void source.loginCommand;
      return source.kind;
    },
  };
  return withCredential(credential, complete);
};
void credentialKindsRequireHandlers;

const codexSlice: CodexProviderConfig = {
  baseUrl: "https://chatgpt.com/backend-api/codex",
  oauthTokenUrl: "https://auth.openai.com/oauth/token",
  authFile: "/home/user/.codex/auth.json",
  userAgent: DEFAULT_CODEX_USER_AGENT,
  aliases: {},
  reasoningCache: { maxEntries: 4096, maxBytes: 64 * 1024 * 1024 },
  requestTimeoutMs: 600_000,
  streamIdleTimeoutMs: 300_000,
  maxSseEventBytes: 4 * 1024 * 1024,
  maxAggregateBytes: 64 * 1024 * 1024,
  allowInsecureBaseUrl: false,
};

const providerConfigsIsTotalOverProviderId = (
  together: ProviderConfigs["together"], kimi: ProviderConfigs["kimi"], gemini: ProviderConfigs["gemini"],
  cursor: ProviderConfigs["cursor"], zai: ProviderConfigs["zai"], agy: ProviderConfigs["agy"], ollama: ProviderConfigs["ollama"],
  devin: ProviderConfigs["devin"], grok: ProviderConfigs["grok"],
): void => {
  // A record covering every ProviderId is the only accepted shape.
  const complete: ProviderConfigs = { codex: codexSlice, together, kimi, gemini, cursor, zai, agy, ollama, devin, grok };
  void complete;

  // @ts-expect-error a ProviderId with no slice must not compile.
  const missingProvider: ProviderConfigs = { codex: codexSlice };
  void missingProvider;

  // @ts-expect-error a key that is not a ProviderId must not compile either — excess-property
  // checking is what stops a slice being wired under a misspelled id, and it is what an
  // index signature on `ProviderConfigs` would silently give away.
  const excessProvider: ProviderConfigs = { ...complete, "not-a-provider": codexSlice };
  void excessProvider;

  // These assertions require both slices and reject extra keys. A new provider ID
  // must also have entries in every provider map in the application.
};
void providerConfigsIsTotalOverProviderId;

const providerSettingsAreReachableOnlyThroughProviders = (config: Config): void => {
  const viaProviders: string = config.providers.codex.baseUrl;
  void viaProviders;

  // @ts-expect-error the top-level `codex` block is gone: a resolved Config keys its
  // provider settings by ProviderId, so no reader can reach back to the old shape.
  const viaTopLevel: string = config.codex.baseUrl;
  void viaTopLevel;

  // Anthropic deliberately stays top-level — it is the privileged default leg, not a peer
  // provider, and it has none of the fields a provider slice carries.
  const anthropicBaseUrl: string = config.anthropic.baseUrl;
  void anthropicBaseUrl;

  // @ts-expect-error ...and it is therefore not addressable as a provider.
  const anthropicAsProvider = config.providers.anthropic;
  void anthropicAsProvider;
};
void providerSettingsAreReachableOnlyThroughProviders;

const hintsAreOptionalAndReadOnly = (config: Config): string | undefined => {
  const missingBlock: Pick<Config, "hints"> = {};
  const missingText: NonNullable<Config["hints"]> = {};
  void [missingBlock, missingText];

  // @ts-expect-error resolved config does not accept a new hints block.
  config.hints = {};
  if (config.hints !== undefined) {
    // @ts-expect-error resolved hint text is read-only.
    config.hints.notEnabled = "replacement";
  }
  return config.hints?.notEnabled;
};
void hintsAreOptionalAndReadOnly;

const authFallbacksAreReadOnly = (config: Config): string | undefined => {
  type Expected = Readonly<Record<string, { readonly claudeModel: string }>>;
  const shape: [Config["authFallbacks"], Expected] extends [Expected, Config["authFallbacks"]] ? true : false = true;
  void shape;
  // @ts-expect-error the resolved config owns the fallback record.
  config.authFallbacks = {};
  // @ts-expect-error the record does not accept new entries.
  config.authFallbacks.terra = { claudeModel: "opus" };
  const entry = config.authFallbacks["terra"];
  if (entry !== undefined) {
    // @ts-expect-error an entry does not accept a new target.
    entry.claudeModel = "opus";
  }
  return entry?.claudeModel;
};
void authFallbacksAreReadOnly;
