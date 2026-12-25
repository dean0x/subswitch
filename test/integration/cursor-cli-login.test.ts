import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, it } from "node:test";
import { SDK_CALL, textDelta, toolEvent } from "../fixtures/cursor-sdk-events.js";
import { cleanUp } from "../helpers/clean-up.js";
import { offlineDoctorConfig, readExecLog, runCliChild } from "../helpers/cli-child.js";
import {
  checkPrivate, commandHomes, cursorFolders, installedCommand, listed, LOGIN, loginUrl, PRIVATE, privateSignIn, ROUTE_ENV, startCommand,
} from "../helpers/cursor-command.js";
import { installCursorServe } from "../helpers/cursor-fake-sdk.js";
import { HOST_KEY, STORED_KEY } from "../helpers/cursor-host-child.js";
import { follow, messageOf, request, resultFor, script, textBlock } from "../helpers/cursor-leg-fixture.js";
import { startRelayChild } from "../helpers/relay-child.js";

const install = installCursorServe();
after(() => install.remove());
const commandHome = commandHomes(install);

it("login signs in through the real host with no terminal, prints the URL and no private text, and leaves no host (TP-10)", async (t) => {
  const stored = privateSignIn();
  install.configure({ stored, loginUrl });
  const { folders, cursor, hosts, run, checkGone } = await commandHome(t, {});
  const config = await readFile(folders.configFile, "utf8");
  const started = performance.now();
  const result = await run(LOGIN);
  assert.ok(performance.now() - started < 5_000, "The command must not wait for a timer");
  assert.deepEqual([result.code, result.stderr], [0, ""]);
  const lines = result.stdout.split("\n");
  assert.deepEqual(lines.slice(0, 4), ["Open this URL in your browser to sign in to Cursor:", loginUrl,
    "Subswitch waits for the end of the sign-in. Press Ctrl+C to stop.", "The Cursor sign-in is stored."]);
  assert.ok(result.stdout.includes("subswitch doctor"));
  assert.equal(hosts(), 1);
  checkGone();
  assert.equal((await stat(cursor.authFile)).mode & 0o777, 0o600);
  assert.equal(JSON.parse(await readFile(cursor.authFile, "utf8")).apiKey, STORED_KEY);
  assert.deepEqual(cursor.calls().filter((kind) => kind !== "load"), ["login", "dispose"]);
  assert.match(await readFile(cursor.record, "utf8"), /"openBrowser":false/);
  assert.equal(await readFile(folders.configFile, "utf8"), config);
  assert.ok(!existsSync(join(folders.home, ".cursor")));
  // The preload saw the start of the host and of no other program.
  assert.deepEqual((await readExecLog(folders)).filter((line) => !/^(?:preload$|fs[./])/.test(line)), [`allowed spawn ${process.execPath}`]);
  checkPrivate(folders, [STORED_KEY], result.stdout, result.stderr);
});

it("login replaces an expired, a broken and a shared sign-in, also with a key of any form in the env", async (t) => {
  const { cursor, run, checkGone } = await commandHome(t);
  install.configure({ stored: privateSignIn(), loginUrl });
  assert.equal((await run(LOGIN)).code, 0);
  for (const [text, env] of [[JSON.stringify(privateSignIn({ apiKeyExpiresAtMs: 1 })), {}], ["{", {}],
    ["", { CURSOR_API_KEY: "marker key" }], ["", { CURSOR_API_KEY: HOST_KEY }], ["", { CURSOR_API_KEY: "" }]] as const) {
    await writeFile(cursor.authFile, text);
    const result = await run(LOGIN, env);
    assert.equal(result.code, 0, result.stdout);
    assert.equal(JSON.parse(await readFile(cursor.authFile, "utf8")).apiKey, STORED_KEY);
    assert.equal(/^CURSOR_API_KEY is set/.test(result.stdout), Object.hasOwn(env, "CURSOR_API_KEY"));
    assert.doesNotMatch(result.stdout, /marker key/);
    assert.ok(!result.stdout.includes(HOST_KEY));
    checkGone();
  }
  // The login gives no key of the env to the SDK.
  assert.ok(!(await readFile(cursor.record, "utf8")).includes(HOST_KEY));
});

it("login fails with one fixed row and exit code 1, shows no SDK text, and leaves no host", async (t) => {
  for (const [settings, row] of [
    [{ loginFails: true }, /^The Cursor sign-in did not succeed\./m],
    [{ storedMode: 0o644 }, /^The stored Cursor sign-in is not private/m],
    [{ stored: privateSignIn({ version: 2 }) }, /^Subswitch could not read the stored Cursor sign-in\. Remove the folder cursor-sdk\/home /m],
    [{ loginUrl: "http://not-safe.example.test/" }, /^The Cursor sign-in did not succeed\./m],
    [{ failImport: true }, /^The Cursor SDK is not compatible\./m],
  ] as const) {
    const { folders, cursor, run, checkGone } = await commandHome(t);
    install.configure({ stored: privateSignIn(), loginUrl, errorText: PRIVATE.error, ...settings });
    const result = await run(LOGIN);
    assert.deepEqual([result.code, result.stderr], [1, ""]);
    assert.match(result.stdout, row);
    assert.doesNotMatch(result.stdout, /is stored\.|not-safe/);
    checkGone();
    checkPrivate(folders, [STORED_KEY], result.stdout);
    if ("storedMode" in settings) assert.equal((await stat(cursor.authFile)).mode & 0o777, 0o644);
  }
});

it("login gives the fixed row for an absent SDK or an unsafe state folder, and starts nothing", async (t) => {
  const bare = installCursorServe();
  cleanUp(t, () => bare.remove());
  await rm(join(bare.roots[0] ?? "", "@cursor"), { recursive: true });
  const { folders, cursor, hosts, run } = await commandHome(t);
  const missing = await runCliChild(folders, LOGIN, installedCommand(bare));
  assert.deepEqual([missing.code, missing.stdout], [1, "The Cursor SDK is missing. To add it, reinstall Subswitch with optional dependencies.\n"]);
  assert.deepEqual([bare.hosts().length, existsSync(cursor.root)], [0, false]);
  await mkdir(cursor.root, { recursive: true, mode: 0o755 });
  await chmod(cursor.root, 0o755);
  const unsafe = await run(LOGIN);
  assert.equal(unsafe.code, 1);
  assert.match(unsafe.stdout, /^Subswitch could not use a private Cursor state folder\./);
  await rm(cursor.root, { recursive: true });
  await mkdir(join(folders.home, ".git"));
  const repository = await run(LOGIN);
  assert.equal(repository.code, 1);
  assert.match(repository.stdout, /^The Subswitch state folder is inside a git repository\./);
  assert.equal(hosts(), 0);
});

for (const [name, stop, end] of [
  ["Ctrl+C", (child) => child.kill("SIGINT"), [130, null]],
  ["SIGTERM", (child) => child.kill("SIGTERM"), [143, null]],
  ["a closed terminal", (child) => child.kill("SIGHUP"), [129, null]],
] as const satisfies readonly (readonly [string, (child: ChildProcess) => void, readonly [number, null]])[]) {
  it(`login stops its host after ${name}`, async (t) => {
    install.configure({ stored: privateSignIn(), loginUrl, loginWaits: true });
    const { folders, cursor, hosts, checkGone } = await commandHome(t);
    const command = startCommand(t, folders, LOGIN, installedCommand(install));
    await command.waitFor("Press Ctrl+C to stop.");
    assert.equal(cursor.stores().length, 1);
    stop(command.child);
    assert.deepEqual(await command.end(), end);
    assert.equal(hosts(), 1);
    checkGone();
    assert.ok(!existsSync(cursor.authFile));
    // The command ends at once, with no row for the stop.
    assert.ok(command.output().endsWith("Press Ctrl+C to stop.\n"));
  });
}

it("login stops its host when the terminal ends the host first, and when nobody reads the output", async (t) => {
  install.configure({ stored: privateSignIn(), loginUrl, loginWaits: true });
  const both = await commandHome(t);
  const command = startCommand(t, both.folders, LOGIN, installedCommand(install));
  await command.waitFor("Press Ctrl+C to stop.");
  // A closed terminal sends SIGHUP to the full process group.
  process.kill(install.hosts().at(-1) ?? 0, "SIGHUP");
  command.child.kill("SIGHUP");
  assert.deepEqual(await command.end(), [129, null]);
  both.checkGone();

  const closed = await commandHome(t);
  const unread = startCommand(t, closed.folders, LOGIN, installedCommand(install));
  unread.child.stdout?.destroy();
  assert.deepEqual(await unread.end(), [1, null]);
  assert.deepEqual([unread.output(), closed.hosts()], ["", 1]);
  closed.checkGone();
});

it("a relay uses a new sign-in with no restart, also after an expired one, and no command touches its open chat", async (t) => {
  install.configure({ stored: privateSignIn(), loginUrl, models: listed("grok-4.7") });
  // The doctor of this config checks only addresses of this machine.
  const relay = await startRelayChild({
    install, config: await offlineDoctorConfig({ providers: { cursor: {} } }), env: ROUTE_ENV,
  });
  cleanUp(t, () => relay.cleanup());
  await relay.waitFor("run `subswitch doctor`");
  const cursor = cursorFolders(relay.folders);
  const from = install.hosts().length;
  const send = (body: object) => fetch(`http://127.0.0.1:${relay.port}/v1/messages`, {
    method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(5_000), body: JSON.stringify(body),
  });
  const say = async (text: string) => {
    const response = await send(request(script(["update", textDelta(text)])));
    assert.equal(response.status, 200, text);
    assert.deepEqual((await messageOf(response)).content, [textBlock(text)]);
  };
  const command = (...args: readonly string[]) => runCliChild(relay.folders, args, installedCommand(install));
  const login = async () => assert.equal((await command(...LOGIN)).code, 0);

  // With no stored file, no wait starts. The first request after the login works.
  const signedOut = await send(request(script(["update", textDelta("early")])));
  assert.deepEqual([signedOut.status, install.hosts().length], [401, from]);
  assert.match(await signedOut.text(), /subswitch login cursor/);
  await login();
  await say("first");
  assert.equal(install.hosts().length, from + 2);

  const body = request(script(["update", toolEvent("alpha")], ["call", "alpha", {}, { toolCallId: SDK_CALL }], ["results"]));
  const held = await messageOf(await send(body));
  assert.equal(held.stop_reason, "tool_use");
  const stores = cursor.stores(relay.port);
  assert.ok(stores.some((path) => path.endsWith("agents.ndjson")));

  // The host of the relay runs. It reads the stored file again for each new chat.
  await writeFile(cursor.authFile, JSON.stringify(privateSignIn({ apiKeyExpiresAtMs: 1 })));
  assert.equal((await send(request(script(["update", textDelta("late")])))).status, 401);
  await login();
  assert.match((await command("doctor")).stdout, /^ {2}cursor sign-in: +stored sign-in /m);
  assert.match((await command("models")).stdout, /base pool: cursor:grok-4\.7$/m);
  assert.deepEqual(cursor.stores(relay.port), stores);
  await say("second");
  const call = held.content.find(({ type }) => type === "tool_use");
  const resumed = await messageOf(await send(follow(body, held, [resultFor(call ?? {}, "fixture result")])));
  assert.match(JSON.stringify(resumed.content), /fixture result/);
  // One start for the relay and four for the commands. So the held run went on in the first host of the relay.
  assert.equal(install.hosts().length, from + 5);
  assert.deepEqual(cursor.stores(), []);
  checkPrivate(relay.folders, [], relay.stdout, relay.stderr);
});
