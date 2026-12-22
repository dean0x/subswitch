import assert from "node:assert/strict";
import { link, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { cliChildFolders, offlineDoctorConfig, readExecLog, runCliChild } from "../helpers/cli-child.js";
import { writeFakeCursorAgent } from "../helpers/cursor-fake-agent.js";
import { startRelayChild } from "../helpers/relay-child.js";

const scenario = {
  "--version": { stdout: "2026.11.29 Fixture build\n" },
  status: { stdout: "Unparsed fixture status\n" },
  models: { stdout: "Available models\n\ncomposer-2.5 - ​Fixture label\nclaude-opus-5-5-max - Fixture paid label\ncursor-grok-4.5-high - Fixture label\nclaude-opus-5-5-high - Fixture paid label\nunknown-model - Fixture label\n\nTip: Fixture tip\n" },
};

const paidOnlyCatalog = "Available models\n\nclaude-opus-5-5-max - Fixture paid label\nclaude-opus-5-5-high - Fixture paid label\nunknown-model - Fixture label\n\nTip: Fixture tip\n";

const setup = async (t: TestContext, catalog = scenario.models.stdout) => {
  const folders = await cliChildFolders();
  t.after(() => rm(folders.home, { recursive: true, force: true }));
  const binaryPath = await writeFakeCursorAgent(folders.home, { ...scenario, models: { stdout: catalog } });
  return { folders, binaryPath, state: join(folders.cacheHome, "subswitch") };
};

const options = (path: string, watch: string) => ({
  env: { PATH: path, NO_COLOR: "1", SUBSWITCH_TEST_CURSOR_FAKE: "1", SUBSWITCH_LIMIT_RECORDING: "0" },
  recordFsUnder: watch,
});

const modelLine = (stdout: string): string => {
  const rows = stdout.split("\n").filter((line) => /^\s+cursor:/.test(line));
  assert.equal(rows.length, 1, "Show exactly one Cursor summary");
  return rows.join("");
};

for (const command of ["doctor", "models"] as const) {
  it(`${command} probes neither PATH nor Cursor folders before opt-in`, async (t) => {
    const { folders, binaryPath } = await setup(t);
    const candidate = join(folders.cacheHome, "agent");
    await mkdir(folders.cacheHome);
    await link(binaryPath, candidate);
    const opts = options(folders.cacheHome, folders.cacheHome);
    await writeFile(folders.configFile, JSON.stringify(await offlineDoctorConfig({ providers: { ollama: { enabled: false } } })));
    const absent = await runCliChild(folders, [command], opts);
    const calls = await readExecLog(folders);
    assert.deepEqual(calls.filter((line) => line !== "execFile /usr/bin/security"), ["preload"]);

    // The preload refuses the hard link as an executable. It still records discovery.
    await writeFile(folders.execLog, "");
    await writeFile(folders.configFile, JSON.stringify(await offlineDoctorConfig({ providers: { cursor: {} } })));
    await runCliChild(folders, [command], opts);
    const optedIn = await readExecLog(folders);
    assert.ok(optedIn.includes(`fs.lstatSync ${candidate}`), "Record PATH discovery with the block");
    assert.ok(optedIn.includes(`fs/promises.mkdir ${join(folders.cacheHome, "subswitch", "cursor-cwd")}`));
    assert.ok(optedIn.includes(`spawn ${candidate}`), "Record the refused start with the block");
    if (command === "models") {
      assert.match(modelLine(absent.stdout), /cursor:<model-id>.*auto \(no block\)$/);
    }
  });
}

it("serve waits for a valid Cursor turn before lookup and folder setup", async () => {
  for (const active of [false, true]) {
    const relay = await startRelayChild({
      config: { providers: active ? { cursor: {} } : {} },
      env: (folders) => options(folders.cacheHome, folders.cacheHome).env,
      recordFsUnder: "xdg-cache",
      prepare: async (folders) => {
        await mkdir(folders.cacheHome);
        await link(await writeFakeCursorAgent(folders.home), join(folders.cacheHome, "agent"));
      },
    });
    try {
      await relay.waitFor("run `subswitch doctor`");
      const send = (path: string, model: string) => fetch(`http://127.0.0.1:${relay.port}${path}`, {
        method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(3000),
        body: JSON.stringify({ model, max_tokens: 16, messages: [{ role: "user", content: "Fixture" }] }),
      });
      const health = await fetch(`http://127.0.0.1:${relay.port}/__subswitch/health`, { signal: AbortSignal.timeout(3000) });
      assert.equal(health.status, 200);
      await health.text();
      const count = await send("/v1/messages/count_tokens", "cursor:composer-2.5");
      assert.equal(count.status, 200);
      assert.match(await count.text(), /^\{"input_tokens":[1-9][0-9]*\}$/);
      const paid = await send("/v1/messages", "cursor:claude-opus-5-5-max");
      assert.equal(paid.status, 400);
      assert.match(await paid.text(), /not in the Cursor base pool/);

      const discovery = `fs.lstatSync ${join(relay.folders.cacheHome, "agent")}`;
      const workspace = `fs/promises.mkdir ${join(relay.folders.cacheHome, "subswitch", "cursor-cwd")}`;
      const before = await readExecLog(relay.folders);
      assert.ok(!before.includes(discovery));
      assert.ok(!before.includes(workspace));
      assert.ok(before.every((line) => !line.includes("spawn ")));

      const firstTurn = await send("/v1/messages", "cursor:composer-2.5");
      // The preload never starts the hard link. Only lookup and folder setup can succeed.
      assert.equal(firstTurn.status, 503);
      await firstTurn.text();
      const after = await readExecLog(relay.folders);
      assert.ok(after.includes(discovery));
      assert.ok(after.includes(workspace));
      assert.doesNotMatch(relay.stderr + relay.stdout, /cursor[^\n]*https?:\/\//i);
    } finally {
      await relay.cleanup();
    }
  }
});

for (const args of [["doctor"], ["serve", "--detach"]]) {
  it(`${args[0]} refuses a Cursor block in a project file before any Cursor lookup`, async (t) => {
    const { folders, binaryPath, state } = await setup(t);
    await writeFile(join(folders.home, "subswitch.config.json"), JSON.stringify({ providers: { cursor: { binaryPath } } }));
    const opts = options(folders.home, state);
    const result = await runCliChild(folders, args, { ...opts, env: { ...opts.env, SUBSWITCH_CONFIG: "" } });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /providers\.cursor not allowed in project configuration/);
    assert.deepEqual(await readExecLog(folders), ["preload"]);
  });
}

it("reads the fake catalog once per doctor or models invocation from the neutral folder", async (t) => {
  const { folders, binaryPath, state } = await setup(t);
  const linkPath = join(folders.home, "cursor-link");
  await symlink(binaryPath, linkPath);
  const opts = options(folders.home, state);
  const configure = async (cursor: { readonly allowPaidModels?: boolean }) => writeFile(folders.configFile,
    JSON.stringify(await offlineDoctorConfig({ providers: { cursor: { binaryPath: linkPath, ...cursor } } })));

  await configure({});
  const doctor = await runCliChild(folders, ["doctor"], opts);
  assert.ok(doctor.stdout.includes(binaryPath));
  assert.ok(!doctor.stdout.includes(linkPath));
  assert.match(doctor.stdout, /cursor sign-in: +WARN .*unknown/);
  const base = await runCliChild(folders, ["models"], opts);
  assert.equal(base.code, 0);
  assert.match(modelLine(base.stdout), /cursor:<model-id>.*base pool only.*base pool: cursor:composer-2\.5, cursor:cursor-grok-4\.5-high$/);
  assert.doesNotMatch(base.stdout, /paid:|cursor:claude-opus-5-5-max|cursor:claude-opus-5-5-high|unknown-model|Fixture/);
  await configure({ allowPaidModels: true });
  const paid = await runCliChild(folders, ["models"], opts);
  assert.equal(paid.code, 0);
  assert.match(modelLine(paid.stdout),
    /paid models allowed.*base pool: cursor:composer-2\.5, cursor:cursor-grok-4\.5-high; paid: cursor:claude-opus-5-5-max, cursor:claude-opus-5-5-high.*can incur charges/);
  assert.doesNotMatch(base.stdout + paid.stdout, /providers\.cursor\.allowPaidModels/);
  assert.doesNotMatch(doctor.stdout + doctor.stderr + paid.stdout, /Fixture|Unparsed/);

  const trace = await readFile(join(folders.home, "trace.jsonl"), "utf8");
  assert.deepEqual([...trace.matchAll(/"kind":"([^"]+)"/g)].map(([, kind]) => kind), ["--version", "status", "models", "models", "models"]);
  assert.deepEqual([...trace.matchAll(/"cwd":"([^"]+)"/g)].map(([, cwd]) => cwd),
    Array<string>(5).fill(join(state, "cursor-cwd")));
});

it("lists only the paid group when the catalog has only paid models and the user opts in", async (t) => {
  const { folders, binaryPath, state } = await setup(t, paidOnlyCatalog);
  const cursor = { binaryPath, allowPaidModels: true };
  await writeFile(folders.configFile, JSON.stringify(await offlineDoctorConfig({ providers: { cursor } })));
  const result = await runCliChild(folders, ["models"], options(folders.home, state));
  assert.equal(result.code, 0);
  assert.match(modelLine(result.stdout),
    /paid models allowed; paid: cursor:claude-opus-5-5-max, cursor:claude-opus-5-5-high \(can incur charges\)$/);
  assert.doesNotMatch(result.stdout, /base pool:/);
});

it("lists no eligible models when the catalog has only paid models and the policy refuses them", async (t) => {
  const { folders, binaryPath, state } = await setup(t, paidOnlyCatalog);
  const cursor = { binaryPath, allowPaidModels: false };
  await writeFile(folders.configFile, JSON.stringify(await offlineDoctorConfig({ providers: { cursor } })));
  const result = await runCliChild(folders, ["models"], options(folders.home, state));
  assert.equal(result.code, 0);
  assert.match(modelLine(result.stdout), /base pool only; no eligible models listed$/);
  assert.doesNotMatch(result.stdout, /claude-opus-5-5-max|claude-opus-5-5-high/);
});

it("fails doctor before a spawn when the Cursor neutral folder is not private", async (t) => {
  const { folders, binaryPath, state } = await setup(t);
  await mkdir(state, { recursive: true, mode: 0o700 });
  await symlink(folders.home, join(state, "cursor-cwd"));
  await writeFile(folders.configFile, JSON.stringify(await offlineDoctorConfig({ providers: { cursor: { binaryPath } } })));
  const doctor = await runCliChild(folders, ["doctor"], options(folders.home, state));
  assert.equal(doctor.code, 1);
  assert.match(doctor.stdout, /cursor\.binary: +FAIL .*Subswitch could not use a private Cursor state folder\./);
  assert.ok((await readExecLog(folders)).every((line) => !line.includes("spawn ")));
});
