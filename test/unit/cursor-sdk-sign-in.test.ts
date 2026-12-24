import assert from "node:assert/strict";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import type { CursorSdk } from "../../src/cursor-sdk-loader.js";
import { readCursorSignIn, signInToCursor } from "../../src/cursor-sdk-sign-in.js";
import { writeSignIn } from "../helpers/cursor-host-child.js";

const setup = (t: TestContext) => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "cursor-sdk-sign-in-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const loads: string[] = [];
  class FileCredentialStore {
    constructor(private readonly path: string) {}
    async load(): Promise<unknown> {
      loads.push(this.path);
      try { return JSON.parse(readFileSync(this.path, "utf8")); } catch { return undefined; }
    }
  }
  const read = async (now?: () => number) => {
    const result = await readCursorSignIn({ FileCredentialStore }, home, now);
    return result.ok ? "accepted" : result.error;
  };
  return { home, folder: join(home, ".cursor/sdk"), loads, read, FileCredentialStore };
};
const OTHER_BACKENDS = ["https://api2.cursor.sh.example.test", "http://api2.cursor.sh", "https://example.test", ""];

it("gives the key and the expiry of a private sign-in", async (t) => {
  const { home, loads, FileCredentialStore } = setup(t);
  const apiKeyExpiresAtMs = Date.now() + 60_000;
  const file = writeSignIn(home, { apiKeyExpiresAtMs });
  assert.deepEqual(await readCursorSignIn({ FileCredentialStore }, home),
    { ok: true, value: { key: "stored-key-0123456789", expiresAtMs: apiKeyExpiresAtMs } });
  assert.deepEqual(loads, [file]);
});

it("reports no sign-in for an absent file or folder and for an expired key", async (t) => {
  const { home, read, loads } = setup(t);
  assert.equal(await read(), "signed_out");
  mkdirSync(join(home, ".cursor/sdk"), { recursive: true, mode: 0o700 });
  assert.equal(await read(), "signed_out");
  assert.deepEqual(loads, []);
  writeSignIn(home, { apiKeyExpiresAtMs: 1000 });
  assert.equal(await read(() => 999), "accepted");
  assert.equal(await read(() => 1000), "signed_out");
});

for (const [label, change] of [
  ["a file that others can read", ({ folder }) => chmodSync(join(folder, "auth.json"), 0o640)],
  ["a folder that others can read", ({ folder }) => chmodSync(folder, 0o750)],
  ["a parent that others can write", ({ home }) => chmodSync(join(home, ".cursor"), 0o777)],
  ["a home that others can read", ({ home }) => chmodSync(home, 0o755)],
  ["a link in place of the file", ({ folder }) => {
    renameSync(join(folder, "auth.json"), join(folder, "other.json"));
    symlinkSync(join(folder, "other.json"), join(folder, "auth.json"));
  }],
  ["a second name of the file", ({ folder }) => linkSync(join(folder, "auth.json"), join(folder, "other.json"))],
  ["a link in place of the folder", ({ home, folder }) => {
    renameSync(folder, join(home, "other"));
    symlinkSync(join(home, "other"), folder);
  }],
  ["a file over the size limit", ({ folder }) => writeFileSync(join(folder, "auth.json"), " ".repeat(64 * 1024 + 1))],
] as const satisfies readonly (readonly [string, (paths: { home: string; folder: string }) => void])[]) {
  it(`refuses ${label} before the SDK reads it`, async (t) => {
    const fixture = setup(t);
    writeSignIn(fixture.home);
    change(fixture);
    assert.equal(await fixture.read(), "auth_file_unsafe");
    assert.deepEqual(fixture.loads, []);
  });
}

it("refuses a key of another service and a key with a wrong form", async (t) => {
  const { home, read } = setup(t);
  for (const fields of [...OTHER_BACKENDS.map((backendUrl) => ({ backendUrl })), { apiKey: "short" }, { apiKey: `key with spaces ${"x".repeat(16)}` }]) {
    writeSignIn(home, fields);
    assert.equal(await read(), "key_refused");
  }
});

it("reports a file with no usable form, also one with no expiry", async (t) => {
  const { home, folder, read } = setup(t);
  for (const fields of [{ version: 2 }, { apiKeyExpiresAtMs: undefined }, { apiKeyExpiresAtMs: "soon" }, { apiKey: undefined }]) {
    writeSignIn(home, fields);
    assert.equal(await read(), "auth_file_unavailable");
  }
  writeFileSync(join(folder, "auth.json"), "not json");
  assert.equal(await read(), "auth_file_unavailable");
});

interface LoginOptions {
  readonly openBrowser: boolean;
  readonly signal: AbortSignal;
  readonly store: { readonly path: string };
  onLoginUrl(url: string): void;
}
const login = async (
  t: TestContext, act: (options: LoginOptions, home: string) => Promise<void> | void, prepare?: (home: string) => void,
  showUrl = (_url: string) => true, signal = new AbortController().signal,
) => {
  const { home, FileCredentialStore } = setup(t);
  prepare?.(home);
  const calls: LoginOptions[] = [];
  const Cursor: CursorSdk["Cursor"] = {
    models: { list: async () => [] },
    auth: { login: async (given) => {
      const options = given as LoginOptions;
      calls.push(options);
      await act(options, home);
      return { apiKey: "returned-key-0123456789" };
    } },
  };
  return { status: await signInToCursor({ Cursor, FileCredentialStore }, home, showUrl, signal), calls, home };
};

it("signs in with no browser and only into the private folder", async (t) => {
  const urls: string[] = [];
  const { status, calls, home } = await login(t, (options, folder) => {
    options.onLoginUrl("https://sign-in.example.test/");
    writeSignIn(folder);
  }, undefined, (url) => urls.push(url) > 0);
  assert.equal(status, "success");
  assert.deepEqual(urls, ["https://sign-in.example.test/"]);
  assert.equal(calls[0]?.openBrowser, false);
  assert.equal(calls[0]?.store.path, join(home, ".cursor/sdk/auth.json"));
});

it("reports the state of the file after the sign-in", async (t) => {
  assert.equal((await login(t, (_options, home) => { writeSignIn(home, {}, 0o644); })).status, "auth_file_unsafe");
  assert.equal((await login(t, (_options, home) => { writeSignIn(home, { version: 2 }); })).status, "auth_file_unavailable");
  assert.equal((await login(t, () => {})).status, "login_failed");
  assert.equal((await login(t, () => { throw new Error("private"); })).status, "login_failed");
});

it("starts no sign-in in an unsafe folder or after a stop", async (t) => {
  const unsafe = await login(t, () => {}, (home) => symlinkSync(tmpdir(), join(home, ".cursor")));
  assert.deepEqual([unsafe.status, unsafe.calls.length], ["auth_file_unsafe", 0]);
  const stopped = await login(t, () => {}, undefined, undefined, AbortSignal.abort());
  assert.deepEqual([stopped.status, stopped.calls.length], ["login_failed", 0]);
});

it("stops a sign-in if the relay can not get its URL", async (t) => {
  const { status, calls } = await login(t, (options) => {
    options.onLoginUrl("http://not-safe.example.test/");
    if (options.signal.aborted) throw new Error("stopped");
  }, undefined, () => false);
  assert.deepEqual([status, calls[0]?.signal.aborted], ["login_failed", true]);
});
