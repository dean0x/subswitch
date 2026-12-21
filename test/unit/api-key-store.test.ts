import assert from "node:assert/strict";
import { it } from "node:test";
import { storeKeychainKey, type KeychainWriteExec } from "../../src/api-key-store.js";
import { ZAI_KEY_SPEC } from "../../src/zai-auth.js";

const key = "x".repeat(512);

it("passes the exact quoted update line on stdin and uses only HOME in the child environment", async () => {
  const calls: Parameters<KeychainWriteExec>[] = [];
  const result = await storeKeychainKey(ZAI_KEY_SPEC, key, async (...args) => { calls.push(args); }, "/fixture-home");
  assert.deepEqual(result, { ok: true, value: undefined });
  const call = calls[0];
  assert.ok(call);
  const [file, args, options, input] = call;
  assert.equal(calls.length, 1);
  assert.equal(file, "/usr/bin/security");
  assert.deepEqual(args, ["-i"]);
  assert.deepEqual(options.env, { HOME: "/fixture-home" });
  assert.equal(JSON.stringify([file, args, options.env]).includes(key), false);
  assert.equal(options.timeout, 10_000);
  assert.equal(options.maxBuffer, 8192);
  assert.equal(input, `add-generic-password -U -a "subswitch" -s "Subswitch Z.ai Coding Plan key" -w ${key}\n`);
});

it("refuses invalid spec strings or key text before exec", async () => {
  const unexpected: KeychainWriteExec = () => assert.fail("Unexpected process");
  for (const [spec, value] of [
    [{ ...ZAI_KEY_SPEC, keychainAccount: 'a"b' }, key],
    [{ ...ZAI_KEY_SPEC, keychainService: "service\nnext" }, key],
    [ZAI_KEY_SPEC, "x".repeat(513)], [ZAI_KEY_SPEC, `${key.slice(1)}!`],
    [ZAI_KEY_SPEC, `${key.slice(1)}\n`],
  ] as const) assert.deepEqual(await storeKeychainKey(spec, value, unexpected), { ok: false, error: "unsafe_input" });
});

it("returns a closed error for a failed exit or deadline and drops all process output", async t => {
  const processError = Object.assign(new Error("fixture-program-error"), {
    stdout: "fixture-program-stdout", stderr: "fixture-program-stderr",
  });
  assert.deepEqual(await storeKeychainKey(ZAI_KEY_SPEC, key, async () => { throw processError; }), { ok: false, error: "write_failed" });
  const deadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  const stalled: KeychainWriteExec = (_file, _args, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(processError), { once: true });
    queueMicrotask(() => deadline.abort());
  });
  assert.deepEqual(await storeKeychainKey(ZAI_KEY_SPEC, key, stalled), { ok: false, error: "timeout" });
});
