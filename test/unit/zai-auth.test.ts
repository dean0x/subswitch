import assert from "node:assert/strict";
import { it } from "node:test";
import { createApiKeyReader, type ApiKeyReaderDeps } from "../../src/api-key-reader.js";
import { createZaiAuth, ZAI_KEY_SPEC } from "../../src/zai-auth.js";
import keys from "../fixtures/zai/keys.json" with { type: "json" };

const keyEnv = "SUBSWITCH_ZAI_API_KEY";
const signal = () => new AbortController().signal;
const harness = (env: Readonly<NodeJS.ProcessEnv>, platform: NodeJS.Platform = "darwin") => {
  const calls: [string, string[], Readonly<NodeJS.ProcessEnv>][] = [];
  const deps: ApiKeyReaderDeps = {
    env, platform, setTimer: () => () => {},
    exec: async (file, args, options) => { calls.push([file, args, options.env]); return { stdout: `${keys.secondary}\n` }; },
  };
  return { calls, deps, reader: createApiKeyReader(ZAI_KEY_SPEC, deps) };
};

it("uses the Subswitch env key before the plan item in Keychain", async () => {
  const { reader, calls } = harness({ [keyEnv]: keys.primary });
  assert.deepEqual(await reader.readKey(signal()), { ok: true, value: { key: keys.primary, source: "env" } });
  assert.deepEqual(calls, []);
});

it("reads only the Z.ai plan item and uses a HOME-only child env", async () => {
  const { reader, calls } = harness({ HOME: "/fixture/home", ZAI_API_KEY: keys.primary });
  assert.deepEqual(await reader.readKey(signal()), { ok: true, value: { key: keys.secondary, source: "keychain" } });
  assert.deepEqual(calls, [["/usr/bin/security",
    ["find-generic-password", "-s", "Subswitch Z.ai Coding Plan key", "-a", "subswitch", "-w"], { HOME: "/fixture/home" }]]);
});

it("does not read the provider default or either Anthropic env key", async () => {
  const reads: string[] = [];
  const env = new Proxy({ ZAI_API_KEY: keys.primary, ANTHROPIC_AUTH_TOKEN: keys.primary, ANTHROPIC_API_KEY: keys.primary }, {
    get(target, name, receiver) { reads.push(String(name)); return Reflect.get(target, name, receiver); },
  });
  const { reader, calls } = harness(env, "linux");
  const result = await createZaiAuth(reader).getCredentials(signal());
  assert.ok(!result.ok);
  assert.match(result.error.message, /Z\.ai key is missing\. Run `subswitch login zai`/);
  assert.deepEqual(reads, [keyEnv]);
  assert.deepEqual(calls, []);
});

it("does not read after cancellation or keep a key that the scrub refuses", async () => {
  const reads: string[] = [];
  const env = Object.defineProperty({}, keyEnv, { get: () => { reads.push(keyEnv); return keys.primary; } });
  const { deps, calls } = harness(env);
  const reader = createApiKeyReader(ZAI_KEY_SPEC, { ...deps, onKeyLoaded: () => false });
  assert.deepEqual(await reader.readKey(AbortSignal.abort()), { ok: false, error: "aborted" });
  assert.deepEqual(reads, []);
  for (const attempt of [1, 2]) {
    assert.deepEqual(await reader.readKey(signal()), { ok: false, error: "malformed" });
    assert.equal(reads.length, attempt);
  }
  assert.deepEqual(calls, []);
});
