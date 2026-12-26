import assert from "node:assert/strict";
import { it } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { directRequestable, loadConfig } from "../../src/config.js";
import { prepareConfigReload } from "../../src/config-reload.js";
import { createConsoleLogger } from "../../src/logger.js";
import { buildDeps } from "../../src/server.js";

for (const devin of [{ enabled: true }, { enabled: false }, {}, null]) {
  it(`TP-78 TP-79 TP-155 refuses project providers.devin: ${JSON.stringify(devin)}`, () => {
    const result = loadConfig({ cwd: "/fixture/project", homeDir: "/fixture", globalConfigPath: false, env: {},
      readFile: () => JSON.stringify({ providers: { devin } }) });
    assert.ok(!result.ok);
    assert.equal(result.error.message,
      "providers.devin not allowed in project configuration at /fixture/project/subswitch.config.json. " +
      "Put these keys in the user configuration at /fixture/.config/subswitch/config.json or select a file with SUBSWITCH_CONFIG.");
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
    const result = loadConfig({ configPath: prefs("/fixture"), env: {},
      readFile: () => JSON.stringify({ providers: { devin: { [key]: value } } }) });
    assert.equal(result.ok, valid);
  });
}

const enabled = { providers: { devin: { enabled: true } } };
const prefs = (home: string) => join(home, ".config/subswitch/config.json");
const write = (path: string, value: object) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
};
const fixture = (t: TestContext) => {
  const home = mkdtempSync(join(tmpdir(), "subswitch-devin-config-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, path: prefs(home) };
};

for (const [name, devin, on] of [
  ["absent", undefined, false], ["off", { enabled: false }, false], ["empty", {}, false],
  ["no enabled key", { requestTimeoutMs: 50 }, false], ["on", { enabled: true }, true],
] as const) {
  it(`TP-41 TP-153 TP-154 only explicit true turns the route on: ${name}`, t => {
    const f = fixture(t);
    write(f.path, { providers: { devin } });
    const result = loadConfig({ env: { HOME: f.home }, userOnly: true });
    assert.ok(result.ok);
    assert.equal(directRequestable(result.value.config, "devin"), on);
    assert.equal(result.value.configuredProviders.has("devin"), on);
  });
}

for (const [kind, file] of [
  ["HOME", ".config/subswitch/config.json"], ["XDG_CONFIG_HOME", "subswitch/config.json"],
  ["SUBSWITCH_CONFIG", "selected.json"], ["SUBSWITCH_CONFIG with the project file name", "subswitch.config.json"],
] as const) {
  it(`loads a full Devin block from a user config in a repository: ${kind}`, t => {
    const f = fixture(t);
    const path = join(f.home, file);
    const block = { enabled: true, binaryPath: "/fixture/bin/devin", termsNotice: "2026-12-22" };
    write(join(f.home, ".git"), {});
    write(path, { providers: { devin: block } });
    const env = kind === "HOME" ? { HOME: f.home } : kind === "XDG_CONFIG_HOME" ? { XDG_CONFIG_HOME: f.home } : { SUBSWITCH_CONFIG: path };
    const result = loadConfig({ env, userOnly: true });
    assert.ok(result.ok, result.ok ? "" : result.error.message);
    const loaded = result.value.config.providers.devin;
    assert.deepEqual({ enabled: loaded.enabled, binaryPath: loaded.binaryPath, termsNotice: loaded.termsNotice }, block);
  });
}

it("TP-157 takes no Devin settings from env", () => {
  const result = loadConfig({ env: { SUBSWITCH_DEVIN_ENABLED: "true", DEVIN_ENABLED: "true", SUBSWITCH_DEVIN_BINARY_PATH: "/fixture/bin" },
    globalConfigPath: false, readFile: () => "{}" });
  assert.ok(result.ok);
  assert.equal(directRequestable(result.value.config, "devin"), false);
  assert.equal(result.value.config.providers.devin.binaryPath, undefined);
});

it("TP-155 TP-159 retains the old config on refusal and warns once per turn-on at logLevel error", async t => {
  const f = fixture(t);
  const project = join(f.home, "project", "subswitch.config.json");
  const options = { cwd: dirname(project), env: { HOME: f.home } };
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
    const loaded = loadConfig({ configPath: f.path, env: {} });
    assert.ok(loaded.ok);
    const events: string[] = [];
    const relay = buildDeps(loaded.value.config, { log: (_level, event) => events.push(event) });
    assert.ok(relay.ok);
    t.after(() => relay.value.shutdownProviders());
    assert.equal(events.filter(event => event === "devin_terms_notice_missing").length, Number(warned));
  });
}
