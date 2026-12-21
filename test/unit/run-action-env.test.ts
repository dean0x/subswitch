import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { childEnvWithoutTogetherKey } from "../../src/run-action.js";
import keys from "../fixtures/together/keys.json" with { type: "json" };
import planKeys from "../fixtures/zai/keys.json" with { type: "json" };

describe("childEnvWithoutTogetherKey", () => {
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

    assert.deepEqual(childEnvWithoutTogetherKey(parent), { HOME: "/home/user" });
  });

  it("leaves the parent env unchanged", () => {
    const parent = {
      TOGETHER_API_KEY: keys.primary,
      Together_Api_Key: keys.secondary,
      Subswitch_Zai_Api_Key: planKeys.secondary,
      HOME: "/home/user",
    };
    const before = { ...parent };

    childEnvWithoutTogetherKey(parent);

    assert.deepEqual(parent, before);
  });
});
