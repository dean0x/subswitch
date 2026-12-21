import type { ApiKeySpec } from "./api-key-reader.js";
import type { ProviderId } from "./models.js";
import { TOGETHER_KEY_SPEC } from "./together-auth.js";

export const NO_KEY = Symbol("no key");

export const PROVIDER_KEY_SPECS = {
  codex: NO_KEY,
  together: TOGETHER_KEY_SPEC,
  kimi: NO_KEY,
  gemini: NO_KEY,
  cursor: NO_KEY,
} as const satisfies { readonly [K in ProviderId]: ApiKeySpec | typeof NO_KEY };

export type KeyProviderId = {
  [K in ProviderId]: (typeof PROVIDER_KEY_SPECS)[K] extends ApiKeySpec ? K : never;
}[ProviderId];

export const KEY_PROVIDER_IDS = ["together"] as const satisfies readonly KeyProviderId[];
const keyProviderIdsTotal: [Exclude<KeyProviderId, (typeof KEY_PROVIDER_IDS)[number]>] extends [never] ? true : never = true;
void keyProviderIdsTotal;
