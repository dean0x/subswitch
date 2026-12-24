import assert from "node:assert/strict";
import { mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { it, type TestContext } from "node:test";
import { BOOT_LOG_NAME, classifyRelay } from "../../src/relay-record.js";
import { cliChildFolders, cliChildFoldersAt, offlineDoctorConfig, runCliChild, type CliChildFolders } from "../helpers/cli-child.js";
import { bodyOf, bounded, cli, launch as startWithArgs, scratchHome } from "../helpers/relay-handover-process.js";
import { startRelayChild } from "../helpers/relay-child.js";
import { launch, log, state } from "../helpers/relay-lifecycle.js";
import { reserveTestPort } from "../helpers/test-port.js";

const lineFor = (port: number) => `openai_base_url = "http://127.0.0.1:${port}/codex/v1"`;
const configFile = (folders: CliChildFolders) => join(folders.home, ".codex", "config.toml");
const copyOf = (file: string) => `${file}.subswitch-backup-1`;
const untouched = '# private-fixture-comment\nmodel = "openai-fixture"\n';
const saved = "https://api.openai.com/v1/earlier-fixture";
const providerConfig = { logLevel: "error", codexIngress: { apiBaseUrl: saved } };
const repairEvent = /\bevent=codex_config_/;
const posix = { skip: process.platform === "win32" };

async function seed(folders: CliChildFolders, port: number, mode = 0o600) {
  const file = configFile(folders);
  await mkdir(dirname(file), { mode: 0o700 });
  await writeFile(file, `${lineFor(port)}\n${untouched}`, { mode });
  return file;
}

async function reply(port: number, upgrade = false): Promise<readonly [number | undefined, string]> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/codex/v1/responses", agent: false,
      signal: AbortSignal.timeout(5_000), ...(upgrade ? { headers: { Connection: "Upgrade", Upgrade: "websocket" } } : {}),
    }, res => { void bodyOf(res).then(body => resolve([res.statusCode, body]), reject); });
    req.once("error", reject);
    req.end();
  });
}

function noPrivateContent(text: string) {
  assert.doesNotMatch(text, /private-fixture-comment|openai-fixture|earlier-fixture|EACCES|EPERM|EROFS/);
}

it("restores the earlier address before health and reports one private copy", posix, async t => {
  const relay = await launch(t, { config: providerConfig, prepare: async (folders, port) => { await seed(folders, port); } });
  await relay.waitFor("subswitch ready");
  assert.equal((await classifyRelay(relay.port, { home: relay.folders.home })).kind, "verified");
  const file = configFile(relay.folders);
  assert.equal(await readFile(file, "utf8"), `openai_base_url = "${saved}"\n${untouched}`);
  assert.equal(await readFile(copyOf(file), "utf8"), `${lineFor(relay.port)}\n${untouched}`);
  assert.equal((await stat(copyOf(file))).mode & 0o777, 0o600);
  assert.deepEqual(relay.stderr.split("\n").filter(line => line.includes("Copy of the old file:")), [
    `subswitch: Subswitch no longer gives Claude models to the Codex CLI. It put your earlier address back in ${file}. Copy of the old file: ${copyOf(file)}. Restart Codex. If a Codex agent file names a Claude model, change it to an OpenAI model.`,
  ]);
  for (const upgrade of [false, true]) {
    const [status, body] = await reply(relay.port, upgrade);
    assert.equal(status, upgrade ? 426 : 400);
    assert.match(body, /run: subswitch doctor/);
    assert.ok(!body.includes(file));
  }
  noPrivateContent(relay.stderr);
});

it("keeps a real read-only file, gives exact advice, and stops with code zero", posix, async t => {
  const relay = await launch(t, { config: providerConfig, prepare: async (folders, port) => { await seed(folders, port, 0o400); } });
  await relay.waitFor("subswitch ready");
  assert.equal((await classifyRelay(relay.port, { home: relay.folders.home })).kind, "verified");
  const file = configFile(relay.folders);
  const exact = lineFor(relay.port);
  assert.equal(await readFile(file, "utf8"), `${exact}\n${untouched}`);
  assert.deepEqual(await readdir(dirname(file)), ["config.toml"]);
  assert.ok(relay.stderr.includes(`It did not change ${file}. If the file has this line, remove it: ${exact}.`));
  for (const upgrade of [false, true]) {
    const [status, body] = await reply(relay.port, upgrade);
    assert.equal(status, upgrade ? 426 : 400);
    assert.ok(body.includes(JSON.stringify(`remove this line from ${file}: ${exact}`).slice(1, -1)));
    noPrivateContent(body);
  }
  noPrivateContent(relay.stderr);
  await relay.cleanup();
  assert.deepEqual(await relay.exited, [0, null]);
});

it("repairs at a foreground start that can not write its relay record", posix, async t => {
  const relay = await launch(t, { config: providerConfig, prepare: async (folders, port) => {
    await seed(folders, port);
    await mkdir(join(folders.home, "other-cache"), { mode: 0o700 });
    await symlink(join(folders.home, "other-cache"), join(folders.home, ".cache"));
  } });
  await relay.waitFor("subswitch ready");
  assert.match(relay.stderr, /relay record unavailable/);
  const file = configFile(relay.folders);
  assert.equal(await readFile(file, "utf8"), `openai_base_url = "${saved}"\n${untouched}`);
  assert.equal(relay.stderr.split("\n").filter(line => line.includes(`Copy of the old file: ${copyOf(file)}`)).length, 1);
});

it("names both possible lines in the local reply if the config does not parse", posix, async t => {
  const relay = await startRelayChild({
    env: { NO_COLOR: "1", SUBSWITCH_LIMIT_RECORDING: "0" },
    prepare: async (folders, port) => {
      const file = await seed(folders, port);
      await writeFile(file, `${lineFor(port)}\n${untouched}[invalid\n`);
    },
  });
  t.after(relay.cleanup);
  await relay.waitFor("subswitch ready");
  const file = configFile(relay.folders);
  assert.equal(await readFile(file, "utf8"), `${lineFor(relay.port)}\n${untouched}[invalid\n`);
  for (const upgrade of [false, true]) {
    const [status, body] = await reply(relay.port, upgrade);
    assert.equal(status, upgrade ? 426 : 400);
    const message: string = JSON.parse(body).error.message;
    assert.ok(message.includes(file));
    assert.ok(message.includes(lineFor(relay.port)));
    assert.ok(message.includes(`openai_base_url = "http://127.0.0.1:${relay.port}/codex/backend-api/codex"`));
    noPrivateContent(body);
  }
});

it("does not show a path with a control character in stderr or in the local reply", posix, async t => {
  const badName = "unprintable\nfixture";
  const relay = await startRelayChild({
    env: folders => ({ CODEX_HOME: join(folders.home, badName), NO_COLOR: "1", SUBSWITCH_LIMIT_RECORDING: "0" }),
    prepare: async (folders, port) => {
      const home = join(folders.home, badName);
      await mkdir(home, { mode: 0o700 });
      await writeFile(join(home, "config.toml"), `${lineFor(port)}\n${untouched}`, { mode: 0o400 });
    },
  });
  t.after(relay.cleanup);
  await relay.waitFor("subswitch ready");
  assert.match(relay.stderr, /It did not change the Codex configuration file/);
  const [, body] = await reply(relay.port);
  assert.match(body, /run: subswitch doctor/);
  assert.doesNotMatch(relay.stderr + body, /unprintable/);
  noPrivateContent(relay.stderr + body);
});

for (const mode of ["detach", "launchd"] as const) {
  it(`reports a ${mode} repair once in the relay log at error level`, posix, async t => {
    const relay = await launch(t, {
      config: { ...providerConfig, codexIngress: { apiBaseUrl: "https://example.invalid/earlier-fixture" } },
      detach: mode === "detach", env: mode === "launchd" ? { SUBSWITCH_MANAGED_BY: mode } : {},
      prepare: async (folders, port) => { await seed(folders, port); },
    });
    if (mode === "detach") assert.deepEqual(await relay.exited, [0, null]);
    else await relay.waitFor("subswitch ready");
    const live = await classifyRelay(relay.port, { home: relay.folders.home });
    assert.equal(live.kind, "verified");
    if (mode === "detach") {
      assert.equal(relay.stdout, `${live.record.pid}\n`);
      assert.equal(relay.stderr, "");
      assert.doesNotMatch(await readFile(join(state(relay), BOOT_LOG_NAME), "utf8"), /Copy of the old file:|codex_config_/);
    }
    const file = configFile(relay.folders);
    assert.equal(await readFile(file, "utf8"), untouched);
    const lines = (await log(relay)).split("\n").filter(line => repairEvent.test(line));
    assert.equal(lines.length, 1);
    assert.match(lines[0] ?? "", /event=codex_config_changed\b.*copyNumber=1\b/);
    assert.ok(lines[0]?.includes(file));
    assert.match(lines[0] ?? "", /eventType=apiBaseUrl\b/);
    assert.doesNotMatch(relay.stderr, /Copy of the old file:|codex_config_/);
    noPrivateContent(lines.join("\n"));
  });
}

it("does not repair if another listener owns the requested port", posix, async t => {
  const listener = createServer();
  await new Promise<void>((resolve, reject) => listener.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => listener.close(() => resolve())));
  const address = listener.address();
  assert.ok(address && typeof address !== "string");
  const home = await scratchHome(t);
  await writeFile(join(home, "subswitch.config.json"), "{}", { mode: 0o600 });
  const file = await seed(cliChildFoldersAt(home), address.port);
  const relay = startWithArgs(t, home, cli, ["serve", "--port", String(address.port)], false, { mode: "foreground" });
  assert.deepEqual(await bounded(relay.exited, "the relay did not refuse the port"), { code: 1, signal: null });
  assert.match(relay.stderr(), /already in use/);
  assert.equal(await readFile(file, "utf8"), `${lineFor(address.port)}\n${untouched}`);
  assert.deepEqual(await readdir(dirname(file)), ["config.toml"]);
});

it("does not repair after a refused takeover handshake", posix, async t => {
  const { port, release } = await reserveTestPort();
  t.after(release);
  const home = await scratchHome(t);
  await writeFile(join(home, "subswitch.config.json"), "{}", { mode: 0o600 });
  const file = await seed(cliChildFoldersAt(home), port);
  const relay = startWithArgs(t, home, cli, ["serve", "--port", String(port), "--takeover"]);
  relay.child.once("message", () => relay.child.disconnect());
  assert.deepEqual(await bounded(relay.exited, "the relay did not refuse the takeover"), { code: 1, signal: null });
  assert.match(relay.stderr(), /relay takeover refused/);
  assert.equal(await readFile(file, "utf8"), `${lineFor(port)}\n${untouched}`);
  assert.deepEqual(await readdir(dirname(file)), ["config.toml"]);
});

it("adds read-only Codex facts to text doctor without changing the exit or JSON", posix, async (t: TestContext) => {
  const folders = await cliChildFolders();
  t.after(() => rm(folders.home, { recursive: true, force: true }));
  const config = await offlineDoctorConfig();
  const port = config["port"];
  assert.ok(typeof port === "number");
  const otherPort = port === 4141 ? 4142 : 4141;
  await writeFile(folders.configFile, JSON.stringify(config));
  const options = { offlineDarwin: true, env: { NO_COLOR: "1", SUBSWITCH_TEST_DOCTOR_JSON: "darwin" } };
  const baseline = await runCliChild(folders, ["doctor"], options);
  const json = await runCliChild(folders, ["doctor", "--json"], options);
  const file = await seed(folders, port);
  const copy = copyOf(file);
  await writeFile(copy, untouched, { mode: 0o600 });
  const cases = [
    [`${lineFor(port)}\n${untouched}`, [file, lineFor(port), "remove it:"]],
    [`${lineFor(otherPort)}\n${untouched}`, [file, lineFor(otherPort), "another port"]],
    [`[profiles.example]\n${lineFor(port)}\n${untouched}`, [file, lineFor(port), "table"]],
    [untouched, [copy, "Copy"]],
  ] as const;
  for (const [contents, facts] of cases) {
    await writeFile(file, contents);
    const before = await stat(file);
    const result = await runCliChild(folders, ["doctor"], options);
    assert.equal(result.code, baseline.code);
    assert.equal(result.stderr, baseline.stderr);
    const row = result.stdout.split("\n").filter(line => line.startsWith("  Codex configuration:"));
    assert.equal(row.length, 1);
    for (const fact of facts) assert.ok(row[0]?.includes(fact), `Expected doctor to show ${fact}`);
    assert.equal(await readFile(file, "utf8"), contents);
    assert.equal((await stat(file)).mtimeMs, before.mtimeMs);
    assert.equal(await readFile(copy, "utf8"), untouched);
    assert.deepEqual(await readdir(dirname(file)), ["config.toml", "config.toml.subswitch-backup-1"]);
  }
  const after = await runCliChild(folders, ["doctor", "--json"], options);
  assert.deepEqual([after.code, after.stderr], [json.code, json.stderr]);
  const isoTime = /"checkedAt":"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z"/;
  assert.match(after.stdout, isoTime);
  assert.equal(after.stdout.replace(isoTime, ""), json.stdout.replace(isoTime, ""));
});
