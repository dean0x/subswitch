import "../helpers/keychain-guard.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { it } from "node:test";
import { promisify } from "node:util";
import {
  apiKeyEnvPresence, createApiKeyReader, parseApiKeyFormat, type ApiKeyReaderDeps, type ApiKeySpec,
} from "../../src/api-key-reader.js";
import { KEY_PROVIDER_IDS, NO_KEY, PROVIDER_KEY_SPECS, keyProviderFor } from "../../src/api-key-specs.js";
import { loadConfig } from "../../src/config.js";
import { PROVIDER_IDS } from "../../src/models.js";
import { childEnvWithoutProviderKeys } from "../../src/run-action.js";
import * as server from "../../src/server.js";

const spec = {
  label: "Example", envName: "EXAMPLE_AUTH_MARKER", keychainService: "Example item", keychainAccount: "example-account",
} satisfies ApiKeySpec;
const fixture = "x".repeat(16);
const deps: ApiKeyReaderDeps = {
  env: {}, platform: "darwin", exec: async () => ({ stdout: fixture }), setTimer: () => () => {},
};

it("normalizes one final newline and refuses all other non-printable key bytes", () => {
  assert.ok(parseApiKeyFormat(`${fixture}\n`).ok);
  const parsed = parseApiKeyFormat("!".repeat(512));
  assert.ok(parsed.ok && parsed.value.length === 512);
  assert.deepEqual(parseApiKeyFormat(`${fixture}\n\n`), { ok: false, error: "malformed" });
  assert.deepEqual(parseApiKeyFormat(` ${fixture}`), { ok: false, error: "malformed" });
  assert.deepEqual(parseApiKeyFormat("!".repeat(513)), { ok: false, error: "malformed" });
});

it("lists a key spec or an explicit no-key row for every provider", () => {
  assert.deepEqual(Object.keys(PROVIDER_KEY_SPECS).sort(), [...PROVIDER_IDS].sort());
  for (const provider of PROVIDER_IDS) {
    const row = PROVIDER_KEY_SPECS[provider];
    if (provider === "together") {
      assert.deepEqual(row, {
        label: "Together", envName: "TOGETHER_API_KEY", keychainService: "Subswitch Together API key", keychainAccount: "subswitch",
      });
    } else if (provider === "zai") {
      assert.deepEqual(row, {
        label: "Z.ai", envName: "SUBSWITCH_ZAI_API_KEY", keychainService: "Subswitch Z.ai Coding Plan key", keychainAccount: "subswitch",
      });
    } else {
      assert.equal(row, NO_KEY);
    }
  }
});

it("lists each key provider once and excludes every no-key row", () => {
  const withSpec = PROVIDER_IDS.filter((provider) => PROVIDER_KEY_SPECS[provider] !== NO_KEY);
  assert.deepEqual([...KEY_PROVIDER_IDS].sort(), withSpec.sort());
});

it("gives each key provider the selected env without a key read", (t) => {
  assert.equal(typeof server.liveApiKeyReaderDeps, "function");
  const read = t.mock.fn(() => fixture);
  const env = Object.defineProperties({ HOME: "/home/fixture" }, Object.fromEntries(
    KEY_PROVIDER_IDS.map(id => [PROVIDER_KEY_SPECS[id].envName, { get: read }]),
  ));

  const selected = server.liveApiKeyReaderDeps(env);
  const defaults = server.liveApiKeyReaderDeps();
  const config = loadConfig({ configPath: "fixture", env: {}, readFile: () => "{}" });
  assert.ok(config.ok);
  const launchd = server.buildDeps(config.value.config, { log() {} }, { liveKeyEnv: { HOME: env.HOME } });
  assert.ok(launchd.ok);

  assert.deepEqual(Object.keys(selected).sort(), [...KEY_PROVIDER_IDS].sort());
  for (const id of KEY_PROVIDER_IDS) {
    assert.ok(selected[id].env === env);
    assert.ok(defaults[id].env === process.env);
    assert.deepEqual(launchd.value.keyEnvs[id], { HOME: env.HOME }, id);
    assert.equal(selected[id].exec, promisify(execFile));
  }
  assert.equal(read.mock.callCount(), 0);
  for (const id of KEY_PROVIDER_IDS) assert.equal(selected[id].env[PROVIDER_KEY_SPECS[id].envName], fixture);
  assert.equal(read.mock.callCount(), KEY_PROVIDER_IDS.length);
});

it("leaves unrelated vars in the child env and drops varied case forms of every key name", () => {
  const parent = { HOME: "/home/fixture", ANTHROPIC_API_KEY: "fixture" };
  for (const id of KEY_PROVIDER_IDS) {
    const upper = PROVIDER_KEY_SPECS[id].envName.toUpperCase();
    const lower = upper.toLowerCase();
    const letters = [...upper];
    const variants = new Set([upper, lower,
      ...[0, 1].map(offset => letters.map((letter, index) => index % 2 === offset ? letter : letter.toLowerCase()).join("")),
    ]);
    for (const [index, letter] of letters.entries()) {
      if (letter === letter.toLowerCase()) continue;
      variants.add(upper.slice(0, index) + letter.toLowerCase() + upper.slice(index + 1));
      variants.add(lower.slice(0, index) + letter + lower.slice(index + 1));
    }
    for (const name of variants) {
      assert.deepEqual(childEnvWithoutProviderKeys({ ...parent, [name]: fixture }), parent, name);
    }
  }
});

it("returns the canonical key provider and spec", () => {
  for (const id of ["together", "zai"] as const) {
    const spec = PROVIDER_KEY_SPECS[id];
    const result = keyProviderFor(id, spec);
    assert.ok(result.ok);
    assert.deepEqual(result.value, { id, spec });
    assert.equal(result.value.spec, spec, "the result must contain the original spec");
    assert.deepEqual(keyProviderFor(id, PROVIDER_KEY_SPECS[id === "zai" ? "together" : "zai"]), { ok: false, error: "spec_mismatch" });
  }
});

it("refuses a key spec for a provider with no key", () => {
  assert.deepEqual(keyProviderFor("codex", PROVIDER_KEY_SPECS.together), { ok: false, error: "no_key_spec" });
});

it("refuses a copy of the canonical key spec", () => {
  assert.deepEqual(keyProviderFor("together", { ...PROVIDER_KEY_SPECS.together }), { ok: false, error: "spec_mismatch" });
});

it("reads the spec's env entry before it calls Keychain", async (t) => {
  const env = { EXAMPLE_AUTH_MARKER: `${fixture}\n`, TOGETHER_API_KEY: "" };
  const exec = t.mock.fn(deps.exec);
  const reader = createApiKeyReader(spec, { ...deps, env, exec });

  const key = await reader.readKey(new AbortController().signal);

  assert.ok(key.ok && key.value.source === "env" && key.value.key === fixture);
  assert.equal(exec.mock.callCount(), 0);
});

it("reports only the format state of the spec's env entry", () => {
  assert.equal(apiKeyEnvPresence({ EXAMPLE_AUTH_MARKER: `${fixture}\n` }, spec), "present");
  assert.equal(apiKeyEnvPresence({ EXAMPLE_AUTH_MARKER: "" }, spec), "unknown");
  assert.equal(apiKeyEnvPresence({ UNRELATED_AUTH_MARKER: fixture }, spec), "absent");
});

it("uses the spec's Keychain service and account, and reads attributes for presence", async (t) => {
  const exec = t.mock.fn(deps.exec);
  const reader = createApiKeyReader(spec, { ...deps, exec });

  assert.equal(await reader.keychainItemPresence(), "present");
  const key = await reader.readKey(new AbortController().signal);

  assert.ok(key.ok && key.value.source === "keychain" && key.value.key === fixture);
  const attributes = ["find-generic-password", "-s", "Example item", "-a", "example-account"];
  assert.deepEqual(exec.mock.calls.map(({ arguments: [file, args] }) => [file, args]), [
    ["/usr/bin/security", attributes], ["/usr/bin/security", [...attributes, "-w"]],
  ]);
});

const signal = () => new AbortController().signal;
const keychainKey = { ok: true, value: { key: fixture, source: "keychain" } };
const cancelled = { ok: false, error: "aborted" };
const deferredKey = () => {
  let resolve: ((output: { stdout: string }) => void) | undefined;
  const promise = new Promise<{ stdout: string }>((done) => { resolve = done; });
  assert.ok(resolve);
  return { promise, resolve };
};

for (const source of ["env", "keychain"] as const) {
  it(`does not cache a refused key from ${source}`, async (t) => {
    const env = source === "env" ? { [spec.envName]: fixture } : {};
    const exec = t.mock.fn(deps.exec);
    const onKeyLoaded = t.mock.fn((_key: string) => false);
    const reader = createApiKeyReader(spec, { ...deps, env, exec, onKeyLoaded });

    assert.deepEqual(await reader.readKey(signal()), { ok: false, error: "malformed" });
    assert.deepEqual(await reader.readKey(signal()), { ok: false, error: "malformed" });
    assert.deepEqual(onKeyLoaded.mock.calls.map(({ arguments: args }) => args), [[fixture], [fixture]]);
    assert.equal(exec.mock.callCount(), source === "env" ? 0 : 2);
  });
}

it("shares one first read among ten waiters and caches the key", async (t) => {
  const child = deferredKey();
  const exec = t.mock.fn(() => child.promise);
  const setTimer = t.mock.fn(deps.setTimer);
  const { readKey } = createApiKeyReader(spec, { ...deps, exec, setTimer });

  const waiters = Array.from({ length: 10 }, () => readKey(signal()));
  assert.equal(exec.mock.callCount(), 1);
  assert.equal(setTimer.mock.callCount(), 1);
  child.resolve({ stdout: fixture });

  assert.deepEqual(await Promise.all(waiters), Array(10).fill(keychainKey));
  assert.deepEqual(await readKey(signal()), keychainKey);
  assert.equal(exec.mock.callCount(), 1);
});

it("ends one wait without a stop of the shared read", async (t) => {
  const child = deferredKey();
  const exec = t.mock.fn<ApiKeyReaderDeps["exec"]>(() => child.promise);
  const { readKey } = createApiKeyReader(spec, { ...deps, exec });
  const first = new AbortController();
  const a = readKey(first.signal);
  const b = readKey(signal());

  first.abort(new Error(fixture));
  assert.deepEqual(await a, cancelled);
  assert.equal(exec.mock.callCount(), 1);
  assert.equal(exec.mock.calls[0]?.arguments[2].signal.aborted, false);
  child.resolve({ stdout: fixture });
  assert.deepEqual(await b, keychainKey);
});

it("stops the read after the last waiter cancels and keeps the replacement read", async (t) => {
  const child = deferredKey();
  const replacement = deferredKey();
  const exec = t.mock.fn<ApiKeyReaderDeps["exec"]>(() => replacement.promise);
  exec.mock.mockImplementationOnce(() => child.promise);
  const cancelTimer = t.mock.fn();
  const { readKey } = createApiKeyReader(spec, { ...deps, exec, setTimer: () => cancelTimer });
  const first = new AbortController();
  const second = new AbortController();
  const a = readKey(first.signal);
  const b = readKey(second.signal);

  first.abort();
  assert.deepEqual(await a, cancelled);
  second.abort();
  assert.deepEqual(await b, cancelled);
  assert.equal(exec.mock.calls[0]?.arguments[2].signal.aborted, true);
  assert.equal(cancelTimer.mock.callCount(), 1);

  const freshFirst = new AbortController();
  const freshSecond = new AbortController();
  const fresh = readKey(freshFirst.signal);
  child.resolve({ stdout: fixture });
  // Let the abandoned read finish before the second waiter joins the replacement.
  await new Promise<void>((done) => setImmediate(done));
  const joined = readKey(freshSecond.signal);
  assert.equal(exec.mock.callCount(), 2);
  freshFirst.abort();
  freshSecond.abort();
  assert.deepEqual(await Promise.all([fresh, joined]), [cancelled, cancelled]);
  assert.equal(exec.mock.calls[1]?.arguments[2].signal.aborted, true);
});
