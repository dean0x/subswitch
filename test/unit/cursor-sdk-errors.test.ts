import assert from "node:assert/strict";
import { it } from "node:test";
import { classifyOperationFault, classifySdkFault } from "../../src/cursor-sdk-errors.js";
import { REFUSAL_TEXT } from "../fixtures/cursor-sdk-events.js";

const sdk = {
  AuthenticationError: class extends Error {}, RateLimitError: class extends Error {},
  NetworkError: class extends Error {}, RunLimitReachedError: class extends Error {},
};
const classify = (fault: unknown) => classifySdkFault(sdk, fault);

it("maps each known code of the SDK to its closed code", () => {
  for (const [code, expected] of [
    ["BAD_API_KEY", "key_refused"], ["unauthenticated", "key_refused"], ["AUTH_TOKEN_EXPIRED", "key_refused"],
    ["PRO_USER_USAGE_LIMIT", "usage_limit"], ["USAGE_PRICING_REQUIRED", "usage_limit"],
    ["RATE_LIMITED", "rate_limited"], ["resource_exhausted", "rate_limited"], ["OPENAI_RATE_LIMIT_EXCEEDED", "rate_limited"],
    ["FREE_TIER_UPGRADE_REQUIRED", "plan_no_sdk"], ["permission_denied", "plan_no_sdk"],
    ["connection_stalled", "network_error"], ["run_limit_reached", "run_limit_reached"],
  ]) assert.equal(classify({ code, message: "" }), expected, code);
});

it("reads the error text only for the code OPENAI, and only for the fixed refusal phrase", () => {
  assert.equal(classify({ code: "OPENAI", message: REFUSAL_TEXT }), "provider_refusal");
  assert.equal(classify({ code: "OPENAI", message: "blocked under the usage guidelines" }), "provider_error");
  assert.equal(classify({ code: "OPENAI" }), "provider_error");
  for (const code of [undefined, "", "UNKNOWN", "PROVIDER_ERROR"]) assert.equal(classify({ code, message: REFUSAL_TEXT }), "run_failed");
});

it("uses the class if the code is absent or unknown, and a known code first", () => {
  assert.equal(classify(new sdk.AuthenticationError(REFUSAL_TEXT)), "key_refused");
  assert.equal(classify(new sdk.RateLimitError("")), "rate_limited");
  assert.equal(classify(new sdk.RunLimitReachedError("")), "run_limit_reached");
  assert.equal(classify(Object.assign(new sdk.NetworkError(""), { code: "internal" })), "network_error");
  assert.equal(classify(Object.assign(new sdk.RateLimitError(""), { code: "PRO_USER_USAGE_LIMIT" })), "usage_limit");
});

it("gives run_failed for an unknown class, code or value", () => {
  for (const fault of [new Error("usage limit"), { code: "NEW" }, { code: 13 }, "text", undefined, null]) assert.equal(classify(fault), "run_failed");
});

it("gives an operation only the codes that it can have", () => {
  assert.equal(classifyOperationFault(sdk, { code: "OPENAI", message: REFUSAL_TEXT }), "run_failed");
  assert.equal(classifyOperationFault(sdk, { code: "run_limit_reached" }), "run_failed");
  assert.equal(classifyOperationFault(sdk, { code: "RATE_LIMITED" }), "rate_limited");
});
