import assert from "node:assert/strict";
import { it } from "node:test";
import { loadConfig, providerConfigFor } from "../../src/config.js";
import { buildRedirectTable } from "../../src/model-redirect.js";
import { buildTestDeps } from "../helpers/server-deps.js";

const load = (raw: object) => loadConfig({ configPath: "/fixture/.config/subswitch/config.json", env: {}, readFile: () => JSON.stringify(raw) });

for (const source of ["devin:swe", "devin:bad/id"]) {
  it(`TP-80 refuses ${source} as an auth fallback source`, () => {
    const result = load({ authFallbacks: { [source]: { claudeModel: "claude-opus-5-5" } } });
    assert.ok(!result.ok);
    assert.match(result.error.message, /can not be an auth fallback source/);
  });
}

const redirect = { target: "devin:swe" };
const fallback = { primary: "anthropic", fallbacks: [{ target: "devin:swe" }] };
for (const [state, devin, rule, reason] of [
  ["configured", { enabled: true }, redirect, /does not accept redirects/],
  ["configured", { enabled: true }, fallback, /does not support fallback/],
  ["auto", undefined, redirect, /target provider is inactive/],
  ["auto", undefined, fallback, /target provider is inactive/],
] as const) {
  it(`TP-81 refuses a ${state} Devin target: ${reason.source}`, () => {
    const loaded = load({ providers: { devin }, modelRedirects: { "claude-opus-5-5": rule } });
    assert.ok(loaded.ok);
    const { config } = loaded.value;
    const result = buildRedirectTable(config, id => providerConfigFor(config, id));
    assert.ok(!result.ok);
    assert.match(result.error.join("\n"), reason);
  });
}

it("the relay gives an auto Devin route no sign-in fallback, also with no loader refusal", async t => {
  const loaded = load({});
  assert.ok(loaded.ok);
  const rule = { claudeModel: "claude-opus-5-5" };
  // The loader refuses a Devin source. Set the table by hand to reach the relay's own check.
  const built = buildTestDeps({ ...loaded.value.config, authFallbacks: { "devin:swe": rule, terra: rule },
    authFallbackOrder: ["devin:swe", "terra"] }, { log() {} });
  assert.ok(built.ok);
  t.after(() => built.value.shutdownProviders());
  assert.deepEqual([...built.value.authFallbacks.keys()], ["terra"]);
});
