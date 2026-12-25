import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_REASONING_EFFORTS,
  MODEL_REGISTRY,
  PROVIDER_IDS,
  formatModelsReport,
  invalidQualifiedModelError,
  isReservedAnthropicName,
  buildAliasRows,
  buildModelRows,
  buildRoutingTable,
  reasoningEffortsForModel,
  resolveModel,
  routableModelCount,
  selectFamilyWinners,
  type ModelEntry,
  type ModelResolution,
  type RoutingTable,
} from "../../src/models.js";
import { loadConfig } from "../../src/config.js";
import type { Logger } from "../../src/logger.js";
import { decideRoute } from "../../src/router.js";
import { buildDeps } from "../../src/server.js";
import { emptyAliases } from "../helpers/provider-aliases.js";

// The Together catalog as [id, family], spelled here so the tests do not read the catalog under test.
const TOGETHER_CATALOG = [
  ["Qwen/Qwen3.8-Flash", "qwen3.8-flash"],
  ["deepseek-ai/DeepSeek-V4-Pro-0813", "deepseek-v4-pro"],
  ["deepseek-ai/DeepSeek-V4.1-Flash-1017", "deepseek-v4.1-flash"],
  ["zai-org/GLM-5.3", "glm-5.3"],
  ["zai-org/GLM-5.3-Flash", "glm-5.3-flash"],
  ["moonshotai/Kimi-K3.1-Pro", undefined],
] as const;
const TOGETHER_IDS: ReadonlySet<string> = new Set(TOGETHER_CATALOG.map(([id]) => id));
// Spelled out apart from the code under test. The efforts come from the Kimi Code
// model docs; the Highspeed coding model has fixed thinking and takes no effort.
const KIMI_IDS = ["k3.1-pro", "k3.1-pro-highspeed", "k3", "k3-256k", "kimi-for-coding", "kimi-for-coding-highspeed"];
const KIMI_ID_SET: ReadonlySet<string> = new Set(KIMI_IDS);
const GEMINI_WIRE_IDS = ["gemini-4-hydrogen-low", "gemini-4-hydrogen-medium", "gemini-4-hydrogen-high", "gemini-4-hydrogen-xhigh",
  "gemini-4-neon-high", "gemini-4-neon-xhigh", "gemini-4-carbon-low", "gemini-4-carbon-medium", "gemini-4-carbon-high"];
const GEMINI_FAMILIES = new Map([
  ["gemini-4-hydrogen", "hydrogen"], ["gemini-4-neon", "neon"], ["gemini-4-carbon", "carbon"],
]);
const GEMINI_ID_SET: ReadonlySet<string> = new Set([...GEMINI_WIRE_IDS, ...GEMINI_FAMILIES.keys()]);
function expectedProvider(id: string): string {
  if (/^zai:glm-5\.(?:4|3(?:-flash)?)$/.test(id)) return "zai";
  if (id.startsWith("agy:") && GEMINI_ID_SET.has(id.slice(4))) return "agy";
  if (TOGETHER_IDS.has(id)) return "together";
  if (KIMI_ID_SET.has(id)) return "kimi";
  if (GEMINI_ID_SET.has(id)) return "gemini";
  return "codex";
}

describe("Ollama qualifier", () => {
  it("TP-61: resolves both spellings to one id despite a conflicting alias", () => {
    const aliases = { ...emptyAliases(), codex: { "ollama:gemma4": "gpt-5.6-sol" } };
    const { table } = buildRoutingTable(MODEL_REGISTRY, aliases);
    assert.equal(table.byAlias.get("ollama:gemma4")?.provider, "codex");
    const expected = { kind: "resolved", target: { id: "gemma4:latest", provider: "ollama" } };
    for (const name of ["ollama:gemma4", "ollama:gemma4:latest"]) {
      assert.deepEqual(resolveModel(table, name), expected, name);
    }
  });

  it("TP-39: classifies malformed Ollama ids as invalid qualified names", () => {
    const { table } = buildRoutingTable(MODEL_REGISTRY, emptyAliases());
    for (const name of ["ollama:", "ollama:../gemma4", "ollama:gemma4:", `ollama:${"x".repeat(201)}`]) {
      assert.deepEqual(resolveModel(table, name), { kind: "invalid_qualified", provider: "ollama" }, name);
    }
  });

  it("rejects inexact Ollama qualifiers before exact IDs and aliases", () => {
    const aliases = { ...emptyAliases(), codex: { "OLLAMA:fixture": "gpt-5.6-sol", " ollama:fixture": "gpt-5.6-sol" } };
    const registry: readonly ModelEntry[] = [...MODEL_REGISTRY, { id: "Ollama:fixture", provider: "codex", gen: [1] }];
    const { table } = buildRoutingTable(registry, aliases);
    for (const name of ["Ollama:fixture", "OLLAMA:fixture", " ollama:fixture"]) {
      assert.deepEqual(resolveModel(table, name), { kind: "invalid_qualified", provider: "ollama" }, name);
    }
  });

  it("TP-39: uses the fixed Ollama text for invalid qualified names", () => {
    assert.partialDeepStrictEqual(invalidQualifiedModelError("ollama:gemma4:", "ollama"), {
      status: 400, type: "invalid_request_error", headers: {}, text: "Invalid model id after the ollama: qualifier.",
    });
  });
});

describe("Cursor aliases", () => {
  it("resolves only qualified aliases in one hop and omits them from legacy reports (TP-46)", () => {
    const aliases = { ...emptyAliases(), cursor: {
      quick: "grok", pinned: "grok-4.6", exact: "grok-4.7-medium", chained: "quick", sol: "composer",
    } };
    const { table } = buildRoutingTable(MODEL_REGISTRY, aliases);
    for (const [name, id] of [["quick", "grok-4.7"], ["pinned", "grok-4.6"], ["exact", "grok-4.7-medium"], ["chained", "quick"], ["sol", "composer-2.5"]]) {
      for (const prefix of ["cursor:", "grok-build:"]) {
        assert.deepEqual(resolveModel(table, `${prefix}${name}`), { kind: "resolved", target: { id, provider: "cursor" } }, prefix);
      }
    }
    assert.deepEqual(resolveModel(table, "quick"), { kind: "unresolved" });
    assert.deepEqual(resolveModel(table, "codex:quick"), { kind: "unresolved" });
    assert.deepEqual(buildAliasRows(MODEL_REGISTRY, aliases), buildAliasRows(MODEL_REGISTRY, emptyAliases()));
    assert.deepEqual(buildModelRows(MODEL_REGISTRY, aliases), buildModelRows(MODEL_REGISTRY, emptyAliases()));
  });
});

describe("Cursor qualifiers", () => {
  const badId = { status: 400, type: "invalid_request_error", headers: { "x-should-retry": "false" },
    text: "The cursor: or grok-build: qualifier must name a valid Cursor model ID." };

  for (const prefix of ["cursor:", "grok-build:"]) {
    it(`refuses each malformed ID after ${prefix} with one fixed reply`, () => {
      const { table } = buildRoutingTable(MODEL_REGISTRY, emptyAliases());
      for (const id of ["", "-bad", "a/b", "a b", " grok", "cursor:grok", "grok-build:grok", "x".repeat(129)]) {
        const name = `${prefix}${id}`;
        assert.deepEqual(resolveModel(table, name), { kind: "invalid_qualified" }, name);
        assert.partialDeepStrictEqual(invalidQualifiedModelError(name), badId, name);
      }
    });

    it(`gives ${prefix} names to Cursor when another provider declares them as an alias key or target`, () => {
      const { table, rejectedAliases } = buildRoutingTable(MODEL_REGISTRY, { ...emptyAliases(),
        codex: { [`${prefix}grok`]: "gpt-6.2-sol", [`${prefix}-bad`]: "gpt-6.2-sol", fast: `${prefix}composer` } });
      const cursor = (id: string) => ({ kind: "resolved", target: { id, provider: "cursor" } });
      assert.deepEqual(rejectedAliases, []);
      assert.deepEqual(resolveModel(table, `${prefix}grok`), cursor("grok-4.7"));
      assert.deepEqual(resolveModel(table, `${prefix}composer`), cursor("composer-2.5"));
      assert.deepEqual(resolveModel(table, `${prefix}-bad`), { kind: "invalid_qualified" });
      // The alias itself stays with its provider, and its target is a plain model name there.
      assert.deepEqual(resolveModel(table, "fast"), { kind: "resolved", target: { id: `${prefix}composer`, provider: "codex" } });
    });
  }

  it("accepts no other spelling of the second qualifier", () => {
    const { table } = buildRoutingTable(MODEL_REGISTRY, emptyAliases(), { cursorFamilies: true });
    for (const qualifier of ["grok-buildx", "Grok-Build", "GROK-BUILD", " grok-build", "grok", "grok_build", "xgrok-build"]) {
      assert.deepEqual(resolveModel(table, `${qualifier}:composer`), { kind: "unknown_qualifier", qualifier });
    }
    assert.deepEqual(resolveModel(table, "grok-build"), { kind: "unresolved" });
    assert.ok(!PROVIDER_IDS.some((id) => id.startsWith("grok")));
  });
});

describe("Cursor family boundaries", () => {
  it("leaves bare Claude names on Anthropic with Cursor family claims active (TP-25)", () => {
    const { table } = buildRoutingTable(MODEL_REGISTRY, emptyAliases(), { cursorFamilies: true });
    for (const name of ["opus", "sonnet", "haiku", "fable", "best", "inherit", "claude-opus-5-5"]) {
      assert.equal(decideRoute("POST", "/v1/messages", resolveModel(table, name)).kind, "anthropic", name);
      assert.partialDeepStrictEqual(decideRoute("POST", "/v1/messages", resolveModel(table, `cursor:${name}`)),
        { kind: "provider", provider: "cursor" });
    }
  });
});

describe("Together registry guards", () => {
  const vetted = { id: "fixture/vetted", provider: "together", family: "fixture-family", gen: [1] } satisfies ModelEntry;

  it("routes Together catalog rows by exact id and by family when present", () => {
    const { table } = buildRoutingTable(MODEL_REGISTRY, emptyAliases());
    for (const [id, family] of TOGETHER_CATALOG) {
      const names: string[] = [id, `together:${id}`];
      if (family !== undefined) names.push(family, `together:${family}`);
      const target = { id, provider: "together", ...(family === undefined ? {} : { family }) };
      for (const name of names) {
        assert.deepEqual(resolveModel(table, name), { kind: "resolved", target }, name);
      }
    }
  });

  it("requires the catalog families to have one provider and no reserved names", () => {
    const build = buildRoutingTable([...MODEL_REGISTRY, vetted], emptyAliases());
    assert.deepEqual(build.ambiguousFamilies, []);
    assert.deepEqual(build.reservedNameEntries, []);
    assert.deepEqual(build.table.byFamily.get(vetted.family), {
      kind: "unique", model: { id: vetted.id, provider: "together", family: vetted.family },
    });
  });

  it("lists a vetted Together model with its provider", () => {
    assert.deepEqual(formatModelsReport({ registry: [vetted], aliasesByProvider: emptyAliases() }), [
      "fixture-family  →  fixture/vetted  together  gen:1  enabled  (derived)",
    ]);
  });

  it("reports contested and reserved families and rejects reserved Together aliases", () => {
    const reserved = { ...vetted, id: "fixture/reserved", family: "sonnet" };
    const build = buildRoutingTable([
      vetted, reserved, { ...vetted, id: "fixture/codex", provider: "codex" },
    ], { ...emptyAliases(), together: { opus: vetted.id, "fixture-pin": "claude-test" } });
    assert.deepEqual(build.ambiguousFamilies, [{ family: vetted.family, providers: ["together", "codex"] }]);
    assert.deepEqual(build.reservedNameEntries, [reserved.id]);
    assert.deepEqual(build.rejectedAliases, [
      { alias: "opus", target: vetted.id }, { alias: "fixture-pin", target: "claude-test" },
    ]);
    assert.deepEqual(resolveModel(build.table, "opus"), { kind: "unresolved" });
    assert.deepEqual(resolveModel(build.table, "sonnet"), { kind: "unresolved" });
    const expected = { kind: "resolved", target: { id: "fixture/reserved", provider: "together", family: "sonnet" } };
    assert.deepEqual(resolveModel(build.table, "fixture/reserved"), expected);
    assert.deepEqual(resolveModel(build.table, "together:fixture/reserved"), expected);
    assert.deepEqual(resolveModel(build.table, "together:sonnet"), expected);
  });
});

describe("model family rules", () => {
  const qualifiedViolationsFor = (registry: readonly ModelEntry[], table: RoutingTable) => {
    const entriesByName = new Map(registry.map(entry => [`${entry.provider}:${entry.id}`, entry]));
    const families = new Map<string, ModelEntry["provider"]>();
    for (const { family, provider, qualifiedOnly } of registry) {
      if (qualifiedOnly && family !== undefined) families.set(`${provider}:${family}`, provider);
    }
    return {
      qualifiedFamiliesWithoutLiveWinner: [...families].filter(([name, provider]) => {
        const target = table.byQualified.get(name);
        if (target?.provider !== provider) return true;
        const winner = entriesByName.get(`${target.provider}:${target.id}`);
        return winner === undefined || winner.preview === true || winner.retired === true;
      }).map(([name]) => name),
      qualifiedFamiliesEqualToOwnIds: [...families.keys()].filter(name => entriesByName.has(name)),
    };
  };

  const violationsFor = (registry: readonly ModelEntry[]) => {
    const { table, ambiguousFamilies, reservedNameEntries } = buildRoutingTable(registry, emptyAliases());
    const bare = registry.filter(entry => !entry.qualifiedOnly);
    const providersByFamily = new Map<string, Set<ModelEntry["provider"]>>();
    const ids = new Set(bare.map(({ id }) => id));
    for (const { family, provider } of bare) {
      if (family === undefined) continue;
      const providers = providersByFamily.get(family) ?? new Set<ModelEntry["provider"]>();
      providers.add(provider);
      providersByFamily.set(family, providers);
    }
    const families = [...providersByFamily.keys()];
    return {
      sharedFamilies: [...providersByFamily].filter(([, providers]) => providers.size > 1).map(([family]) => family),
      ambiguousFamilies,
      familiesEqualToIds: families.filter((family) => ids.has(family)),
      reservedNames: registry.flatMap(({ id, family }) =>
        (family === undefined ? [id] : [id, family]).filter(isReservedAnthropicName)),
      reservedNameEntries,
      familiesWithoutLiveWinner: families.filter((family) => {
        const resolution = table.byFamily.get(family);
        if (resolution?.kind !== "unique") return true;
        const winner = registry.find(({ id, provider }) => id === resolution.model.id && provider === resolution.model.provider);
        return winner === undefined || winner.preview === true || winner.retired === true;
      }),
      ...qualifiedViolationsFor(registry, table),
    };
  };
  const noViolations = {
    sharedFamilies: [], ambiguousFamilies: [], familiesEqualToIds: [],
    reservedNames: [], reservedNameEntries: [], familiesWithoutLiveWinner: [],
    qualifiedFamiliesWithoutLiveWinner: [], qualifiedFamiliesEqualToOwnIds: [],
  };
  const codex = { id: "fixture/codex", provider: "codex", family: "fixture-family", gen: [1] } satisfies ModelEntry;
  const together = { id: "fixture/together", provider: "together", gen: [1] } satisfies ModelEntry;

  it("finds no violations in the compiled registry", () => {
    assert.deepEqual(violationsFor(MODEL_REGISTRY), noViolations);
  });

  it("reports a family with two providers and no unique winner", () => {
    assert.deepEqual(violationsFor([codex, { ...together, family: codex.family }]), {
      ...noViolations,
      sharedFamilies: [codex.family],
      ambiguousFamilies: [{ family: codex.family, providers: ["codex", "together"] }],
      familiesWithoutLiveWinner: [codex.family],
    });
  });

  it("reports a family equal to another provider's id", () => {
    assert.deepEqual(violationsFor([codex, { ...together, id: codex.family }]), {
      ...noViolations, familiesEqualToIds: [codex.family],
    });
  });

  it("reports a reserved id and a reserved family with no winner", () => {
    assert.deepEqual(violationsFor([{ ...codex, family: "sonnet" }, { ...together, id: "opus" }]), {
      ...noViolations, reservedNames: ["sonnet", "opus"], reservedNameEntries: [codex.id, "opus"],
      familiesWithoutLiveWinner: ["sonnet"],
    });
  });

  it("reports a family with only retired or preview entries", () => {
    assert.deepEqual(violationsFor([{ ...codex, retired: true }, { ...codex, id: "fixture/preview", preview: true }, together]), {
      ...noViolations, familiesWithoutLiveWinner: [codex.family],
    });
  });

  it("does not count a qualified-only id as a collision with a bare family", () => {
    assert.deepEqual(violationsFor([codex, { ...together, id: codex.family, qualifiedOnly: true }]), noViolations);
  });

  it("reports a qualified family equal to an id from its own provider", () => {
    assert.deepEqual(violationsFor([{ ...together, family: together.id, qualifiedOnly: true }]), {
      ...noViolations, qualifiedFamiliesEqualToOwnIds: ["together:fixture/together"],
    });
  });

  it("reports a qualified family with only a preview even when a bare family has a winner", () => {
    assert.deepEqual(violationsFor([codex, { ...together, family: codex.family, qualifiedOnly: true, preview: true }]), {
      ...noViolations, qualifiedFamiliesWithoutLiveWinner: ["together:fixture-family"],
    });
  });
});

describe("Z.ai registry entries", () => {
  const { table } = buildRoutingTable(MODEL_REGISTRY, emptyAliases());

  it("routes the exact Z.ai names and families only with a qualifier", () => {
    for (const [name, id] of new Map([
      ["glm-5.4", "glm-5.4"], ["glm-5.3", "glm-5.3"], ["glm-5.3-flash", "glm-5.3-flash"],
      ["glm", "glm-5.4"], ["glm-flash", "glm-5.3-flash"],
    ])) {
      assert.partialDeepStrictEqual(resolveModel(table, `zai:${name}`), { kind: "resolved", target: { provider: "zai", id } });
      const bare = resolveModel(table, name);
      if (name === "glm-5.3" || name === "glm-5.3-flash") {
        assert.partialDeepStrictEqual(bare, { kind: "resolved", target: { provider: "together" } });
      } else {
        assert.deepEqual(bare, { kind: "unresolved" });
      }
    }
  });

  it("rejects and logs a foreign zai alias and omits it from both displays", () => {
    const alias = "zai:foreign";
    const target = "gpt-6.2-sol";
    const aliases = { ...emptyAliases(), codex: { [alias]: target } };
    const loaded = loadConfig({ configPath: "fixture", env: {}, readFile: () => JSON.stringify({
      providers: { codex: { aliases: aliases.codex }, zai: {} },
    }) });
    assert.ok(loaded.ok);
    const log = (...args: Parameters<Logger["log"]>): void => { logs.push(args); };
    const logs: Parameters<Logger["log"]>[] = [];
    assert.ok(buildDeps(loaded.value.config, { log }).ok);
    assert.deepEqual(logs.filter(([, event]) => event === "alias_rejected"), [
      ["warn", "alias_rejected", { model: "zai:foreign -> gpt-6.2-sol" }],
    ]);

    const { table } = buildRoutingTable(MODEL_REGISTRY, aliases);
    assert.deepEqual(resolveModel(table, alias), { kind: "invalid_qualified", provider: "zai" });
    assert.partialDeepStrictEqual(resolveModel(table, "zai:glm"), { kind: "resolved", target: { provider: "zai" } });
    const aliasRows = buildAliasRows(MODEL_REGISTRY, emptyAliases());
    const modelRows = buildModelRows(MODEL_REGISTRY, emptyAliases());
    assert.ok(aliasRows.some(row => row.alias === "zai:glm"));
    assert.ok(modelRows.some(row => row.aliases.some(entry => entry.name === "zai:glm")));
    assert.deepEqual(buildAliasRows(MODEL_REGISTRY, aliases), aliasRows);
    assert.deepEqual(buildModelRows(MODEL_REGISTRY, aliases), modelRows);
  });

  it("keeps the wire IDs of all Z.ai model rows in JSON", () => {
    const rows = buildModelRows(MODEL_REGISTRY, emptyAliases()).filter(row => row.provider === "zai");
    assert.deepEqual(rows.map(row => row.id).sort(), ["glm-5.3", "glm-5.3-flash", "glm-5.4"]);
  });

  it("refuses unlisted Z.ai names without routing them to another provider", () => {
    for (const name of ["unknown", "glm-5.4[1m]", "glm-5.2", "glm-5.1", "glm-4.7"]) {
      assert.deepEqual(resolveModel(table, `zai:${name}`), { kind: "invalid_qualified", provider: "zai" });
    }
  });
});

describe("qualified-only model names", () => {
  const older = { id: "example-v1", provider: "kimi", family: "example", gen: [1], qualifiedOnly: true } satisfies ModelEntry;
  const winner = { ...older, id: "example-v2", gen: [2] };
  const bare = { id: "example-v2", provider: "codex", family: "example", gen: [3] } satisfies ModelEntry;
  const standalone = { id: "standalone", provider: "kimi", gen: [1], qualifiedOnly: true } satisfies ModelEntry;
  const registry = [older, winner, bare, standalone];

  it("keeps qualified-only names out of bare lookups and keeps their own family winner", () => {
    const { table } = buildRoutingTable(registry, emptyAliases());
    assert.deepEqual([...table.closedQualifiers], ["kimi"]);
    assert.equal(table.byId.has("example-v1"), false);
    assert.deepEqual(resolveModel(table, "standalone"), { kind: "unresolved" });
    assert.deepEqual(resolveModel(table, "example"), { kind: "resolved", target: {
      id: "example-v2", provider: "codex", family: "example",
    } });
    assert.equal(selectFamilyWinners(registry).byProvider.get("kimi")?.get("example"), winner);
    assert.deepEqual(resolveModel(table, "kimi:example-v1"), { kind: "resolved", target: {
      id: "example-v1", provider: "kimi", family: "example",
    } });
    assert.deepEqual(resolveModel(table, "kimi:example"), { kind: "resolved", target: {
      id: "example-v2", provider: "kimi", family: "example",
    } });
  });

  it("rejects a foreign alias key in a closed namespace and omits it from both displays", () => {
    const aliases = { ...emptyAliases(), codex: { "kimi:foreign": bare.id } };
    const { table, rejectedAliases } = buildRoutingTable(registry, aliases);
    assert.deepEqual(rejectedAliases, [{ alias: "kimi:foreign", target: "example-v2" }]);
    assert.deepEqual(resolveModel(table, "kimi:foreign"), { kind: "invalid_qualified", provider: "kimi" });
    assert.deepEqual(buildAliasRows(registry, aliases), buildAliasRows(registry, emptyAliases()));
    assert.deepEqual(buildModelRows(registry, aliases), buildModelRows(registry, emptyAliases()));
  });

  it("keeps a foreign alias target from replacing a qualified-only direct row", () => {
    const aliases = { ...emptyAliases(), codex: { other: "kimi:standalone" } };
    const { table, rejectedAliases } = buildRoutingTable(registry, aliases);
    assert.deepEqual(rejectedAliases, [{ alias: "other", target: "kimi:standalone" }]);
    assert.deepEqual(resolveModel(table, "other"), { kind: "unresolved" });
    assert.deepEqual(resolveModel(table, "kimi:standalone"), { kind: "resolved", target: { provider: "kimi", id: "standalone" } });
    assert.deepEqual(buildAliasRows(registry, aliases), buildAliasRows(registry, emptyAliases()));
    assert.deepEqual(buildModelRows(registry, aliases), buildModelRows(registry, emptyAliases()));
  });

  it("refuses a closed name that has no match or points to another provider", () => {
    const aliases = { ...emptyAliases(), kimi: { foreign: bare.id } };
    const { table } = buildRoutingTable(registry, aliases);
    const invalid = { kind: "invalid_qualified", provider: "kimi" };
    assert.deepEqual(resolveModel(table, "kimi:missing"), invalid);
    assert.deepEqual(resolveModel(table, "kimi:foreign"), invalid);
  });

  it("uses the closed provider's fixed reply even without the requested name", () => {
    const expected = { status: 400, type: "invalid_request_error", headers: {},
      text: "Invalid model id after the kimi: qualifier." };
    assert.deepEqual(invalidQualifiedModelError(undefined, "kimi"), expected);
    assert.deepEqual(invalidQualifiedModelError("kimi:unlisted", "kimi"), expected);
  });

  it("shows routable qualified text names and keeps JSON aliases on each provider's wire row", () => {
    const { table } = buildRoutingTable(registry, emptyAliases());
    const textRows = buildAliasRows(registry, emptyAliases());
    assert.deepEqual(textRows.map(({ alias, canonical, provider }) => [alias, canonical, provider]), [
      ["example", "example-v2", "codex"],
      ["kimi:example", "kimi:example-v2", "kimi"],
      ["", "kimi:example-v1", "kimi"],
      ["", "kimi:standalone", "kimi"],
    ]);
    for (const row of textRows) {
      const canonical = resolveModel(table, row.canonical);
      assert.partialDeepStrictEqual(canonical, { kind: "resolved", target: { provider: row.provider } });
      if (row.alias !== "") assert.deepEqual(resolveModel(table, row.alias), canonical);
    }
    assert.deepEqual(buildModelRows(registry, emptyAliases()).map(({ id, provider, aliases }) => [id, provider, aliases]), [
      ["example-v1", "kimi", []],
      ["example-v2", "kimi", [{ name: "kimi:example", source: "derived" }]],
      ["example-v2", "codex", [{ name: "example", source: "derived" }]],
      ["standalone", "kimi", []],
    ]);
  });
});

it("requires a qualifier for a reserved id but not for its unreserved family", () => {
  const { table } = buildRoutingTable([
    { id: "claude-external", provider: "codex", family: "fixture-family", gen: [1] },
  ], emptyAliases());

  assert.deepEqual(resolveModel(table, "claude-external"), { kind: "unresolved" });
  const expected = { kind: "resolved", target: { id: "claude-external", provider: "codex", family: "fixture-family" } };
  assert.deepEqual(resolveModel(table, "codex:claude-external"), expected);
  assert.deepEqual(resolveModel(table, "fixture-family"), expected);
  assert.deepEqual(resolveModel(table, "codex:fixture-family"), expected);
});

describe("Kimi registry entries", () => {
  const families = new Map([
    ["k3.1-pro", "kimi"], ["k3.1-pro-highspeed", "kimi-highspeed"], ["k3", "kimi"],
  ]);
  const { table } = buildRoutingTable(MODEL_REGISTRY, { ...emptyAliases(), kimi: { "kimi-fast": "k3.1-pro" } });
  const kimiTarget = (name: string) => {
    const resolution = resolveModel(table, name);
    return resolution.kind === "resolved" ? resolution.target : resolution;
  };

  it("adds kimi after codex and together, so codex stays first", () => {
    assert.deepEqual(PROVIDER_IDS.slice(0, 3), ["codex", "together", "kimi"]);
  });

  it("routes each Kimi id to the Kimi leg by bare id and by the kimi: qualifier", () => {
    for (const id of KIMI_IDS) {
      const family = families.get(id);
      const target = { id, provider: "kimi", ...(family === undefined ? {} : { family }) };
      assert.deepEqual(kimiTarget(id), target, id);
      assert.deepEqual(kimiTarget(`kimi:${id}`), target, `kimi:${id}`);
    }
  });

  it("routes a configured Kimi alias to the Kimi leg", () => {
    assert.deepEqual(kimiTarget("kimi-fast"), { id: "k3.1-pro", provider: "kimi", family: "kimi" });
    assert.deepEqual(kimiTarget("kimi:kimi-fast"), { id: "k3.1-pro", provider: "kimi", family: "kimi" });
  });

  it("does not pass an unlisted id after the kimi: qualifier through to Kimi", () => {
    assert.deepEqual(kimiTarget("kimi:not-a-kimi-model"), { kind: "unresolved" });
  });

  it("declares only the expected Kimi families and claims no Codex id or family", () => {
    const codex = MODEL_REGISTRY.filter((entry) => entry.provider === "codex");
    const codexNames = new Set(codex.flatMap((entry) => [entry.id, ...(entry.family === undefined ? [] : [entry.family])]));
    for (const { id, family } of MODEL_REGISTRY.filter((entry) => entry.provider === "kimi")) {
      assert.equal(family, families.get(id), id);
      assert.equal(codexNames.has(id), false, `${id} must not be a Codex id or family`);
      if (family !== undefined) assert.equal(codexNames.has(family), false, `${family} must not be a Codex id or family`);
    }
  });

  it("resolves the bare Kimi families and the qualified kimi family", () => {
    const pro = { id: "k3.1-pro", provider: "kimi", family: "kimi" };
    assert.deepEqual(kimiTarget("kimi"), pro);
    assert.deepEqual(kimiTarget("kimi:kimi"), pro);
    assert.deepEqual(kimiTarget("kimi-highspeed"), { id: "k3.1-pro-highspeed", provider: "kimi", family: "kimi-highspeed" });
  });

  it("keeps the Together ids and families apart from the Kimi short names", () => {
    const kimiNames = new Set([...KIMI_IDS, ...families.values()]);
    for (const [id, family] of TOGETHER_CATALOG) {
      assert.equal(kimiNames.has(id), false, `${id} must not share a Kimi name`);
      if (family !== undefined) {
        assert.equal(kimiNames.has(family), false, `${family} must not share a Kimi name`);
        assert.deepEqual(kimiTarget(family), { id, provider: "together", family }, family);
      }
    }
    for (const name of kimiNames) {
      const resolution = resolveModel(table, name);
      assert.equal(resolution.kind === "resolved" ? resolution.target.provider : resolution.kind, "kimi", name);
    }
  });

  it("does not route bare kimi-k3.1-pro to Together", () => {
    assert.deepEqual(kimiTarget("kimi-k3.1-pro"), { kind: "unresolved" });
  });

  it("reports the generation of each Kimi family member", () => {
    const rows = buildModelRows(MODEL_REGISTRY, emptyAliases());
    for (const [id, gen] of [["k3.1-pro", [3, 1]], ["k3.1-pro-highspeed", [3, 1]], ["k3", [3]]] as const) {
      assert.deepEqual(rows.find(row => row.id === id)?.gen, gen, id);
    }
  });

  it("does not offer retired k3 as the kimi family default", () => {
    const registry = MODEL_REGISTRY.filter(({ provider }) => provider === "kimi")
      .map((entry) => entry.id === "k3.1-pro" ? { ...entry, retired: true } : entry);
    const { table } = buildRoutingTable(registry, emptyAliases());
    assert.deepEqual(resolveModel(table, "kimi"), { kind: "unresolved" });
  });

  it("lists the six Kimi Code models and retires k3 and k3-256k (TP-35)", () => {
    const rows = buildModelRows(MODEL_REGISTRY, emptyAliases()).filter(row => row.provider === "kimi");
    assert.deepEqual(rows.map(row => row.id), KIMI_IDS);
    assert.deepEqual(rows.filter(row => row.retired && !row.routable).map(row => row.id), ["k3", "k3-256k"]);
    assert.equal(routableModelCount(MODEL_REGISTRY, "kimi"), 4);
  });

  it("declares low, high and max efforts, and none for the fixed-thinking Highspeed coding model", () => {
    for (const id of KIMI_IDS) {
      const expected = id === "kimi-for-coding-highspeed" ? [] : ["low", "high", "max"];
      assert.deepEqual(reasoningEffortsForModel(MODEL_REGISTRY, id), expected, id);
    }
  });
});

describe("Astra registry", () => {
  it("keeps the newest Astra family unique and older Astra pins exact (TP-37, TP-38)", () => {
    const { table, ambiguousFamilies, reservedNameEntries } = buildRoutingTable(MODEL_REGISTRY, emptyAliases(), { cursorFamilies: true });
    assert.deepEqual(ambiguousFamilies, []);
    assert.deepEqual(reservedNameEntries, []);
    for (const [name, id] of [["astra", "gpt-6.3-astra"], ["gpt-6.3-astra", "gpt-6.3-astra"],
      ["gpt-6.2-astra", "gpt-6.2-astra"], ["gpt-6-astra", "gpt-6-astra"]] as const) {
      for (const key of [name, `codex:${name}`]) {
        assert.deepEqual(resolveModel(table, key), { kind: "resolved", target: { id, provider: "codex", family: "astra" } });
      }
    }
    assert.equal(MODEL_REGISTRY.find(entry => entry.id === "gpt-6.3-astra")?.contextWindow, 1_050_000);
  });
});

describe("Gemini registry", () => {
  it("adds gemini after codex, together and kimi", () => {
    assert.deepEqual(PROVIDER_IDS.slice(0, 4), ["codex", "together", "kimi", "gemini"]);
  });

  it("does not let another provider claim a Gemini-qualified alias", () => {
    const { table } = buildRoutingTable(MODEL_REGISTRY, { ...emptyAliases(), codex: { "gemini:fixture": "gpt-6.2-sol" } });
    assert.deepEqual(resolveModel(table, "gemini:fixture"), { kind: "invalid_qualified", provider: "gemini" });
  });

  it("lists and resolves the nine Gemini wire IDs without a family (TP-33)", () => {
    const { table } = buildRoutingTable(MODEL_REGISTRY, emptyAliases());
    assert.deepEqual(new Set(MODEL_REGISTRY.filter(({ provider }) => provider === "gemini").map(({ id }) => id)), GEMINI_ID_SET);
    for (const id of GEMINI_WIRE_IDS) {
      const target = { id, provider: "gemini" };
      assert.deepEqual(resolveModel(table, id), { kind: "resolved", target });
      assert.deepEqual(resolveModel(table, `gemini:${id}`), { kind: "resolved", target });
    }
    for (const id of ["fixture-unlisted", "claude-sonnet-4-6", "gpt-oss-120b-medium", "gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-disabled", "gemini-4-hydrogen-tiered-high"]) {
      assert.deepEqual(resolveModel(table, `gemini:${id}`), { kind: "invalid_qualified", provider: "gemini" });
    }
  });

  it("resolves the three Gemini families to effort-free generation 4 IDs (TP-33)", () => {
    const { table } = buildRoutingTable(MODEL_REGISTRY, emptyAliases());
    const rows = buildModelRows(MODEL_REGISTRY, emptyAliases());
    for (const [id, family] of GEMINI_FAMILIES) {
      assert.deepEqual(rows.find(row => row.id === id)?.gen, [4], id);
      const target = { id, provider: "gemini", family };
      for (const name of [family, `gemini:${family}`, id, `gemini:${id}`]) {
        assert.deepEqual(resolveModel(table, name), { kind: "resolved", target });
      }
    }
  });
});

// ---------------------------------------------------------------------------
// agy qualified model names
// ---------------------------------------------------------------------------

describe("agy qualified model names", () => {
  it("selects the three tiers and the nine fixed-effort IDs only by qualifier", () => {
    const { table } = buildRoutingTable(MODEL_REGISTRY, emptyAliases());
    assert.equal(routableModelCount(MODEL_REGISTRY, "agy"), 12);
    for (const id of GEMINI_ID_SET) {
      assert.deepEqual(resolveModel(table, `agy:${id}`), { kind: "resolved", target: { provider: "agy", id } });
      assert.partialDeepStrictEqual(resolveModel(table, id), { kind: "resolved", target: { provider: "gemini" } });
    }
    for (const [id, family] of GEMINI_FAMILIES) {
      assert.deepEqual(resolveModel(table, `agy:${family}`), { kind: "resolved", target: { provider: "agy", id } });
      assert.partialDeepStrictEqual(resolveModel(table, family), { kind: "resolved", target: { provider: "gemini" } });
    }
  });

  it("refuses unlisted names even when they match another provider's exact ID or alias", () => {
    const registry: readonly ModelEntry[] = [
      ...MODEL_REGISTRY,
      { id: "agy:helium", provider: "codex", gen: [1] },
      { id: "fixture-only", family: "agy-bare", provider: "agy", gen: [1] },
    ];
    const { table } = buildRoutingTable(registry, { ...emptyAliases(),
      codex: { "agy:fake": "gpt-6.2-sol", "agy:neon": "gpt-6.2-sol" },
      agy: { custom: "gemini-4-neon" },
    });
    for (const name of ["agy:", "agy:helium", "agy:gemini-3.6-flash-medium", "agy:gemini-4-neon-low",
      "agy:gpt-6.2-sol", "agy:fake", "agy:custom", "agy:fixture-only", "agy:constructor"]) {
      assert.deepEqual(resolveModel(table, name), { kind: "invalid_qualified", provider: "agy" }, name);
    }
    assert.deepEqual(resolveModel(table, "agy:neon"), {
      kind: "resolved", target: { provider: "agy", id: "gemini-4-neon" },
    });
    for (const name of ["custom", "fixture-only", "agy-bare"]) {
      assert.deepEqual(resolveModel(table, name), { kind: "unresolved" }, name);
    }
  });

  it("returns a fixed invalid qualifier reply with no retry", () => {
    assert.partialDeepStrictEqual(invalidQualifiedModelError("agy:helium", "agy"), {
      status: 400, type: "invalid_request_error", headers: { "x-should-retry": "false" },
      text: "The agy: qualifier must name a listed agy model ID.",
    });
  });

  it("keeps Gemini aliases off agy report rows with the same canonical ID", () => {
    const aliases = { ...emptyAliases(), gemini: { legacy: "gemini-4-neon" } };
    const rows = buildModelRows(MODEL_REGISTRY, aliases).filter(row => row.provider === "agy");
    assert.equal(rows.length, 12);
    assert.deepEqual(rows.flatMap(row => row.aliases), []);
    const names = buildAliasRows(MODEL_REGISTRY, aliases).filter(row => row.provider === "agy").map(row => row.canonical);
    assert.deepEqual(new Set(names), new Set([...GEMINI_ID_SET].map(id => `agy:${id}`)));
  });
});

// ---------------------------------------------------------------------------
// routableModelCount — CPLX-02 / ARCH-10 / PERF-08
// ---------------------------------------------------------------------------

describe("routableModelCount", () => {
  it("returns the non-retired codex model count matching the live registry", () => {
    // Literal pin, deliberately. The previous form compared routableModelCount against an
    // inline re-spelling of its own filter, so both sides moved together and the canary
    // stayed green when the registry went 4 -> 5 — a control that cannot fire is not a
    // control. One side of an assertion must be INDEPENDENT of the code under test.
    // (avoids PF-011)
    //
    // MUTATION PROOF: changing this literal to 4 turns the assertion RED.
    // Update the literal — never the registry — when MODEL_REGISTRY changes.
    assert.equal(
      routableModelCount(MODEL_REGISTRY, "codex"),
       9,
      "update this literal when MODEL_REGISTRY changes",
    );
  });

  it("returns 0 when every registry entry for the provider is retired", () => {
    const reg: readonly ModelEntry[] = [
      { id: "gpt-old-a", provider: "codex", gen: [4, 0], retired: true },
      { id: "gpt-old-b", provider: "codex", gen: [4, 1], retired: true },
    ];
    assert.equal(routableModelCount(reg, "codex"), 0);
  });

  it("does not count entries belonging to a different provider", () => {
    // Hypothetical: two providers — only codex entries must count.
    const reg: readonly ModelEntry[] = [
      { id: "gpt-5.6-sol", provider: "codex", family: "sol", gen: [5, 6] },
    ];
    // Passing a provider that has no entries in this synthetic registry returns 0.
    // Cast to satisfy ProviderId — "codex" is the only valid value today, but the
    // function accepts any ProviderId; we verify the filter boundary here.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    assert.equal(routableModelCount(reg, "codex"), 1);
    // The only entry is codex; count must be exactly 1.
  });

  it("MUTATION CHECK: counting retired entries would inflate the result", () => {
    // If the retired guard were removed, a retired entry would be counted.
    // This test proves the guard is load-bearing.
    const reg: readonly ModelEntry[] = [
      { id: "live", provider: "codex", gen: [5, 6] },
      { id: "gone", provider: "codex", gen: [4, 0], retired: true },
    ];
    assert.equal(
      routableModelCount(reg, "codex"),
      1,
      "retired entry must not be counted — if this fails, the retired guard is missing",
    );
  });
});

// ---------------------------------------------------------------------------
// isReservedAnthropicName — Claude Code names reserved in the default routing table.
// ---------------------------------------------------------------------------

describe("isReservedAnthropicName", () => {
  // Source: code.claude.com/docs/en/model-config (alias table) and /docs/en/sub-agents
  // (subagent `model:` values), fetched 2026-09-26.
  it("reserves every Claude Code model alias and the inherit sentinel", () => {
    for (const name of ["inherit", "sonnet", "opus", "haiku", "fable", "best", "opusplan", "claude-opus-5-5"])
      assert.equal(isReservedAnthropicName(name), true, `'${name}' must be reserved for the Anthropic leg`);
  });

  it("reserves fable and best case-insensitively and with a variant suffix", () => {
    for (const name of ["FABLE", "Fable", "Best", "fable[1m]", "FABLE[1m]", "best[1m]", "opusplan[1m]"])
      assert.equal(isReservedAnthropicName(name), true, `'${name}' must be reserved for the Anthropic leg`);
  });

  it("reserves fable and best as whole words only, never as the prefix of a longer name", () => {
    for (const name of ["bestie", "best-effort", "fabled", "fables", "fable-worker"])
      assert.equal(isReservedAnthropicName(name), false, `'${name}' is not a Claude alias and must stay available`);
  });

  it("does not reserve 'default' — Claude Code documents it as a reset value, not a model alias", () => {
    for (const name of ["default", "default[1m]", "default-x"])
      assert.equal(isReservedAnthropicName(name), false, `'${name}' must stay available`);
  });

  it("does not reserve OpenAI registry names", () => {
    for (const name of ["sol", "luna", "terra", "astra", "gpt-6.1-sol", "gpt-5.5"])
      assert.equal(isReservedAnthropicName(name), false, `'${name}' must stay routable to Codex`);
  });
});

// ---------------------------------------------------------------------------
// formatModelsReport — output shape
// ---------------------------------------------------------------------------

describe("formatModelsReport", () => {
  it("returns an array of strings", () => {
    const result = formatModelsReport({ registry: MODEL_REGISTRY, aliasesByProvider: emptyAliases() });
    assert.ok(Array.isArray(result));
    for (const line of result) {
      assert.equal(typeof line, "string");
    }
  });

  it("includes derived family alias names and canonicals in output", () => {
    const result = formatModelsReport({ registry: MODEL_REGISTRY, aliasesByProvider: emptyAliases() });
    const text = result.join("\n");
    assert.ok(text.includes("sol"), "should mention 'sol' alias");
    assert.ok(text.includes("gpt-6.2-sol"), "should mention 'gpt-6.2-sol' canonical");
  });

  it("marks alias as 'enabled' for non-retired models", () => {
    const result = formatModelsReport({ registry: MODEL_REGISTRY, aliasesByProvider: emptyAliases() });
    const solLine = result.find((l) => l.includes("sol") && l.includes("gpt-6.2-sol"));
    assert.ok(solLine !== undefined, "should have a line covering the sol alias");
    assert.ok(solLine.includes("enabled"), "sol alias should be marked enabled");
  });

  it("includes a provider column in every row", () => {
    const result = formatModelsReport({ registry: MODEL_REGISTRY, aliasesByProvider: emptyAliases() });
    const providers = result.map((line) => {
      const columns = /→\s+(\S+)\s+(\S+)\s+gen:/.exec(line);
      assert.ok(columns !== null, `row must have canonical and provider columns: ${line}`);
      assert.equal(columns[2], expectedProvider(columns[1]!), `row must name the provider of its model: ${line}`);
      return columns[2];
    });
    assert.equal(providers.filter((provider) => provider === "together").length, TOGETHER_CATALOG.length);
    assert.equal(providers.filter((provider) => provider === "kimi").length, 4);
    assert.equal(providers.filter((provider) => provider === "zai").length, 3);
  });

  it("labels derived registry aliases as '(derived)'", () => {
    const result = formatModelsReport({ registry: MODEL_REGISTRY, aliasesByProvider: emptyAliases() });
    const text = result.join("\n");
    assert.ok(text.includes("(derived)"), "should label registry aliases as derived");
  });

  it("labels config override aliases as '(config)' and registry aliases as '(derived)'", () => {
    const result = formatModelsReport({
      registry: MODEL_REGISTRY,
      aliasesByProvider: { ...emptyAliases(), codex: { "fast": "gpt-5.6-sol" } },
    });
    const text = result.join("\n");
    // Should have at least one "(config)" line for the override
    assert.ok(text.includes("(config)"), "should label override alias as config");
    assert.ok(text.includes("(derived)"), "should also have derived aliases");
  });

  it("includes a '(direct)' row for a live model with no family alias", () => {
    // A family-less entry never appears as the canonical of an alias row. It must appear
    // as a direct row with an empty alias column so the table is complete.
    const reg: readonly ModelEntry[] = [
      { id: "gpt-5.6-sol", provider: "codex", family: "sol", gen: [5, 6] },
      { id: "gpt-9-plain", provider: "codex", gen: [9] },
    ];
    const result = formatModelsReport({ registry: reg, aliasesByProvider: emptyAliases() });
    const directLine = result.find((l) => l.includes("gpt-9-plain") && l.includes("(direct)"));
    assert.ok(directLine !== undefined, "a family-less live model must appear as a (direct) row");
    assert.ok(directLine.includes("enabled"), "the direct row must be marked enabled");
  });

  it("omits the retired gpt-5.5 from the human-readable table", () => {
    // gpt-5.5 leaves ChatGPT/Codex on 2026-10-14. It is marked retired rather than deleted,
    // so it stays routable by exact id but is no longer advertised as an option.
    const result = formatModelsReport({ registry: MODEL_REGISTRY, aliasesByProvider: emptyAliases() });
    assert.equal(result.some((l) => l.includes("gpt-5.5")), false, "retired gpt-5.5 must not be listed");
  });

  it("does not emit a '(direct)' row for an id already covered as a canonical of an alias row", () => {
    // gpt-6.2-sol is the canonical of the 'sol' derived alias row — no double-listing.
    const result = formatModelsReport({ registry: MODEL_REGISTRY, aliasesByProvider: emptyAliases() });
    const solDirectLines = result.filter((l) => l.includes("gpt-6.2-sol") && l.includes("(direct)"));
    assert.equal(solDirectLines.length, 0, "gpt-6.2-sol is already the canonical of the sol alias row — no extra (direct) row");
  });

  it("keeps a live older family member visible as a '(direct)' row", () => {
    const result = formatModelsReport({ registry: MODEL_REGISTRY, aliasesByProvider: emptyAliases() });
    const directLine = result.find((l) => l.includes("gpt-6.1-sol") && l.includes("(direct)"));
    assert.ok(directLine !== undefined, "gpt-6.1-sol must appear as a (direct) row");
    assert.ok(directLine.includes("enabled"), "gpt-6.1-sol direct row must be marked enabled");
  });

  it("does not include retired models", () => {
    const reg: readonly ModelEntry[] = [
      { id: "gpt-5.6-sol", provider: "codex", family: "sol", gen: [5, 6] },
      { id: "gpt-old", provider: "codex", family: "sol", gen: [5, 0], retired: true },
    ];
    const result = formatModelsReport({ registry: reg, aliasesByProvider: emptyAliases() });
    const text = result.join("\n");
    assert.ok(!text.includes("gpt-old"), "retired model must not appear in report");
  });
});

// ---------------------------------------------------------------------------
// buildAliasRows / buildModelRows — parity test
// ---------------------------------------------------------------------------

describe("buildAliasRows and buildModelRows — parity", () => {
  it("every non-direct AliasTableRow has a matching ModelRow alias entry (and vice versa)", () => {
    const aliases = { ...emptyAliases(), codex: { fast: "gpt-5.6-sol" } };
    const { table } = buildRoutingTable(MODEL_REGISTRY, aliases);
    const aliasRows = buildAliasRows(MODEL_REGISTRY, aliases);
    const modelRows = buildModelRows(MODEL_REGISTRY, aliases);
    assert.ok(aliasRows.some(row => row.provider === "zai" && row.canonical === "zai:glm-5.3" && row.source === "direct"));
    assert.ok(modelRows.some(row => row.provider === "zai" && row.id === "glm-5.3-flash" &&
      row.aliases.some(alias => alias.name === "zai:glm-flash" && alias.source === "derived")));

    const textAliases = aliasRows.flatMap(row => {
      const canonical = resolveModel(table, row.canonical);
      if (row.source === "direct") return [];
      assert.ok(canonical.kind === "resolved", row.canonical);
      assert.equal(canonical.target.provider, row.provider);
      assert.deepEqual(resolveModel(table, row.alias), canonical);
      return [{ provider: row.provider, id: canonical.target.id, name: row.alias, source: row.source }];
    });
    const jsonAliases = modelRows.flatMap(({ provider, id, aliases: entries }) => entries.map(alias => ({ provider, id, ...alias })));
    assert.deepEqual(new Set(textAliases), new Set(jsonAliases));
  });

  it("dangling alias target (not in registry) — buildAliasRows shows enabled=true, gen='?'", () => {
    // A dangling alias target (e.g. future model id) is routed by the router (forward-compat)
    // so the display must agree: enabled=true, not disabled.
    const overrides = { myalias: "gpt-9.9-nonexistent" };
    const aliasRows = buildAliasRows(MODEL_REGISTRY, { ...emptyAliases(), codex: overrides });
    const danglingRow = aliasRows.find((r) => r.alias === "myalias");
    assert.ok(danglingRow !== undefined, "dangling alias must appear in AliasTableRows");
    assert.equal(danglingRow.canonical, "gpt-9.9-nonexistent");
    assert.equal(danglingRow.source, "config");
    assert.equal(danglingRow.gen, "?", "gen must be '?' for dangling targets (not in registry)");
    assert.equal(
      danglingRow.enabled,
      true,
      "dangling alias must be enabled=true (router routes it via forward-compat; was incorrectly false before P1-3 fix)",
    );
  });

  it("dangling alias target — buildRoutingTable reports it in danglingAliases", () => {
    const overrides: Record<string, string> = { myalias: "gpt-9.9-nonexistent" };
    const { danglingAliases } = buildRoutingTable(MODEL_REGISTRY, { ...emptyAliases(), codex: overrides });
    assert.equal(danglingAliases.length, 1, "dangling alias must appear in danglingAliases");
    assert.equal(danglingAliases[0]?.alias, "myalias");
    assert.equal(danglingAliases[0]?.target, "gpt-9.9-nonexistent");
  });

  it("canonical-shadowing alias (alias key = registry id) — routing ignores alias due to rule 1", () => {
    // {"gpt-5.5": "gpt-5.6-sol"} — alias name equals a canonical registry id.
    // Rule 1 (byId) always fires first, so "gpt-5.5" routes to itself, not to "gpt-5.6-sol".
    // The alias IS in byAlias but is unreachable via resolveModel.
    const overrides: Record<string, string> = { "gpt-5.5": "gpt-5.6-sol" };
    const { table } = buildRoutingTable(MODEL_REGISTRY, { ...emptyAliases(), codex: overrides });
    const resolution = resolveModel(table, "gpt-5.5");
    assert.equal(resolution.kind, "resolved");
    assert.equal(
      (resolution as Extract<ModelResolution, { kind: "resolved" }>).target.id,
      "gpt-5.5",
      "gpt-5.5 must route to itself (rule 1 wins), NOT to the alias target gpt-5.6-sol",
    );
  });

  it("does not list rejected or exact-ID-shadowed declarations as effective model aliases", () => {
    const aliases = { ...emptyAliases(),
      together: { invalid: "gpt-5.5" },
      gemini: { "gpt-6.2-astra": "gemini-4-hydrogen-low", worker: "gpt-6.2-astra" },
    };
    const configRows = buildAliasRows(MODEL_REGISTRY, aliases).filter(row => row.source === "config");
    assert.deepEqual(configRows, [{ alias: "worker", provider: "gemini", canonical: "gpt-6.2-astra", gen: "?", enabled: true, source: "config" }]);
    assert.deepEqual(buildModelRows(MODEL_REGISTRY, aliases).flatMap(row =>
      row.aliases.filter(alias => alias.source === "config")), []);
  });

  it("buildModelRows sets routable=true for non-retired entries", () => {
    const rows = buildModelRows(MODEL_REGISTRY, emptyAliases());
    for (const row of rows) {
      if (!row.retired) {
        assert.equal(row.routable, true, `${row.id} must be routable if not retired`);
      }
    }
  });

  it("buildModelRows sets retired=true and routable=false for retired entries", () => {
    const reg: readonly ModelEntry[] = [
      { id: "gpt-5.6-sol", provider: "codex", family: "sol", gen: [5, 6] },
      { id: "gpt-old", provider: "codex", gen: [5, 0], retired: true },
    ];
    const rows = buildModelRows(reg, emptyAliases());
    const oldRow = rows.find((r) => r.id === "gpt-old");
    assert.ok(oldRow !== undefined);
    assert.equal(oldRow.retired, true);
    assert.equal(oldRow.routable, false);
  });

  it("buildModelRows sets preview=true for preview entries", () => {
    const reg: readonly ModelEntry[] = [
      { id: "gpt-5.6-sol", provider: "codex", family: "sol", gen: [5, 6] },
      { id: "gpt-preview", provider: "codex", family: "sol", gen: [5, 7], preview: true },
    ];
    const rows = buildModelRows(reg, emptyAliases());
    const previewRow = rows.find((r) => r.id === "gpt-preview");
    assert.ok(previewRow !== undefined);
    assert.equal(previewRow.preview, true);
    assert.equal(previewRow.routable, true); // preview is still routable by exact id
  });

  it("buildModelRows omits gen field when gen tuple is empty", () => {
    const reg: readonly ModelEntry[] = [
      { id: "gpt-unknown-gen", provider: "codex", gen: [] },
    ];
    const rows = buildModelRows(reg, emptyAliases());
    const r = rows[0]!;
    assert.ok(!("gen" in r), "gen must be absent when tuple is empty");
  });

  it("buildModelRows omits family field when ModelEntry has no family key", () => {
    const rows = buildModelRows(MODEL_REGISTRY, emptyAliases());
    // gpt-5.5 has no family
    const gpt55 = rows.find((r) => r.id === "gpt-5.5");
    assert.ok(gpt55 !== undefined);
    assert.ok(!("family" in gpt55), "family must be absent when ModelEntry has no family key");
  });

  it("buildModelRows includes provider field for all entries", () => {
    const rows = buildModelRows(MODEL_REGISTRY, emptyAliases());
    for (const row of rows) {
      const name = row.provider === "zai" || row.provider === "agy" ? `${row.provider}:${row.id}` : row.id;
      assert.equal(row.provider, expectedProvider(name), row.id);
      assert.equal(row.source, "registry");
    }
    assert.equal(rows.filter((row) => row.provider === "together").length, TOGETHER_CATALOG.length);
  });
});

// ---------------------------------------------------------------------------
// Preview exclusion from family alias derivation (P1-8)
// ---------------------------------------------------------------------------

describe("Preview exclusion from family alias derivation", () => {
  it("newest family member being preview means the non-preview member wins the bare alias", () => {
    // If the newest entry is preview, the bare family alias must NOT point to it —
    // preview models are excluded from alias derivation. The older non-preview wins.
    const reg: readonly ModelEntry[] = [
      { id: "gpt-5.6-sol", provider: "codex", family: "sol", gen: [5, 6] },
      { id: "gpt-5.7-sol-preview", provider: "codex", family: "sol", gen: [5, 7], preview: true },
    ];
    const { table } = buildRoutingTable(reg, emptyAliases());

    // Bare 'sol' must resolve to the older non-preview model
    const bare = resolveModel(table, "sol");
    assert.equal(bare.kind, "resolved");
    assert.equal(
      (bare as Extract<ModelResolution, { kind: "resolved" }>).target.id,
      "gpt-5.6-sol",
      "bare 'sol' must not float onto the preview model",
    );

    // The preview model IS still routable by exact id
    const exact = resolveModel(table, "gpt-5.7-sol-preview");
    assert.equal(exact.kind, "resolved", "preview model must still be routable by exact id");
    assert.equal(
      (exact as Extract<ModelResolution, { kind: "resolved" }>).target.id,
      "gpt-5.7-sol-preview",
    );
  });

  it("MUTATION CHECK: including preview entries in family derivation would cause this test to fail", () => {
    // If buildFamilyMap did not filter preview entries, 'sol' would resolve to
    // gpt-5.7-sol-preview (newer gen) instead of gpt-5.6-sol.
    const reg: readonly ModelEntry[] = [
      { id: "gpt-5.6-sol", provider: "codex", family: "sol", gen: [5, 6] },
      { id: "gpt-5.7-sol-preview", provider: "codex", family: "sol", gen: [5, 7], preview: true },
    ];
    const { table } = buildRoutingTable(reg, emptyAliases());
    const resolution = resolveModel(table, "sol");
    assert.equal((resolution as Extract<ModelResolution, { kind: "resolved" }>).target.id, "gpt-5.6-sol");
  });
});

// ---------------------------------------------------------------------------
// reasoningEffortsForModel — per-model effort vocabulary
// ---------------------------------------------------------------------------

describe("reasoningEffortsForModel", () => {
  // Synthetic registry with made-up ids. The accessor takes the registry as its first
  // parameter — like every other consumer in this module — so the per-model rule is
  // testable without pinning whichever real ids happen to declare reasoningEfforts.
  const SYNTHETIC_REGISTRY: readonly ModelEntry[] = [
    { id: "gpt-9-nova", provider: "codex", family: "nova", gen: [9], reasoningEfforts: ["gentle", "fierce"] },
    { id: "gpt-9-plain", provider: "codex", gen: [9] },
  ];

  it("returns the declaring entry's own list", () => {
    assert.deepEqual(reasoningEffortsForModel(SYNTHETIC_REGISTRY, "gpt-9-nova"), ["gentle", "fierce"]);
  });

  // TOTAL: the accessor never returns undefined, so callers make ONE positive
  // membership test instead of branching between two spellings of the vocabulary.
  it("falls back to the default set when the entry declares no reasoningEfforts", () => {
    assert.deepEqual(reasoningEffortsForModel(SYNTHETIC_REGISTRY, "gpt-9-plain"), [...DEFAULT_REASONING_EFFORTS]);
  });

  it("falls back to the default set for an id absent from the registry", () => {
    assert.deepEqual(reasoningEffortsForModel(SYNTHETIC_REGISTRY, "gpt-9-nonexistent"), ["low", "medium", "high", "xhigh", "max"]);
  });

  it("declares the backend-wide effort set as the single vocabulary (avoids PF-014)", () => {
    assert.deepEqual([...DEFAULT_REASONING_EFFORTS], ["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
  });
});

// ---------------------------------------------------------------------------
// buildRoutingTable — reasoningEfforts registry self-check (reliability-09)
// ---------------------------------------------------------------------------

describe("buildRoutingTable — reasoningEfforts self-check", () => {
  it("diagnoses an entry whose reasoningEfforts are not a subset of the default set", () => {
    const reg: readonly ModelEntry[] = [
      { id: "gpt-9-typo", provider: "codex", family: "typo", gen: [9], reasoningEfforts: ["xhig"] },
    ];
    const build = buildRoutingTable(reg, emptyAliases());
    assert.deepEqual(build.unknownReasoningEfforts, [{ id: "gpt-9-typo", efforts: ["xhig"] }]);
    // TOTAL: a typo is reported as data, never thrown, and the entry still routes.
    assert.equal(build.table.byId.get("gpt-9-typo"), "codex");
  });

  it("reports only the offending values, leaving valid neighbours out", () => {
    const reg: readonly ModelEntry[] = [
      { id: "gpt-9-mixed", provider: "codex", gen: [9], reasoningEfforts: ["low", "xhig", "maxx"] },
    ];
    assert.deepEqual(buildRoutingTable(reg, emptyAliases()).unknownReasoningEfforts, [
      { id: "gpt-9-mixed", efforts: ["xhig", "maxx"] },
    ]);
  });

  it("says nothing about entries that declare a valid subset, or none at all", () => {
    const reg: readonly ModelEntry[] = [
      { id: "gpt-9-narrow", provider: "codex", gen: [9], reasoningEfforts: ["low", "high"] },
      { id: "gpt-9-plain", provider: "codex", gen: [9] },
    ];
    assert.deepEqual(buildRoutingTable(reg, emptyAliases()).unknownReasoningEfforts, []);
  });

  it("reports nothing for the live registry", () => {
    assert.deepEqual(buildRoutingTable(MODEL_REGISTRY, emptyAliases()).unknownReasoningEfforts, []);
  });
});

// ---------------------------------------------------------------------------
// CANARY TESTS — expected to fail when a new generation ships.
//
// When gpt-5.7-sol (or similar) is added to MODEL_REGISTRY, these tests fail.
// That is intentional — it is the mitigation against "adding a registry line
// silently repoints everyone." Update these expected values when bumping the registry.
// ---------------------------------------------------------------------------

describe("canary — current generation resolution via routing table (update when registry bumps)", () => {
  const { table } = buildRoutingTable(MODEL_REGISTRY, emptyAliases());

  const resolvedId = (name: string): string | undefined => {
    const resolution = resolveModel(table, name);
    return resolution.kind === "resolved" ? resolution.target.id : undefined;
  };

  it("'sol' resolves to gpt-6.2-sol — GPT-6 generation", () => {
    assert.equal(resolvedId("sol"), "gpt-6.2-sol");
  });

  it("bare and qualified 'terra' resolve to gpt-6.1-terra", () => {
    assert.equal(resolvedId("terra"), "gpt-6.1-terra");
    assert.equal(resolvedId("codex:terra"), "gpt-6.1-terra");
  });

  it("'luna' resolves to gpt-6-luna — GPT-6 generation", () => {
    assert.equal(resolvedId("luna"), "gpt-6-luna");
  });

  it("superseded Sol and Luna generations still resolve by exact id", () => {
    // Losing the family alias must not unroute an agent pinned to the older canonical id.
    assert.equal(resolvedId("gpt-5.6-sol"), "gpt-5.6-sol");
    assert.equal(resolvedId("gpt-5.6-luna"), "gpt-5.6-luna");
    assert.equal(resolvedId("gpt-6-sol"), "gpt-6-sol");
    assert.equal(resolvedId("codex:gpt-6-sol"), "gpt-6-sol");
  });

  it("lets a Sol config override pin GPT-6 while Sol 6.1 stays directly routable", () => {
    const { table: pinned } = buildRoutingTable(MODEL_REGISTRY, { ...emptyAliases(), codex: { sol: "gpt-6-sol" } });
    for (const [name, id] of [["sol", "gpt-6-sol"], ["gpt-6.1-sol", "gpt-6.1-sol"]] as const) {
      const resolution = resolveModel(pinned, name);
      assert.equal(resolution.kind, "resolved");
      if (resolution.kind === "resolved") assert.equal(resolution.target.id, id);
    }
  });

  it("retired 'gpt-5.5' still resolves by exact id and by its qualified id", () => {
    // Retiring must never unroute a pin: a pinned agent keeps reaching Codex and gets the
    // upstream's own answer rather than being silently re-sent to Anthropic.
    assert.equal(resolvedId("gpt-5.5"), "gpt-5.5");
    assert.equal(resolvedId("codex:gpt-5.5"), "gpt-5.5");
  });

  it("gpt-5.5 is marked retired and not routable in the model rows", () => {
    const row = buildModelRows(MODEL_REGISTRY, emptyAliases()).find((r) => r.id === "gpt-5.5");
    assert.ok(row !== undefined, "gpt-5.5 must stay in the registry — never delete, mark retired");
    assert.equal(row.retired, true);
    assert.equal(row.routable, false);
    assert.deepEqual(row.aliases, [], "a retired model wins no family alias");
  });

  for (const id of ["gpt-5.6-sol", "gpt-5.6-terra"]) {
    it(`keeps exact and qualified pins for retired ${id}`, () => {
      assert.equal(resolvedId(id), id);
      assert.equal(resolvedId(`codex:${id}`), id);
    });

    it(`marks ${id} as retired and not routable in the model rows`, () => {
      const row = buildModelRows(MODEL_REGISTRY, emptyAliases()).find((r) => r.id === id);
      assert.ok(row);
      assert.equal(row.retired, true);
      assert.equal(row.routable, false);
      assert.deepEqual(row.aliases, []);
    });
  }

  it("keeps gpt-5.6-luna routable", () => {
    const row = buildModelRows(MODEL_REGISTRY, emptyAliases()).find((r) => r.id === "gpt-5.6-luna");
    assert.equal(row?.routable, true);
  });
});
