import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { cursorKeyEnvPresence, probeCursorStoredSignIn, selectCursorAuth } from "../../src/cursor-auth.js";
import { redactCredentials } from "../../src/errors.js";

const fixture = "q".repeat(16);
const home = join(tmpdir(), "fixture-cursor-home");
const privatePath = join(home, ".cursor", "sdk", "auth.json");

it("selects the normalized env key ahead of stored sign-in and registers it for redaction", (t) => {
  const lstat = t.mock.fn(() => { throw new Error("unexpected lstat"); });
  const selected = selectCursorAuth(home, { env: { CURSOR_API_KEY: `${fixture}\n` }, lstat });
  assert.ok(selected.ok && selected.value.source === "env" && selected.value.key === fixture);
  assert.equal(lstat.mock.callCount(), 0);
  assert.ok(redactCredentials(`marker ${fixture}`) === "marker <redacted>");
});

it("refuses a present malformed variable without a fallback probe or registration", (t) => {
  const lstat = t.mock.fn(() => {});
  const register = t.mock.fn(() => true);
  for (const raw of ["", "x".repeat(15), "x".repeat(513), ` ${fixture}`, `${fixture}\n\n`, fixture.replace("q", "é")]) {
    assert.deepEqual(selectCursorAuth(home, { env: { CURSOR_API_KEY: raw }, lstat, register }), { ok: false, error: "key_refused" });
  }
  assert.equal(lstat.mock.callCount(), 0);
  assert.equal(register.mock.callCount(), 0);
});

it("refuses the key if registration fails, without a fallback probe", (t) => {
  const lstat = t.mock.fn(() => {});
  const register = t.mock.fn((source: string, key: string) => source !== "cursor" || key !== fixture);
  assert.deepEqual(selectCursorAuth(home, { env: { CURSOR_API_KEY: fixture }, lstat, register }), { ok: false, error: "key_refused" });
  assert.equal(register.mock.callCount(), 1);
  assert.equal(lstat.mock.callCount(), 0);
});

it("reports env state without values or other key names", () => {
  assert.equal(cursorKeyEnvPresence({ GROK_BUILD_API_KEY: fixture }), "absent");
  assert.equal(cursorKeyEnvPresence({ CURSOR_API_KEY: "" }), "malformed");
  assert.equal(cursorKeyEnvPresence({ CURSOR_API_KEY: `${fixture}\n` }), "present");
});

it("probes only the private sign-in path if the env key is absent", (t) => {
  const lstat = t.mock.fn((_path: string) => {});
  const register = t.mock.fn(() => true);
  assert.deepEqual(selectCursorAuth(home, { env: { HOME: "/unused", GROK_BUILD_API_KEY: fixture }, lstat, register }),
    { ok: true, value: { source: "stored" } });
  assert.deepEqual(lstat.mock.calls.map(call => call.arguments), [[privatePath]]);
  assert.equal(register.mock.callCount(), 0);
});

it("distinguishes absence from an uninspectable path and returns fixed codes", () => {
  const lstatWithError = (code: string) => () => { throw Object.assign(new Error("private detail"), { code }); };
  assert.deepEqual(selectCursorAuth(home, { env: {}, lstat: lstatWithError("ENOENT") }), { ok: false, error: "signed_out" });
  for (const code of ["EACCES", "ENOTDIR", "ELOOP"]) {
    assert.deepEqual(selectCursorAuth(home, { env: {}, lstat: lstatWithError(code) }), { ok: false, error: "auth_file_unavailable" });
  }
});

it("detects an entry but neither opens it nor follows a final link", (t) => {
  const root = mkdtempSync(join(tmpdir(), "cursor-auth-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sdk = join(root, ".cursor", "sdk");
  mkdirSync(sdk, { recursive: true });
  assert.deepEqual(probeCursorStoredSignIn(root), { ok: true, value: "absent" });
  const path = join(sdk, "auth.json");
  writeFileSync(path, "not valid JSON", { mode: 0 });
  assert.deepEqual(probeCursorStoredSignIn(root), { ok: true, value: "present" });
  rmSync(path);
  symlinkSync(join(root, "missing"), path);
  assert.ok(lstatSync(path).isSymbolicLink());
  assert.deepEqual(probeCursorStoredSignIn(root), { ok: true, value: "present" });
});
