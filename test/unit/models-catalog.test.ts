import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import { z } from "zod";
import { loadConfig } from "../../src/config.js";
import { buildPickerCatalog } from "../../src/models-catalog.js";
import { parseOllamaModelId } from "../../src/ollama-models.js";
import type { OllamaSnapshot } from "../../src/ollama-snapshot.js";
import { ok } from "../../src/result.js";
import { doctorEvidence } from "../helpers/ollama-doctor.js";
import { runCli } from "../helpers/cached-cli-child.js";
import { cliChildFolders, readExecLog, runCliChild, type CliChildFolders } from "../helpers/cli-child.js";
import { writeFakeCursorAgent } from "../helpers/cursor-fake-agent.js";

const configResult = loadConfig({ configPath: "fixture.json", globalConfigPath: false, env: {}, readFile: () => '{"providers":{"ollama":{}}}' });
assert.ok(configResult.ok);
const { config } = configResult.value;
const local = (name: string): OllamaSnapshot["rows"][number] => ({
  evidence: doctorEvidence("127.0.0.1:17654", name), verdict: { routable: true, numCtx: 32_768 },
});
const snapshot = (rows: OllamaSnapshot["rows"]) => ok({ endpointId: "a".repeat(64), serverVersion: "0.40.23", revision: 17, rows });
const longName = (i: number) => `${"n".repeat(40)}/${String(i).padStart(3, "0")}${"a".repeat(77)}:latest`;

it("offers only checked local rows and routes by qualified name", () => {
  const rejected = (["cloud_refused", "model_unverified", "context_unverified"] as const).map(reason => ({
    evidence: local(`${reason}:latest`).evidence, verdict: { routable: false, reason } as const,
  }));
  const { families } = buildPickerCatalog(config, snapshot([local("ns/model:q4"), ...rejected]));
  assert.deepEqual(families.filter(row => row.provider === "ollama"), [{
    provider: "ollama", family: null, bareName: null, routedName: "ollama:ns/model:q4", modelLine: "ollama:ns/model:q4",
    resolvedId: "ns/model:q4", efforts: [], defaultEffort: null, contextWindow: 32_768,
    aliases: [], routable: true, retired: false, picker: true, billing: "included",
  }]);
});

it("fits every compiled row and 256 maximum-length local model names", () => {
  const compiled = buildPickerCatalog(config).families;
  const rows = Array.from({ length: 256 }, (_, i) => local(longName(i)));
  for (const { evidence: { key: { canonicalName } } } of rows) {
    assert.equal(canonicalName.length, 128);
    assert.deepEqual(parseOllamaModelId(canonicalName), ok(canonicalName));
  }
  const report = buildPickerCatalog(config, snapshot(rows));
  assert.deepEqual(report.families.slice(0, compiled.length), compiled);
  assert.equal(report.families.length, compiled.length + 256);
  assert.ok(report.families.length <= 1_024);
  assert.ok(Buffer.byteLength(`${JSON.stringify(report)}\n`) <= 256 * 1024);
});

it("keeps compiled rows and drops excess local rows in snapshot order", () => {
  const compiled = buildPickerCatalog(config).families;
  const rows = Array.from({ length: 500 }, (_, i) => local(longName(i)));
  const report = buildPickerCatalog(config, snapshot(rows));
  const kept = report.families.slice(compiled.length);
  assert.deepEqual(report.families.slice(0, compiled.length), compiled);
  assert.deepEqual(kept.map(row => row.resolvedId), rows.slice(0, kept.length).map(row => row.evidence.key.canonicalName));
  const size = Buffer.byteLength(`${JSON.stringify(report)}\n`);
  assert.ok(size <= 256 * 1024);
  assert.ok(report.families.length <= 1_024);
  assert.ok(kept.length > 256 && kept.length < rows.length);
  assert.ok(size + Buffer.byteLength(JSON.stringify(kept[0])) + 1 > 256 * 1024);
});

const args = ["models", "--json", "--schema-version", "4"];
const row = z.object({
  provider: z.string(), family: z.string().nullable(), bareName: z.string().nullable(),
  routedName: z.string(), modelLine: z.string().min(1), resolvedId: z.string(),
  efforts: z.array(z.string()), defaultEffort: z.string().nullable(), contextWindow: z.number().nullable(),
  routable: z.boolean(), picker: z.boolean(), billing: z.enum(["included", "paid", "unknown"]),
}).passthrough();
const schema = z.object({ families: z.array(row).nonempty(), danglingAliases: z.array(z.unknown()),
  providers: z.array(z.looseObject({ id: z.string(), enabled: z.boolean() })),
}).passthrough();
const catalog = async (folders?: CliChildFolders) => {
  const result = await runCli(args, folders === undefined ? {} : { folders });
  assert.equal(result.exitCode, 0, result.stderr);
  return schema.parse(JSON.parse(result.stdout));
};

it("TP-49 reads no credential, makes no network call and starts no Cursor process", async t => {
  const folders = await cliChildFolders();
  t.after(() => rm(folders.home, { recursive: true, force: true }));
  const watch = folders.configHome;
  await mkdir(join(watch, "credentials"), { recursive: true, mode: 0o700 });
  const configPath = join(watch, "config.json");
  const authFile = join(watch, "auth.json");
  const kimiFile = join(watch, "credentials", "kimi-code.json");
  await writeFile(authFile, "{}", { mode: 0o600 });
  await writeFile(kimiFile, "{}", { mode: 0o600 });
  const binaryPath = await writeFakeCursorAgent(folders.home, { models: { stdout: "grok-4.7-high - Fixture\n" } });
  await writeFile(configPath, JSON.stringify({ providers: {
    codex: { authFile }, kimi: { authFile: kimiFile, region: "mainland-cn" }, gemini: {}, cursor: { binaryPath },
    ollama: { enabled: false },
  } }));
  const options = { env: { SUBSWITCH_CONFIG: configPath, SUBSWITCH_TEST_FS_SYNC_READS: "1",
    SUBSWITCH_TEST_DOCTOR_JSON: "darwin", SUBSWITCH_TEST_CURSOR_FAKE: "1" }, recordFsUnder: watch, offlineDarwin: true };

  const result = await runCliChild(folders, args, options);
  assert.equal(result.code, 0, result.stderr);
  const calls = await readExecLog(folders);
  assert.ok(calls.includes(`fs.readSync ${configPath}`), "The same invocation must record the config read");
  assert.deepEqual(calls.filter(call => !call.endsWith(` ${configPath}`)), ["preload"]);

  await runCliChild(folders, ["doctor"], options);
  const control = await readExecLog(folders);
  assert.ok(control.includes(`fs/promises.readFile ${authFile}`));
  assert.ok(control.includes(`fs/promises.open ${kimiFile}`));
  assert.ok(control.some(call => call === "tls.connect" || call === "network connect"));
  assert.ok(control.includes(`allowed spawn ${binaryPath}`));
});

it("TP-51 keeps an unknown project alias only in danglingAliases and preserves compiled capabilities", async t => {
  const folders = await cliChildFolders();
  t.after(() => rm(folders.home, { recursive: true, force: true }));
  await writeFile(join(folders.home, "subswitch.config.json"), JSON.stringify({ providers: { codex: { aliases: {
    astra: "fixture-future-id",
  } } } }));
  const baseline = await catalog();
  const configured = await catalog(folders);

  assert.deepEqual(configured.danglingAliases, [{ alias: "astra", target: "fixture-future-id", provider: "codex" }]);
  assert.doesNotMatch(JSON.stringify(configured.families), /fixture-future-id/);
  const astra = configured.families.find(entry => entry.provider === "codex" && entry.family === "astra");
  assert.equal(astra?.modelLine, "codex:gpt-6.3-astra");
  const capabilities = ({ resolvedId, routable, contextWindow }: z.infer<typeof row>) => ({ resolvedId, routable, contextWindow });
  assert.deepEqual(configured.families.map(capabilities), baseline.families.map(capabilities));
});

it("keeps legacy Gemini names but does not offer them in the picker", async () => {
  const { families, providers } = await catalog();
  assert.deepEqual(providers.find(({ id }) => id === "gemini"), {
    id: "gemini", qualifier: "gemini:", enabled: false, state: "removed",
  });
  const gemini = families.filter(({ provider }) => provider === "gemini");
  assert.equal(gemini.length, 12);
  for (const { routable, picker } of gemini) assert.deepEqual([routable, picker], [false, false]);
});

it("TP-31 reports the Kimi wire efforts and default in schema 4", async () => {
  const { families } = await catalog();
  const kimi = families.filter(entry => entry.provider === "kimi");
  assert.deepEqual(kimi.map(entry => entry.resolvedId).sort(), ["k3-256k", "k3.1-pro", "k3.1-pro-highspeed",
    "kimi-for-coding", "kimi-for-coding-highspeed"]);
  for (const entry of kimi) {
    assert.deepEqual([entry.efforts, entry.defaultEffort], [["low", "high", "max"], "high"], entry.resolvedId);
  }
});

it("TP-52 exposes bare Cursor pool families", async () => {
  const { families } = await catalog();
  const cursor = families.filter(entry => entry.provider === "cursor");
  assert.deepEqual(cursor.map(({ family, bareName }) => [family, bareName]), [
    ["composer", "composer"], ["grok", "grok"], ["opus", null], ["sonnet", null], ["fable", null], ["haiku", null],
    ["astra", null], ["carbon", null], ["neon", null],
  ]);
});

it("TP-54 lists all six Together models, two of them retired, with unknown billing and no verification field", async () => {
  const { families } = await catalog();
  const together = families.filter(entry => entry.provider === "together");
  assert.deepEqual(together.map(({ resolvedId, routedName, modelLine }) => [resolvedId, routedName, modelLine]), [
    ["Qwen/Qwen3.8-Flash", "together:qwen3.8-flash", "qwen3.8-flash"],
    ["deepseek-ai/DeepSeek-V4-Pro-0813", "together:deepseek-v4-pro", "deepseek-v4-pro"],
    ["deepseek-ai/DeepSeek-V4.1-Flash-1017", "together:deepseek-v4.1-flash", "deepseek-v4.1-flash"],
    ["zai-org/GLM-5.3", "together:glm-5.3", "glm-5.3"],
    ["zai-org/GLM-5.3-Flash", "together:glm-5.3-flash", "glm-5.3-flash"],
    ["moonshotai/Kimi-K3.1-Pro", "together:moonshotai/Kimi-K3.1-Pro", "moonshotai/Kimi-K3.1-Pro"],
  ]);
  assert.ok(together.every(entry => entry.billing === "unknown" && !Object.hasOwn(entry, "verified")));
  assert.deepEqual(together.filter(entry => entry.retired).map(({ resolvedId, routable, picker }) => [resolvedId, routable, picker]), [
    ["Qwen/Qwen3.8-Flash", false, false], ["deepseek-ai/DeepSeek-V4-Pro-0813", false, false],
  ]);
});

it("#169 reports Cursor billing from the verified record that selects picker rows", async () => {
  const { families } = await catalog();
  const cursor = families.filter(entry => entry.provider === "cursor");
  assert.deepEqual(cursor.map(({ family, billing, picker }) => [family, billing, picker]), [
    ["composer", "included", true], ["grok", "included", true], ["opus", "paid", false], ["sonnet", "paid", false],
    ["fable", "paid", false], ["haiku", "paid", false], ["astra", "paid", false], ["carbon", "paid", false],
    ["neon", "paid", false],
  ]);
  const others = families.filter(entry => entry.provider !== "cursor");
  assert.ok(others.length > 0);
  for (const entry of others) assert.equal(entry.billing, "unknown", `${entry.provider}:${entry.resolvedId}`);
});

it("TP-118 selects model lines without moving reserved or shared bare names", async () => {
  const { families } = await catalog();
  const line = (provider: string, family: string) => families.find(entry => entry.provider === provider && entry.family === family)?.modelLine;
  assert.deepEqual([
    line("cursor", "opus"), line("cursor", "grok"), line("cursor", "astra"), line("codex", "astra"),
    line("cursor", "carbon"), line("gemini", "carbon"), line("cursor", "neon"), line("gemini", "neon"),
  ], ["cursor:opus", "grok", "cursor:astra", "astra", "cursor:carbon", "carbon", "cursor:neon", "neon"]);
  for (const entry of families) assert.equal(entry.modelLine, entry.bareName ?? entry.routedName);
  const opus = families.find(entry => entry.provider === "cursor" && entry.family === "opus");
  assert.deepEqual([opus?.routable, opus?.picker], [false, false], "A paid-only version cannot win a family alias");
});

it("reports only qualified Z.ai picker rows and opt-in state in schema 4", async t => {
  const folders = await cliChildFolders();
  t.after(() => rm(folders.home, { recursive: true, force: true }));
  const absent = await catalog();
  await writeFile(folders.configFile, JSON.stringify({ providers: { zai: {} } }));
  const result = await runCliChild(folders, args);
  assert.equal(result.code, 0, result.stderr);
  const active = schema.parse(JSON.parse(result.stdout));
  const providers = z.array(z.object({ id: z.string(), qualifier: z.string(), enabled: z.boolean() }));
  for (const [report, enabled] of [[absent, false], [active, true]] as const) {
    assert.deepEqual(providers.parse(report.providers).find(entry => entry.id === "zai"), { id: "zai", qualifier: "zai:", enabled });
    assert.deepEqual(report.families.filter(entry => entry.provider === "zai")
      .map(({ routedName, bareName, resolvedId, billing, contextWindow, picker }) =>
        [routedName, bareName, resolvedId, billing, contextWindow, picker]), [
      ["zai:glm", null, "glm-5.4", "unknown", null, true],
      ["zai:glm-flash", null, "glm-5.3-flash", "unknown", null, true],
    ]);
  }
});

it("lists the three Grok models in the picker only when the route is on", () => {
  for (const [providers, enabled] of [[{ grok: {} }, true], [{ grok: { enabled: false } }, false], [{}, false]] as const) {
    const loaded = loadConfig({ configPath: "fixture.json", globalConfigPath: false, env: {},
      readFile: () => JSON.stringify({ providers }) });
    assert.ok(loaded.ok);
    const report = buildPickerCatalog(loaded.value.config);
    assert.deepEqual(report.providers.find(row => row.id === "grok"),
      { id: "grok", qualifier: "grok:", enabled, state: enabled ? "on" : "off", modelCount: enabled ? 3 : 0 });
    assert.deepEqual(report.families.filter(row => row.provider === "grok"),
      (enabled ? ["grok-4.7", "grok-4.6", "grok-4.5"] : []).map(id => ({
        provider: "grok", family: id, bareName: null, routedName: `grok:${id}`, modelLine: `grok:${id}`, resolvedId: id,
        efforts: [], defaultEffort: null, contextWindow: 256_000, aliases: [],
        routable: true, retired: false, picker: true, billing: "unknown",
      })));
  }
});
