import assert from "node:assert/strict";
import { it } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { directRequestable, loadConfig, providerConfigFor, providerState } from "../../src/config.js";
import { prepareConfigReload } from "../../src/config-reload.js";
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

for (const [name, devin, state] of [
  ["absent", undefined, "auto"], ["off", { enabled: false }, "off"], ["empty", {}, "configured"],
  ["no enabled key", { requestTimeoutMs: 50 }, "configured"], ["on", { enabled: true }, "configured"],
] as const) {
  it(`TP-41 TP-153 TP-154 only enabled false turns the route off: ${name}`, t => {
    const f = fixture(t);
    write(f.path, { providers: { devin } });
    const result = loadConfig({ env: { HOME: f.home }, userOnly: true });
    assert.ok(result.ok);
    const { config } = result.value;
    assert.equal(providerState("devin", config.providers.devin).kind, state);
    assert.equal(directRequestable(config, "devin"), state !== "off");
    assert.equal(result.value.configuredProviders.has("devin"), state === "configured");
    assert.equal(providerConfigFor(config, "devin").active, state === "configured");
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
  const result = loadConfig({ env: { SUBSWITCH_DEVIN_ENABLED: "false", DEVIN_ENABLED: "false", SUBSWITCH_DEVIN_BINARY_PATH: "/fixture/bin" },
    globalConfigPath: false, readFile: () => "{}" });
  assert.ok(result.ok);
  assert.equal(providerState("devin", result.value.config.providers.devin).kind, "auto");
  assert.equal(result.value.config.providers.devin.binaryPath, undefined);
});

it("a reload applies each off and on change in a repository, and a refused candidate keeps the old state", async t => {
  const f = fixture(t);
  write(join(f.home, ".git"), {});
  const project = join(f.home, "project", "subswitch.config.json");
  const options = { cwd: dirname(project), env: { HOME: f.home } };
  const off = { providers: { devin: { enabled: false } } };
  write(project, {});
  write(f.path, {});
  const source = prepareConfigReload({ paths: [project, f.path], load: parse => parse(options) });
  assert.ok(source.ok);
  const events: string[] = [];
  const relay = buildDeps(source.value.initial.config, { log: (_level, event) => events.push(event) });
  assert.ok(relay.ok);
  t.after(() => relay.value.shutdownProviders());
  let now = 0;
  const snapshot = relay.value.watchConfig(source.value, { monotonic: () => now });
  const reload = () => { now += 1000; return snapshot(); };
  const state = () => providerState("devin", reload().config.providers.devin).kind;
  assert.equal(state(), "auto");
  write(f.path, off);
  assert.equal(state(), "off");
  const whileOff = snapshot();
  write(f.path, {});
  write(project, { providers: { devin: null } });
  assert.equal(reload(), whileOff);
  write(project, {});
  assert.equal(state(), "auto");
  const whileOn = snapshot();
  write(project, off);
  assert.equal(reload(), whileOn);
  write(project, {});
  write(f.path, { providers: { devin: { maxLiveProcesses: 2 } } });
  assert.equal(state(), "configured");
  assert.equal(snapshot().config.providers.devin.maxLiveProcesses, 2);
  assert.equal(events.filter(event => event === "config_reload_rejected").length, 2);
});

for (const termsNotice of [undefined, "2026-12-21", "2026-12-22"]) {
  it(`the relay accepts the stored notice ID ${termsNotice} and logs no terms reminder`, async t => {
    const f = fixture(t);
    write(f.path, { providers: { devin: { enabled: true, termsNotice } } });
    const loaded = loadConfig({ configPath: f.path, env: {} });
    assert.ok(loaded.ok);
    const events: string[] = [];
    const relay = buildDeps(loaded.value.config, { log: (_level, event) => events.push(event) });
    assert.ok(relay.ok);
    t.after(() => relay.value.shutdownProviders());
    assert.deepEqual(events.filter(event => event.startsWith("devin_")), []);
  });
}
