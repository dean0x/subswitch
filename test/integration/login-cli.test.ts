import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { createAgyLogin } from "../../src/agy-login.js";
import { prepareAgyWorkspaces } from "../../src/agy-workspace.js";
import { makeRealFsDeps } from "../../src/init.js";
import { parseLoginArgs, runLogin } from "../../src/login.js";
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

it("lists the login syntax and row flags in help", async (t) => {
  const folders = await fixture(t);
  const main = await runCliChild(folders, ["--help"]);
  const login = await runCliChild(folders, ["login", "--help"]);
  assert.equal(main.code, 0);
  assert.match(main.stdout, /login <provider> \[flags\]/);
  assert.equal(login.code, 0);
  assert.match(login.stdout, /agy \[--accept-terms\]/);
  assert.deepEqual(await readExecLog(folders), ["preload", "preload"]);
});

it("refuses a login argument outside the provider row without echoing it", async (t) => {
  const folders = await fixture(t);
  const result = await runCliChild(folders, ["login", "agy", "--unexpected-input"]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /agy \[--accept-terms\]/);
  assert.doesNotMatch(result.stderr, /unexpected-input/);
  assert.equal(result.stdout, "");
  assert.deepEqual(await readExecLog(folders), ["preload"]);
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
  assert.match(result.stderr, /--accept-terms/);
  assert.deepEqual(await readExecLog(folders), ["preload"]);

  const control = await runCliChild(folders, ["login", "agy", "--accept-terms"], options);
  assert.equal(control.code, 1);
  assert.match(control.stderr, /Install the Antigravity CLI first/);
  assert.deepEqual(await readExecLog(folders), ["preload", "preload", `fs.openSync ${config}`]);
  assert.equal(await readFile(config, "utf8"), "{}");
});

it("routes agy:neon from the config that login writes after explicit consent", async (t) => {
  const { home, configFile } = await fixture(t);
  const env = { HOME: home, PATH: home, SUBSWITCH_CONFIG: configFile };
  const fake = fakeAgy(home, { prompts: [[{ kind: "text", deltas: ["native fake reply"] }]] }, env);
  t.after(fake.stop);
  const command = parseLoginArgs(["agy", "--accept-terms"], [createAgyLogin((_path, cwd) => fake.runner.checkVersion(cwd))]);
  assert.ok(command.ok && command.value.kind === "login");
  assert.equal(await runLogin(command.value, { home, cwd: home, env, terminal: false, fs: makeRealFsDeps(),
    ask: async () => assert.fail("The flag must not prompt"), pinnedServiceConfig: () => undefined,
    out: () => {}, errOut: assert.fail,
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
  assert.match(result.stderr, /Subswitch could not verify the agy installation/);
  assert.equal(await readFile(folders.configFile, "utf8"), "{}");
  assert.deepEqual(await readExecLog(folders), ["preload"]);
});
