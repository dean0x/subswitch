import assert from "node:assert/strict";
import { it } from "node:test";
import { loadConfig, providerConfigFor } from "../../src/config.js";
import { checkDevinConfigSource } from "../../src/devin-config-source.js";
import { buildRedirectTable } from "../../src/model-redirect.js";

const load = (raw: object) => loadConfig({ configPath: "/fixture/.config/subswitch/config.json", env: {},
  checkDevinSource: (path, project) => checkDevinConfigSource(path, project, () => "/fixture"), readFile: () => JSON.stringify(raw) });

for (const source of ["devin:swe", "devin:bad/id"]) {
  it(`TP-80 refuses ${source} as an auth fallback source`, () => {
    const result = load({ authFallbacks: { [source]: { claudeModel: "claude-opus-5-5" } } });
    assert.ok(!result.ok);
    assert.match(result.error.message, /can not be an auth fallback source/);
  });
}

for (const [rule, reason] of [
  [{ target: "devin:swe" }, "redirect_unsupported"],
  [{ primary: "anthropic", fallbacks: [{ target: "devin:swe" }] }, "fallback_unsupported"],
] as const) {
  it(`TP-81 refuses a Devin target with ${reason}`, () => {
    const loaded = load({ providers: { devin: { enabled: true } }, modelRedirects: { "claude-opus-5-5": rule } });
    assert.ok(loaded.ok);
    const { config } = loaded.value;
    const result = buildRedirectTable(config, id => providerConfigFor(config, id));
    assert.ok(!result.ok);
    assert.match(result.error.join("\n"), reason === "redirect_unsupported" ? /does not accept redirects/ : /does not support fallback/);
  });
}
