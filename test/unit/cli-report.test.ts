import assert from "node:assert/strict";
import { it } from "node:test";
import { loadConfig, enumerateDestinations, providerConfigFor } from "../../src/config.js";
import { formatProviderBanner, formatRedirectBanner, modelProviderRows } from "../../src/cli-report.js";
import { buildRedirectTable } from "../../src/model-redirect.js";
import { keychainBackedCodex } from "../fixtures/native-keychain.js";

const config = loadConfig({ configPath: "/fixture/config.json", readFile: () => "{}", env: {} });
assert.ok(config.ok);

it("shows only the host for an active Keychain credential in the banner", () => {
  const credential = keychainBackedCodex(true)(config.value.config, "codex");
  assert.equal(formatProviderBanner("codex", 1, credential), "  codex     1 model  → upstream.example.test");
});

it("shows no host for an inactive Keychain credential in the banner", () => {
  const credential = keychainBackedCodex(false)(config.value.config, "codex");
  assert.equal(formatProviderBanner("codex", 1, credential), "  codex     1 model  (not turned on)");
});

it("formats one banner line per rule with its resolved target and applicable tag", () => {
  const loaded = loadConfig({ configPath: "fixture.json", env: {}, globalConfigPath: false,
    readFile: () => JSON.stringify({ modelRedirects: {
      "claude-opus-5-5": { target: "codex:sol" },
      "claude-haiku-5-5": { target: "together:fixture/model", metered: true },
      "claude-sonnet-5-5": { target: "retired:model", enabled: false },
    } }) });
  assert.ok(loaded.ok);
  const { config } = loaded.value;
  const built = buildRedirectTable(config, id => providerConfigFor(config, id));
  assert.ok(built.ok);
  assert.deepEqual(built.value.rules.map(formatRedirectBanner), [
    "  redirect  claude-opus-5-5 → codex:gpt-6.2-sol",
    "  redirect  claude-haiku-5-5 → together:fixture/model (metered)",
    "  redirect  claude-sonnet-5-5 → retired:model (off)",
  ]);
});

it("lists primary fallbacks in order and marks the metered target", () => {
  const loaded = loadConfig({ configPath: "fixture.json", env: {}, globalConfigPath: false,
    readFile: () => JSON.stringify({ modelRedirects: { "claude-opus-5-5": {
      primary: "anthropic", fallbacks: [
        { target: "together:fixture/fallback", metered: true }, { target: "codex:sol" },
      ],
    } } }) });
  assert.ok(loaded.ok);
  const { config } = loaded.value;
  const built = buildRedirectTable(config, id => providerConfigFor(config, id));
  assert.ok(built.ok);
  assert.deepEqual(built.value.rules.map(formatRedirectBanner), [
    "  redirect  claude-opus-5-5 → anthropic; fallbacks: together:fixture/fallback (metered), codex:gpt-6.2-sol",
  ]);
});

it("lists model provider metadata without any Keychain fields", () => {
  const destinations = enumerateDestinations(config.value.config, keychainBackedCodex(true));
  assert.equal(destinations.some((d) => d.routing === "registry" && d.credential.kind === "native-keychain"), true);
  assert.deepEqual(modelProviderRows(destinations).find((row) => row.id === "codex"), {
    id: "codex", displayName: "Codex", routing: "registry",
  });
});
