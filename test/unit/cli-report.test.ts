import { formatServeProviderBanner, serveTermsNotice } from "../../src/cli-report.js";
import assert from "node:assert/strict";
import { it } from "node:test";
import { z } from "zod";
import { loadConfig, enumerateDestinations, providerConfigFor } from "../../src/config.js";
import { cursorPolicy, formatProviderBanner, formatRedirectBanner, modelProviderRows, modelRedirectRows } from "../../src/cli-report.js";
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

it("shows non-default triggers after the banner targets or the off count", () => {
  const loaded = loadConfig({ configPath: "fixture.json", env: {}, globalConfigPath: false,
    readFile: () => JSON.stringify({ modelRedirects: {
      "claude-opus-5-5": {
        primary: "anthropic", fallbacks: [{ target: "together:fixture/fallback", metered: true }],
        triggers: ["limit", "overload"],
      },
      "claude-haiku-5-5": {
        primary: "anthropic", fallbacks: [{ target: "codex:sol" }],
        triggers: ["server_error", "limit"], enabled: false,
      },
    } }) });
  assert.ok(loaded.ok);
  const { config } = loaded.value;
  const built = buildRedirectTable(config, id => providerConfigFor(config, id));
  assert.ok(built.ok);
  assert.deepEqual(built.value.rules.map(formatRedirectBanner), [
    "  redirect  claude-opus-5-5 → anthropic; fallbacks: together:fixture/fallback (metered); triggers: limit, overload",
    "  redirect  claude-haiku-5-5 (1 fallback, off); triggers: server_error, limit",
  ]);
});

const targetRow = z.strictObject({ provider: z.string(), id: z.string(), metered: z.boolean() });
const redirectRow = z.strictObject({
  source: z.string(), kind: z.enum(["primary", "target"]), claudeModel: z.string().nullable(), enabled: z.boolean(),
  triggers: z.array(z.enum(["limit", "overload", "server_error"])).max(3), targets: z.array(targetRow),
  status: z.enum(["on", "off", "invalid"]), reason: z.enum([
    "ok", "disabled", "target_unqualified", "target_unresolved", "target_provider_mismatch", "provider_inactive",
    "fallback_unsupported", "redirect_unsupported", "metered_opt_in_required", "duplicate_target",
  ]),
});

const reportConfig = () => {
  const loaded = loadConfig({ configPath: "fixture.json", env: {}, globalConfigPath: false,
    readFile: () => JSON.stringify({
      providers: {
        codex: { authFile: "/fixture/private/auth.json", baseUrl: "https://upstream.example.test" },
        cursor: { binaryPath: "/fixture/private/agent", allowPaidModels: true },
      },
      modelRedirects: {
        "claude-opus-5-5": { primary: "anthropic", enabled: false, fallbacks: [
          { target: "together:fixture/fallback", metered: true }, { target: "codex:sol" },
        ] },
        "claude-haiku-5-5": { target: "codex:astra" },
        "claude-sonnet-5-5": { target: "codex:absent", enabled: false },
      },
    }) });
  assert.ok(loaded.ok);
  return loaded.value.config;
};

it("reports off, on and invalid rules with strict row and target shapes", () => {
  const rows = modelRedirectRows(reportConfig());
  assert.deepEqual(z.array(redirectRow).parse(rows), [
    { source: "claude-opus-5-5", kind: "primary", claudeModel: null, enabled: false, triggers: ["limit"],
      targets: [
        { provider: "together", id: "fixture/fallback", metered: true },
        { provider: "codex", id: "gpt-6.2-sol", metered: false },
      ], status: "off", reason: "disabled" },
    { source: "claude-haiku-5-5", kind: "target", claudeModel: null, enabled: true, triggers: [],
      targets: [{ provider: "codex", id: "gpt-6.3-astra", metered: false }], status: "on", reason: "ok" },
    { source: "claude-sonnet-5-5", kind: "target", claudeModel: null, enabled: false, triggers: [],
      targets: [], status: "invalid", reason: "target_unresolved" },
  ]);
});

it("reports the configured trigger order for each primary contract row", () => {
  const loaded = loadConfig({ configPath: "fixture.json", env: {}, globalConfigPath: false,
    readFile: () => JSON.stringify({ modelRedirects: {
      "claude-opus-5-5": { primary: "anthropic", fallbacks: [{ target: "codex:sol" }], triggers: ["limit", "overload"] },
      "claude-haiku-5-5": { primary: "anthropic", fallbacks: [{ target: "codex:sol" }], triggers: ["server_error", "limit"], enabled: false },
      "claude-sonnet-5-5": { primary: "anthropic", fallbacks: [{ target: "codex:absent" }], triggers: ["overload", "limit", "server_error"] },
    } }) });
  assert.ok(loaded.ok);
  const rows = z.array(redirectRow).parse(modelRedirectRows(loaded.value.config));
  assert.deepEqual(rows.map(({ source, triggers }) => [source, triggers]), [
    ["claude-opus-5-5", ["limit", "overload"]],
    ["claude-haiku-5-5", ["server_error", "limit"]],
    ["claude-sonnet-5-5", ["overload", "limit", "server_error"]],
  ]);
});

it("keeps the Claude model in disabled and invalid named contract rows", () => {
  const primary = { primary: "anthropic", claudeModel: "claude-sonnet-5-5" };
  const loaded = loadConfig({ configPath: "fixture.json", env: {}, globalConfigPath: false,
    readFile: () => JSON.stringify({ modelRedirects: {
      review: { ...primary, enabled: false, fallbacks: [{ target: "codex:sol" }] },
      research: { ...primary, fallbacks: [{ target: "codex:absent" }] },
    } }) });
  assert.ok(loaded.ok);
  const rows = z.array(redirectRow).parse(modelRedirectRows(loaded.value.config));
  assert.deepEqual(rows.map(({ source, claudeModel, status, reason }) => [source, claudeModel, status, reason]), [
    ["review", "claude-sonnet-5-5", "off", "disabled"],
    ["research", "claude-sonnet-5-5", "invalid", "target_unresolved"],
  ]);
});

it("keeps only public fields in the rule rows and Cursor policy", () => {
  const config = reportConfig();
  const rows = modelRedirectRows(config);
  assert.ok(z.array(redirectRow).safeParse(rows).success);
  assert.deepEqual(cursorPolicy(config), {
    qualifier: "cursor:", active: true, allowPaidModels: true,
    basePool: [
      "composer-2.5", "composer-2.5-fast",
      "grok-4.7-high", "grok-4.7-low", "grok-4.7-medium", "grok-4.7-xhigh",
      "grok-4.7-low-fast", "grok-4.7-medium-fast", "grok-4.7-high-fast", "grok-4.7-xhigh-fast",
      "cursor-grok-4.6-high", "cursor-grok-4.6-low", "cursor-grok-4.6-medium", "cursor-grok-4.6-xhigh",
      "cursor-grok-4.6-low-fast", "cursor-grok-4.6-medium-fast", "cursor-grok-4.6-high-fast", "cursor-grok-4.6-xhigh-fast",
      "cursor-grok-4.5-high", "cursor-grok-4.5-low", "cursor-grok-4.5-medium",
      "cursor-grok-4.5-low-fast", "cursor-grok-4.5-medium-fast", "cursor-grok-4.5-high-fast",
    ],
  });
});

it("lists model provider metadata without any Keychain fields", () => {
  const destinations = enumerateDestinations(config.value.config, keychainBackedCodex(true));
  assert.equal(destinations.some((d) => d.routing === "registry" && d.credential.kind === "native-keychain"), true);
  assert.deepEqual(modelProviderRows(destinations).find((row) => row.id === "codex"), {
    id: "codex", displayName: "Codex", routing: "registry",
  });
});

it("reports Z.ai as off or active and shows terms only with an active block", () => {
  for (const [block, active] of [[undefined, false], [{ enabled: false }, false], [{}, true]] as const) {
    const loaded = loadConfig({ configPath: "fixture", env: {}, readFile: () => JSON.stringify({ providers: { zai: block } }) });
    assert.ok(loaded.ok);
    const config = loaded.value.config;
    const banner = formatServeProviderBanner(config, "zai");
    assert.match(banner, active ? /zai\s+3 models\s+→ api\.z\.ai/ : /zai\s+3 models\s+\(not turned on\)/);
    assert.doesNotMatch(banner, /auto/);
    const terms = serveTermsNotice(config);
    if (active) assert.match(terms ?? "", /^  zai terms: .*Coding Plan benefits.*https:\/\/docs\.z\.ai\//);
    else assert.equal(terms, undefined);
  }
});
