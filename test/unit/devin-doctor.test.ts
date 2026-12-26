import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { loadConfig } from "../../src/config.js";
import { devinErrorReply } from "../../src/devin-errors.js";
import { runDoctor } from "../../src/doctor.js";
import { liveDevinRunner } from "../../src/server.js";
import { cliChildFolders } from "../helpers/cli-child.js";
import { prepareDevinFake } from "../helpers/devin-fake-acp.js";

const system = "/Library/Application Support/Devin/system.json";
const terms = "You turned this route on without the login step. Cognition can suspend your Devin account without notice. Run `subswitch login devin` to read the terms.";
const current = "2026-12-22";
const fixture = async (t: TestContext, scenario = "leg:plain", managed = false) => {
  const { home, configFile } = await cliChildFolders();
  t.after(() => fsPromises.rm(home, { recursive: true, force: true }));
  const fake = await prepareDevinFake(home, scenario);
  const stateDir = join(home, "state"), starts: { args: string; cwd: string }[] = [];
  const presence = t.mock.method(fsPromises, "lstat", async (path: Parameters<typeof fsPromises.lstat>[0]) =>
    path === system && managed ? fsPromises.stat(home) : path === system ? fsPromises.stat(join(home, "missing")) : lstat(path));
  const opens: string[] = [];
  const noOpen = (path: unknown) => { if (path === system) { opens.push(system); assert.fail("Do not open the system file"); } };
  t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => { noOpen(args[0]); return openSync(...args); });
  t.mock.method(fsPromises, "open", (...args: Parameters<typeof fsPromises.open>) => { noOpen(args[0]); return open(...args); });
  t.mock.method(fsPromises, "readFile", (...args: Parameters<typeof fsPromises.readFile>) => { noOpen(args[0]); return readFile(...args); });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const env = { HOME: home, PATH: fake.path, XDG_DATA_HOME: join(home, "data") };
  return { home, stateDir, starts, presence, opens, binary: join(fake.path, "devin"),
    removePrograms() { env.PATH = join(home, "no-programs"); }, async run(devin?: object) {
    await fsPromises.writeFile(configFile, JSON.stringify({ providers: { ...(devin === undefined ? {} : { devin }),
      codex: { authFile: join(home, "absent-auth") }, ollama: { enabled: false } } }));
    const loaded = loadConfig({ configPath: configFile, env });
    assert.ok(loaded.ok);
    const lines: string[] = [];
    const exit = await runDoctor(loaded.value.config, configFile, true, {
      color: false, write: line => lines.push(line), readAuthFile: async () => JSON.stringify({ tokens: { access_token: randomUUID(), refresh_token: randomUUID() } }),
      httpGet: async () => ({ ok: true, status: 200, body: '{"name":"subswitch","version":"fixture"}' }),
      tlsConnect: async () => ({ kind: "reachable" }), listAgentFiles: async () => [], readTextFile: async () => "",
      devin: { stateDir, runner: path => liveDevinRunner(path, { home, env, spawn: (file, args, options) => {
        starts.push({ args: args.join(" "), cwd: options.cwd });
        assert.notEqual(options.env["HOME"], home);
        assert.equal(options.env["XDG_DATA_HOME"], env.XDG_DATA_HOME);
        return fake.spawn(file, args, options);
      } }) },
    });
    return { exit, lines, rows: lines.map(line => line.trim()).filter(line => /^devin[ .]/.test(line)) };
  } };
};
const { openSync } = fs;
const { lstat, open, readFile } = fsPromises;

for (const [scenario, status, exit] of [["leg:plain", "signed in", 0], ["leg:status-out", "signed out", 1],
  ["leg:status-unknown", "unknown", 0], ["leg:status-wide", "unknown", 0],
  ["leg:status-combined", "unknown", 0], ["leg:status-nonzero", "signed in", 0], ["leg:status-hang", "unknown", 0]] as const) {
  it(`TP-33 TP-34 reads only the capped first line: ${scenario}`, async t => {
    const f = await fixture(t, scenario);
    const rawStatus = /private-status@example\.invalid|FAKE-DEVIN|fixture-account-marker|Logged in|Not logged in\./i;
    let leaked = false;
    for (const stream of [process.stdout, process.stderr]) {
      const write = stream.write;
      t.mock.method(stream, "write", (chunk: string | Uint8Array, ...args: unknown[]) => {
        if (rawStatus.test(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString())) { leaked = true; return true; }
        return Reflect.apply(write, stream, [chunk, ...args]);
      });
    }
    const start = performance.now();
    const r = await f.run({ enabled: true, termsNotice: current });
    assert.equal(leaked, false, "Do not write CLI output directly to a stream");
    assert.equal(r.exit, exit);
    const text = r.lines.join("\n");
    assert.match(r.rows.find(line => line.startsWith("devin sign-in:")) ?? "", new RegExp(status));
    assert.doesNotMatch(text, rawStatus);
    assert.deepEqual(f.starts.map(s => s.args), ["--version", "auth status --process-model in-process"]);
    for (const { cwd } of f.starts) {
      assert.ok(cwd.startsWith(`${f.stateDir}/devin/commands/`));
      await assert.rejects(fsPromises.access(cwd), { code: "ENOENT" });
    }
    assert.notEqual(f.starts[0]?.cwd, f.starts[1]?.cwd);
    if (scenario === "leg:status-hang") assert.ok(performance.now() - start < 6_000);
  });
}

const systemChecks = (f: Awaited<ReturnType<typeof fixture>>) => f.presence.mock.calls.filter(call => call.arguments[0] === system).length;
const noProbe = async (f: Awaited<ReturnType<typeof fixture>>) => {
  assert.equal(f.starts.length, 0);
  assert.equal(systemChecks(f), 0);
  await assert.rejects(fsPromises.stat(f.stateDir), { code: "ENOENT" });
};

it("TP-154 gives one off row and does not start or probe Devin", async t => {
  const f = await fixture(t);
  for (const block of [{ enabled: false }, { enabled: false, binaryPath: f.binary }]) {
    const r = await f.run(block);
    assert.equal(r.rows.length, 1);
    assert.match(r.rows[0] ?? "", /not turned on \(set `providers\.devin\.enabled` to `true`\)/);
    assert.equal(r.exit, 0);
    await noProbe(f);
  }
});

for (const [name, arrange, found] of [
  ["a program", async () => {}, "program found; sign-in not checked"],
  ["no program", async (f: Awaited<ReturnType<typeof fixture>>) => f.removePrograms(), devinErrorReply({ code: "binary_missing" }).text],
  ["an unverified program", async (f: Awaited<ReturnType<typeof fixture>>) => fsPromises.chmod(f.binary, 0o777),
    devinErrorReply({ code: "launcher_unverified" }).text],
] as const) {
  it(`in auto with ${name}, checks only the program layout and keeps the exit code`, async t => {
    const f = await fixture(t);
    await arrange(f);
    const r = await f.run();
    assert.deepEqual(r.rows.map(row => row.replace(/:\s+/, ": ")), [`devin auth: auto (no block); ${found}`]);
    assert.equal(r.exit, 0);
    await noProbe(f);
  });
}

it("a block with no enabled key keeps the full check, and no program fails the check", async t => {
  const f = await fixture(t);
  const found = await f.run({});
  assert.deepEqual(f.starts.map(s => s.args), ["--version", "auth status --process-model in-process"]);
  assert.equal(found.exit, 0);
  f.removePrograms();
  const missing = await f.run({});
  assert.ok(missing.rows.some(line => line.startsWith("devin version:") && line.includes("FAIL")));
  assert.equal(missing.exit, 1);
});

for (const [code, scenario] of [["binary_missing", "leg:plain"], ["launcher_unverified", "leg:plain"],
  ["version_unsupported", "leg:old-version"], ["version_unsupported", "leg:bad-version"],
  ["version_unsupported", "leg:wide-version"], ["state_in_repository", "leg:plain"]] as const) {
  it(`TP-107 TP-178 shows the request refusal in the ${code} row (${scenario})`, async t => {
    const f = await fixture(t, scenario);
    const binaryPath = code === "binary_missing" ? join(f.home, "missing") : f.binary;
    if (code === "launcher_unverified") await fsPromises.chmod(f.binary, 0o777);
    if (code === "state_in_repository") await fsPromises.mkdir(join(f.stateDir, ".git"), { recursive: true });
    const r = await f.run({ enabled: true, termsNotice: current, binaryPath });
    const label = code === "state_in_repository" ? "devin state:" : "devin version:";
    const error = code === "version_unsupported" ? devinErrorReply({ code, layout: "curl" }) : devinErrorReply({ code });
    assert.ok(r.rows.find(line => line.startsWith(label))?.includes(error.text));
    assert.equal(r.exit, 1);
    assert.deepEqual(f.starts.map(s => s.args), code === "version_unsupported" ? ["--version"] : []);
  });
}

it("TP-141 TP-158 notes the system file by presence and keeps the exit code for terms", async t => {
  const f = await fixture(t, "leg:plain", true);
  for (const termsNotice of [undefined, "old", current]) {
    const r = await f.run({ enabled: true, termsNotice });
    assert.ok(r.rows.some(line => line.startsWith("devin.binary:") && line.includes(f.binary)));
    assert.match(r.rows.find(line => line.startsWith("devin version:")) ?? "", /3000\.17\.27/);
    assert.match(r.rows.find(line => line.startsWith("devin system:")) ?? "", /system\.json.*host, the account and the proxy/);
    const warning = r.rows.find(line => line.startsWith("devin terms:"));
    assert.equal(warning?.replace(/^devin terms:\s+WARN /, ""), termsNotice === current ? undefined : terms);
    assert.equal(r.exit, 0);
  }
  assert.equal(f.presence.mock.calls.filter(call => call.arguments[0] === system).length, 3);
  assert.deepEqual(f.opens, []);
});
