import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { aliasesByProvider, loadConfig, providerConfigFor, type Config, type CredentialKindTable, type ProviderRuntimeConfig } from "../../src/config.js";
import {
  buildRedirectTable, createRedirectRuleResolver, fallbackVerdict, isMeteredCredential, redirectSummary, RedirectSummarySchema, redirectVerdict,
  type RedirectTable,
} from "../../src/model-redirect.js";
import { buildRoutingTable, MODEL_REGISTRY, resolveModel, type ModelEntry } from "../../src/models.js";
import { decideRoute } from "../../src/router.js";
import { TOGETHER_KEY_SPEC } from "../../src/together-auth.js";

const source = "claude-opus-5-5";
const namedPrimary = { primary: "anthropic", claudeModel: source, fallbacks: [{ target: "codex:sol" }] };
const load = (modelRedirects: unknown, extra: Readonly<Record<string, unknown>> = {}) =>
  loadConfig({ configPath: "fixture.json", env: {}, readFile: () => JSON.stringify({ ...extra, modelRedirects }) });

const assertInvalid = (modelRedirects: unknown, message: RegExp): void => {
  const result = load(modelRedirects);
  assert.ok(!result.ok && result.error.kind === "translate");
  assert.match(result.error.message, message);
};

const explicitRoute = {
  configVersion: 2,
  accessProfiles: {
    work: {
      provider: "codex", product: "chatgpt-codex", billing: "subscription",
      account: "work", credential: { kind: "native-oauth", authFile: "/fixture/auth.json" },
    },
  },
  routes: {
    [source]: { clients: ["claude-code"], primary: { profile: "work", model: "gpt-6.2-sol", effort: "low" } },
  },
};

describe("modelRedirects config", () => {
  it("keeps an explicit enabled flag and defaults an omitted flag to true", () => {
    const result = load({
      [source]: { target: "codex:sol" },
      "claude-other": { target: "together:org/model", enabled: true, metered: true },
      "claude-stale": { target: "retired:old-model", enabled: false },
    });
    assert.ok(result.ok);
    assert.deepEqual(result.value.config.modelRedirects, {
      [source]: { target: "codex:sol", enabled: true },
      "claude-other": { target: "together:org/model", enabled: true, metered: true },
      "claude-stale": { target: "retired:old-model", enabled: false },
    });
  });

  it("defaults to an empty record", () => {
    const result = load(undefined);
    assert.ok(result.ok);
    assert.deepEqual(result.value.config.modelRedirects, {});
  });

  for (const [name, rule, error] of [
    ["unknown rule field", { target: "codex:sol", extra: true }, /modelRedirects\.claude-opus-5-5:.*Unrecognized key/],
    ["false metered flag", { target: "together:org/model", metered: false }, /modelRedirects\.claude-opus-5-5:/],
    ["target with a space", { target: "codex:sol test" }, /modelRedirects\.claude-opus-5-5\.target:/],
    ["target with a line break", { target: "codex:sol\n" }, /modelRedirects\.claude-opus-5-5\.target:/],
    ["overlong target", { target: `codex:${"x".repeat(195)}` }, /modelRedirects\.claude-opus-5-5\.target:.*200/],
    ["overlong Together target", { target: `together:${"x".repeat(192)}` }, /modelRedirects\.claude-opus-5-5\.target:.*200/],
  ] as const) {
    it(`rejects a ${name}`, () => assertInvalid({ [source]: rule }, error));
  }

  for (const [name, key] of Object.entries({
    "overlong source": `claude-${"x".repeat(122)}`,
    "source with upper-case letters": "claude-Opus-5-5",
    "source with a line break": "claude-opus-5-5\n",
    "source with a qualifier": "codex:sol",
    "source named __proto__": "__proto__",
  })) {
    it(`rejects a ${name} before it parses the rule`, () => assertInvalid(
      { [key]: namedPrimary },
      /modelRedirects: each source must start with a lower-case letter or digit and use at most 128 characters/,
    ));
  }

  it("rejects seventeen rules", () => {
    const rules = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`claude-test-${i}`, { target: "codex:sol" }]));
    assertInvalid(rules, /modelRedirects:.*16/);
  });

  it("rejects a source that is also an explicit route key", () => {
    assert.ok(load(undefined, explicitRoute).ok);
    const result = load({ [source]: { target: "codex:sol" } }, explicitRoute);
    assert.ok(!result.ok && result.error.kind === "translate");
    assert.match(result.error.message, /modelRedirects\.claude-opus-5-5:.*routes/);
  });
});

describe("named modelRedirects config", () => {
  it("loads a 128-character named source with a catalog Claude model", () => {
    const key = `0review_agent.${"x".repeat(109)}-[1m]`;
    const result = load({ [key]: namedPrimary });
    assert.deepEqual(result.ok ? result.value.config.modelRedirects : result.error.message, {
      [key]: { ...namedPrimary, enabled: true, triggers: ["limit"] },
    });
  });

  it("keeps an own constructor source without a prototype match", () => {
    const result = load({ constructor: { ...namedPrimary, enabled: false } }, explicitRoute);
    assert.deepEqual(result.ok ? result.value.config.modelRedirects : result.error.message, {
      constructor: { ...namedPrimary, enabled: false, triggers: ["limit"] },
    });
  });

  it("refuses claudeModel on a reserved source", () => {
    assertInvalid({ [source]: namedPrimary }, /modelRedirects\.claude-opus-5-5\.claudeModel:.*not allowed on a reserved source/);
  });

  it("requires claudeModel on a named source", () => {
    const rule = { primary: "anthropic", fallbacks: namedPrimary.fallbacks };
    assertInvalid({ review: rule }, /modelRedirects\.review\.claudeModel:.*required on a named source/);
  });

  for (const [name, claudeModel] of Object.entries({
    "tier word": "sonnet",
    "bracket form": "claude-opus-5-5[1m]",
    "non-catalog id": "claude-unknown",
  })) {
    it(`refuses a ${name} as claudeModel`, () => {
      assertInvalid({ review: { ...namedPrimary, claudeModel } }, /modelRedirects\.review\.claudeModel:.*catalog id/);
    });
  }

  it("refuses a named source on a target rule", () => {
    assertInvalid({ review: { target: "codex:sol" } }, /modelRedirects\.review:.*target rule requires a reserved Claude source/);
  });

  const routes = { review: explicitRoute.routes[source] };
  const cases = [
    ["registry id", "gpt-6.2-sol", {}, "codex:gpt-6.2-sol"],
    ["family", "sol", {}, "codex:gpt-6.2-sol"],
    ["Claude ingress alias", "review", { codexIngress: { claude: { aliases: { review: source } } } }, "codexIngress.claude.aliases.review"],
    ["route id", "review", { ...explicitRoute, routes }, "routes.review"],
  ] as const;
  for (const [name, key, extra, conflict] of cases) {
    for (const enabled of [true, false]) {
      it(`refuses a ${name} collision with enabled=${enabled}`, () => {
        const result = load({ [key]: { ...namedPrimary, enabled } }, extra);
        const message = result.ok ? "accepted" : result.error.message;
        assert.ok(message.includes(`modelRedirects.${key}:`) && message.includes(conflict), message);
      });
    }
  }
});

const parsedConfig = (result: ReturnType<typeof loadConfig>): Config => {
  assert.ok(result.ok);
  return result.value.config;
};

const build = (config: Config, registry?: readonly ModelEntry[]) =>
  buildRedirectTable(config, id => providerConfigFor(config, id), registry);

const tableFor = (modelRedirects: unknown) => {
  const result = build(parsedConfig(load(modelRedirects)));
  assert.ok(result.ok);
  return result.value;
};

const targetFor = (table: RedirectTable, model = source) => {
  const rule = table.match(model);
  assert.ok(rule?.kind === "on");
  return rule;
};

describe("per-rule redirect resolution", () => {
  it("resolves a disabled rule without adding it to the relay table", () => {
    const config = parsedConfig(load({ [source]: { target: "codex:sol", enabled: false } }));
    const rule = config.modelRedirects[source];
    assert.ok(rule);
    const resolve = createRedirectRuleResolver(id => providerConfigFor(config, id));
    assert.deepEqual(resolve(source, rule), {
      ok: true, value: { kind: "on", source, provider: "codex", id: "gpt-6.2-sol", metered: false,
        marker: `${source}->codex:gpt-6.2-sol` },
    });
    assert.equal(tableFor(config.modelRedirects).match(source), undefined);
  });

  const primary = (...targets: string[]) => ({ primary: "anthropic", fallbacks: targets.map(target => ({ target })) });
  const shadowRegistry = [{ id: "codex:shadow", provider: "together", gen: [] }] as const;
  const cases = [
    { code: "target_unqualified", rule: { target: "sol" }, message: "target must be qualified as provider:model" },
    { code: "target_unresolved", rule: { target: "codex:absent" }, message: "target does not resolve to a model" },
    { code: "target_provider_mismatch", rule: { target: "codex:shadow" }, message: "target resolves to a different provider", registry: shadowRegistry },
    { code: "provider_inactive", rule: { target: "kimi:kimi-for-coding" }, message: "target provider is inactive" },
    { code: "fallback_unsupported", rule: primary("cursor:composer-2.5"), message: "target does not support fallback", fallbackIndex: 0 },
    { code: "redirect_unsupported", rule: { target: "cursor:composer-2.5" }, message: "target provider does not accept redirects" },
    { code: "fallback_unsupported", rule: primary("grok-build:composer-2.5"), message: "target does not support fallback", fallbackIndex: 0 },
    { code: "redirect_unsupported", rule: { target: "grok-build:composer-2.5" }, message: "target provider does not accept redirects" },
    { code: "target_unresolved", rule: { target: "cursor:-bad" }, message: "target does not resolve to a model" },
    { code: "target_unresolved", rule: { target: "grok-build:-bad" }, message: "target does not resolve to a model" },
    { code: "target_unqualified", rule: { target: "cursor:" }, message: "target must be qualified as provider:model" },
    { code: "target_unqualified", rule: { target: "grok-build:" }, message: "target must be qualified as provider:model" },
    { code: "target_unqualified", rule: { target: "grok-buildx:composer" }, message: "target must be qualified as provider:model" },
    { code: "fallback_unsupported", rule: primary("cursor:gpt-6.3-astra"), message: "target does not support fallback", fallbackIndex: 0 },
    { code: "redirect_unsupported", rule: { target: "cursor:gpt-6.3-astra" }, message: "target provider does not accept redirects" },
    { code: "metered_opt_in_required", rule: primary("codex:sol", "together:fixture/model"), message: "target requires metered:true", fallbackIndex: 1 },
    { code: "duplicate_target", rule: primary("codex:sol", "codex:gpt-6.2-sol"), message: "duplicate fallback target", fallbackIndex: 1 },
  ];

  for (const { code, rule: input, message, fallbackIndex, registry } of cases) {
    it(`reports ${code} for ${JSON.stringify(input)} without a change to the load error text`, () => {
      const config = parsedConfig(load({ [source]: input }, { providers: { cursor: {} } }));
      const rule = config.modelRedirects[source];
      assert.ok(rule);
      const resolve = createRedirectRuleResolver(id => providerConfigFor(config, id), registry);
      const path = fallbackIndex === undefined ? `modelRedirects.${source}` : `modelRedirects.${source}.fallbacks.${fallbackIndex}`;
      const error = fallbackIndex === undefined ? { code } : { code, fallbackIndex };
      assert.deepEqual(resolve(source, rule), { ok: false, error });
      assert.deepEqual(resolve(source, { ...rule, enabled: false }), { ok: false, error });
      assert.deepEqual(build(config, registry), { ok: false, error: [`${path}: ${message}`] });
    });
  }
});

describe("buildRedirectTable", () => {
  it("retains a disabled target without resolving it or reading provider config", () => {
    const config = parsedConfig(load({ [source]: { target: "retired:old-model", enabled: false } }));
    let providerReads = 0;
    const result = buildRedirectTable(config, id => {
      providerReads++;
      return providerConfigFor(config, id);
    });
    assert.ok(result.ok);
    assert.deepEqual(result.value.rules, [{ kind: "off", source, target: "retired:old-model" }]);
    assert.equal(result.value.match(source), undefined);
    assert.equal(providerReads, 0);
  });

  it("matches only exact sources and reports uncatalogued sources", () => {
    const variant = `${source}[1m]`;
    const table = tableFor({ [source]: { target: "codex:sol" } });
    assert.equal(table.match(source)?.source, source);
    assert.equal(table.match(`${source}-20261129`), undefined);
    assert.equal(table.match(variant), undefined);
    assert.deepEqual(table.uncatalogued, []);

    const withVariant = tableFor({ [source]: { target: "codex:sol" }, [variant]: { target: "codex:astra" } });
    assert.equal(targetFor(withVariant, variant).id, "gpt-6.3-astra");
    assert.deepEqual(withVariant.uncatalogued, [variant]);
  });

  it("ignores inherited rules", () => {
    const config = parsedConfig(load({ [source]: { target: "codex:sol" } }));
    const modelRedirects = Object.assign(
      Object.create({ "claude-inherited": { target: "codex:astra", enabled: true } }) as Config["modelRedirects"],
      config.modelRedirects,
    );
    const result = build({ ...config, modelRedirects });
    assert.ok(result.ok);
    assert.deepEqual(result.value.rules.map(rule => rule.source), [source]);
    assert.equal(result.value.match("claude-inherited"), undefined);
  });

  for (const target of ["codex:gpt-6.2-sol", "codex:sol"]) {
    it(`resolves ${target} to a canonical id and marker`, () => {
      const table = tableFor({ [source]: { target } });
      assert.deepEqual(table.match(source), {
        kind: "on", source, provider: "codex", id: "gpt-6.2-sol", metered: false,
        marker: "claude-opus-5-5->codex:gpt-6.2-sol",
      });
    });
  }

  for (const target of ["gpt-6.2-sol", source, "anthropic:claude-other", "cursor:model", "grok-build:model", "codex:no-such-model", "codex:", "together:/model"]) {
    it(`refuses ${target} and names the rule without the target`, () => {
      const name = "claude-test-redirect";
      const result = build(parsedConfig(load({ [name]: { target } }, explicitRoute)));
      assert.ok(!result.ok);
      assert.equal(result.error.length, 1);
      assert.ok(result.error[0]?.includes(name));
      assert.ok(!result.error[0]?.includes(target));
    });
  }

  for (const target of ["cursor:composer-2.5", "grok-build:composer-2.5"]) {
    it(`refuses ${target} even when the Cursor provider is active`, () => {
      const config = parsedConfig(load({ [source]: { target } }));
      const inactive = build(config);
      assert.deepEqual(inactive, { ok: false, error: ["modelRedirects.claude-opus-5-5: target provider is inactive"] });
      const result = buildRedirectTable(config, id => ({ ...providerConfigFor(config, id), active: true }));
      assert.ok(!result.ok);
      assert.match(result.error.join("\n"), /^modelRedirects\.claude-opus-5-5: target provider does not accept redirects$/);
    });
  }

  it("classifies an ACP CLI credential as unmetered", () => {
    assert.equal(isMeteredCredential({ kind: "acp-cli", active: true, displayName: "Fixture CLI" }), false);
  });

  it("refuses a redirect to an active ACP CLI credential with or without metered opt-in", () => {
    for (const optIn of [{}, { metered: true }]) {
      const config = parsedConfig(load({ [source]: { target: "codex:sol", ...optIn } }));
      const result = buildRedirectTable(config, () => ({ kind: "acp-cli", active: true, displayName: "Fixture CLI" }));
      assert.deepEqual(result, { ok: false, error: [`modelRedirects.${source}: target provider does not accept redirects`] });
    }
  });

  it("lists a redirect to a removed route without a match even if its provider is active", () => {
    const target = "gemini:neon";
    const config = parsedConfig(load({ [source]: { target } }));
    const result = buildRedirectTable(config, id => ({ ...providerConfigFor(config, id), active: true }));
    assert.equal(result.ok, true);
    assert.deepEqual(result.value.rules, [{ kind: "dead", source, target }]);
    assert.equal(result.value.match(source), undefined);
  });

  it("keeps a disabled redirect to a removed route off", () => {
    const target = "gemini:neon";
    const table = tableFor({ [source]: { target, enabled: false } });
    assert.deepEqual(table.rules, [{ kind: "off", source, target }]);
    assert.equal(table.match(source), undefined);
  });

  it("refuses an inactive provider from the injected accessor", () => {
    const config = parsedConfig(load({ [source]: { target: "codex:sol" } }));
    const result = buildRedirectTable(config, id => ({ ...providerConfigFor(config, id), active: false }));
    assert.ok(!result.ok);
    assert.match(result.error.join("\n"), /^modelRedirects\.claude-opus-5-5:.*inactive/);
  });

  it("does not use project aliases to resolve redirect targets", () => {
    const projectPath = "/fixture/project/subswitch.config.json";
    const userPath = "/fixture/home/.config/subswitch/config.json";
    const config = parsedConfig(loadConfig({
      env: {}, cwd: "/fixture/project", globalConfigPath: userPath,
      readFile: path => JSON.stringify(path === projectPath
        ? { providers: { codex: { aliases: { sol: "gpt-6.1-sol" } } } }
        : { modelRedirects: { [source]: { target: "codex:sol" } } }),
    }));
    const normal = buildRoutingTable(MODEL_REGISTRY, aliasesByProvider(config)).table;
    assert.deepEqual(resolveModel(normal, "codex:sol"), {
      kind: "resolved", target: { provider: "codex", id: "gpt-6.1-sol", family: "sol" },
    });
    const result = build(config);
    assert.ok(result.ok);
    assert.equal(targetFor(result.value).id, "gpt-6.2-sol");
  });

  it("requires opt-in for a metered target and accepts an unlisted Together model id", () => {
    const target = "together:org/model:tag";
    const result = build(parsedConfig(load({ [source]: { target } })));
    assert.ok(!result.ok);
    assert.deepEqual(result.error, ["modelRedirects.claude-opus-5-5: target requires metered:true"]);
    const table = tableFor({ [source]: { target, metered: true } });
    assert.deepEqual(table.match(source), {
      kind: "on", source, provider: "together", id: "org/model:tag", metered: true,
      marker: "claude-opus-5-5->together:org/model:tag",
    });
  });

  it("requires metered opt-in for a Codex profile with an API key", () => {
    const profile: ProviderRuntimeConfig = {
      displayName: "Codex", active: true, kind: "api-key", baseUrl: "https://codex.invalid",
      defaultHost: "codex.invalid", allowInsecureBaseUrl: false,
      keySpec: TOGETHER_KEY_SPEC,
    };
    const buildFor = (metered?: true) => buildRedirectTable(
      parsedConfig(load({ [source]: { target: "codex:sol", metered } })),
      id => { assert.equal(id, "codex"); return profile; },
    );
    assert.deepEqual(buildFor(), { ok: false, error: [`modelRedirects.${source}: target requires metered:true`] });
    const allowed = buildFor(true);
    assert.ok(allowed.ok);
    assert.equal(targetFor(allowed.value).metered, true);
  });

  it("accepts metered:true for an unmetered target without marking it as metered", () => {
    const table = tableFor({ [source]: { target: "codex:sol", metered: true } });
    assert.equal(targetFor(table).metered, false);
  });

  for (const target of ["codex:claude-external", "codex:sonnet"]) {
    it(`resolves the reserved registry name in ${target}`, () => {
      const registry = [{ id: "claude-external", provider: "codex", family: "sonnet", gen: [1] }] as const;
      const result = build(parsedConfig(load({ [source]: { target } })), registry);
      assert.ok(result.ok);
      const rule = targetFor(result.value);
      assert.equal(rule.provider, "codex");
      assert.equal(rule.id, "claude-external");
    });
  }

  it("refuses a qualified name that resolves to a different provider", () => {
    const registry = [{ id: "codex:shadow", provider: "together", gen: [] }] as const;
    const result = build(parsedConfig(load({ [source]: { target: "codex:shadow", metered: true } })), registry);
    assert.ok(!result.ok);
    assert.match(result.error.join("\n"), /^modelRedirects\.claude-opus-5-5:.*different provider/);
  });
});

const localTarget = "ollama:gemma4";

it("TP-62: accepts a local redirect target without metered opt-in", () => {
  const config = parsedConfig(load({ [source]: { target: localTarget } }));
  const result = build(config);
  assert.ok(result.ok);
  assert.partialDeepStrictEqual(targetFor(result.value), { id: "gemma4:latest", metered: false });
});

describe("primary redirect rules", () => {
  const ruleFor = (...fallbacks: { target: string; metered?: true }[]) => ({
    [source]: { primary: "anthropic", fallbacks },
  });
  const buildFor = (...fallbacks: Parameters<typeof ruleFor>) =>
    build(parsedConfig(load(ruleFor(...fallbacks))));

  for (const [name, triggers] of [
    ["an empty list", []],
    ["an unknown value", ["limit", "other"]],
    ["a duplicate", ["limit", "overload", "overload"]],
    ["transport", ["limit", "transport"]],
    ["a list without limit", ["overload", "server_error"]],
  ] as const) {
    it(`refuses fallback triggers with ${name}`, () => {
      const rules = ruleFor({ target: "codex:sol" });
      assertInvalid({ [source]: { ...rules[source], triggers } }, /modelRedirects\.claude-opus-5-5[:.]/);
    });
  }

  it("refuses fallback triggers on a target rule", () => {
    assertInvalid({ [source]: { target: "codex:sol", triggers: ["limit"] } }, /modelRedirects\.claude-opus-5-5[:.]/);
  });

  it("builds ordered canonical fallbacks without configured aliases", () => {
    const config = parsedConfig(load(ruleFor({ target: "codex:sol" }, { target: "together:org/model", metered: true }), {
      providers: { codex: { aliases: { sol: "gpt-6.1-sol" } } },
    }));
    const built = build(config);
    assert.ok(built.ok);
    assert.deepEqual(built.value.match(source), {
      kind: "primary", source, marker: `${source}->anthropic`, triggers: ["limit"], fallbacks: [
        { provider: "codex", id: "gpt-6.2-sol", metered: false, marker: `${source}->codex:gpt-6.2-sol` },
        { provider: "together", id: "org/model", metered: true, marker: `${source}->together:org/model` },
      ],
    });
  });

  for (const [label, gemini] of Object.entries({ absent: undefined, empty: {}, on: { enabled: true }, off: { enabled: false } })) {
    it(`reports the fixed fallback error with the ${label} Gemini block`, () => {
      const config = parsedConfig(load(ruleFor({ target: "gemini:carbon" }), { providers: { gemini } }));
      assert.deepEqual(build(config), { ok: false, error: [`modelRedirects.${source}.fallbacks.0: target route was removed`] });
    });
  }

  it("keeps a disabled rule off without provider access", () => {
    const config = parsedConfig(load({ [source]: { primary: "anthropic", enabled: false, fallbacks: [{ target: "gemini:carbon" }] } }));
    const built = buildRedirectTable(config, () => assert.fail("disabled rule read provider config"));
    assert.ok(built.ok);
    assert.deepEqual(built.value.rules, [{ kind: "off", source, primary: "anthropic", fallbackCount: 1, triggers: ["limit"] }]);
    assert.equal(built.value.match(source), undefined);
    assert.deepEqual(redirectSummary(built.value), [{ kind: "primary", source, enabled: false, fallbacks: 1 }]);
  });

  for (const [target, reason] of [
    ["anthropic:claude-other", "target must be qualified as provider:model"],
    ["gpt-6.2-sol", "target must be qualified as provider:model"],
    ["unknown:fixture", "target must be qualified as provider:model"],
    ["codex:absent", "target does not resolve to a model"],
  ] as const) {
    it(`refuses ${target} without including its value in the error`, () => {
      assert.deepEqual(buildFor({ target }), { ok: false, error: [`modelRedirects.${source}.fallbacks.0: ${reason}`] });
    });
  }

  it("covers every kind in the fallback-capable credential-kind table and names each refusal", () => {
    const cases: Record<keyof CredentialKindTable<boolean>, {
      readonly target: string;
      readonly refusal?: string;
      readonly credential?: ProviderRuntimeConfig;
    }> = {
      "oauth-file": { target: "codex:sol" },
      "api-key": { target: "together:org/model" },
      "plan-key": { target: "zai:glm", refusal: "target does not support fallback" },
      "cli-signin": { target: "cursor:composer-2.5", refusal: "target does not support fallback" },
      "acp-cli": { target: "codex:sol", refusal: "target does not support fallback",
        credential: { kind: "acp-cli", displayName: "Fixture CLI", active: true } },
      removed: { target: "gemini:gemini-4-hydrogen-low", refusal: "target route was removed" },
      local: { target: localTarget },
    };
    for (const [kind, { refusal, target, credential }] of Object.entries(cases)) {
      if (kind === "plan-key") continue;
      const config = parsedConfig(load(ruleFor({ target, metered: true })));
      const result = buildRedirectTable(config, id => {
        const profile = credential ?? providerConfigFor(config, id);
        assert.equal(profile.kind, kind, target);
        return { ...profile, active: true };
      });
      if (refusal === undefined) assert.ok(result.ok, target);
      else assert.deepEqual(result, { ok: false, error: [`modelRedirects.${source}.fallbacks.0: ${refusal}`] }, target);
    }

    const { target, refusal } = cases["plan-key"];
    for (const metered of [undefined, true] as const) {
      const entry = metered === undefined ? { target } : { target, metered };
      for (const [rules, code, path, text, index] of [
        [{ [source]: entry }, "redirect_unsupported", `modelRedirects.${source}`, "target provider does not accept redirects", {}],
        [ruleFor(entry), "fallback_unsupported", `modelRedirects.${source}.fallbacks.0`, refusal, { fallbackIndex: 0 }],
      ] as const) {
        const config = parsedConfig(load(rules, { providers: { zai: {} } }));
        assert.partialDeepStrictEqual(providerConfigFor(config, "zai"), { active: true, kind: "plan-key" });
        const rule = config.modelRedirects[source];
        assert.ok(rule);
        assert.deepEqual(createRedirectRuleResolver(id => providerConfigFor(config, id))(source, rule),
          { ok: false, error: { code, ...index } }, target);
        assert.deepEqual(build(config), { ok: false, error: [`${path}: ${text}`] }, target);
      }
    }
  });

  it("refuses an inactive fallback provider", () => {
    const config = parsedConfig(load(ruleFor({ target: "codex:sol" })));
    const result = buildRedirectTable(config, id => ({ ...providerConfigFor(config, id), active: false }));
    assert.deepEqual(result, { ok: false, error: [`modelRedirects.${source}.fallbacks.0: target provider is inactive`] });
  });

  it("refuses a target resolved under another provider", () => {
    const registry = [{ id: "codex:shadow", provider: "together", gen: [] }] as const;
    const result = build(parsedConfig(load(ruleFor({ target: "codex:shadow", metered: true }))), registry);
    assert.deepEqual(result, { ok: false, error: [`modelRedirects.${source}.fallbacks.0: target resolves to a different provider`] });
  });

  it("refuses duplicates after canonical resolution", () => {
    assert.deepEqual(buildFor({ target: "codex:sol" }, { target: "codex:gpt-6.2-sol" }), {
      ok: false, error: [`modelRedirects.${source}.fallbacks.1: duplicate fallback target`],
    });
  });

  it("refuses Terra fallbacks that resolve to the same Codex model", () => {
    assert.deepEqual(buildFor({ target: "codex:terra" }, { target: "codex:gpt-6.1-terra" }), {
      ok: false, error: [`modelRedirects.${source}.fallbacks.1: duplicate fallback target`],
    });
  });

  it("requires separate opt-in for each metered fallback", () => {
    assert.deepEqual(buildFor({ target: "codex:sol", metered: true }, { target: "together:org/model" }), {
      ok: false, error: [`modelRedirects.${source}.fallbacks.1: target requires metered:true`],
    });
  });

  it("dispatches only Anthropic for a primary rule and only the stored provider for a fallback", () => {
    const rule = tableFor(ruleFor({ target: "codex:sol" })).match(source);
    assert.ok(rule?.kind === "primary");
    const target = rule.fallbacks[0];
    assert.ok(target);
    const matching = decideRoute("POST", "/v1/messages", { kind: "resolved", target });
    const other = decideRoute("POST", "/v1/messages", { kind: "resolved", target: { ...target, provider: "together" } });
    const anthropic = { kind: "anthropic" } as const;
    assert.equal(redirectVerdict(rule, anthropic), "dispatch");
    assert.equal(redirectVerdict(rule, matching), "refuse");
    assert.equal(fallbackVerdict(target, anthropic), "refuse");
    assert.equal(fallbackVerdict(target, other), "refuse");
    assert.equal(fallbackVerdict(target, matching), "dispatch");
  });

  it("reports a primary rule without exposing its fallbacks", () => {
    const summary = redirectSummary(tableFor(ruleFor({ target: "codex:sol" })));
    assert.deepEqual(summary, [{ kind: "primary", source, enabled: true, fallbacks: 1 }]);
    assert.deepEqual(RedirectSummarySchema.safeParse(summary), { success: true, data: summary });
    assert.ok(!RedirectSummarySchema.safeParse([{ ...summary[0], id: "not-public" }]).success);
    assert.ok(!RedirectSummarySchema.safeParse([{ ...summary[0], fallbacks: 4 }]).success);
  });
});

describe("named redirect table", () => {
  const disabled = { ...namedPrimary, enabled: false };
  const rewrite = { kind: "rewrite", source: "constructor", claudeModel: source, marker: "constructor->anthropic" } as const;

  it("keeps distinct fallback plans for two names on one Claude model", () => {
    const table = tableFor({
      review: namedPrimary,
      research: { ...namedPrimary, fallbacks: [{ target: "codex:astra" }] },
    });
    assert.deepEqual(["review", "research"].map(name => table.match(name)), [
      { kind: "primary", source: "review", marker: "review->anthropic", claudeModel: source, triggers: ["limit"],
        fallbacks: [{ provider: "codex", id: "gpt-6.2-sol", metered: false, marker: "review->codex:gpt-6.2-sol" }] },
      { kind: "primary", source: "research", marker: "research->anthropic", claudeModel: source, triggers: ["limit"],
        fallbacks: [{ provider: "codex", id: "gpt-6.3-astra", metered: false, marker: "research->codex:gpt-6.3-astra" }] },
    ]);
  });

  it("matches a disabled name exactly without provider access", () => {
    const config = parsedConfig(load({ constructor: disabled }));
    const built = buildRedirectTable(config, () => assert.fail("disabled rule read provider config"));
    assert.ok(built.ok);
    assert.deepEqual(["constructor", "constructor-more", "toString", source].map(built.value.match), [
      rewrite, undefined, undefined, undefined,
    ]);
  });

  it("dispatches a rewrite only on an Anthropic decision", () => {
    const provider = decideRoute("POST", "/v1/messages", {
      kind: "resolved", target: { provider: "codex", id: "gpt-6.2-sol" },
    });
    assert.deepEqual([redirectVerdict(rewrite, { kind: "anthropic" }), redirectVerdict(rewrite, provider)], ["dispatch", "refuse"]);
  });

  it("warns only about uncatalogued reserved sources", () => {
    const table = tableFor({ review: namedPrimary, research: disabled, "claude-unknown": { target: "codex:sol" } });
    assert.deepEqual(table.uncatalogued, ["claude-unknown"]);
  });

  it("summarizes enabled and disabled names without fallback ids or default triggers", () => {
    const table = tableFor({ review: namedPrimary, research: { ...disabled, triggers: ["limit", "overload"] } });
    assert.deepEqual(redirectSummary(table, () => "ready"), [
      { kind: "primary", source: "review", claudeModel: source, enabled: true, fallbacks: 1, state: "ready" },
      { kind: "primary", source: "research", claudeModel: source, enabled: false, fallbacks: 1, triggers: ["limit", "overload"] },
    ]);
  });
});

describe("named redirect summary schema", () => {
  const row = { kind: "primary", source: "0review_agent.[1m]", claudeModel: source, enabled: true, fallbacks: 1 };

  it("accepts a named primary row", () => {
    assert.deepEqual(RedirectSummarySchema.safeParse([row]), { success: true, data: [row] });
  });

  for (const [label, entry] of [
    ["an invalid source", { ...row, source: "review:agent" }],
    ["a non-catalog Claude model", { ...row, claudeModel: "claude-unknown" }],
    ["an active named target", { kind: "on", source: row.source, provider: "codex", id: "gpt-6.2-sol", metered: false }],
    ["a disabled named target", { kind: "off", source: row.source, target: "codex:sol" }],
  ] as const) {
    it(`refuses ${label}`, () => {
      assert.equal(RedirectSummarySchema.safeParse([entry]).success, false);
    });
  }
});

describe("redirectVerdict", () => {
  it("refuses a matched rule on a non-provider decision or a different provider", () => {
    const match = targetFor(tableFor({ [source]: { target: "codex:sol" } }));
    assert.equal(redirectVerdict(match, { kind: "anthropic" }), "refuse");
    const wrongProvider = decideRoute("POST", "/v1/messages", {
      kind: "resolved", target: { provider: "together", id: match.id },
    });
    assert.equal(redirectVerdict(match, wrongProvider), "refuse");
  });

  it("dispatches a same-provider decision and leaves an unmatched request alone", () => {
    const match = targetFor(tableFor({ [source]: { target: "codex:sol" } }));
    const decision = decideRoute("POST", "/v1/messages", { kind: "resolved", target: match });
    assert.equal(redirectVerdict(match, decision), "dispatch");
    assert.equal(redirectVerdict(undefined, { kind: "anthropic" }), "dispatch");
  });
});

describe("redirectSummary", () => {
  it("reports the canonical destination and metered status, or the saved off target", () => {
    const table = tableFor({
      [source]: { target: "together:org/model", metered: true },
      "claude-other": { target: "retired:old-model", enabled: false },
    });
    const summary = redirectSummary(table);
    assert.deepEqual(summary, [
      { kind: "on", source, provider: "together", id: "org/model", metered: true },
      { kind: "off", source: "claude-other", target: "retired:old-model" },
    ]);
    assert.deepEqual(RedirectSummarySchema.safeParse(summary), { success: true, data: summary });
    assert.deepEqual(redirectSummary(tableFor(undefined)), []);
  });

  it("accepts a dead rule summary without active target fields", () => {
    const entry = { kind: "dead", source, target: "gemini:carbon" };
    assert.equal(RedirectSummarySchema.safeParse([entry]).success, true);
    assert.equal(RedirectSummarySchema.safeParse([{ ...entry, metered: true }]).success, false);
  });

  it("accepts the limit and rejects an overlong list or fields", () => {
    const entry = { kind: "off", source: `claude-${"x".repeat(121)}`, target: `codex:${"x".repeat(194)}` };
    assert.ok(RedirectSummarySchema.safeParse(Array(16).fill(entry)).success);
    assert.ok(!RedirectSummarySchema.safeParse(Array(17).fill(entry)).success);
    assert.ok(!RedirectSummarySchema.safeParse([{ ...entry, source: `${entry.source}x` }]).success);
    assert.ok(!RedirectSummarySchema.safeParse([{ ...entry, target: `${entry.target}x` }]).success);
  });
});
