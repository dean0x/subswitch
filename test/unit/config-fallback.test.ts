import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadConfig, mergeConfigObjects } from "../../src/config.js";

describe("user configuration fallback", () => {
  it("uses injected readers and paths for both sources and reports their provenance", () => {
    const reads: string[] = [];
    const result = loadConfig({ env: {}, homeDir: "/fixture/home", cwd: "/fixture/project", readFile: path => {
      reads.push(path);
      return path.includes("/.config/") ? '{"port":4142,"anthropic":{"connectTimeoutMs":4200}}' : '{"port":4143}';
    } });
    assert.ok(result.ok);
    assert.equal(result.value.config.port, 4143);
    assert.equal(result.value.config.anthropic.connectTimeoutMs, 4200);
    assert.deepEqual(result.value.configPaths, ["/fixture/home/.config/subswitch/config.json", "/fixture/project/subswitch.config.json"]);
    assert.equal(reads.length, 2);
  });
  it("attributes a legacy user-config key to the user file", () => {
    const result = loadConfig({ env: {}, globalConfigPath: "/fixture/user.json", cwd: "/fixture/project",
      readFile: path => path === "/fixture/user.json" ? '{"codex":{}}' : "{}" });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.match(result.error.message, /unsupported config keys in \/fixture\/user.json/);
      assert.ok(!result.error.message.includes("/fixture/project"));
    }
  });
  it("merges project settings over user defaults without losing sibling fields", () => {
    const result = loadConfig({ env: {}, globalConfigPath: "/fixture/global.json", readFile: path => path === "/fixture/global.json" ?
      '{"port":4142,"providers":{"codex":{"userAgent":"fixture-agent","aliases":{"worker":"gpt-6-sol"}}}}' :
      '{"providers":{"codex":{"requestTimeoutMs":64,"aliases":{"second":"gpt-6.2-sol"}}}}' });
    assert.ok(result.ok); assert.equal(result.value.config.port, 4142); assert.equal(result.value.config.providers.codex.userAgent, "fixture-agent");
    assert.equal(result.value.config.providers.codex.requestTimeoutMs, 64);
    assert.deepEqual(result.value.config.providers.codex.aliases, { worker: "gpt-6-sol", second: "gpt-6.2-sol" });
  });
  it("keeps explicit configuration authoritative and preserves own-property semantics", () => {
    const reads: string[] = [];
    const result = loadConfig({ configPath: "/explicit.json", globalConfigPath: "/ignored.json", env: {}, readFile: path => { reads.push(path); return "{}"; } });
    assert.ok(result.ok); assert.deepEqual(reads, ["/explicit.json"]);
    const merged = mergeConfigObjects({}, JSON.parse('{"__proto__":{"injected":true}}'));
    assert.equal(Object.prototype.hasOwnProperty.call(merged, "__proto__"), true);
    assert.equal(({} as Record<string, unknown>)["injected"], undefined);
  });
});
