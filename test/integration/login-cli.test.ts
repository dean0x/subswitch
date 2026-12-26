import assert from "node:assert/strict";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { prepareAgyWorkspaces } from "../../src/agy-workspace.js";
import { makeRealFsDeps } from "../../src/init.js";
import { parseLogin, runLogin } from "../../src/login.js";
import { err, ok } from "../../src/result.js";
import { fakeAgy } from "../helpers/agy-fake-acp.js";
import { agyRequest } from "../helpers/agy-relay-fixture.js";
import { cliChildFolders, readExecLog, runCliChild } from "../helpers/cli-child.js";
import { startSubswitch } from "./fake-upstreams.js";

const fixture = async (t: TestContext) => {
  const folders = await cliChildFolders();
  t.after(() => rm(folders.home, { recursive: true }));
  return folders;
};

it("lists login and refuses unknown names, extra arguments and invalid flags without echo", async t => {
  const folders = await cliChildFolders();
  t.after(() => rm(folders.home, { recursive: true, force: true }));
  const help = await runCliChild(folders, ["--help"]);
  assert.equal(help.code, 0);
  for (const name of ["zai", "agy"]) assert.ok(help.stdout.includes(`  login ${name} [--accept-terms]\n`), name);
  assert.ok(help.stdout.includes("  login devin\n"));
  for (const args of [
    ["never-echo-name"], ["zai", "never-echo-extra"], ["zai", "--never-echo-flag"], ["agy", "--never-echo-flag"], ["devin", "--never-echo-flag"],
  ]) {
    const result = await runCliChild(folders, ["login", ...args]);
    assert.equal(result.code, 1);
    assert.equal(result.stderr, "subswitch: Accepted login commands: subswitch login zai [--accept-terms]; "
      + "subswitch login agy [--accept-terms]; subswitch login devin.\n");
    assert.doesNotMatch(result.stderr + result.stdout, /never-echo/);
  }
  assert.equal(await readFile(folders.configFile, "utf8"), "{}");
  assert.deepEqual(await readExecLog(folders), Array.from({ length: 6 }, () => "preload"));
});

it("prints one line for the Devin login and reads no config", async (t) => {
  const folders = await fixture(t);
  const config = join(folders.configHome, "explicit.json");
  await mkdir(folders.configHome);
  await writeFile(config, "not a config");
  const options = { env: { PATH: folders.home, SUBSWITCH_CONFIG: config }, recordFsUnder: folders.configHome };
  for (const args of [["login", "devin"], ["login", "devin", "--accept-terms"]]) {
    const result = await runCliChild(folders, args, options);
    assert.deepEqual([result.code, result.stdout, result.stderr],
      [0, "Nothing to do: this route is on, unless `providers.devin.enabled` is `false`.\n", ""]);
  }
  assert.deepEqual(await readExecLog(folders), ["preload", "preload"]);
  assert.equal(await readFile(config, "utf8"), "not a config");

  const control = await runCliChild(folders, ["login", "agy", "--accept-terms"], options);
  assert.equal(control.code, 1);
  assert.ok((await readExecLog(folders)).includes(`fs.openSync ${config}`), "The record shows a config read");
});

it("requires explicit terms consent on non-TTY input and saves only the opt-in", async t => {
  const folders = await cliChildFolders();
  t.after(() => rm(folders.home, { recursive: true, force: true }));
  const key = "fixture_login_value_123";
  const options = { env: { SUBSWITCH_ZAI_API_KEY: key, SUBSWITCH_TEST_RECORD_NETWORK: "deny" }, offlineDarwin: true };
  const control = await runCliChild(folders, ["--help"], {
    ...options, env: { ...options.env, SUBSWITCH_TEST_RECORD_NETWORK: "control" },
  });
  assert.equal(control.code, 0);
  const networkControl = ["network net.connect", "network tls.connect", "network dns.lookup", "network fetch", "preload"];
  assert.deepEqual(await readExecLog(folders), networkControl);
  const refused = await runCliChild(folders, ["login", "zai"], options);
  assert.equal(refused.code, 1);
  assert.equal(refused.stdout.split("\n").at(-2), "Use a terminal, or use --accept-terms with SUBSWITCH_ZAI_API_KEY.");
  assert.equal(refused.stderr, "");
  assert.equal(await readFile(folders.configFile, "utf8"), "{}");
  const saved = await runCliChild(folders, ["login", "zai", "--accept-terms"], options);
  assert.equal(saved.code, 0);
  const config = await readFile(folders.configFile, "utf8");
  assert.deepEqual(JSON.parse(config), { providers: { zai: { enabled: true, region: "international" } } });
  assert.equal((await stat(folders.configFile)).mode & 0o777, 0o600);
  const log = await readExecLog(folders);
  assert.deepEqual(log, [...networkControl, "preload", "preload"]);
  assert.equal([saved.stdout, saved.stderr, refused.stdout, refused.stderr, config, ...log].some(text => text.includes(key)), false);
});

it("prints the notice but requires explicit consent with pipes", async (t) => {
  const folders = await fixture(t);
  const config = join(folders.configHome, "explicit.json");
  await mkdir(folders.configHome);
  await writeFile(config, "{}");
  const options = { env: { PATH: folders.home, SUBSWITCH_CONFIG: config }, recordFsUnder: folders.configHome };
  const result = await runCliChild(folders, ["login", "agy"], options);
  assert.equal(result.code, 1);
  assert.match(result.stdout, /https:\/\/antigravity\.google\/terms/);
  assert.match(result.stdout, /Use --accept-terms/);
  assert.equal(result.stderr, "");
  assert.deepEqual(await readExecLog(folders), ["preload"]);

  const control = await runCliChild(folders, ["login", "agy", "--accept-terms"], options);
  assert.equal(control.code, 1);
  assert.match(control.stdout, /could not find agy on its PATH\. Install the Antigravity CLI\./);
  assert.deepEqual(await readExecLog(folders), ["preload", "preload", `fs.lstatSync ${folders.configHome}`, `fs.openSync ${config}`]);
  assert.equal(await readFile(config, "utf8"), "{}");
});

it("routes agy:neon from the config that login writes after explicit consent", async (t) => {
  const { home, configFile } = await fixture(t);
  const env = { HOME: home, PATH: home, SUBSWITCH_CONFIG: configFile };
  const fake = fakeAgy(home, { prompts: [[{ kind: "text", deltas: ["native fake reply"] }]] }, env);
  t.after(fake.stop);
  const command = parseLogin(["agy", "--accept-terms"]);
  assert.ok(command.ok);
  const noKeychain = async () => assert.fail("The agy login must not use Keychain");
  assert.equal(await runLogin(command.value, { platform: "darwin", cwd: home, env, isTTY: false, fs: makeRealFsDeps({ privateTarget: true }),
    prompts: async () => assert.fail("The flag must not prompt"), serviceConfigPath: () => undefined, validateConfig: () => true,
    store: noKeychain, readBack: noKeychain, checkAgyVersion: () => fake.runner.checkVersion(home), write: () => {},
  }), 0);
  assert.deepEqual(JSON.parse(await readFile(configFile, "utf8")), { providers: { agy: { enabled: true } } });
  const tracePath = join(home, "trace.jsonl");
  const commands = (text: string) => [...text.matchAll(/"argv":\["([^"\n]+)"\]/g)].map(match => match[1]);
  assert.deepEqual(commands(await readFile(tracePath, "utf8")), ["--version"]);
  const relay = await startSubswitch({}, {
    logger: { log: () => {} },
    reload: { source: { paths: [configFile], load: parse => parse({ configPath: configFile, env }) },
      clock: { monotonic: () => 0 } },
    fetchImpl: async () => assert.fail("An agy turn must not go to a provider over HTTP"),
    providerDeps: { agy: { prepare: async port => {
      const [nodePath, entryPath] = ["/fixture/node", "/fixture/hook.js"] as const;
      const isFile = (path: string) => path === nodePath || path === entryPath;
      const ready = await prepareAgyWorkspaces(home, port, { nodePath, entryPath,
        fileFs: { uid: 100, realpath: path => path, checkExecutable: () => {},
          lstat: path => ({ uid: 100, mode: 0o755, isFile: () => isFile(path), isDirectory: () => !isFile(path) }) },
      });
      return ready.ok ? ok({ stateDir: home, workspaces: ready.value, runner: fake.runner }) : err(ready.error.code);
    } } },
  });
  try {
    const response = await fetch(`${relay.url}/v1/messages`, { method: "POST", signal: t.signal,
      body: JSON.stringify(agyRequest("first turn", false)) });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /native fake reply/);
    const trace = await readFile(tracePath, "utf8");
    assert.deepEqual(commands(trace), ["--version", "--version", "acp"]);
    assert.match(trace, /"kind":"session\/set_model","modelId":"gemini-4-neon-high"/);
  } finally { await relay.close(); }
});

it("accepts the script flag but never starts an unverified launcher", async (t) => {
  const folders = await fixture(t);
  await writeFile(join(folders.home, "agy"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const result = await runCliChild(folders, ["login", "agy", "--accept-terms"], { env: { PATH: folders.home } });
  assert.equal(result.code, 1);
  assert.match(result.stdout, /https:\/\/antigravity\.google\/terms/);
  assert.match(result.stdout, /Subswitch could not verify the agy installation/);
  assert.equal(await readFile(folders.configFile, "utf8"), "{}");
  assert.deepEqual(await readExecLog(folders), ["preload"]);
});
