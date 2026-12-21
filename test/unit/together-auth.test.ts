import assert from "node:assert/strict";
import { it } from "node:test";
import {
  createTogetherAuth, createTogetherKeyReader, envKeyPresent, type TogetherKeyReaderDeps,
} from "../../src/together-auth.js";
import keys from "../fixtures/together/keys.json" with { type: "json" };

const keyEnv = (key: string) => ({ TOGETHER_API_KEY: key });
const signal = () => new AbortController().signal;
const keyFrom = (key: string, source: "env" | "keychain") => ({ ok: true, value: { key, source } });
const cancelled = { ok: false, error: "aborted" };
const hint = 'Set TOGETHER_API_KEY or add the macOS Keychain item "Subswitch Together API key".';
const missingKeyError = { kind: "auth", message: `Together key is missing. ${hint}` };
const missingCredential = { ok: false, error: { ...missingKeyError, cause: "credential_missing" } };
const keychainFault = { ok: false, error: missingKeyError };
const malformedCredential = { ok: false, error: { kind: "auth", message: `Together key is malformed. ${hint}` } };

const harness = (overrides: Partial<TogetherKeyReaderDeps> = {}) => {
  const calls: Parameters<TogetherKeyReaderDeps["exec"]>[] = [];
  const timers: { expire: () => void; delay: number; cleared: boolean }[] = [];
  const exec = overrides.exec ?? (async () => ({ stdout: keys.primary }));
  const deps: TogetherKeyReaderDeps = {
    env: {}, platform: "darwin", ...overrides,
    exec: (...args) => { calls.push(args); return exec(...args); },
    setTimer: (expire, delay) => {
      const timer = { expire, delay, cleared: false };
      timers.push(timer);
      return () => { timer.cleared = true; };
    },
  };
  const reader = createTogetherKeyReader(deps);
  return { ...reader, auth: createTogetherAuth(reader), calls, timers };
};

it("uses the env key before Keychain and holds it after the env changes", async () => {
  const env = keyEnv(keys.primary);
  const { readKey, calls, timers } = harness({ env });
  assert.deepEqual(await readKey(signal()), keyFrom(keys.primary, "env"));
  env.TOGETHER_API_KEY = keys.secondary;
  assert.deepEqual(await readKey(signal()), keyFrom(keys.primary, "env"));
  assert.equal(calls.length, 0);
  assert.equal(timers.length, 0);
});

it("runs the fixed Keychain command with bounded options and a HOME-only env", async () => {
  const env = { HOME: "/fake-home", PATH: "/fake-bin", UNRELATED: "discard" };
  const { readKey, calls, timers } = harness({ env });
  const request = signal();
  assert.deepEqual(await readKey(request), keyFrom(keys.primary, "keychain"));
  assert.equal(calls.length, 1);
  const [file, args, options] = calls[0]!;
  assert.equal(file, "/usr/bin/security");
  assert.deepEqual(args, ["find-generic-password", "-s", "Subswitch Together API key", "-a", "subswitch", "-w"]);
  assert.deepEqual(options, {
    env: { HOME: "/fake-home" }, timeout: 10_000, maxBuffer: 8192, encoding: "utf8",
    killSignal: "SIGKILL", signal: options.signal,
  });
  assert.ok(options.signal instanceof AbortSignal);
  assert.notEqual(options.signal, request);
  assert.equal(options.signal.aborted, false);
  assert.deepEqual(timers.map(({ delay, cleared }) => ({ delay, cleared })), [{ delay: 10_000, cleared: true }]);
});

it("reports a missing credential with no Keychain call or timer on Linux", async () => {
  const { auth, keychainItemPresence, calls, timers } = harness({ platform: "linux" });
  assert.deepEqual(await auth.getCredentials(), missingCredential);
  assert.equal(await keychainItemPresence(), "unknown");
  assert.equal(calls.length, 0);
  assert.equal(timers.length, 0);
});

it("reports an env key only when its value has a valid format", () => {
  assert.equal(envKeyPresent({}), false);
  assert.equal(envKeyPresent(keyEnv("")), false);
  assert.equal(envKeyPresent(keyEnv(`${keys.primary} `)), false);
  assert.equal(envKeyPresent(keyEnv(`${keys.primary}\n`)), true);
});

it("checks for the Keychain item without reading or holding its value", async () => {
  const { keychainItemPresence, readKey, calls, timers } = harness({
    exec: async (_file, args) => ({ stdout: args.includes("-w") ? keys.primary : "attributes:\n" }),
  });
  assert.equal(await keychainItemPresence(), "present");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]?.slice(0, 2), [
    "/usr/bin/security", ["find-generic-password", "-s", "Subswitch Together API key", "-a", "subswitch"],
  ]);
  assert.deepEqual(calls[0]?.[2], {
    env: {}, timeout: 10_000, maxBuffer: 8192, encoding: "utf8",
    killSignal: "SIGKILL", signal: calls[0]?.[2].signal,
  });
  assert.deepEqual(timers.map(({ delay, cleared }) => ({ delay, cleared })), [{ delay: 10_000, cleared: true }]);
  assert.deepEqual(await readKey(signal()), keyFrom(keys.primary, "keychain"));
  assert.equal(calls.length, 2);
});

for (const [name, fields, presence] of [
  ["item not found", { code: 44 }, "absent"],
  ["string exit status", { code: "44" }, "unknown"],
  ["signal with exit 44", { code: 44, signal: "SIGTERM" }, "unknown"],
  ["non-zero exit", { code: 1 }, "unknown"],
  ["exec start fault", { code: "ENOENT" }, "unknown"],
  ["exec timeout", { code: "ETIMEDOUT" }, "unknown"],
  ["buffer overflow", { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }, "unknown"],
  ["denial", { code: 36 }, "unknown"],
] as const) {
  it(`returns ${presence} and no key or log for ${name}`, async (t) => {
    const error = Object.assign(new Error(keys.secondary), fields, { stdout: keys.primary });
    const { auth, keychainItemPresence, timers } = harness({ exec: async () => { throw error; } });
    const stdout = t.mock.method(process.stdout, "write", () => true);
    const stderr = t.mock.method(process.stderr, "write", () => true);
    const result = await auth.getCredentials();
    const observed = await keychainItemPresence();
    stdout.mock.restore();
    stderr.mock.restore();
    assert.deepEqual(result, presence === "absent" ? missingCredential : keychainFault);
    assert.equal(observed, presence);
    assert.equal(stdout.mock.callCount() + stderr.mock.callCount(), 0);
    assert.ok(timers.every((timer) => timer.cleared));
  });
}

it("does not start a presence probe when the caller has already aborted", async () => {
  const { keychainItemPresence, calls, timers } = harness();
  const result = await keychainItemPresence(AbortSignal.abort());
  assert.equal(calls.length, 0);
  assert.equal(timers.length, 0);
  assert.equal(result, "unknown");
});

for (const bound of ["caller", "reader"] as const) {
  it(`ends the presence probe and aborts exec at the ${bound} deadline`, async () => {
    const { keychainItemPresence, calls, timers } = harness({ exec: () => new Promise(() => {}) });
    const caller = new AbortController();
    const pending = keychainItemPresence(caller.signal);
    if (bound === "caller") caller.abort({ code: 44, stdout: keys.primary });
    else timers[0]?.expire();
    const result = await Promise.race([pending, new Promise<undefined>((done) => setImmediate(() => done(undefined)))]);
    assert.equal(result, "unknown");
    assert.equal(calls[0]?.[2].signal.aborted, true);
    assert.equal(timers[0]?.cleared, true);
  });
}

it("reports unknown if the caller aborts as the presence probe completes", async () => {
  const { keychainItemPresence } = harness({ exec: async () => ({ stdout: "attributes:\n" }) });
  const caller = new AbortController();
  const pending = keychainItemPresence(caller.signal);
  queueMicrotask(() => queueMicrotask(() => caller.abort()));
  assert.equal(await pending, "unknown");
});

it("reports unknown on probe output above the byte limit", async () => {
  const { keychainItemPresence } = harness({ exec: async () => ({ stdout: "é".repeat(4097) }) });
  assert.equal(await keychainItemPresence(), "unknown");
});

it("removes one trailing newline and accepts 16 and 512 printable ASCII characters", async () => {
  for (const key of [keys.primary.slice(0, 16), keys.primary.padEnd(512, "X")]) {
    const { readKey } = harness({ exec: async () => ({ stdout: `${key}\n` }) });
    assert.deepEqual(await readKey(signal()), keyFrom(key, "keychain"));
  }
});

for (const [name, value] of [
  ["an empty value", ""], ["fewer than 16 characters", keys.primary.slice(0, 15)],
  ["more than 512 characters", keys.primary.padEnd(513, "X")],
  ["a leading space", ` ${keys.primary}`], ["a tab", `${keys.primary}\t`],
  ["two newlines", `${keys.primary}\n\n`], ["a carriage return", `${keys.primary}\r\n`],
  ["a null byte", `${keys.primary}\0`], ["a DEL character", `${keys.primary}\x7F`],
  ["a non-ASCII character", `${keys.primary}é`],
] as const) {
  it(`rejects ${name} from the env without a fallback cause`, async () => {
    const { auth, calls } = harness({ env: keyEnv(value) });
    assert.deepEqual(await auth.getCredentials(), malformedCredential);
    assert.equal(calls.length, 0);
  });

  it(`rejects ${name} from Keychain without a fallback cause`, async () => {
    const { auth } = harness({ exec: async () => ({ stdout: value }) });
    assert.deepEqual(await auth.getCredentials(), malformedCredential);
  });
}

it("reports the Together malformed-key reply when the error scrub refuses the key", async () => {
  const { auth } = harness({ env: keyEnv(keys.primary), onKeyLoaded: () => false });
  assert.deepEqual(await auth.getCredentials(), malformedCredential);
});

it("starts a new read after a failed Keychain attempt", async () => {
  let first = true;
  const { auth, readKey, calls } = harness({ exec: async () => {
    if (first) { first = false; throw new Error("failure"); }
    return { stdout: keys.primary };
  } });
  assert.deepEqual(await auth.getCredentials(), keychainFault);
  assert.deepEqual(await readKey(signal()), keyFrom(keys.primary, "keychain"));
  assert.equal(calls.length, 2);
});

it("bounds the whole shared wait even when the exec seam does not settle on abort", async () => {
  const { auth, calls, timers } = harness({ exec: async () => new Promise(() => {}) });
  const request = signal();
  const result = auth.getCredentials(request);
  const second = auth.getCredentials();
  timers[0]?.expire();
  assert.deepEqual(await Promise.all([result, second]), [keychainFault, keychainFault]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.[2].signal.aborted, true);
  assert.equal(request.aborted, false);
  assert.equal(timers[0]?.cleared, true);
});

it("does not start a read for an already-aborted caller", async () => {
  const { readKey, calls, timers } = harness();
  const request = AbortSignal.abort(new Error(keys.primary));
  assert.deepEqual(await readKey(request), cancelled);
  assert.equal(calls.length, 0);
  assert.equal(timers.length, 0);
});

// Typecheck this function, but do not execute an invalid dependency setup.
const checkRequiredSeams = ({ env, platform, exec, setTimer }: TogetherKeyReaderDeps) => {
  // @ts-expect-error The env seam is required.
  createTogetherKeyReader({ platform, exec, setTimer });
  // @ts-expect-error The platform seam is required.
  createTogetherKeyReader({ env, exec, setTimer });
  // @ts-expect-error The exec seam is required.
  createTogetherKeyReader({ env, platform, setTimer });
  // @ts-expect-error The timer seam is required.
  createTogetherKeyReader({ env, platform, exec });
};
void checkRequiredSeams;
