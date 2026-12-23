import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { it, type TestContext } from "node:test";
import { ModelPeekSchema } from "../../src/anthropic-wire-types.js";
import { checkDevinConfigSource } from "../../src/devin-config-source.js";
import { DEVIN_ERRORS } from "../../src/devin-errors.js";
import { formatServeProviderBanner } from "../../src/cli-report.js";
import { aliasesByProvider, loadConfig } from "../../src/config.js";
import { buildAliasRows, buildRoutingTable, invalidQualifiedModelError, MODEL_REGISTRY, resolveModel } from "../../src/models.js";

import { cliChildFolders, readExecLog, runCliChild } from "../helpers/cli-child.js";
import { startRelayChild } from "../helpers/relay-child.js";

const routing = (aliases: Record<string, string> = {}) => {
  const loaded = loadConfig({ env: {}, globalConfigPath: false, readFile: () => "{}" });
  assert.ok(loaded.ok);
  return buildRoutingTable(MODEL_REGISTRY, { ...aliasesByProvider(loaded.value.config), devin: aliases });
};

for (const id of ["swe", "opus", "swe-2-flash-medium"]) {
  it(`TP-38 resolves devin:${id}`, () => {
    assert.deepEqual(resolveModel(routing().table, `devin:${id}`), { kind: "resolved", target: { id, provider: "devin" } });
  });
}

it("TP-38 rejects a malformed qualified ID with a local 400", () => {
  const result = resolveModel(routing().table, "devin:swe/bad");
  assert.deepEqual(result, { kind: "invalid_qualified", provider: "devin" });
  assert.equal(invalidQualifiedModelError(undefined, "devin").status, 400);
});

it("TP-39 TP-121 keeps bare names reserved and resolves qualified aliases in one hop", () => {
  const { table } = routing({ fast: "other", other: "swe" });
  for (const name of ["opus", "sonnet", "haiku", "fast"]) assert.deepEqual(resolveModel(table, name), { kind: "unresolved" });
  assert.deepEqual(resolveModel(table, "devin:fast"), { kind: "resolved", target: { id: "other", provider: "devin" } });
});

for (const [alias, target] of [["devin:fast", "gpt-5.6-sol"], ["fast", "devin:swe-2"]] as const) {
  it(`warns about the Codex alias ${alias} → ${target}`, () => {
    const loaded = loadConfig({ env: {}, globalConfigPath: false, readFile: () => "{}" });
    assert.ok(loaded.ok);
    const aliases = { ...aliasesByProvider(loaded.value.config), codex: { [alias]: target } };
    const { table, rejectedAliases } = buildRoutingTable(MODEL_REGISTRY, aliases);
    assert.deepEqual(rejectedAliases, [{ alias, target }]);
    assert.ok(buildAliasRows(MODEL_REGISTRY, aliases).every(row => row.alias !== alias && row.canonical !== target));
    assert.deepEqual(resolveModel(table, "devin:fast"), { kind: "resolved", target: { id: "fast", provider: "devin" } });
    assert.deepEqual(resolveModel(table, "fast"), { kind: "unresolved" });
  });
}

for (const [alias, target] of [["opus", "swe"], ["fast", "haiku"], ["bad/id", "swe"], ["fast", "codex:swe"]] as const) {
  it(`TP-39 TP-122 reports invalid alias ${alias} → ${target}`, () => {
    const { table, rejectedAliases } = routing({ [alias]: target });
    assert.deepEqual(rejectedAliases, [{ alias, target }]);
    assert.deepEqual(resolveModel(table, `devin:${alias}`), /^[a-z]+$/.test(alias)
      ? { kind: "resolved", target: { id: alias, provider: "devin" } }
      : { kind: "invalid_qualified", provider: "devin" });
  });
}

it("TP-40 sends a model name over 200 characters to the resolver for a local refusal", () => {
  const model = `devin:${"x".repeat(200)}`;
  const peek = ModelPeekSchema.safeParse({ model });
  assert.ok(peek.success);
  assert.deepEqual(resolveModel(routing().table, peek.data.model), { kind: "invalid_qualified", provider: "devin" });
});

const families = ["swe", "fable", "opus", "sonnet", "gemini", "gpt", "claude"];
const modelNames = families.map(id => `devin:${id}`);

const modelFixture = async (t: TestContext, enabled: boolean) => {
  const folders = await cliChildFolders();
  t.after(() => rm(folders.home, { recursive: true, force: true }));
  const watch = folders.configHome;
  await mkdir(join(watch, "devin"), { recursive: true });
  const binaryPath = join(watch, "devin-bin");
  const codexAuth = join(watch, "auth.json");
  for (const path of [binaryPath, codexAuth, join(watch, "devin", "credentials.toml")]) await writeFile(path, "");
  const path = join(watch, "user.json");
  await writeFile(path, JSON.stringify({ providers: { devin: { enabled, binaryPath }, codex: { authFile: codexAuth }, ollama: { enabled: false } } }));
  return { path, run: async (args: string[]) => {
    const command = await runCliChild(folders, ["models", ...args], { recordFsUnder: watch, env: { SUBSWITCH_CONFIG: path,
      XDG_DATA_HOME: watch, SUBSWITCH_TEST_FS_SYNC_READS: "1", SUBSWITCH_TEST_RECORD_NETWORK: "1" } });
    assert.equal(command.code, 0, command.stderr);
    const calls = await readExecLog(folders);
    assert.ok(calls.includes(`fs.readSync ${path}`), "The recorder must observe the config file read");
    assert.deepEqual(calls.filter(call => call !== "preload" && !call.endsWith(` ${path}`) &&
      ![".git", ".hg", ".jj"].includes(basename(call))), []);
    return command.stdout;
  } };
};

for (const enabled of [false, true]) {
  it(`TP-69 TP-71 schema 1 adds Devin without a CLI or credential read: enabled ${enabled}`, async t => {
    const f = await modelFixture(t, enabled);
    const { schemaVersion, fallbackProvider, configPath, cursor, devin } = JSON.parse(await f.run(["--json"]));
    assert.deepEqual([schemaVersion, fallbackProvider, configPath, cursor.qualifier], [1, "anthropic", f.path, "cursor:"]);
    assert.deepEqual(devin, enabled ? { qualifier: "devin:", state: "on", modelCount: 7, families } : undefined);
  });
  it(`TP-70 TP-71 schema 4 shows qualified Devin rows without a CLI or credential read: enabled ${enabled}`, async t => {
    const f = await modelFixture(t, enabled);
    const { schemaVersion, families: rows } = JSON.parse(await f.run(["--json", "--schema-version", "4"])) as {
      schemaVersion: number; families: { provider: string; routedName: string; billing: string; bareName: string | null; routable: boolean }[];
    };
    assert.equal(schemaVersion, 4);
    assert.deepEqual(rows.filter(row => row.provider === "devin").map(({ routedName, billing, bareName, routable }) =>
      [routedName, billing, bareName, routable]), enabled ? modelNames.map(name => [name, "unknown", null, true]) : []);
  });
  it(`TP-71 TP-123 text lists only active Devin families without a CLI or credential read: enabled ${enabled}`, async t => {
    const output = await (await modelFixture(t, enabled)).run([]);
    assert.deepEqual(output.match(/devin:[a-z]+/g) ?? [], enabled ? modelNames : []);
    assert.equal(output.includes("Devin families. Subswitch does not know what the account offers."), enabled);
  });
}

it("TP-123 the ACP banner names Devin without changing the agy label", () => {
  const loaded = loadConfig({ configPath: "/fixture/.config/subswitch/config.json", env: {},
    checkDevinSource: (path, project) => checkDevinConfigSource(path, project, () => "/fixture"),
    readFile: () => '{"providers":{"agy":{},"devin":{"enabled":true}}}' });
  assert.ok(loaded.ok);
  assert.match(formatServeProviderBanner(loaded.value.config, "agy"), /  → agy CLI$/);
  assert.equal(formatServeProviderBanner(loaded.value.config, "devin"), "  devin     7 models  → Devin CLI");
});

it("TP-38 TP-40 refuses malformed Devin models locally without a CLI start", async t => {
  const relay = await startRelayChild({ config: folders => ({ providers: {
    devin: { enabled: true, binaryPath: join(folders.home, "missing-devin") }, ollama: { enabled: false },
  }, anthropic: { baseUrl: "http://127.0.0.1:9" } }), offlineDarwin: true,
    env: folders => ({ PATH: folders.home, XDG_DATA_HOME: join(folders.home, "data") }) });
  t.after(relay.cleanup);
  await relay.waitFor("run `subswitch doctor`");
  for (const [model, status, message] of [["devin:swe", 503, DEVIN_ERRORS.binary_missing.text],
    ["devin:bad/id", 400, "The devin: qualifier must name a valid Devin model ID."],
    [`devin:${"x".repeat(200)}`, 400, "The devin: qualifier must name a valid Devin model ID."]] as const) {
    const reply = await fetch(`http://127.0.0.1:${relay.port}/v1/messages`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "user", content: "fixture" }], max_tokens: 16 }),
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(reply.status, status);
    assert.deepEqual(await reply.json(), { type: "error", error: { type: status === 400 ? "invalid_request_error" : "api_error", message } });
  }
  const calls = await readExecLog(relay.folders);
  assert.ok(calls.includes("preload"));
  assert.deepEqual(calls.filter(call => /^(?:exec|spawn|fork|keychain)\b/.test(call)), []);
});
