import assert from "node:assert/strict";
import { it } from "node:test";
import { z } from "zod";
import { loadConfig, enumerateDestinations, providerConfigFor } from "../../src/config.js";
import { codexConfigNotices, cursorPolicy, formatProviderBanner, formatRedirectBanner, formatServeProviderBanner, modelProviderRows, modelRedirectRows } from "../../src/cli-report.js";
import { buildRedirectTable } from "../../src/model-redirect.js";
import { GEMINI_TIERS } from "../../src/gemini-models.js";

const config = loadConfig({ configPath: "/fixture/config.json", readFile: () => "{}", env: {} });
assert.ok(config.ok);

const aliasNotice = "codexIngress.claude.aliases still applies to routes with a Claude target. Write the claude-* model ID in the route. A later version stops reading this key.";
const otherSettingsNotice = "The other codexIngress settings are not used any more.";
const noticePath = "/fixture/config.json";
const addressMarker = "earlier-address-marker";
const subscriptionBaseUrl = `https://chatgpt.com/${addressMarker}`;
const apiBaseUrl = `https://api.openai.com/${addressMarker}`;
const aliases = { worker: "claude-sonnet-5", unused: "claude-opus-5" };

for (const { name, ingress, usesAlias = true, expected } of [
  { name: "alias only", ingress: {}, expected: [aliasNotice] },
  { name: "alias and another ingress key", ingress: { enabled: false },
    expected: [aliasNotice, `${otherSettingsNotice} You can remove them from ${noticePath}.`] },
  { name: "alias and another Claude key", ingress: { claude: { enabled: false } },
    expected: [aliasNotice, `${otherSettingsNotice} You can remove them from ${noticePath}.`] },
  { name: "alias and one address", ingress: { apiBaseUrl }, expected: [aliasNotice,
    `${otherSettingsNotice} They still have an earlier Codex address in codexIngress.apiBaseUrl. Remove them from ${noticePath} only when you do not need that address.`] },
  { name: "alias and two addresses", ingress: { subscriptionBaseUrl, apiBaseUrl }, expected: [aliasNotice,
    `${otherSettingsNotice} They still have earlier Codex addresses in codexIngress.subscriptionBaseUrl and codexIngress.apiBaseUrl. Remove them from ${noticePath} only when you do not need those addresses.`] },
  { name: "no alias and two addresses", ingress: { subscriptionBaseUrl, apiBaseUrl }, usesAlias: false,
    expected: [`codexIngress is not used any more. It still has earlier Codex addresses in codexIngress.subscriptionBaseUrl and codexIngress.apiBaseUrl. Remove it from ${noticePath} only when you do not need those addresses.`] },
]) {
  it(`reports retired config for ${name}`, () => {
    const loaded = loadConfig({ configPath: noticePath, env: {}, globalConfigPath: false,
      readFile: () => JSON.stringify({ configVersion: 2, codexIngress: { ...ingress, claude: { ...ingress.claude, aliases } },
        accessProfiles: { team: { provider: "claude", product: "claude-code", billing: "subscription", account: "fixture",
          credential: { kind: "native-oauth", authFile: "/fixture/absent.json" } } },
        routes: { work: { clients: ["claude-code"], primary: { profile: "team",
          model: usesAlias ? "worker" : "claude-sonnet-5", effort: "high" } } },
      }),
    });
    assert.ok(loaded.ok);
    const notices = codexConfigNotices(loaded.value);
    assert.ok(notices.every(notice => !notice.includes(addressMarker)));
    assert.deepEqual(notices, expected);
  });
}

it("shows only the host for an active OAuth provider in the banner", () => {
  const credential = providerConfigFor(config.value.config, "codex");
  assert.equal(formatProviderBanner("codex", 1, credential), "  codex     1 model  → chatgpt.com");
});

it("shows no host for an inactive provider in the banner", () => {
  const credential = providerConfigFor(config.value.config, "kimi");
  assert.equal(formatProviderBanner("kimi", 1, credential), "  kimi      1 model  (not turned on)");
});

it("shows no available Gemini models and lists only the supplied ignored keys", () => {
  const loaded = loadConfig({ configPath: "fixture.json", env: {},
    readFile: () => JSON.stringify({ providers: { gemini: { streamIdleTimeoutMs: 1000, enabled: true } } }) });
  assert.ok(loaded.ok);
  assert.equal(formatServeProviderBanner(config.value.config, "gemini"), "  gemini    0 models  (removed)");
  assert.equal(formatServeProviderBanner(loaded.value.config, "gemini"),
    "  gemini    0 models  (removed); ignored keys: providers.gemini.streamIdleTimeoutMs, providers.gemini.enabled");
});

it("reports the agy route state and counts only the compiled tier model IDs", () => {
  const tierCount = GEMINI_TIERS.reduce((count, { efforts }) => count + 1 + Object.keys(efforts).length, 0);
  for (const enabled of [false, true]) {
    const loaded = loadConfig({ configPath: "fixture.json", env: {}, globalConfigPath: false,
      readFile: () => JSON.stringify({ providers: { agy: { enabled } } }) });
    assert.ok(loaded.ok);
    const { config } = loaded.value;
    const modelCount = enabled ? tierCount : 0;
    assert.equal(formatServeProviderBanner(config, "agy"),
      `  agy       ${modelCount} models  ${enabled ? "→ agy CLI" : "(not turned on)"}`);
    assert.deepEqual(modelProviderRows(enumerateDestinations(config)).find(row => row.id === "agy"), {
      id: "agy", displayName: "agy", routing: "registry", state: enabled ? "on" : "off", modelCount,
    });
  }
});

it("shows the local model count only while the Ollama route is on", () => {
  for (const [providers, banner] of [
    [{ ollama: {} }, "  ollama    1 model  → local"],
    [{ ollama: { enabled: false } }, "  ollama    0 models  (not turned on)"],
    [{}, "  ollama    0 models  (not turned on)"],
  ] as const) {
    const loaded = loadConfig({ configPath: "fixture.json", globalConfigPath: false, env: {},
      readFile: () => JSON.stringify({ providers }) });
    assert.ok(loaded.ok);
    assert.equal(formatServeProviderBanner(loaded.value.config, "ollama", 1), banner);
  }
});

it("formats one banner line per rule with its resolved target and applicable tag", () => {
  const loaded = loadConfig({ configPath: "fixture.json", env: {}, globalConfigPath: false,
    readFile: () => JSON.stringify({ modelRedirects: {
      "claude-opus-5-5": { target: "codex:sol" },
      "claude-haiku-5-5": { target: "together:fixture/model", metered: true },
      "claude-sonnet-5-5": { target: "retired:model", enabled: false },
      "claude-legacy": { target: "gemini:carbon" },
    } }) });
  assert.ok(loaded.ok);
  const { config } = loaded.value;
  const built = buildRedirectTable(config, id => providerConfigFor(config, id));
  assert.ok(built.ok);
  assert.deepEqual(built.value.rules.map(formatRedirectBanner), [
    "  redirect  claude-opus-5-5 → codex:gpt-6.2-sol",
    "  redirect  claude-haiku-5-5 → together:fixture/model (metered)",
    "  redirect  claude-sonnet-5-5 → retired:model (off)",
    "  redirect  claude-legacy → gemini:carbon (dead: route removed; turns stay on Claude)",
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
  status: z.enum(["on", "off", "invalid", "dead"]), reason: z.enum([
    "ok", "disabled", "route_removed", "target_unqualified", "target_unresolved", "target_provider_mismatch", "provider_inactive",
    "fallback_unsupported", "redirect_unsupported", "metered_opt_in_required", "duplicate_target", "target_removed",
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

it("reports dead, invalid or off for rules that name the removed route", () => {
  const target = "gemini:carbon";
  const primary = { primary: "anthropic", fallbacks: [{ target }] };
  const loaded = loadConfig({ configPath: "fixture.json", env: {}, globalConfigPath: false,
    readFile: () => JSON.stringify({ modelRedirects: {
      "claude-opus-5-5": { target },
      "claude-haiku-5-5": { target, enabled: false },
      "claude-sonnet-5-5": primary,
      "claude-legacy": { ...primary, enabled: false },
    } }) });
  assert.ok(loaded.ok);
  const rows = z.array(redirectRow).parse(modelRedirectRows(loaded.value.config));
  assert.deepEqual(rows, [
    { source: "claude-opus-5-5", kind: "target", claudeModel: null, enabled: true, triggers: [],
      targets: [], status: "dead", reason: "route_removed" },
    { source: "claude-haiku-5-5", kind: "target", claudeModel: null, enabled: false, triggers: [],
      targets: [], status: "off", reason: "disabled" },
    { source: "claude-sonnet-5-5", kind: "primary", claudeModel: null, enabled: true, triggers: ["limit"],
      targets: [], status: "invalid", reason: "target_removed" },
    { source: "claude-legacy", kind: "primary", claudeModel: null, enabled: false, triggers: ["limit"],
      targets: [], status: "off", reason: "disabled" },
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

it("lists model provider metadata without credential fields", () => {
  const destinations = enumerateDestinations(config.value.config);
  const rows = modelProviderRows(destinations);
  assert.deepEqual(rows.find((row) => row.id === "codex"), {
    id: "codex", displayName: "Codex", routing: "registry",
  });
  assert.deepEqual(rows.find((row) => row.id === "gemini"), {
    id: "gemini", displayName: "Gemini", routing: "registry", state: "removed",
  });
});

it("reports Z.ai as off or active", () => {
  for (const [block, active] of [[undefined, false], [{ enabled: false }, false], [{}, true]] as const) {
    const loaded = loadConfig({ configPath: "fixture", env: {}, readFile: () => JSON.stringify({ providers: { zai: block } }) });
    assert.ok(loaded.ok);
    const config = loaded.value.config;
    const banner = formatServeProviderBanner(config, "zai");
    assert.match(banner, active ? /zai\s+3 models\s+→ api\.z\.ai/ : /zai\s+3 models\s+\(not turned on\)/);
    assert.doesNotMatch(banner, /auto/);
  }
});

it("reports the grok route state and counts its models only when it is on", () => {
  for (const [providers, modelCount, suffix] of [[{ grok: {} }, 3, "→ Grok CLI"],
    [{ grok: { enabled: false } }, 0, "(not turned on)"], [{}, 3, "(auto)"]] as const) {
    const loaded = loadConfig({ globalConfigPath: false, configPath: "fixture.json", env: {},
      readFile: () => JSON.stringify({ providers }) });
    assert.ok(loaded.ok);
    const { config } = loaded.value;
    assert.equal(formatServeProviderBanner(config, "grok"),
      `  grok      ${modelCount} models  ${suffix}`);
    assert.deepEqual(modelProviderRows(enumerateDestinations(config)).find(row => row.id === "grok"), {
      id: "grok", displayName: "Grok", routing: "registry", state: modelCount > 0 ? "on" : "off", modelCount,
    });
  }
});
