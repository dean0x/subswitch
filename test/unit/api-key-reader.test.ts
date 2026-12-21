import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { it } from "node:test";
import { promisify } from "node:util";
import {
  apiKeyEnvPresence, createApiKeyReader, type ApiKeyReaderDeps, type ApiKeySpec,
} from "../../src/api-key-reader.js";
import { KEY_PROVIDER_IDS, NO_KEY, PROVIDER_KEY_SPECS, keyProviderFor } from "../../src/api-key-specs.js";
import { PROVIDER_IDS } from "../../src/models.js";
import { childEnvWithoutTogetherKey } from "../../src/run-action.js";
import * as server from "../../src/server.js";

const spec = {
  label: "Example", envName: "EXAMPLE_AUTH_MARKER", keychainService: "Example item", keychainAccount: "example-account",
} satisfies ApiKeySpec;
const fixture = "x".repeat(16);
const deps: ApiKeyReaderDeps = {
  env: {}, platform: "darwin", exec: async () => ({ stdout: fixture }), setTimer: () => () => {},
};

it("lists a key spec or an explicit no-key row for every provider", () => {
  assert.deepEqual(Object.keys(PROVIDER_KEY_SPECS).sort(), [...PROVIDER_IDS].sort());
  for (const provider of PROVIDER_IDS) {
    const row = PROVIDER_KEY_SPECS[provider];
    if (provider === "together") {
      assert.deepEqual(row, {
        label: "Together", envName: "TOGETHER_API_KEY", keychainService: "Subswitch Together API key", keychainAccount: "subswitch",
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
  const env = Object.defineProperty({ HOME: "/home/fixture" }, "TOGETHER_API_KEY", { get: read });

  const selected = server.liveApiKeyReaderDeps(env);
  const defaults = server.liveApiKeyReaderDeps();

  assert.deepEqual(Object.keys(selected).sort(), [...KEY_PROVIDER_IDS].sort());
  for (const id of KEY_PROVIDER_IDS) {
    assert.ok(selected[id].env === env);
    assert.ok(defaults[id].env === process.env);
    assert.equal(selected[id].exec, promisify(execFile));
  }
  assert.equal(read.mock.callCount(), 0);
});

it("leaves unrelated vars in the child env and drops all case forms of the listed key names", () => {
  const parent = { HOME: "/home/fixture", ANTHROPIC_API_KEY: "fixture" };
  const keyEntries = KEY_PROVIDER_IDS.flatMap((id) => {
    const { envName } = PROVIDER_KEY_SPECS[id];
    return [[envName, fixture], [envName.toLowerCase(), fixture], [`${envName[0]}${envName.slice(1).toLowerCase()}`, fixture]];
  });

  assert.deepEqual(childEnvWithoutTogetherKey({ ...parent, ...Object.fromEntries(keyEntries) }), parent);
});

it("returns the canonical key provider and spec", () => {
  const result = keyProviderFor("together", PROVIDER_KEY_SPECS.together);
  assert.ok(result.ok);
  assert.equal(result.value.id, "together");
  assert.equal(result.value.spec, PROVIDER_KEY_SPECS.together);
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
