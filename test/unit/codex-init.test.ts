import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { planCodexEndpoint as planEndpointResult, planCodexSetup as planSetupResult } from "../../src/codex-init.js";
import { MAX_CONFIG_BYTES } from "../../src/config.js";
import { planConfigWrite, type InitFsDeps } from "../../src/init.js";
import { resolve } from "node:path";

const unwrap = <T>(result: import("../../src/result.js").Result<T, { message: string }>): T => {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};
const planCodexEndpoint = (...args: Parameters<typeof planEndpointResult>) => unwrap(planEndpointResult(...args));
const planCodexSetup = async (...args: Parameters<typeof planSetupResult>) => unwrap(await planSetupResult(...args));

describe("Codex setup parity", () => {
  it("changes only the root endpoint value, preserving native settings and comments", () => {
    const original = '# comment\nmodel = "gpt-6-astra"\n"openai_base_url" = \'https://chatgpt.com/backend-api/codex\' # preserve\n[agents.worker]\nmodel = "sonnet"\n';
    const result = planCodexEndpoint(original, 4141);
    assert.equal(result.content, original.replace("'https://chatgpt.com/backend-api/codex'", '"http://127.0.0.1:4141/codex/backend-api/codex"'));
    assert.equal(planCodexEndpoint(result.content, 4141).content, result.content);
  });
  it("does not confuse multiline string content or nested keys with root settings", () => {
    const original = 'developer_instructions = """\nopenai_base_url = \'example\'\n[not_a_table]\n"""\n[model_providers.example]\nopenai_base_url = "nested"\n';
    const result = planCodexEndpoint(original, 4142);
    assert.equal(result.content, 'openai_base_url = "http://127.0.0.1:4142/codex/backend-api/codex"\n' + original);
    assert.throws(() => planCodexEndpoint('model_provider = "custom"\n', 4141), /custom model_provider/);
    assert.throws(() => planCodexEndpoint('openai_base_url = "unfinished', 4141), /Cannot parse Codex/);
  });
  it("plans all writes first and preserves a previously selected upstream", async () => {
    const files = new Map([
      ["/native/config.toml", 'openai_base_url = "https://trusted.example/v1"\nmodel = "gpt-6-astra"\n'],
      ["/global/config.json", '{"codexIngress":{"allowInsecureBaseUrl":true,"claude":{"aliases":{"worker":"claude-sonnet-5"}}}}'],
    ]);
    const fs: InitFsDeps = { readFile: async path => files.get(path) ?? null, exists: path => files.has(path), writeFile: async () => assert.fail("planning wrote files") };
    const plans = await planCodexSetup({ client: "codex", port: 4141, settingsTarget: "local" },
      { codexConfig: "/native/config.toml", subswitchConfig: "/global/config.json", project: "/project" }, fs);
    assert.equal(plans.length, 2);
    const global = JSON.parse(plans[0]!.content);
    assert.equal(global.codexIngress.subscriptionBaseUrl, "https://trusted.example/v1");
    assert.equal(global.codexIngress.allowInsecureBaseUrl, true); assert.equal(global.codexIngress.claude.enabled, true);
    assert.deepEqual(global.codexIngress.claude.aliases, { worker: "claude-sonnet-5" });
    assert.ok(!plans[1]!.preview.includes('model ='));
  });
  for (const oversized of ["/global/config.json", "/project/subswitch.config.json"]) {
    it(`refuses an oversized setup input at ${oversized}`, async () => {
      const fs: InitFsDeps = { readFile: async path => path === oversized ? "{}".padEnd(MAX_CONFIG_BYTES + 1) : null,
        exists: () => false, writeFile: async () => assert.fail() };
      const result = await planSetupResult({ client: "all", port: 4142, settingsTarget: "local" },
        { codexConfig: "/native/config.toml", subswitchConfig: "/global/config.json", project: "/project" }, fs);
      assert.equal(result.ok ? "accepted" : result.error.message, `Subswitch config exceeds ${MAX_CONFIG_BYTES} bytes`);
    });
  }
  it("refuses a project config that exceeds the cap only after Codex setup", async () => {
    const paths = { codexConfig: "/native/config.toml", subswitchConfig: "/global/config.json", project: "/project" };
    const projectConfig = "/project/subswitch.config.json";
    const options = { client: "all", port: 4142, settingsTarget: "local" } as const;
    // Leave room for indentation and port, but not for the added Codex ingress block.
    const input = JSON.stringify({ providers: { codex: { userAgent: "x".repeat(MAX_CONFIG_BYTES - 128) } } });
    const fs: InitFsDeps = { readFile: async path => path === projectConfig ? input : null,
      exists: () => false, writeFile: async () => assert.fail("planning wrote files") };
    assert.ok(Buffer.byteLength(input) < MAX_CONFIG_BYTES);
    const firstPlan = planConfigWrite(input, options.port, paths.project);
    assert.ok(firstPlan.ok);
    assert.ok(Buffer.byteLength(firstPlan.value.content) < MAX_CONFIG_BYTES);

    const result = await planSetupResult(options, paths, fs);

    assert.equal(result.ok ? "accepted" : result.error.message, `Subswitch config exceeds ${MAX_CONFIG_BYTES} bytes`);
  });
  it("does not overwrite reverse configuration when both clients use the same config file", async () => {
    const fs: InitFsDeps = { readFile: async () => null, exists: () => false, writeFile: async () => assert.fail() };
    const plans = await planCodexSetup({ client: "all", port: 4141, settingsTarget: "local" },
      { codexConfig: "/native/config.toml", subswitchConfig: "/project/subswitch.config.json", project: "/project" }, fs);
    assert.equal(plans.filter(plan => plan.path === "/project/subswitch.config.json").length, 1);
    assert.equal(JSON.parse(plans[0]!.content).codexIngress.claude.enabled, true);
    assert.equal(plans.at(-1)?.path, "/project/.claude/settings.local.json");
  });
  it("deduplicates relative and absolute references to the same configuration", async () => {
    const fs: InitFsDeps = { readFile: async path => path === "/native/config.toml" ? 'openai_base_url = "https://trusted.example/v1"' : path.endsWith('subswitch.config.json') ? '{"codexIngress":{"allowInsecureBaseUrl":true}}' : null,
      exists: () => false, writeFile: async () => assert.fail() };
    const plans = await planCodexSetup({ client: "all", port: 4141, settingsTarget: "local" },
      { codexConfig: "/native/config.toml", subswitchConfig: "./subswitch.config.json", project: process.cwd() }, fs);
    const configWrites = plans.filter(plan => resolve(plan.path) === resolve("subswitch.config.json"));
    assert.equal(configWrites.length, 1);
    assert.equal(JSON.parse(configWrites[0]!.content).codexIngress.subscriptionBaseUrl, "https://trusted.example/v1");
  });
  it("requires explicit custom-host trust before planning setup writes", async () => {
    const result = await planSetupResult({ client: "codex", port: 4141, settingsTarget: "local" },
      { codexConfig: "/native/config.toml", subswitchConfig: "/global/config.json", project: "/project" },
      { readFile: async path => path.endsWith(".toml") ? 'openai_base_url = "https://custom.example/v1"' : null,
        exists: () => false, writeFile: async () => assert.fail("planning wrote files") });
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error.message, /custom.example.*allowInsecureBaseUrl.*global\/config.json/);
  });
});
