import {
  apiKeyEnvPresence, apiKeyHintFor, createApiKeyAuth, createApiKeyReader, type ApiKeyReaderDeps, type ApiKeySpec,
} from "./api-key-reader.js";

export const TOGETHER_API_KEY_ENV = "TOGETHER_API_KEY";
export const TOGETHER_KEYCHAIN_SERVICE = "Subswitch Together API key";
export const TOGETHER_KEYCHAIN_ACCOUNT = "subswitch";

export const TOGETHER_KEY_SPEC = {
  envName: TOGETHER_API_KEY_ENV,
  keychainService: TOGETHER_KEYCHAIN_SERVICE,
  keychainAccount: TOGETHER_KEYCHAIN_ACCOUNT,
  label: "Together",
} as const satisfies ApiKeySpec;

export type TogetherKeyReaderDeps = ApiKeyReaderDeps;

export const envKeyPresence = (env: Readonly<NodeJS.ProcessEnv>) => apiKeyEnvPresence(env, TOGETHER_KEY_SPEC);
export const envKeyPresent = (env: Readonly<NodeJS.ProcessEnv>): boolean => apiKeyEnvPresence(env, TOGETHER_KEY_SPEC) === "present";

export const createTogetherKeyReader = (deps: TogetherKeyReaderDeps) => createApiKeyReader(TOGETHER_KEY_SPEC, deps);
export const togetherKeyHintFor = (platform: NodeJS.Platform): string => apiKeyHintFor(TOGETHER_KEY_SPEC, platform);
export const createTogetherAuth = (reader: ReturnType<typeof createTogetherKeyReader>) =>
  createApiKeyAuth("together", TOGETHER_KEY_SPEC, reader);
