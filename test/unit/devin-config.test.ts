import assert from "node:assert/strict";
import { it } from "node:test";
import { loadConfig } from "../../src/config.js";

for (const devin of [{ enabled: true }, {}, null]) {
  it(`TP-78 TP-79 TP-155 refuses project providers.devin: ${JSON.stringify(devin)}`, () => {
    const result = loadConfig({ cwd: "/fixture/project", globalConfigPath: false, env: {},
      readFile: () => JSON.stringify({ providers: { devin } }) });
    assert.ok(!result.ok);
    assert.match(result.error.message, /providers\.devin not allowed in project configuration at \/fixture\/project\/subswitch\.config\.json/);
  });
}

it("TP-168 uses the Devin limits without changing the Antigravity defaults", () => {
  const result = loadConfig({ env: {}, globalConfigPath: false, readFile: () => "{}" });
  assert.ok(result.ok);
  const limits = (slice: { requestTimeoutMs: number; streamIdleTimeoutMs: number; maxRunOutputTokens: number }) =>
    [slice.requestTimeoutMs, slice.streamIdleTimeoutMs, slice.maxRunOutputTokens];
  assert.deepEqual(limits(result.value.config.providers.devin), [1_800_000, 900_000, 128_000]);
  assert.deepEqual(limits(result.value.config.providers.agy), [600_000, 300_000, 32_000]);
});

for (const [key, value, valid] of [["streamIdleTimeoutMs", 1_800_000, true], ["streamIdleTimeoutMs", 1_800_001, false], ["version", "3000.18.2", false]] as const) {
  it(`TP-168 validates ${key}: ${value}`, () => {
    const result = loadConfig({ configPath: "/fixture/user.json", env: {},
      readFile: () => JSON.stringify({ providers: { devin: { [key]: value } } }) });
    assert.equal(result.ok, valid);
  });
}
