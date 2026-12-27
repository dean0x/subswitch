import type { ApiKeySpec } from "./api-key-reader.js";
import type { ProviderId } from "./models.js";
import { err, ok, type Result } from "./result.js";
import { TOGETHER_KEY_SPEC } from "./together-auth.js";
import { ZAI_KEY_SPEC } from "./zai-auth.js";

export const NO_KEY = Symbol("no key");

export const PROVIDER_KEY_SPECS = {
  codex: NO_KEY,
  together: TOGETHER_KEY_SPEC,
  kimi: NO_KEY,
  gemini: NO_KEY,
  cursor: NO_KEY,
  zai: ZAI_KEY_SPEC,
  agy: NO_KEY,
  ollama: NO_KEY,
  devin: NO_KEY,
  grok: NO_KEY,
} as const satisfies { readonly [K in ProviderId]: ApiKeySpec | typeof NO_KEY };

export type KeyProviderId = {
  [K in ProviderId]: (typeof PROVIDER_KEY_SPECS)[K] extends ApiKeySpec ? K : never;
}[ProviderId];

export const KEY_PROVIDER_IDS = ["together", "zai"] as const satisfies readonly KeyProviderId[];
const keyProviderIdsTotal: [Exclude<KeyProviderId, (typeof KEY_PROVIDER_IDS)[number]>] extends [never] ? true : never = true;
void keyProviderIdsTotal;

export type KeyProvider = { readonly id: KeyProviderId; readonly spec: ApiKeySpec };

const KEY_PROVIDERS = new Map<ProviderId, KeyProvider>(
  KEY_PROVIDER_IDS.map(id => [id, { id, spec: PROVIDER_KEY_SPECS[id] }]),
);

export const keyProviderFor = (id: ProviderId, keySpec: ApiKeySpec): Result<KeyProvider, "no_key_spec" | "spec_mismatch"> => {
  const row = KEY_PROVIDERS.get(id);
  if (row === undefined) return err("no_key_spec");
  if (row.spec !== keySpec) return err("spec_mismatch");
  return ok(row);
};
