import assert from "node:assert/strict";
import { it } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import type { TestContext } from "node:test";
import { directRequestable, loadConfig, type LoadConfigOptions } from "../../src/config.js";
import { checkDevinConfigSource } from "../../src/devin-config-source.js";
import { prepareConfigReload } from "../../src/config-reload.js";
import { readLoginConfig } from "../../src/login-config.js";
import { createConsoleLogger } from "../../src/logger.js";
import { buildDeps } from "../../src/server.js";

for (const devin of [{ enabled: true }, {}, null]) {
  it(`TP-78 TP-79 TP-155 refuses project providers.devin: ${JSON.stringify(devin)}`, () => {
    const result = loadConfig({ cwd: "/fixture/project", globalConfigPath: false, env: {}, checkDevinSource: sourceCheck("/fixture"),
      readFile: () => JSON.stringify({ providers: { devin } }) });
    assert.ok(!result.ok);
    assert.match(result.error.message, /providers\.devin.*\/fixture\/project\/subswitch\.config\.json.*project configuration.*\/fixture\/\.config\/subswitch\/config\.json/);
  });
}

it("TP-168 uses the Devin limits without changing the Antigravity defaults", () => {
  const result = loadConfig({ env: {}, globalConfigPath: false, readFile: () => "{}" });
  assert.ok(result.ok);
  const limits = (slice: { requestTimeoutMs: number; streamIdleTimeoutMs: number; maxRunOutputTokens: number }) =>
    [slice.requestTimeoutMs, slice.streamIdleTimeoutMs, slice.maxRunOutputTokens];
  assert.deepEqual(limits(result.value.config.providers.devin), [1_800_000, 900_000, 128_000]);
  assert.deepEqual(limits(result.value.config.providers.agy), [600_000, 300_000, 32_000]);
});

for (const [key, value, valid] of [["streamIdleTimeoutMs", 1_800_000, true], ["streamIdleTimeoutMs", 1_800_001, false], ["version", "3000.18.2", false]] as const) {
  it(`TP-168 validates ${key}: ${value}`, () => {
    const result = loadConfig({ configPath: prefs("/fixture"), env: {}, checkDevinSource: sourceCheck("/fixture"),
      readFile: () => JSON.stringify({ providers: { devin: { [key]: value } } }) });
    assert.equal(result.ok, valid);
  });
}

const sourceCheck = (home: string): NonNullable<LoadConfigOptions["checkDevinSource"]> =>
  (path, project) => checkDevinConfigSource(path, project, () => home);

const enabled = { providers: { devin: { enabled: true } } };
const prefs = (home: string) => join(home, ".config/subswitch/config.json");
const write = (path: string, value: object) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
};
const fixture = (t: TestContext) => {
  const home = mkdtempSync(join(tmpdir(), "subswitch-devin-config-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, path: prefs(home), checkDevinSource: sourceCheck(home) };
};

for (const [name, devin, on] of [
  ["absent", undefined, false], ["off", { enabled: false }, false], ["empty", {}, false],
  ["no enabled key", { requestTimeoutMs: 50 }, false], ["on", { enabled: true }, true],
] as const) {
  it(`TP-41 TP-153 TP-154 only explicit true turns the route on: ${name}`, t => {
    const f = fixture(t);
    write(f.path, { providers: { devin } });
    const result = loadConfig({ ...f, env: { HOME: f.home }, userOnly: true });
    assert.ok(result.ok);
    assert.equal(directRequestable(result.value.config, "devin"), on);
    assert.equal(result.value.configuredProviders.has("devin"), on);
  });
}

for (const [kind, marker] of [["explicit", ".git"], ["XDG", ".hg"], ["link", ".jj"], ["HOME", ".git"],
  ["project name", ""], ["check fault", ""], ["default link", ".git"], ["outside", ""]] as const) {
  it(`TP-156 TP-157 checks the selected Devin file: ${kind}`, t => {
    const f = fixture(t);
    const repo = join(f.home, "repo");
    const target = kind === "project name" ? join(repo, process.platform === "darwin" ? "SUBSWITCH.CONFIG.JSON" : "subswitch.config.json")
      : kind === "HOME" ? prefs(repo) : join(repo, "subswitch/config.json");
    write(target, enabled);
    if (marker !== "") write(join(repo, marker), {});
    const path = kind === "link" ? join(f.home, "link.json") : kind === "default link" ? f.path : target;
    if (path !== target) { mkdirSync(dirname(path), { recursive: true }); symlinkSync(target, path); }
    const env = kind === "XDG" ? { XDG_CONFIG_HOME: repo } : kind === "HOME" ? { HOME: repo } : { SUBSWITCH_CONFIG: path };
    const result = loadConfig({ ...f, env, userOnly: true,
      ...(kind === "check fault" ? { checkDevinSource: (path, project) => checkDevinConfigSource(path, project, () => f.home, () => { throw new Error("injected failure"); }) } : {}) });
    if (kind === "default link" || kind === "outside") assert.ok(result.ok);
    else {
      assert.ok(!result.ok);
      for (const text of [path, "providers.devin", f.path,
        kind === "check fault" ? "could not check" : kind === "project name" ? "subswitch.config.json" : "repository"])
        assert.ok(result.error.message.includes(text), result.error.message);
      if (kind === "explicit" || kind === "XDG") {
        assert.match(result.error.message, /If SUBSWITCH_CONFIG or XDG_CONFIG_HOME changes the path, select an accepted user config or unset both variables\./);
      }
    }
  });
}

it("TP-157 takes no Devin settings from env", () => {
  const result = loadConfig({ env: { SUBSWITCH_DEVIN_ENABLED: "true", DEVIN_ENABLED: "true", SUBSWITCH_DEVIN_BINARY_PATH: "/fixture/bin" },
    globalConfigPath: false, readFile: () => "{}" });
  assert.ok(result.ok);
  assert.equal(directRequestable(result.value.config, "devin"), false);
  assert.equal(result.value.config.providers.devin.binaryPath, undefined);
});

for (const inRepo of [false, true]) {
  it(`TP-156 checks the same source in login: repository ${inRepo}`, async t => {
    const { home } = fixture(t);
    const path = join(home, "selected.json");
    write(path, enabled);
    if (inRepo) write(join(home, ".git"), {});
    const result = await readLoginConfig(path, { platform: process.platform, cwd: home, env: {},
      serviceConfigPath: () => undefined, validateConfig: () => true,
      fs: { readFile: async () => JSON.stringify(enabled), stageWrite: async () => assert.fail("unexpected write") } });
    assert.equal(result.ok, !inRepo);
  });
}

it("TP-155 TP-159 retains the old config on refusal and warns once per turn-on at logLevel error", async t => {
  const f = fixture(t);
  const project = join(f.home, "project", "subswitch.config.json");
  const options = { cwd: dirname(project), env: { HOME: f.home }, checkDevinSource: f.checkDevinSource };
  write(project, { logLevel: "error" });
  write(f.path, enabled);
  const source = prepareConfigReload({ paths: [project, f.path], load: parse => parse(options) });
  assert.ok(source.ok);
  const lines: string[] = [];
  const relay = buildDeps(source.value.initial.config, createConsoleLogger(source.value.initial.config.logLevel, line => lines.push(line), false));
  assert.ok(relay.ok);
  t.after(() => relay.value.shutdownProviders());
  let now = 0;
  const snapshot = relay.value.watchConfig(source.value, { monotonic: () => now });
  const initial = snapshot();
  const notice = 'level=warn event=devin_terms_notice_missing notice="Cognition can suspend your Devin account without notice. Run subswitch login devin to read the terms."';
  assert.deepEqual(lines, [notice]);
  write(project, { logLevel: "error", providers: { devin: null } });
  now += 1000;
  assert.equal(snapshot(), initial);
  write(project, { logLevel: "error" });
  write(f.path, { providers: { devin: { enabled: false } } });
  now += 1000;
  assert.equal(directRequestable(snapshot().config, "devin"), false);
  write(f.path, enabled);
  now += 1000;
  assert.equal(directRequestable(snapshot().config, "devin"), true);
  write(f.path, { providers: { devin: { enabled: true, maxLiveProcesses: 2 } } });
  now += 1000;
  assert.equal(snapshot().config.providers.devin.maxLiveProcesses, 2);
  assert.deepEqual(lines, [notice, notice]);
});

for (const [id, warned] of [["2026-12-22", false], ["2026-12-21", true]] as const) {
  it(`TP-159 only the current notice ID suppresses the reminder: ${id}`, async t => {
    const f = fixture(t);
    write(f.path, { providers: { devin: { enabled: true, termsNotice: id } } });
    const loaded = loadConfig({ ...f, configPath: f.path, env: {} });
    assert.ok(loaded.ok);
    const events: string[] = [];
    const relay = buildDeps(loaded.value.config, { log: (_level, event) => events.push(event) });
    assert.ok(relay.ok);
    t.after(() => relay.value.shutdownProviders());
    assert.equal(events.filter(event => event === "devin_terms_notice_missing").length, Number(warned));
  });
}

it("TP-156 checks a relative config path from the start folder", t => {
  const f = fixture(t);
  const path = join(f.home, "selected.json");
  write(path, enabled);
  const load = () => loadConfig({ configPath: relative(process.cwd(), path), env: {}, checkDevinSource: f.checkDevinSource });
  assert.ok(load().ok);
  write(join(f.home, ".git"), {});
  const result = load();
  assert.ok(!result.ok);
  assert.match(result.error.message, /providers\.devin.*repository/);
});

it("TP-156 checks the file the OS selects when a parent segment follows a link", t => {
  const f = fixture(t);
  const repo = join(f.home, "repo");
  const nested = join(repo, "nested");
  mkdirSync(nested, { recursive: true });
  write(join(f.home, "config.json"), enabled);
  write(join(repo, "config.json"), enabled);
  write(join(repo, ".git"), {});
  const link = join(f.home, "link");
  symlinkSync(nested, link);
  const result = loadConfig({ configPath: `${link}/../config.json`, env: {}, checkDevinSource: f.checkDevinSource });
  assert.ok(!result.ok);
  assert.match(result.error.message, /providers\.devin.*repository/);
});
