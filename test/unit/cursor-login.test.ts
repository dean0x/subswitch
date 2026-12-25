import assert from "node:assert/strict";
import { chmod, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { CURSOR_COMMAND_ERRORS, CURSOR_LOGIN_COMMAND, CURSOR_SESSION_ERRORS } from "../../src/cursor-errors.js";
import type { CursorHost, CursorHostFault } from "../../src/cursor-host.js";
import type { CursorLoginStatus } from "../../src/cursor-host-connection.js";
import { makeRealFsDeps } from "../../src/init.js";
import { loginUsage, parseLogin, runLogin, type LoginDeps } from "../../src/login.js";
import { err, ok, type Result } from "../../src/result.js";
import { cliChildFolders } from "../helpers/cli-child.js";
import { createFakeHost } from "../helpers/cursor-fake-host.js";

const URL_TEXT = "https://sign-in.example.test/login";
const DONE = [
  "The Cursor sign-in is stored.",
  "Run `subswitch doctor` to check the route.",
  "A relay that runs uses the new sign-in for new conversations, without a restart. After a refused request, this can take up to 30 seconds.",
  "A relay that started with CURSOR_API_KEY keeps that key. To use the sign-in, run `subswitch restart` from a shell without the key.",
];
const WAIT = ["Open this URL in your browser to sign in to Cursor:", URL_TEXT, "Subswitch waits for the end of the sign-in. Press Ctrl+C to stop."];
const START_CLEAN = "Remove the folder cursor-sdk/home in the Subswitch state folder, then run `subswitch login cursor` again.";

const fixture = async (t: TestContext, config: object = { providers: { cursor: {} } }) => {
  const { home, configFile } = await cliChildFolders();
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(configFile, JSON.stringify(config));
  const lines: string[] = [];
  const unused = async () => assert.fail("The Cursor login must not ask, and must not use Keychain or agy");
  const deps: LoginDeps = {
    platform: "darwin", cwd: join(home, "project"), env: { HOME: home, SUBSWITCH_CONFIG: configFile }, isTTY: false,
    fs: { readFile: makeRealFsDeps({ privateTarget: true }).readFile, stageWrite: unused },
    prompts: unused, store: unused, readBack: unused, checkAgyVersion: unused,
    serviceConfigPath: () => undefined, validateConfig: () => true,
    withCursorHost: (task) => task(createFakeHost().host),
    write: (line) => { lines.push(line); },
  };
  return { deps, lines, configFile, run: async (changes: Partial<LoginDeps> = {}) => {
    lines.length = 0;
    const command = parseLogin(["cursor"]);
    assert.ok(command.ok);
    return runLogin(command.value, { ...deps, ...changes });
  } };
};
const ending = (end: Result<CursorLoginStatus, CursorHostFault>): LoginDeps["withCursorHost"] => {
  const host: Pick<CursorHost, "login"> = { login: async () => end };
  return (task) => task(host);
};

it("has one row with no flags, and each row that names the command has the name of the usage text", () => {
  const commands = loginUsage();
  assert.deepEqual(commands, ["subswitch login zai [--accept-terms]", "subswitch login agy [--accept-terms]", "subswitch login cursor",
    "subswitch login devin [--accept-terms]"]);
  for (const args of [["cursor", "--accept-terms"], ["cursor", "x"], ["grok-build"]]) assert.equal(parseLogin(args).ok, false);
  assert.equal(CURSOR_LOGIN_COMMAND, `\`${commands.find(command => command.startsWith("subswitch login cursor"))}\``);
  const named = Object.entries(CURSOR_SESSION_ERRORS).filter(([, { text }]) => text.includes("subswitch login"));
  assert.deepEqual(named.map(([code]) => code), ["signed_out", "key_refused", "auth_file_unavailable", "auth_file_unsafe"]);
  for (const text of [...named.map(([, row]) => row.text), ...Object.values(CURSOR_COMMAND_ERRORS)]) {
    assert.equal(text.split("subswitch login").length, text.split(CURSOR_LOGIN_COMMAND).length, text);
  }
});

it("prints the URL as its own line and what to do next, with no terminal and no question", async (t) => {
  const f = await fixture(t);
  assert.equal(await f.run(), 0);
  assert.deepEqual(f.lines, [...WAIT, ...DONE]);
});

it("exits with 1 and one fixed row for each other status", async (t) => {
  const f = await fixture(t);
  for (const [status, text] of [
    ["auth_file_unsafe", `The stored Cursor sign-in is not private, so Subswitch does not use it. ${START_CLEAN}`],
    ["auth_file_unavailable", `Subswitch could not read the stored Cursor sign-in. ${START_CLEAN}`],
    ["login_failed", "The Cursor sign-in did not succeed. Run `subswitch login cursor` again, and finish the sign-in in the browser in less than 25 minutes."],
  ] as const) {
    assert.equal(await f.run({ withCursorHost: ending(ok(status)) }), 1, status);
    assert.deepEqual(f.lines, [text]);
  }
});

it("exits with 1 and the fixed row of each host fault", async (t) => {
  const f = await fixture(t);
  for (const [code, text] of Object.entries(CURSOR_COMMAND_ERRORS)) {
    assert.equal(await f.run({ withCursorHost: ending(err(code as CursorHostFault)) }), 1, code);
    assert.deepEqual(f.lines, [text]);
    assert.match(text, /^[A-Z][^\n]+\.$/);
    // The command does not send a request, so no row speaks of a message or of a second try by the relay.
    assert.doesNotMatch(text, /send|message|next valid request|start Subswitch again/i);
  }
  assert.equal(CURSOR_COMMAND_ERRORS.sdk_missing, "The Cursor SDK is missing. To add it, reinstall Subswitch with optional dependencies.");
  assert.equal(CURSOR_COMMAND_ERRORS.host_start_failed,
    "Subswitch could not start the Cursor host. Run the command again. If it fails again, reinstall Subswitch.");
});

it("names a CURSOR_API_KEY of any form before the URL, never shows its value, and still signs in", async (t) => {
  const f = await fixture(t);
  const valid = "marker-key-0123456789";
  for (const [value, text] of [
    [valid, "CURSOR_API_KEY is set. For a relay that starts from this shell, the key has priority over the new sign-in."],
    ...["", "  ", "marker key", "short"].map((bad) => [bad, "CURSOR_API_KEY is set, but its value is not valid. A relay that starts from this shell "
      + "refuses it and does not use the new sign-in. Unset CURSOR_API_KEY to use the sign-in."] as const),
  ] as const) {
    assert.equal(await f.run({ env: { ...f.deps.env, CURSOR_API_KEY: value } }), 0);
    assert.deepEqual(f.lines, [text, ...WAIT, ...DONE]);
  }
  assert.doesNotMatch(f.lines.join("\n"), /marker|short/);
});

it("says in one line what the config does with the route, and changes no config", async (t) => {
  for (const [config, notice] of [
    [{ providers: { cursor: { enabled: false } } }, "The config turns the Cursor route off: providers.cursor.enabled is false."],
    [{}, "The config has no providers.cursor block. The route works without it, but `subswitch doctor` then does not check the sign-in."],
  ] as const) {
    const f = await fixture(t, config);
    const before = await stat(f.configFile, { bigint: true });
    assert.equal(await f.run(), 0);
    assert.deepEqual(f.lines.slice(-1), [notice]);
    assert.deepEqual(f.lines.slice(0, -1), [...WAIT, ...DONE]);
    const after = await stat(f.configFile, { bigint: true });
    assert.deepEqual([after.ino, after.ctimeNs, await readFile(f.configFile, "utf8")], [before.ino, before.ctimeNs, JSON.stringify(config)]);
  }
});

it("needs no config: an absent, broken or refused file changes nothing in the login", async (t) => {
  const f = await fixture(t);
  await writeFile(f.configFile, "{");
  assert.equal(await f.run(), 0);
  assert.deepEqual(f.lines, [...WAIT, ...DONE]);
  assert.equal(await f.run({ env: { SUBSWITCH_CONFIG: "relative.json" } }), 0);
  assert.deepEqual(f.lines, [...WAIT, ...DONE]);
  await chmod(f.configFile, 0o600);
  await rm(f.configFile);
  assert.equal(await f.run(), 0);
  assert.match(f.lines.at(-1) ?? "", /no providers\.cursor block/);
});
