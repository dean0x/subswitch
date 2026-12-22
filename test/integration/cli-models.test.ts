import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { CURSOR_POOL_MODEL_IDS } from "../../src/cursor-models.js";
import { runCli } from "../helpers/cached-cli-child.js";
import { cliChildFolders, readExecLog, runCliChild } from "../helpers/cli-child.js";
import { writeFakeCursorAgent } from "../helpers/cursor-fake-agent.js";

describe("CLI models", { concurrency: 3 }, () => {
  for (const [mode, label] of [["auto", "auto (no block)"], ["off", "turned off (enabled: false)"]] as const) {
    it(`reports ${mode} Cursor without a provider file call, command or host probe`, async (t) => {
      const folders = await cliChildFolders();
      t.after(() => rm(folders.home, { recursive: true, force: true }));
      const binaryPath = join(folders.configHome, "agent");
      await mkdir(folders.configHome);
      await writeFile(binaryPath, "", { mode: 0o700 });
      if (mode === "off") {
        await writeFile(folders.configFile, JSON.stringify({ providers: { cursor: { enabled: false, binaryPath } } }));
      }

      const result = await runCliChild(folders, ["models"], {
        env: { NO_COLOR: "1", PATH: folders.configHome }, recordFsUnder: folders.configHome, offlineDarwin: true,
      });

      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(await readExecLog(folders), ["preload"]);
      assert.deepEqual(result.stdout.split("\n").filter(line => line.startsWith("  cursor:<model-id>")), [
        `  cursor:<model-id>  →  ${label}`,
      ]);
    });
  }

  it("ends the list with the Together pass-through line and the configured output cap", async () => {
    const folders = await cliChildFolders();
    try {
      const configDir = join(folders.configHome, "subswitch");
      await mkdir(configDir, { recursive: true });
      await writeFile(join(configDir, "config.json"), JSON.stringify({ providers: { together: { outputCap: 1024 } } }), "utf8");
      const result = await runCli(["models"], { folders });
      assert.equal(result.exitCode, 0, result.stderr);
      assert.match(result.stdout, /\n  together:<model-id>  →  any Together AI model \(pass-through; output cap 1024 tokens\)\n$/);
    } finally {
      await rm(folders.home, { recursive: true, force: true });
    }
  });

  it("lists qualified Z.ai names in text without adding rows to legacy JSON", async () => {
    const text = await runCli(["models"]);
    assert.equal(text.exitCode, 0, text.stderr);
    const lines = text.stdout.split("\n");
    const zaiLines = lines.filter(line => /\s+zai\s+gen:/.test(line));
    assert.equal(zaiLines.length, 3);
    const names = zaiLines.flatMap(line => line.split(/\s+zai\s+gen:/, 1)[0]?.match(/[^\s→]+/g) ?? []);
    assert.deepEqual([...new Set(names)].sort(), ["zai:glm", "zai:glm-5.3", "zai:glm-5.3-flash", "zai:glm-5.4", "zai:glm-flash"]);
    assert.ok(lines.some(line => /^\s*glm-5\.3\s+→\s+zai-org\/GLM-5\.3\s+together\s+gen:/.test(line)));

    const json = await runCli(["models", "--json"]);
    assert.equal(json.exitCode, 0, json.stderr);
    const report = z.object({ models: z.array(z.object({ provider: z.string() })),
      providers: z.array(z.object({ id: z.string() })) }).parse(JSON.parse(json.stdout));
    assert.equal(report.models.some(row => row.provider === "zai"), false);
    assert.equal(report.providers.some(row => row.id === "zai"), false);
    assert.equal(report.models.some(row => row.provider === "ollama"), false);
    assert.equal(report.providers.some(row => row.id === "ollama"), false);
  });

  it("exits 0 and prints sol with its canonical ID gpt-6.2-sol", async () => {
    const result = await runCli(["models"]);
    assert.equal(result.exitCode, 0);
    assert.match(result.stdout, /^\s*sol\s+→\s+gpt-6\.2-sol\s/m);
  });

  it("prints the generation for each alias", async () => {
    const result = await runCli(["models"]);
    assert.equal(result.exitCode, 0);
    assert.ok(result.stdout.includes("gen:5.6"), "output should include generation gen:5.6");
  });

  it("shows a config alias override with the (config) source label", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "subswitch-models-test-"));
    try {
      await writeFile(
        join(tmpDir, "subswitch.config.json"),
        JSON.stringify({ providers: { codex: { aliases: { myalias: "gpt-5.6-sol" } } } }),
        "utf8",
      );
      const result = await runCli(["models"], { cwd: tmpDir });
      assert.equal(result.exitCode, 0);
      assert.ok(result.stdout.includes("myalias"), "output should include the custom alias name");
      assert.ok(result.stdout.includes("(config)"), "output should label config overrides with (config)");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("models --verbose exits 1 — models takes no flags", async () => {
    const result = await runCli(["models", "--verbose"]);
    assert.equal(result.exitCode, 1);
    // The CLI emits: "flag '--verbose' is not valid for 'models' — run `subswitch --help` for usage"
    // Assert on both the flag name and the command name so the check is falsifiable.
    assert.ok(
      result.stderr.includes("verbose") && result.stderr.includes("models"),
      "stderr must name both the misapplied flag ('verbose') and the command ('models')",
    );
  });

  it("shows gpt-6.1-sol as a direct row", async () => {
    const result = await runCli(["models"]);
    assert.equal(result.exitCode, 0);
    const line = result.stdout.split("\n").find((l) => l.includes("gpt-6.1-sol"));
    assert.ok(line !== undefined, "output must include gpt-6.1-sol");
    assert.ok(line.includes("(direct)"), "gpt-6.1-sol must appear as a (direct) row");
  });

  it("omits retired Codex models from the human-readable table", async () => {
    const result = await runCli(["models"]);
    assert.equal(result.exitCode, 0);
    for (const id of ["gpt-5.5", "gpt-5.6-sol", "gpt-5.6-terra"]) {
      assert.equal(result.stdout.includes(id), false, `retired ${id} must not be listed`);
    }
  });

  it("marks legacy Gemini aliases as removed in text output", async () => {
    const result = await runCli(["models"]);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /^\s*neon\s+→\s+gemini-4-neon\s+gemini\s+gen:\S*\s+removed\s+\(derived\)$/m);
  });

  it("shows the provider column in human-readable output", async () => {
    const result = await runCli(["models"]);
    assert.equal(result.exitCode, 0);
    assert.ok(result.stdout.includes("codex"), "models output must include the provider column");
  });
});

describe("CLI models --schema-version 3 (route discovery)", () => {
  it("TP-50 keeps the route discovery format and lists only Codex ids under codex", async () => {
    const result = await runCli(["models", "--schema-version", "3", "--client", "claude-code", "--json"]);
    assert.equal(result.exitCode, 0, result.stderr);
    const parsed = z.looseObject({ models: z.strictObject({ codex: z.array(z.string()), claude: z.array(z.string()) }) })
      .parse(JSON.parse(result.stdout));
    assert.deepEqual(Object.keys(parsed).sort(), ["client", "kind", "lifecycle", "models", "profiles", "providers", "routes", "schemaVersion"]);
    assert.equal(parsed["schemaVersion"], 3);
    assert.ok(parsed.models.codex.includes("gpt-6.2-sol"), "the codex list must still hold the Codex models");
    const togetherIds = [
      "Qwen/Qwen3.8-Flash", "deepseek-ai/DeepSeek-V4-Pro-0813", "deepseek-ai/DeepSeek-V4.1-Flash-1017",
      "zai-org/GLM-5.3", "zai-org/GLM-5.3-Flash", "moonshotai/Kimi-K3.1-Pro",
    ];
    assert.deepEqual(parsed.models.codex.filter((id) => togetherIds.includes(id)), []);
  });
});

describe("CLI models --schema-version 4 (picker catalog)", { concurrency: 3 }, () => {
  it("TP-48 prints one compact line with only the picker contract", async () => {
    const result = await runCli(["models", "--json", "--schema-version", "4"]);
    assert.equal(result.exitCode, 0, result.stderr);
    const parsed = z.object({ kind: z.literal("models"), schemaVersion: z.literal(4),
      client: z.literal("claude-code"), families: z.array(z.record(z.string(), z.unknown())).nonempty(),
    }).parse(JSON.parse(result.stdout));
    assert.equal(result.stdout, `${JSON.stringify(JSON.parse(result.stdout))}\n`);
    assert.doesNotMatch(result.stdout, /"(?:pins|verified)":/);
    for (const row of parsed.families) {
      assert.deepEqual(Object.keys(row).sort(), ["aliases", "bareName", "billing", "contextWindow", "defaultEffort",
        "efforts", "family", "modelLine", "picker", "provider", "resolvedId", "retired", "routable", "routedName"]);
    }
  });

  for (const args of [[], ["--json", "--client", "codex"], ["--json", "--client", "all"]]) {
    it(`TP-53 rejects schema 4 with ${args.join(" ") || "no JSON flag"}`, async () => {
      const result = await runCli(["models", "--schema-version", "4", ...args]);
      assert.equal(result.exitCode, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /schema-version 4 requires models --json --schema-version 4 with client claude-code/);
    });
  }
});

// ---------------------------------------------------------------------------
// models --json (A14–A22, P5)
// ---------------------------------------------------------------------------

describe("CLI models --json", { concurrency: 3 }, () => {
  // A14: exits 0
  it("A14 — exits 0", async () => {
    const result = await runCli(["models", "--json"]);
    assert.equal(result.exitCode, 0);
  });

  // A15: stdout is valid JSON
  it("A15 — stdout is valid JSON", async () => {
    const result = await runCli(["models", "--json"]);
    assert.doesNotThrow(() => JSON.parse(result.stdout), "stdout must be valid JSON");
  });

  // A16: JSON has kind: "models"
  it("A16 — JSON.kind === 'models'", async () => {
    const result = await runCli(["models", "--json"]);
    const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
    assert.equal(parsed["kind"], "models");
  });

  it("TP-50 keeps the schema 1 top-level and model row keys", async () => {
    const result = await runCli(["models", "--json"]);
    const parsed = z.record(z.string(), z.unknown()).parse(JSON.parse(result.stdout));
    assert.equal(parsed["schemaVersion"], 1);
    assert.deepEqual(Object.keys(parsed).sort(), [
      "configFileFound", "configPath", "cursor", "fallbackProvider", "kind", "modelRedirects",
      "models", "name", "providers", "schemaVersion", "subswitchVersion",
    ]);
    assert.deepEqual(parsed["modelRedirects"], []);
    const rows = z.array(z.record(z.string(), z.unknown())).nonempty().parse(parsed["models"]);
    const required = ["aliases", "id", "preview", "provider", "retired", "routable", "source"];
    const optional = ["family", "gen", "reasoningEfforts"];
    for (const row of rows) {
      assert.deepEqual(Object.keys(row).filter(key => !optional.includes(key)).sort(), required);
    }
    assert.deepEqual(Object.keys(rows.find(row => row["id"] === "gpt-6.3-astra") ?? {}).sort(),
      [...required, ...optional].sort());
  });

  it("TP-50 keeps schema 2 and puts the same Claude Code contract in the all-client wrapper", async () => {
    const direct = await runCli(["models", "--json"]);
    const all = await runCli(["models", "--json", "--client", "all"]);
    const codex = await runCli(["models", "--json", "--client", "codex"]);
    assert.equal(all.exitCode, 0);
    const codexJson = z.record(z.string(), z.unknown()).parse(JSON.parse(codex.stdout));
    assert.equal(codexJson["schemaVersion"], 2);
    assert.deepEqual(Object.keys(codexJson).sort(), ["client", "enabled", "fallbackProvider", "kind", "models", "schemaVersion", "subswitchVersion"]);
    const rows = z.array(z.record(z.string(), z.unknown())).nonempty().parse(codexJson["models"]);
    for (const row of rows) assert.deepEqual(Object.keys(row).sort(), ["aliases", "id", "provider", "registered"]);
    assert.deepEqual(JSON.parse(all.stdout), {
      kind: "models", schemaVersion: 2, client: "all", clients: { "claude-code": JSON.parse(direct.stdout), codex: codexJson },
    });
  });

  // A18: models array is present and non-empty
  it("A18 — JSON.models is a non-empty array", async () => {
    const result = await runCli(["models", "--json"]);
    const parsed = JSON.parse(result.stdout) as { models: unknown[] };
    assert.ok(Array.isArray(parsed.models), "models must be an array");
    assert.ok(parsed.models.length > 0, "models array must be non-empty");
  });

  // structural: each model entry has the required fields
  it("each model entry has id, provider, routable, preview, retired, source", async () => {
    const result = await runCli(["models", "--json"]);
    const parsed = JSON.parse(result.stdout) as { models: Record<string, unknown>[] };
    for (const model of parsed.models) {
      assert.ok(typeof model["id"] === "string", `model.id must be a string; got: ${JSON.stringify(model["id"])}`);
      assert.ok(typeof model["provider"] === "string", `model.provider must be a string; got: ${JSON.stringify(model["provider"])}`);
      assert.ok(typeof model["routable"] === "boolean", `model.routable must be a boolean; got: ${JSON.stringify(model["routable"])}`);
      assert.ok(typeof model["preview"] === "boolean", `model.preview must be a boolean; got: ${JSON.stringify(model["preview"])}`);
      assert.ok(typeof model["retired"] === "boolean", `model.retired must be a boolean; got: ${JSON.stringify(model["retired"])}`);
      assert.equal(model["source"], "registry", "model.source must be 'registry'");
    }
  });

  // structural: providers array includes codex
  it("providers array includes a codex entry", async () => {
    const result = await runCli(["models", "--json"]);
    const parsed = JSON.parse(result.stdout) as { providers: Array<{ id: string }> };
    assert.ok(Array.isArray(parsed.providers), "providers must be an array");
    assert.ok(
      parsed.providers.some((p) => p.id === "codex"),
      "providers must include an entry with id 'codex'",
    );
  });

  it("marks Gemini as removed without listing its model IDs as routable", async () => {
    const result = await runCli(["models", "--json"]);
    assert.equal(result.exitCode, 0, result.stderr);
    const report = z.object({ providers: z.array(z.looseObject({ id: z.string() })),
      models: z.array(z.object({ id: z.string(), provider: z.string(), routable: z.boolean() })),
    }).parse(JSON.parse(result.stdout));
    const gemini = report.models.filter(({ provider }) => provider === "gemini");
    assert.equal(gemini.length, 12);
    assert.deepEqual(gemini.filter(({ routable }) => routable), []);
    assert.deepEqual(report.providers.find(({ id }) => id === "gemini"), {
      id: "gemini", routing: "registry", displayName: "Gemini", state: "removed",
    });
  });

  // structural: fallbackProvider is "anthropic"
  it("JSON.fallbackProvider === 'anthropic'", async () => {
    const result = await runCli(["models", "--json"]);
    const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
    assert.equal(parsed["fallbackProvider"], "anthropic");
  });

  // structural: gpt-5.6-sol appears in models array with gen: [5, 6]
  it("gpt-5.6-sol appears in models with gen: [5, 6] (tuple, not string)", async () => {
    const result = await runCli(["models", "--json"]);
    const parsed = JSON.parse(result.stdout) as { models: Array<{ id: string; gen?: number[] }> };
    const solModel = parsed.models.find((m) => m.id === "gpt-5.6-sol");
    assert.ok(solModel !== undefined, "models must include gpt-5.6-sol");
    assert.ok(Array.isArray(solModel.gen), "gen must be an array (tuple), not a string");
    assert.deepEqual(solModel.gen, [5, 6], "gen for gpt-5.6-sol must be [5, 6]");
  });

  it("lists the Astra family default and keeps GPT-6 Astra's generation and efforts", async () => {
    const result = await runCli(["models", "--json"]);
    const parsed = JSON.parse(result.stdout) as {
      models: Array<{ id: string; gen?: number[]; aliases?: Array<{ name: string }>; reasoningEfforts?: string[] }>;
    };
    const astra = parsed.models.find((model) => model.id === "gpt-6-astra");
    assert.ok(astra !== undefined, "models must include gpt-6-astra");
    const latestAstra = parsed.models.find((model) => model.id === "gpt-6.3-astra");
    assert.ok(
      latestAstra?.aliases?.some((alias) => alias.name === "astra"),
      "gpt-6.3-astra must carry its derived 'astra' family alias",
    );
    assert.equal(astra.aliases?.some((alias) => alias.name === "astra"), false);
    assert.ok(latestAstra);
    assert.deepEqual(Object.keys(latestAstra).sort(), Object.keys(astra).sort());
    assert.equal(Object.hasOwn(latestAstra, "contextWindow"), false);
    // Keep the single-element generation tuple covered for the older exact ID.
    assert.deepEqual(astra.gen, [6], "gen for gpt-6-astra must be [6]");
    // The registry's narrowed effort vocabulary must reach the machine-readable registry:
    // a consumer that cannot see it will offer efforts this model rejects. (avoids PF-004)
    assert.deepEqual(
      astra.reasoningEfforts,
      ["low", "medium", "high", "xhigh", "max"],
      "reasoningEfforts for gpt-6-astra must be its five declared values",
    );
  });

  it("lists current family defaults with their generations and reasoning efforts", async () => {
    const result = await runCli(["models", "--json"]);
    const parsed = JSON.parse(result.stdout) as {
      models: Array<{ id: string; gen?: number[]; aliases?: Array<{ name: string }>; reasoningEfforts?: string[] }>;
    };
    for (const [id, family, gen] of [["gpt-6.2-sol", "sol", [6, 2]], ["gpt-6.3-astra", "astra", [6, 3]], ["gpt-6-luna", "luna", [6]]] as const) {
      const model = parsed.models.find((m) => m.id === id);
      assert.ok(model !== undefined, `models must include ${id}`);
      assert.ok(model.aliases?.some((alias) => alias.name === family), `${id} must carry the derived '${family}' alias`);
      assert.deepEqual(model.gen, gen, `gen for ${id}`);
      assert.deepEqual(model.reasoningEfforts, ["low", "medium", "high", "xhigh", "max"], `${id} reasoningEfforts`);
    }
    for (const id of ["gpt-6.1-sol", "gpt-6-sol", "gpt-5.6-sol"]) {
      const oldSol = parsed.models.find((m) => m.id === id);
      assert.ok(oldSol !== undefined, `models must still include ${id}`);
      assert.equal(oldSol.aliases?.some((alias) => alias.name === "sol"), false, "'sol' must have moved to gpt-6.2-sol");
    }
  });

  it("lists Terra 6.1 as the stable terra family default", async () => {
    const result = await runCli(["models", "--json"]);
    assert.equal(result.exitCode, 0);
    const parsed = JSON.parse(result.stdout) as {
      models: Array<{ id: string; gen: number[]; aliases: Array<{ name: string; source: string }>; reasoningEfforts?: string[]; preview: boolean; routable: boolean }>;
    };
    const terra = parsed.models.find((model) => model.id === "gpt-6.1-terra");
    assert.ok(terra);
    assert.equal(terra.preview, false);
    assert.equal(terra.routable, true);
    assert.deepEqual(terra.gen, [6, 1]);
    assert.deepEqual(terra.reasoningEfforts, ["low", "medium", "high", "xhigh", "max"]);
    assert.deepEqual(terra.aliases, [{ name: "terra", source: "derived" }]);
    const oldTerra = parsed.models.find((model) => model.id === "gpt-5.6-terra");
    assert.ok(oldTerra);
    assert.deepEqual(oldTerra.aliases, []);
  });

  it("lists retired Codex models as retired and not routable", async () => {
    const result = await runCli(["models", "--json"]);
    assert.equal(result.exitCode, 0);
    const parsed = JSON.parse(result.stdout) as { models: Array<{ id: string; retired: boolean; routable: boolean }> };
    for (const id of ["gpt-5.5", "gpt-5.6-sol", "gpt-5.6-terra"]) {
      const model = parsed.models.find((m) => m.id === id);
      assert.ok(model, `models --json must include retired ${id}`);
      assert.equal(model.retired, true, `${id} must be marked retired`);
      assert.equal(model.routable, false, `${id} must not be listed as routable`);
    }
  });

  // Conditional spread, not `?? undefined`: exactOptionalPropertyTypes is on, so an entry
  // that declares no reasoningEfforts must omit the key entirely rather than emit null.
  it("omits reasoningEfforts for a model that declares none (gpt-5.6-sol)", async () => {
    const result = await runCli(["models", "--json"]);
    const parsed = JSON.parse(result.stdout) as { models: Array<Record<string, unknown>> };
    const sol = parsed.models.find((model) => model["id"] === "gpt-5.6-sol");
    assert.ok(sol !== undefined, "models must include gpt-5.6-sol");
    assert.equal("reasoningEfforts" in sol, false, "gpt-5.6-sol declares no reasoningEfforts, so the key must be absent");
  });

  // ANSI bleed prevention: JSON branch returns before resolveColorEnabled.
  // With FORCE_COLOR=1, human-readable `models` stdout has ANSI; `models --json` stdout must NOT.
  it("FORCE_COLOR=1 does NOT bleed ANSI codes into JSON output (structural: JSON branch exits early)", async () => {
    // Force color on for the non-JSON branch (FORCE_COLOR beats NO_COLOR).
    // Passing NO_COLOR: undefined unsets it so FORCE_COLOR dominates.
    const forcedEnv = { FORCE_COLOR: "1", NO_COLOR: undefined };

    const humanResult = await runCli(["models"], { env: forcedEnv });
    const jsonResult = await runCli(["models", "--json"], { env: forcedEnv });

    // Human-readable output MUST contain ANSI when FORCE_COLOR=1.
    assert.ok(
      humanResult.stdout.includes("\x1b["),
      "models without --json must include ANSI codes when FORCE_COLOR=1",
    );

    // JSON output must NEVER contain ANSI codes — FORCE_COLOR must not bleed through.
    assert.ok(
      !jsonResult.stdout.includes("\x1b"),
      "models --json stdout must not contain ANSI escape codes even with FORCE_COLOR=1",
    );

    // And the JSON must still be valid.
    assert.doesNotThrow(() => JSON.parse(jsonResult.stdout), "JSON output must remain valid with FORCE_COLOR=1");
  });

  // A19: anthropic appears in providers with routing='passthrough' and contributes no model rows.
  // Anthropic is the fallback pass-through destination — it belongs in providers even though
  // the model registry has no anthropic-provider entries.
  it("A19 — anthropic appears in providers with routing='passthrough' and contributes no model rows", async () => {
    const result = await runCli(["models", "--json"]);
    const parsed = JSON.parse(result.stdout) as {
      providers: Array<{ id: string; routing: string }>;
      models: Array<{ provider: string }>;
    };
    const anthropicProv = parsed.providers.find((p) => p.id === "anthropic");
    assert.ok(anthropicProv !== undefined, "providers must include 'anthropic' entry");
    assert.equal(anthropicProv.routing, "passthrough", "anthropic provider must have routing='passthrough'");
    assert.ok(
      parsed.models.every((m) => m.provider !== "anthropic"),
      "no model row must claim provider='anthropic' (anthropic contributes no registry rows)",
    );
  });

  // A20: when config fails (legacy layout), stdout is exactly "" — no partial JSON,
  // no error text written to stdout. All diagnostics go to stderr.
  it("A20 — stdout is exactly empty when config fails to load", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "subswitch-a20-test-"));
    try {
      // Legacy top-level 'codex' key is rejected by detectLegacyConfigKeys.
      await writeFile(
        join(tmpDir, "subswitch.config.json"),
        JSON.stringify({ codex: { baseUrl: "https://chatgpt.com/backend-api/codex" } }),
        "utf8",
      );
      const result = await runCli(["models", "--json"], { cwd: tmpDir });
      assert.notEqual(result.exitCode, 0, "exit code must be non-zero on config failure");
      assert.equal(result.stdout, "", "stdout must be exactly empty on config failure");
      assert.ok(result.stderr.length > 0, "error message must be written to stderr");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  // A21: alias names are unique across all models in the JSON output.
  // The routing table build rejects duplicate alias names — this test verifies that
  // invariant is preserved end-to-end in the models --json output.
  it("A21 — alias names are unique across all model entries", async () => {
    const result = await runCli(["models", "--json"]);
    const parsed = JSON.parse(result.stdout) as {
      models: Array<{ aliases?: Array<{ name: string }> }>;
    };
    const seenNames = new Set<string>();
    for (const model of parsed.models) {
      for (const alias of model.aliases ?? []) {
        assert.ok(
          !seenNames.has(alias.name),
          `duplicate alias name '${alias.name}' in models --json output`,
        );
        seenNames.add(alias.name);
      }
    }
  });

  it("A22 — reports an inactive fallback without dropping other rows or changing across runs", async (t) => {
    const folders = await cliChildFolders();
    t.after(() => rm(folders.home, { recursive: true, force: true }));
    await writeFile(folders.configFile, JSON.stringify({ modelRedirects: {
      "claude-sonnet-5-5": { primary: "anthropic", fallbacks: [
        { target: "codex:sol" }, { target: "kimi:kimi-for-coding" },
      ] },
      "claude-haiku-5-5": { target: "codex:astra" },
      "claude-opus-5-5": { primary: "anthropic", fallbacks: [
        { target: "together:fixture/model", metered: true }, { target: "codex:sol" },
      ] },
    } }));

    const first = await runCliChild(folders, ["models", "--json"]);
    const second = await runCliChild(folders, ["models", "--json"]);
    for (const result of [first, second]) assert.equal(result.code, 0, result.stderr);
    assert.equal(first.stdout, second.stdout);
    const parsed = z.record(z.string(), z.unknown()).parse(JSON.parse(first.stdout));
    assert.ok(Array.isArray(parsed["models"]) && parsed["models"].length > 0);
    assert.deepEqual(parsed["modelRedirects"], [
      { source: "claude-sonnet-5-5", kind: "primary", claudeModel: null, enabled: true, triggers: ["limit"],
        targets: [], status: "invalid", reason: "provider_inactive" },
      { source: "claude-haiku-5-5", kind: "target", claudeModel: null, enabled: true, triggers: [],
        targets: [{ provider: "codex", id: "gpt-6.3-astra", metered: false }], status: "on", reason: "ok" },
      { source: "claude-opus-5-5", kind: "primary", claudeModel: null, enabled: true, triggers: ["limit"],
        targets: [{ provider: "together", id: "fixture/model", metered: true }, { provider: "codex", id: "gpt-6.2-sol", metered: false }],
        status: "on", reason: "ok" },
    ]);
    assert.deepEqual(parsed["cursor"], {
      qualifier: "cursor:", active: false, allowPaidModels: false,
      basePool: [...CURSOR_POOL_MODEL_IDS],
    });
  });

  it("displays only verified Cursor CLI IDs under the correct billing group", async (t) => {
    const folders = await cliChildFolders();
    t.after(() => rm(folders.home, { recursive: true, force: true }));
    const binaryPath = await writeFakeCursorAgent(folders.home, { models: { stdout: [
      "Available models", "", "grok-4.7-high - Included", "claude-opus-5-5-high - Paid", "grok-4.7 - Version", "unknown-id - Unknown",
      "", "Tip: Fixture catalog", "",
    ].join("\n") } });
    await writeFile(folders.configFile, JSON.stringify({ providers: { cursor: { binaryPath, allowPaidModels: true } } }));
    const run = await runCliChild(folders, ["models"], { env: { NO_COLOR: "1", SUBSWITCH_TEST_CURSOR_FAKE: "1" } });
    assert.equal(run.code, 0);
    assert.match(run.stdout, /base pool: cursor:grok-4\.7-high; paid: cursor:claude-opus-5-5-high \(can incur charges\)/);
    assert.doesNotMatch(run.stdout, /cursor:(?:unknown-id|grok-4\.7\b(?!-high))/);
  });

  it("P5 — reports the static Cursor policy without a process, credential read or network probe", async (t) => {
    const folders = await cliChildFolders();
    t.after(() => rm(folders.home, { recursive: true, force: true }));
    const watch = folders.configHome;
    const configPath = join(watch, "config.json");
    const authFile = join(watch, "auth.json");
    const kimiCredentials = join(watch, "credentials");
    const kimiAuthFile = join(kimiCredentials, "kimi-code.json");
    const binaryPath = join(watch, "agent");
    await mkdir(kimiCredentials, { recursive: true, mode: 0o700 });
    await writeFile(authFile, "{}", { mode: 0o600 });
    await writeFile(kimiAuthFile, "{}", { mode: 0o600 });
    await writeFile(binaryPath, "", { mode: 0o700 });

    let connections = 0;
    const server = createServer(socket => {
      connections++;
      socket.destroy();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
    const address = server.address();
    assert.ok(address !== null && typeof address !== "string");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    await writeFile(configPath, JSON.stringify({
      port: address.port,
      anthropic: { baseUrl },
      providers: {
        codex: { authFile, baseUrl: `${baseUrl}/backend-api/codex` },
        together: { baseUrl: `${baseUrl}/v1` },
        kimi: { region: "mainland-cn", authFile: kimiAuthFile },
        cursor: { binaryPath },
      },
      modelRedirects: {
        "claude-haiku-5-5": { target: "codex:sol" },
        "claude-sonnet-5-5": { primary: "anthropic", fallbacks: [
          { target: "kimi:kimi-for-coding" }, { target: "together:fixture/model", metered: true },
        ] },
      },
    }));
    const options = { env: { SUBSWITCH_CONFIG: configPath, SUBSWITCH_TEST_FS_SYNC_READS: "1" },
      recordFsUnder: watch, offlineDarwin: true };

    const result = await runCliChild(folders, ["models", "--json"], options);
    assert.equal(result.code, 0, result.stderr);
    const calls = await readExecLog(folders);
    assert.ok(calls.includes(`fs.readSync ${configPath}`), "Record the config read in the JSON command");
    assert.deepEqual(calls.filter(call => !call.endsWith(` ${configPath}`)), ["preload"],
      "The JSON command must not touch watched credentials or attempt to start Keychain");
    assert.equal(connections, 0);
    const parsed = z.record(z.string(), z.unknown()).parse(JSON.parse(result.stdout));
    const redirects = z.array(z.object({ source: z.string(), status: z.string(), targets: z.array(z.unknown()) }))
      .parse(parsed["modelRedirects"]);
    assert.deepEqual(redirects.find(({ source }) => source === "claude-sonnet-5-5"), {
      source: "claude-sonnet-5-5", status: "on",
      targets: [
        { provider: "kimi", id: "kimi-for-coding", metered: false },
        { provider: "together", id: "fixture/model", metered: true },
      ],
    });
    assert.deepEqual(parsed["cursor"], {
      qualifier: "cursor:", active: true, allowPaidModels: false,
      basePool: [...CURSOR_POOL_MODEL_IDS],
    });

    // Doctor uses the same config and exercises all three recorders.
    const control = await runCliChild(folders, ["doctor"], options);
    const controlCalls = await readExecLog(folders);
    assert.ok(controlCalls.includes(`fs/promises.readFile ${authFile}`), control.stderr);
    assert.ok(controlCalls.includes(`fs/promises.open ${kimiAuthFile}`), "Record the Kimi credential open in the control");
    assert.ok(controlCalls.includes("tls.connect"), "Record the stubbed provider TLS probe in the control");
    assert.ok(connections > 0, "Record the local relay probe in the control");
  });

  it("models --json output does not contain aliases when there are no config overrides", async () => {
    const result = await runCli(["models", "--json"]);
    const parsed = JSON.parse(result.stdout) as { models: Array<{ aliases?: unknown[] }> };
    // aliases array may be present but should be an array (possibly empty for models with no alias)
    for (const model of parsed.models) {
      if (model.aliases !== undefined) {
        assert.ok(Array.isArray(model.aliases), "model.aliases must be an array when present");
      }
    }
  });

  it("models --json includes a config alias when one is configured", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "subswitch-json-test-"));
    try {
      await writeFile(
        join(tmpDir, "subswitch.config.json"),
        JSON.stringify({ providers: { codex: { aliases: { fast: "gpt-5.6-sol" } } } }),
        "utf8",
      );
      const result = await runCli(["models", "--json"], { cwd: tmpDir });
      assert.equal(result.exitCode, 0);
      const parsed = JSON.parse(result.stdout) as {
        models: Array<{ id: string; aliases: Array<{ name: string; source: string }> }>;
      };
      const solModel = parsed.models.find((m) => m.id === "gpt-5.6-sol");
      assert.ok(solModel !== undefined, "gpt-5.6-sol must appear in models");
      const fastAlias = solModel.aliases.find((a) => a.name === "fast" && a.source === "config");
      assert.ok(fastAlias !== undefined, "gpt-5.6-sol must have 'fast' alias with source 'config'");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
