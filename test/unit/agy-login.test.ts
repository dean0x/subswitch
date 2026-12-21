import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { connect as netConnect, Socket } from "node:net";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { createAgyLogin } from "../../src/agy-login.js";
import { prepareConfigReload } from "../../src/config-reload.js";
import { loadConfig } from "../../src/config.js";
import { makeRealFsDeps } from "../../src/init.js";
import { parseLoginArgs, runLogin, type LoginIo } from "../../src/login.js";
import { noopLogger } from "../../src/logger.js";
import { err, ok } from "../../src/result.js";
import { fakeAgy, type FakeAgyScenario } from "../helpers/agy-fake-acp.js";
import { cliChildFolders } from "../helpers/cli-child.js";

const fixture = async (t: TestContext) => {
  const { home, configFile } = await cliChildFolders();
  t.after(() => rm(home, { recursive: true }));
  const fs = makeRealFsDeps();
  const lines: string[] = [];
  const steps: string[] = [];
  const io: LoginIo = {
    home, cwd: home, env: { HOME: home, SUBSWITCH_CONFIG: configFile, PATH: home }, terminal: true,
    fs: {
      readFile: (...args) => { steps.push(`read:${args[0]}`); return fs.readFile(...args); },
      writeFile: (...args) => { steps.push(`write:${args[0]}`); return fs.writeFile(...args); },
    },
    out: line => { steps.push("out"); lines.push(line); }, errOut: line => { steps.push("err"); lines.push(line); },
    ask: async () => { steps.push("ask"); return " yEs "; },
    pinnedServiceConfig: () => undefined,
  };
  type VersionCheck = NonNullable<Parameters<typeof createAgyLogin>[0]>;
  const defaultCheck: VersionCheck = async path => {
    steps.push(`check:${path ?? "PATH"}`);
    return ok({ layout: "native", binaryPath: "/mock/bin/agy", version: "1.6.1" });
  };
  return { io, lines, steps, home, configFile, run: (useFlag: boolean, deps: Partial<LoginIo> = {}, check = defaultCheck) => {
    const command = parseLoginArgs(useFlag ? ["agy", "--accept-terms"] : ["agy"], [createAgyLogin(check)]);
    assert.ok(command.ok && command.value.kind === "login");
    return runLogin(command.value, { ...io, ...deps });
  } };
};

it("prints the terms risk and data flow before the question and the version check", async (t) => {
  const f = await fixture(t);
  assert.equal(await f.run(false), 0);
  assert.deepEqual(f.steps.slice(0, 4), ["out", "ask", `read:${f.configFile}`, "check:PATH"]);
  const notice = f.lines[0];
  assert.ok(notice);
  for (const text of ["unmodified agy", "ACP", "a proxy", "your agy account", "Claude Code request text", "CLAUDE.md",
    "tool descriptions", "tool results", "Google through agy", "hooks and MCP servers", "https://antigravity.google/terms"]) {
    assert.ok(notice.includes(text), text);
  }
});

for (const [label, answer] of [["no", "no"], ["partial yes", "y"], ["empty input", ""], ["EOF or cancel", undefined]] as const) {
  it(`changes nothing after ${label}`, async (t) => {
    const f = await fixture(t);
    assert.equal(await f.run(false, { ask: async () => { f.steps.push("ask"); return answer; } }), 1);
    assert.deepEqual(f.steps, ["out", "ask", "out"]);
    assert.equal(f.lines[1], "Nothing changed.");
    assert.equal(await readFile(f.configFile, "utf8"), "{}");
  });
}

it("starts no check without a terminal and does not read the config", async (t) => {
  const f = await fixture(t);
  assert.equal(await f.run(false, { terminal: false }), 1);
  assert.deepEqual(f.steps, ["out", "err"]);
  assert.match(f.lines[1] ?? "", /--accept-terms/);
  assert.equal(await readFile(f.configFile, "utf8"), "{}");
});

it("refuses a missing agy without an opt-in", async (t) => {
  const f = await fixture(t);
  assert.equal(await f.run(true, {}, async () => err("binary_missing")), 1);
  assert.match(f.lines[1] ?? "", /Install the Antigravity CLI first/);
  assert.equal(await readFile(f.configFile, "utf8"), "{}");
});

for (const [label, scenario, refusal] of [
  ["a sh launcher", { layout: "sh" }, /could not verify the agy installation/],
  ["an env launcher", { layout: "env-node" }, /could not verify the agy installation/],
  ["an old version", { version: "1.6.0\n" }, /1\.6\.1/],
  ["invalid version output", { version: "not-a-version" }, /1\.6\.1/],
] satisfies readonly [string, FakeAgyScenario, RegExp][]) {
  it(`refuses ${label} and leaves the config unchanged`, async (t) => {
    const f = await fixture(t);
    const fake = fakeAgy(f.home, scenario, f.io.env);
    t.after(fake.stop);
    assert.equal(await f.run(true, {}, () => fake.runner.checkVersion(f.home)), 1);
    assert.match(f.lines[1] ?? "", refusal);
    assert.equal(await readFile(f.configFile, "utf8"), "{}");
    if (scenario.layout !== undefined) assert.ok(!(await readdir(f.home)).includes("trace.jsonl"));
  });
}

it("starts only the version check and accesses no network, Keychain or agy files on login", async (t) => {
  const f = await fixture(t);
  const fake = fakeAgy(f.home, {}, f.io.env);
  t.after(fake.stop);
  const network = t.mock.method(globalThis, "fetch", () => assert.fail("Login must not use the network"));
  const connect = t.mock.method(Socket.prototype, "connect", () => assert.fail("Login must not open a socket"));
  const exec = t.mock.method(childProcess, "execFile", () => assert.fail("Login must not call Keychain"));
  syncBuiltinESMExports();
  t.after(() => { exec.mock.restore(); syncBuiltinESMExports(); });
  await writeFile(f.configFile, JSON.stringify({ port: 4421,
    providers: { agy: { enabled: false, binaryPath: "/fixture/agy", holdTimeoutMs: 15_000 } } }));
  assert.equal(await f.run(true, { terminal: false }, (path, home) => {
    assert.equal(path, "/fixture/agy");
    assert.equal(home, f.home);
    return fake.runner.checkVersion(home);
  }), 0);
  const trace = (await readFile(join(f.home, "trace.jsonl"), "utf8")).trim().split("\n");
  assert.equal(trace.length, 1);
  assert.match(trace[0] ?? "", /"argv":\["--version"\]/);
  assert.equal(f.steps.includes("ask"), false);
  assert.equal(network.mock.callCount(), 0);
  assert.equal(connect.mock.callCount(), 0);
  assert.throws(() => netConnect(1, "127.0.0.1"), /Login must not open a socket/);
  assert.equal(connect.mock.callCount(), 1);
  assert.equal(exec.mock.callCount(), 0);
  assert.deepEqual(f.steps.filter(step => /^(read|write):/.test(step)), [
    `read:${f.configFile}`, `read:${f.configFile}`, `write:${f.configFile}`,
  ]);
  assert.deepEqual(JSON.parse(await readFile(f.configFile, "utf8")), {
    port: 4421, providers: { agy: { enabled: true, binaryPath: "/fixture/agy", holdTimeoutMs: 15_000 } },
  });
  assert.equal((await stat(f.configFile)).mode & 0o777, 0o600);
  assert.deepEqual(f.lines.slice(1), [
    `Config: ${JSON.stringify(f.configFile)}`,
    'agy: "/mock/bin/agy" (1.6.1)',
    "Subswitch does not check the agy sign-in. If agy is not signed in, sign in to agy before the first agy: turn.",
    "Run `subswitch doctor` to check the route.",
    "A relay that loads this file turns the route on at its next reload.",
  ]);
});

it("turns a route on at the next reload of the file it changes", async (t) => {
  const f = await fixture(t);
  const prepared = prepareConfigReload({ paths: [f.configFile], load: parse => parse({ configPath: f.configFile, env: {} }) });
  assert.ok(prepared.ok);
  const status = (result: typeof prepared.value.initial) => result.config.providers.agy.optedIn;
  let now = 0;
  const current = prepared.value.watch({ clock: { monotonic: () => now }, logger: noopLogger,
    initialSnapshot: status(prepared.value.initial), build: next => ok(status(next)) });
  assert.equal(current(), false);
  assert.equal(await f.run(true), 0);
  now = 1_000;
  assert.equal(current(), true);
  assert.equal(loadConfig({ configPath: f.configFile, env: {} }).ok, true);
});

it("keeps the user's edit if the config changes during the version check", async (t) => {
  const f = await fixture(t);
  const edit = '{"port":4421}';
  assert.equal(await f.run(true, {}, async () => {
    await writeFile(f.configFile, edit);
    return ok({ layout: "native", binaryPath: "/mock/bin/agy", version: "1.6.1" });
  }), 1);
  assert.equal(await readFile(f.configFile, "utf8"), edit);
});

it("names both paths if the installed macOS service uses another file", async (t) => {
  const f = await fixture(t);
  const pinned = join(f.home, "pinned.json");
  assert.equal(await f.run(true, { pinnedServiceConfig: () => pinned }), 0);
  assert.equal(f.lines.at(-1), `The macOS service uses ${JSON.stringify(pinned)}, not ${JSON.stringify(f.configFile)}.`);
});
