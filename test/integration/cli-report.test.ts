import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { it } from "node:test";
import { classifyRelay } from "../../src/relay-record.js";
import { cliChildFolders, readExecLog, runCliChild } from "../helpers/cli-child.js";
import { startRelayChild } from "../helpers/relay-child.js";

const cases = [
  ["auto", {}, [
    "  together  4 models  (not turned on)",
    "  kimi      4 models  (auto)",
    "  gemini    0 models  (removed)",
    "  cursor    4 models  (auto)",
    "  zai       3 models  (not turned on)",
    "  agy       0 models  (not turned on)",
    "  devin     7 models  (auto)",
  ]],
  ["off", { providers: {
    kimi: { enabled: false }, gemini: { enabled: false }, cursor: { enabled: false }, zai: { enabled: false }, agy: { enabled: false },
    devin: { enabled: false },
  } }, [
    "  together  4 models  (not turned on)",
    "  kimi      4 models  (not turned on)",
    "  gemini    0 models  (removed); ignored keys: providers.gemini.enabled",
    "  cursor    0 models  (not turned on)",
    "  zai       3 models  (not turned on)",
    "  agy       0 models  (not turned on)",
    "  devin     0 models  (not turned on)",
  ]],
  ["configured", { providers: { kimi: {}, gemini: {}, cursor: { allowPaidModels: true }, together: {}, zai: {}, agy: {}, devin: {} } }, [
    "  together  4 models  → api.together.ai",
    "  kimi      4 models  → api.kimi.ai",
    "  gemini    0 models  (removed)",
    "  cursor    12 models  → Cursor CLI",
    "  zai       3 models  → api.z.ai",
    "  agy       12 models  → agy CLI",
    "  devin     7 models  → Devin CLI",
  ]],
] as const;

for (const [mode, config, expected] of cases) {
  it(`shows the ${mode} provider rows in the serve banner`, async (t) => {
    const relay = await startRelayChild({ config, env: { NO_COLOR: "1", PATH: "", SUBSWITCH_LIMIT_RECORDING: "0" }, offlineDarwin: true });
    t.after(relay.cleanup);
    await relay.waitFor("run `subswitch doctor`");
    const rows = relay.stderr.split("\n");
    const enabled = mode === "configured";
    const health = await fetch(`http://127.0.0.1:${relay.port}/__subswitch/health`);
    assert.equal(health.status, 200);
    const body = await health.json() as { providers: { id: string }[] };
    assert.deepEqual(body.providers.find(({ id }) => id === "agy"), {
      id: "agy", configured: enabled, modelCount: enabled ? 12 : 0, state: enabled ? "on" : "off",
    });
    assert.deepEqual(body.providers.find(({ id }) => id === "devin"), {
      id: "devin", configured: enabled, modelCount: mode === "off" ? 0 : 7, state: mode === "off" ? "off" : "on",
    });
    assert.equal((await classifyRelay(relay.port, { home: relay.folders.home })).kind, "verified");
    assert.equal(rows.filter(row => /^  zai terms:/.test(row)).length, mode === "configured" ? 1 : 0);
    assert.deepEqual(rows.filter((row) => /^  (together|kimi|gemini|cursor|zai|agy|devin) +\d+ models?/.test(row)), expected);
    assert.deepEqual(await readExecLog(relay.folders), ["preload"], "Serve and health run no provider command");
  });

  it(`lists the agy models and route state in ${mode} mode without provider calls`, async (t) => {
    const folders = await cliChildFolders();
    t.after(() => rm(folders.home, { recursive: true, force: true }));
    await writeFile(folders.configFile, JSON.stringify(config));
    const enabled = mode === "configured";
    const options = { offlineDarwin: true, env: { NO_COLOR: "1", PATH: "" } };
    const text = await runCliChild(folders, ["models"], options);
    assert.equal(text.code, 0, text.stderr);
    assert.match(text.stdout, new RegExp(`agy:gemini-4-neon-high\\s+agy\\s+gen:\\s+${enabled ? "enabled" : "disabled"}\\s+\\(direct\\)`));
    const json = await runCliChild(folders, ["models", "--json"], options);
    assert.equal(json.code, 0, json.stderr);
    const body = JSON.parse(json.stdout) as { providers: { id: string }[]; models: { provider: string; routable: boolean }[] };
    assert.deepEqual(body.providers.find(({ id }) => id === "agy"), {
      id: "agy", displayName: "agy", routing: "registry", state: enabled ? "on" : "off", modelCount: enabled ? 12 : 0,
    });
    const models = body.models.filter(({ provider }) => provider === "agy");
    assert.deepEqual(models.map(({ routable }) => routable), Array<boolean>(12).fill(enabled));
    const picker = await runCliChild(folders, ["models", "--json", "--schema-version", "4"], options);
    assert.equal(picker.code, 0, picker.stderr);
    const catalog = JSON.parse(picker.stdout) as { providers: { id: string }[];
      families: { provider: string; routable: boolean; picker: boolean; modelLine: string }[] };
    assert.deepEqual(catalog.providers.find(({ id }) => id === "agy"), {
      id: "agy", qualifier: "agy:", enabled, state: enabled ? "on" : "off", modelCount: enabled ? 12 : 0,
    });
    const agy = catalog.families.filter(row => row.provider === "agy");
    assert.deepEqual(agy.map(({ routable }) => routable), Array<boolean>(12).fill(enabled));
    assert.deepEqual(agy.filter(row => row.picker).map(row => row.modelLine).sort(),
      enabled ? ["agy:carbon", "agy:hydrogen", "agy:neon"] : []);
    assert.deepEqual(await readExecLog(folders), Array<string>(3).fill("preload"), "Model lists run no provider command");
  });
}
