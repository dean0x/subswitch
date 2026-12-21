import { createApiKeyAuth, type createApiKeyReader, type ApiKeySpec } from "./api-key-reader.js";
import { ZAI_DISPLAY_NAME } from "./zai-constants.js";

export const ZAI_KEY_SPEC = {
  envName: "SUBSWITCH_ZAI_API_KEY",
  keychainService: "Subswitch Z.ai Coding Plan key",
  keychainAccount: "subswitch",
  label: ZAI_DISPLAY_NAME,
} as const satisfies ApiKeySpec;

export const ZAI_KEY_HINT = "Run subswitch login zai, then restart subswitch serve.";

export const createZaiAuth = (reader: ReturnType<typeof createApiKeyReader>) =>
  createApiKeyAuth("zai", ZAI_KEY_SPEC, reader, ZAI_KEY_HINT);
