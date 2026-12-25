import assert from "node:assert/strict";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { z } from "zod";
import { ollamaSnapshotLocation, stageOllamaSnapshot } from "../../src/ollama-snapshot.js";
import { cliChildFolders, readExecLog, runCliChild } from "../helpers/cli-child.js";
import { doctorEndpoint, doctorEvidence, doctorVersion } from "../helpers/ollama-doctor.js";
import { startRelayChild } from "../helpers/relay-child.js";

const picker = ["models", "--json", "--schema-version", "4"];
const revision = 19;
const localName = "fixture/local:q4";
const excluded = /cloud:latest|unverified:latest|unchecked:latest|other:latest/;
const schema = z.object({
  families: z.array(z.object({ provider: z.string(), resolvedId: z.string(), contextWindow: z.number().nullable() })),
  providers: z.array(z.looseObject({ id: z.string() })),
});

async function save(directory: string, address: string, names = [localName]) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const evidence = names.map(name => doctorEvidence(address, name));
  const staged = await stageOllamaSnapshot(directory, address, { serverVersion: doctorVersion, revision, evidence: [
    ...evidence,
    { ...doctorEvidence(address, "cloud:latest"), locality: "remote" },
    { ...doctorEvidence(address, "unverified:latest"), locality: "unverified" },
    { ...doctorEvidence(address, "unchecked:latest"), hasTools: false,
      trainedContext: undefined, runner: undefined, runnerKind: undefined },
  ] });
  assert.ok(staged.ok);
  assert.ok((await staged.value.publish(() => true)).ok);
  const location = ollamaSnapshotLocation(directory, address);
  assert.ok(location.ok);
  return location.value;
}

async function fixture(t: TestContext, enabled = true) {
  const endpoint = await doctorEndpoint(t, (_req, res) => res.end());
  const folders = await cliChildFolders();
  t.after(() => rm(folders.home, { recursive: true, force: true }));
  const { address } = endpoint;
  await writeFile(folders.configFile, JSON.stringify({ providers: { ollama: { address, enabled } } }));
  const directory = join(folders.cacheHome, "subswitch");
  return { address, directory, async run(args: string[], install = "absent") {
    await writeFile(folders.execLog, "");
    const result = await runCliChild(folders, args, { recordFsUnder: folders.cacheHome, env: {
      SUBSWITCH_TEST_OLLAMA_INSTALL: install, SUBSWITCH_TEST_FS_SYNC_READS: "1", SUBSWITCH_TEST_RECORD_NETWORK: "1",
    } });
    assert.equal(result.code, 0, result.stderr);
    const calls = await readExecLog(folders);
    assert.deepEqual(calls.filter(call => /^(?:network|spawn|exec|fork)/.test(call)), []);
    assert.equal(endpoint.connections, 0);
    return { ...result, calls };
  } };
}

it("reports only checked models from the configured address, without a probe or process", async t => {
  const { run, address, directory } = await fixture(t);
  const selected = await save(directory, address);
  const other = await doctorEndpoint(t, (_req, res) => res.end());
  const otherFile = await save(directory, other.address, ["other:latest"]);
  const json = await run(picker);
  const { families, providers } = schema.parse(JSON.parse(json.stdout));
  assert.deepEqual(families.filter(({ provider }) => provider === "ollama"), [
    { provider: "ollama", resolvedId: localName, contextWindow: 65_536 },
  ]);
  assert.deepEqual(providers.find(({ id }) => id === "ollama"), {
    id: "ollama", qualifier: "ollama:", enabled: true, endpointId: selected.endpointId, snapshotRevision: revision,
  });
  assert.ok(!json.stdout.includes(address));
  assert.ok(Buffer.byteLength(json.stdout) <= 256 * 1024);
  assert.doesNotMatch(json.stdout, excluded);
  assert.ok(!json.calls.some(call => call.startsWith("Ollama install check")));

  const text = await run(["models"]);
  assert.match(text.stdout, /ollama:fixture\/local:q4.*context 65536/);
  assert.doesNotMatch(text.stdout, excluded);
  assert.doesNotMatch(text.stdout, /not installed|Subswitch found no Ollama/);
  assert.ok(!text.calls.some(call => call.startsWith("Ollama install check")));
  for (const { calls } of [json, text]) {
    assert.ok(calls.includes(`fs.readSync ${selected.path}`));
    assert.ok(!calls.some(call => call.endsWith(` ${otherFile.path}`)));
  }
});

it("reports no rows for unsafe or invalid snapshots", async t => {
  const { run, address, directory } = await fixture(t);
  const { path, endpointId } = await save(directory, address);
  await chmod(path, 0o644);
  const unsafe = await run(picker);
  await chmod(path, 0o600);
  const invalidName = "invalid name with spaces";
  await writeFile(path, JSON.stringify({ schemaVersion: 1, address, endpointId, serverVersion: doctorVersion, revision,
    evidence: [doctorEvidence(address, localName), doctorEvidence(address, invalidName)] }));
  const invalid = await run(picker);
  for (const { stdout } of [unsafe, invalid]) {
    const { families, providers } = schema.parse(JSON.parse(stdout));
    assert.deepEqual(families.filter(row => row.provider === "ollama"), []);
    assert.equal(providers.find(row => row.id === "ollama")?.["snapshotRevision"], null);
    assert.ok(!stdout.includes(invalidName));
  }
});

it("shows the install page or explains how the relay fills an empty list", async t => {
  const { run, address, directory } = await fixture(t);
  const missing = await run(["models"]);
  assert.match(missing.stdout, /Subswitch found no Ollama that it can start\. To install Ollama, go to https:\/\/ollama\.com\/download/);
  assert.ok(missing.calls.some(call => call.startsWith("Ollama install check")));
  const empty = await run(["models"], "present");
  assert.match(empty.stdout, /The relay fills this list after it reads the local server\./);
  assert.doesNotMatch(empty.stdout, /not installed|Subswitch found no Ollama/);
  await save(directory, address, []);
  const blocked = await run(["models"]);
  assert.match(blocked.stdout, /No usable saved Ollama models\. Run subswitch doctor\./);
  assert.doesNotMatch(blocked.stdout, /The relay fills this list/);
  assert.doesNotMatch(blocked.stdout, /Subswitch found no Ollama/);
});

it("does not access the snapshot or check for an install when Ollama is off", async t => {
  const { run, address, directory } = await fixture(t, false);
  await save(directory, address);
  const json = await run(picker);
  const { providers, families } = schema.parse(JSON.parse(json.stdout));
  assert.equal(providers.find(row => row.id === "ollama")?.["enabled"], false);
  assert.deepEqual(families.filter(row => row.provider === "ollama"), []);
  assert.deepEqual(json.calls, ["preload"]);
  const text = await run(["models"]);
  assert.doesNotMatch(text.stdout, /ollama:|Ollama is not installed|Subswitch found no Ollama/);
  assert.deepEqual(text.calls, ["preload"]);
});

for (const enabled of [false, true]) {
  it(`reports the saved local count in the serve banner with Ollama ${enabled ? "on" : "off"}`, async t => {
    const endpoint = await doctorEndpoint(t, (_req, res) => res.end());
    const { address } = endpoint;
    const relay = await startRelayChild({ config: { providers: { ollama: { address, enabled } } },
      recordFsUnder: "xdg-cache/subswitch", env: { SUBSWITCH_TEST_OLLAMA_INSTALL: "absent",
        SUBSWITCH_TEST_OLLAMA_PORT_REFUSE: address.split(":").at(-1) },
      prepare: async folders => { await save(join(folders.cacheHome, "subswitch"), address); },
    });
    t.after(relay.cleanup);
    await relay.waitFor("run `subswitch doctor` to verify setup");
    assert.match(relay.stderr, enabled ? /ollama\s+1 model\s+→ local/ : /ollama\s+0 models\s+\(not turned on\)/);
    const calls = await readExecLog(relay.folders);
    const installOrStart = calls.filter(call => /^(?:Ollama install check|spawn|exec|fork)/.test(call));
    assert.deepEqual(installOrStart, []);
    if (!enabled) assert.deepEqual(calls.filter(call => call.includes("/ollama-")), []);
    // The active runtime tries its first refresh. The recorder refuses that call.
    assert.deepEqual(calls.filter(call => call.startsWith("network")), enabled ? ["network Ollama fixture"] : []);
    assert.equal(endpoint.connections, 0);
  });
}
