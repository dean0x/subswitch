import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { childEnvWithoutProviderKeys } from "../../src/run-action.js";
import keys from "../fixtures/together/keys.json" with { type: "json" };
import planKeys from "../fixtures/zai/keys.json" with { type: "json" };

/** Written by hand, so that a name that goes out of the source list fails here. */
const CURSOR_NAMES = [
  ["CURSOR_API_KEY", "cursor_api_key", "Cursor_Api_Key"],
  ["CURSOR_API_KEY_FILE", "cursor_api_key_file", "Cursor_Api_Key_File"],
  ["CURSOR_SERVICE_ACCOUNT_KEY", "cursor_service_account_key", "Cursor_Service_Account_Key"],
  ["CURSOR_AUTH_TOKEN", "cursor_auth_token", "Cursor_Auth_Token"],
  ["CURSOR_AUTH_TOKEN_FILE", "cursor_auth_token_file", "Cursor_Auth_Token_File"],
  ["GROK_BUILD_API_KEY", "grok_build_api_key", "Grok_Build_Api_Key"],
  ["GROK_BUILD_API_KEY_FILE", "grok_build_api_key_file", "Grok_Build_Api_Key_File"],
  ["GROK_BUILD_SERVICE_ACCOUNT_KEY", "grok_build_service_account_key", "Grok_Build_Service_Account_Key"],
  ["GROK_BUILD_AUTH_TOKEN", "grok_build_auth_token", "Grok_Build_Auth_Token"],
  ["GROK_BUILD_AUTH_TOKEN_FILE", "grok_build_auth_token_file", "Grok_Build_Auth_Token_File"],
] as const;

describe("childEnvWithoutProviderKeys", () => {
  for (const forms of CURSOR_NAMES) {
    it(`drops ${forms[0]} in upper, lower and mixed case (TP-11)`, () => {
      for (const name of forms) {
        assert.deepEqual(childEnvWithoutProviderKeys({ [name]: "fixture", HOME: "/home/user" }), { HOME: "/home/user" }, name);
      }
    });
  }

  it("keeps names that are only near a key name (TP-11)", () => {
    const parent = Object.fromEntries([
      "CURSOR_API_KEYS", "MY_CURSOR_API_KEY", "CURSOR_TRACE_ID", "CURSOR_API", "CURSOR_API_KEY_FILES", "CURSOR_AUTH_TOKENS",
      "CURSOR_SERVICE_ACCOUNT", "CURSOR-API-KEY", "GROK_BUILD_API_KEYS", "MY_GROK_BUILD_API_KEY", "GROK_BUILD_HOME", "GROK_API_KEY",
      "XAI_API_KEY", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "HOME", "PATH",
    ].map((name) => [name, "fixture"]));
    assert.deepEqual(childEnvWithoutProviderKeys(parent), parent);
  });

  it("drops API key names in every letter case and keeps other names", () => {
    const parent = {
      TOGETHER_API_KEY: keys.primary,
      together_api_key: keys.secondary,
      Together_Api_Key: keys.primary,
      SUBSWITCH_ZAI_API_KEY: planKeys.primary,
      subswitch_zai_api_key: planKeys.secondary,
      Subswitch_Zai_Api_Key: planKeys.primary,
      HOME: "/home/user",
    };

    assert.deepEqual(childEnvWithoutProviderKeys(parent), { HOME: "/home/user" });
  });

  it("leaves the parent env unchanged", () => {
    const parent = {
      TOGETHER_API_KEY: keys.primary,
      Together_Api_Key: keys.secondary,
      Subswitch_Zai_Api_Key: planKeys.secondary,
      CURSOR_API_KEY: "fixture",
      HOME: "/home/user",
    };
    const before = { ...parent };

    childEnvWithoutProviderKeys(parent);

    assert.deepEqual(parent, before);
  });
});
