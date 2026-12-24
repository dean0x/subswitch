import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, link, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { after, it, type TestContext } from "node:test";
import { SDK_CALL, textDelta, toolEvent } from "../fixtures/cursor-sdk-events.js";
import { cleanUp } from "../helpers/clean-up.js";
import { cliChildFolders, offlineDoctorConfig, readExecLog, runCliChild } from "../helpers/cli-child.js";
import { checkNoHostStays, checkPrivate, cursorFolders, installedCommand, PRIVATE, privateSignIn, startCommand } from "../helpers/cursor-command.js";
import { writeFakeCursorAgent } from "../helpers/cursor-fake-agent.js";
import { installCursorServe } from "../helpers/cursor-fake-sdk.js";
import { HOST_KEY, STORED_KEY } from "../helpers/cursor-host-child.js";
import { follow, messageOf, request, resultFor, script, textBlock } from "../helpers/cursor-leg-fixture.js";
import { startRelayChild } from "../helpers/relay-child.js";

const install = installCursorServe();
after(() => install.remove());

type CursorBlock = Readonly<Record<string, unknown>>;
/** A scratch home. Its state folder does not exist before the command. */
const commandHome = async (t: TestContext, block?: CursorBlock) => {
  const folders = await cliChildFolders();
  cleanUp(t, () => rm(folders.home, { recursive: true, force: true }));
  const cursor = cursorFolders(folders);
  const configure = async (changed?: CursorBlock) => writeFile(folders.configFile,
    JSON.stringify(await offlineDoctorConfig({ providers: { ollama: { enabled: false }, ...(changed === undefined ? {} : { cursor: changed }) } })));
  await configure(block);
  const from = install.hosts().length;
  return {
    folders, cursor, configure, hosts: () => install.hosts().length - from,
    signIn: async (fields: Readonly<Record<string, unknown>> = {}, mode = 0o600) => {
      await mkdir(dirname(cursor.authFile), { recursive: true, mode: 0o700 });
      await writeFile(cursor.authFile, JSON.stringify(privateSignIn(fields)));
      await chmod(cursor.authFile, mode);
    },
    run: (args: readonly string[], env: Readonly<Record<string, string>> = {}, recordFsUnder = folders.cacheHome) =>
      runCliChild(folders, args, { ...installedCommand(install, env), recordFsUnder }),
    checkGone: () => checkNoHostStays(install, folders, from),
  };
};
const linesOf = (stdout: string, pattern: RegExp): readonly string[] => stdout.split("\n").filter((line) => pattern.test(line));
const cursorRows = (stdout: string) => linesOf(stdout, /^ {2}cursor[ .]/);
const modelRows = (stdout: string) => linesOf(stdout, /^ {2}(?:cursor:|The Cursor account list)/);
const MODELS_PREFIX = "  cursor:<model-id> or grok-build:<model-id>  →  ";
const ROUTE_ENV = { NO_COLOR: "1", SUBSWITCH_LIMIT_RECORDING: "0" };

for (const [block, models] of [[undefined, "auto (no block)"], [{ enabled: false }, "turned off (enabled: false)"]] as const) {
  it(`doctor and models look for no Cursor file and start no host with ${block === undefined ? "no block" : "a block that is off"}`, async (t) => {
    const { signIn, folders, hosts, run } = await commandHome(t, block);
    await signIn();
    for (const args of [["doctor"], ["models"], ["models", "--json"]]) {
      await writeFile(folders.execLog, "");
      const result = await run(args, { CURSOR_API_KEY: HOST_KEY, PATH: folders.cacheHome });
      const calls = (await readExecLog(folders)).filter((line) => !/^(?:preload|network connect|tls\.connect|execFile \/usr\/bin\/security|keychain .*)$/.test(line));
      assert.deepEqual(calls, [], args.join(" "));
      if (args[0] === "doctor") assert.match(cursorRows(result.stdout).join("\n"), /^ {2}cursor auth: +not turned on [^\n]*$/);
      else if (args.length === 1) assert.deepEqual(modelRows(result.stdout), [MODELS_PREFIX + models]);
    }
    assert.equal(hosts(), 0);
  });
}

it("serve waits for a valid Cursor turn before the folder setup and the host start", async () => {
  for (const active of [false, true]) {
    const earlier = install.hosts().length;
    const relay = await startRelayChild({
      install, config: { anthropic: { baseUrl: "http://127.0.0.1:9" }, providers: active ? { cursor: {} } : {} },
      env: (folders) => ({ ...ROUTE_ENV, PATH: folders.cacheHome, CURSOR_API_KEY: HOST_KEY }),
      recordFsUnder: "xdg-cache",
      prepare: async (folders) => {
        await mkdir(folders.cacheHome);
        await link(await writeFakeCursorAgent(folders.home), join(folders.cacheHome, "agent"));
      },
    });
    try {
      await relay.waitFor("run `subswitch doctor`");
      const send = (path: string, model: string, body: object = request("Fixture")) => fetch(`http://127.0.0.1:${relay.port}${path}`, {
        method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(3000),
        body: JSON.stringify({ ...body, model }),
      });
      const health = await fetch(`http://127.0.0.1:${relay.port}/__subswitch/health`, { signal: AbortSignal.timeout(3000) });
      assert.equal(health.status, 200);
      await health.text();
      const count = await send("/v1/messages/count_tokens", "cursor:composer-2.5");
      assert.equal(count.status, 200);
      assert.match(await count.text(), /^\{"input_tokens":[1-9][0-9]*\}$/);
      const paid = await send("/v1/messages", "cursor:claude-opus-5-5-max");
      assert.equal(paid.status, 400);
      assert.match(await paid.text(), /not in the Cursor base pool/);

      const discovery = `fs.lstatSync ${join(relay.folders.cacheHome, "agent")}`;
      const hostFolder = join(relay.folders.cacheHome, "subswitch", "cursor-sdk");
      const before = await readExecLog(relay.folders);
      assert.ok(before.every((line) => !line.includes("spawn ")));
      assert.deepEqual([existsSync(hostFolder), install.hosts().length], [false, earlier]);

      const firstTurn = await send("/v1/messages", "cursor:composer-2.5", request(script(["update", textDelta("ready")])));
      assert.deepEqual((await messageOf(firstTurn)).content, [textBlock("ready")]);
      assert.deepEqual([existsSync(hostFolder), install.hosts().length], [true, earlier + 1]);
      // The route never looks for a Cursor program.
      assert.ok(!(await readExecLog(relay.folders)).includes(discovery));
      assert.doesNotMatch(relay.stderr + relay.stdout, /cursor[^\n]*https?:\/\//i);
    } finally {
      await relay.cleanup();
    }
  }
});

const LOGIN = ["login", "cursor"];
const loginUrl = "https://sign-in.example.test/login?flow=marker";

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

const pathNotice = "  The Cursor route does not use providers.cursor.binaryPath. You can remove this key.";
const noticesIn = (output: string): readonly string[] => output.split("\n").filter((line) => /binaryPath/.test(line));

it("doctor gives one fixed notice for binaryPath, also in a block that is off, and keeps its exit code (TP-3)", async (t) => {
  const binaryPath = "/fixture/private/agent";
  const { signIn, configure, run } = await commandHome(t);
  await signIn();
  const doctor = async (block: CursorBlock, ...flags: readonly string[]) => {
    await configure(block);
    return run(["doctor", ...flags]);
  };
  for (const enabled of [false, true]) {
    const plain = await doctor({ enabled });
    const withPath = await doctor({ enabled, binaryPath });
    assert.deepEqual([plain, withPath].map(({ stdout }) => noticesIn(stdout)), [[], [pathNotice]]);
    assert.equal(withPath.code, plain.code);
    // The path changes no other row.
    assert.deepEqual(cursorRows(withPath.stdout), cursorRows(plain.stdout));
    assert.ok(!withPath.stdout.includes(binaryPath));
  }
  const json = await doctor({ enabled: false }, "--json");
  const jsonWithPath = await doctor({ enabled: false, binaryPath }, "--json");
  assert.equal(jsonWithPath.code, json.code);
  assert.deepEqual(noticesIn(jsonWithPath.stdout + jsonWithPath.stderr), []);
});

for (const enabled of [true, false]) {
  it(`serve gives one fixed warning at its start for binaryPath in a block with enabled ${enabled} (TP-3)`, async (t) => {
    const relay = await startRelayChild({
      config: { anthropic: { baseUrl: "http://127.0.0.1:9" }, providers: { cursor: { enabled, binaryPath: "/fixture/private/agent" } } },
      env: { ...ROUTE_ENV, PATH: "" }, offlineDarwin: true,
    });
    t.after(relay.cleanup);
    await relay.waitFor("run `subswitch doctor`");
    const lines = (relay.stderr + relay.stdout).split("\n").filter((line) => /binary_?path|\/fixture\/private/i.test(line));
    assert.equal(lines.length, 1);
    assert.match(lines[0] ?? "", /level=warn event=cursor_binary_path_ignored path=providers\.cursor\.binaryPath$/);
  });
}

for (const args of [["doctor"], ["serve", "--detach"]]) {
  it(`${args[0]} refuses a Cursor block in a project file before any Cursor lookup`, async (t) => {
    const { folders, hosts, run } = await commandHome(t);
    await writeFile(join(folders.home, "subswitch.config.json"), JSON.stringify({ providers: { cursor: {} } }));
    const result = await run(args, { SUBSWITCH_CONFIG: "", CURSOR_API_KEY: HOST_KEY });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /providers\.cursor not allowed in project configuration/);
    assert.deepEqual(await readExecLog(folders), ["preload"]);
    assert.equal(hosts(), 0);
  });
}

const SDK_ROW = "  cursor SDK:         1.6.1";
const paidRow = (state: string) => `  cursor paid models: ${state} — providers.cursor.allowPaidModels`;

it("doctor shows the SDK, the source and the end of the sign-in from one host, and starts no program", async (t) => {
  install.configure({});
  const { folders, cursor, signIn, configure, hosts, run, checkGone } = await commandHome(t, { enabled: false });
  const base = await run(["doctor"]);
  await configure({});
  await signIn({ apiKeyExpiresAtMs: Date.UTC(2099, 0, 2, 3, 4, 5) });
  await writeFile(folders.execLog, "");
  const started = performance.now();
  const stored = await run(["doctor"]);
  assert.ok(performance.now() - started < 5_000, "The command must not wait for a timer");
  assert.deepEqual(cursorRows(stored.stdout), [SDK_ROW, "  cursor sign-in:     stored sign-in (expires 2099-01-02T03:04:05.000Z)", paidRow("disabled")]);
  assert.equal(stored.code, base.code);
  assert.deepEqual((await readExecLog(folders)).filter((line) => line.includes("spawn ")), [`allowed spawn ${process.execPath}`]);
  await configure({ allowPaidModels: true });
  const key = await run(["doctor"], { CURSOR_API_KEY: HOST_KEY });
  assert.deepEqual(cursorRows(key.stdout), [SDK_ROW, "  cursor sign-in:     CURSOR_API_KEY (from this shell; Cursor did not check it)", paidRow("enabled")]);
  assert.equal(key.code, base.code);
  assert.equal(hosts(), 2);
  checkGone();
  // The doctor asks for no model list, so it sends nothing to Cursor.
  assert.ok(!cursor.calls().some((kind) => ["models", "login", "create"].includes(kind)));
  checkPrivate(folders, [STORED_KEY, HOST_KEY], stored.stdout, stored.stderr, key.stdout, key.stderr);
});

it("doctor fails with one fixed row that says what to do for each sign-in fault", async (t) => {
  install.configure({ errorText: PRIVATE.error });
  const { folders, cursor, signIn, hosts, run, checkGone } = await commandHome(t, {});
  const signedOut = await run(["doctor"]);
  const outRow = "  cursor sign-in:     FAIL (Subswitch has no valid Cursor sign-in. Run `subswitch login cursor`, or set CURSOR_API_KEY.)";
  assert.deepEqual(cursorRows(signedOut.stdout), [SDK_ROW, outRow, paidRow("disabled")]);
  assert.equal(signedOut.code, 1);
  // A signed-out state needs no host.
  assert.equal(hosts(), 0);
  for (const [prepare, env, text] of [
    [() => signIn({ apiKeyExpiresAtMs: 1 }), {}, /Run `subswitch login cursor`/],
    [() => signIn({ version: 2 }), {}, /could not read the stored Cursor sign-in/],
    [() => signIn({}, 0o644), {}, /sign-in is not private/],
    [() => signIn(), { CURSOR_API_KEY: "marker key" }, /CURSOR_API_KEY/],
  ] as const) {
    await prepare();
    const result = await run(["doctor"], env);
    assert.equal(result.code, 1);
    const [sdk, row = "", paid] = cursorRows(result.stdout);
    assert.deepEqual([sdk, paid], [SDK_ROW, paidRow("disabled")]);
    assert.match(row, /^ {2}cursor sign-in: +FAIL \(/);
    assert.match(row, text);
    assert.match(row, /subswitch login cursor/);
    checkGone();
    checkPrivate(folders, [STORED_KEY, "marker key"], result.stdout, result.stderr);
  }
  assert.ok(!cursor.calls().includes("login"));
});

it("doctor names an absent or incompatible SDK, an unsafe folder and a host that does not start", async (t) => {
  const missing = "The Cursor SDK is missing. To add it, reinstall Subswitch with optional dependencies.";
  const bare = installCursorServe();
  cleanUp(t, () => bare.remove());
  await rm(join(bare.roots[0] ?? "", "@cursor"), { recursive: true });
  const { folders, cursor, signIn, run, checkGone } = await commandHome(t, {});
  await signIn();
  const absent = await runCliChild(folders, ["doctor"], installedCommand(bare));
  assert.deepEqual([absent.code, cursorRows(absent.stdout)], [1, [`  cursor SDK:         FAIL (${missing})`]]);
  const absentModels = await runCliChild(folders, ["models"], installedCommand(bare));
  assert.deepEqual([absentModels.code, modelRows(absentModels.stdout)], [0, [`${MODELS_PREFIX}base pool only; model list unknown: ${missing}`]]);
  assert.equal(bare.hosts().length, 0);

  install.configure({ failImport: true, errorText: PRIVATE.error });
  const incompatible = await run(["doctor"]);
  assert.equal(incompatible.code, 1);
  assert.match(cursorRows(incompatible.stdout).join("\n"), /^ {2}cursor SDK: +FAIL \(The Cursor SDK is not compatible\./m);
  checkGone();
  checkPrivate(folders, [STORED_KEY], incompatible.stdout, incompatible.stderr);

  await chmod(cursor.root, 0o755);
  const unsafe = await run(["doctor"]);
  assert.equal(unsafe.code, 1);
  assert.match(cursorRows(unsafe.stdout).join("\n"), /^ {2}cursor host: +FAIL \(Subswitch could not use a private Cursor state folder\./m);
});

const listed = (...ids: readonly string[]) => ids.map((id) => ({ id, displayName: PRIVATE.name, description: PRIVATE.email }));
const PLAN = "  The Cursor account list does not show what your plan includes.";

it("models offers only known versions of the account list, by billing group, with one plan sentence", async (t) => {
  const { folders, cursor, signIn, configure, hosts, run, checkGone } = await commandHome(t, {});
  await signIn();
  const all = listed("unknown-model", "claude-opus-5-5", "grok-4.7", "composer-2.5", "gpt-6.3-astra", "grok-4.7-high");
  const paidOnly = listed("claude-opus-5-5");
  const pool = "base pool: cursor:composer-2.5, cursor:grok-4.7";
  for (const [models, changed, text] of [
    [all, {}, `base pool only; ${pool}`],
    [all, { allowPaidModels: true }, `paid models allowed; ${pool}; paid: cursor:claude-opus-5-5, cursor:gpt-6.3-astra (can incur charges)`],
    [paidOnly, { allowPaidModels: true }, "paid models allowed; paid: cursor:claude-opus-5-5 (can incur charges)"],
    [paidOnly, {}, "base pool only; no eligible models listed"],
    [listed(), {}, "base pool only; no eligible models listed"],
  ] as const) {
    install.configure({ models });
    await configure(changed);
    const result = await run(["models"]);
    assert.deepEqual([result.code, result.stderr], [0, ""]);
    assert.deepEqual(modelRows(result.stdout), [MODELS_PREFIX + text, PLAN]);
    checkGone();
    checkPrivate(folders, [STORED_KEY, "unknown-model"], result.stdout);
  }
  assert.equal(hosts(), 5);
  assert.equal(cursor.calls().filter((kind) => kind === "models").length, 5);
});

it("models keeps its exit code and gives one fixed row for a list that did not come", async (t) => {
  const { folders, signIn, hosts, run, checkGone } = await commandHome(t, {});
  const signedOut = await run(["models"]);
  assert.deepEqual([signedOut.code, modelRows(signedOut.stdout), hosts()],
    [0, [MODELS_PREFIX + "base pool only; model list unknown: Subswitch has no valid Cursor sign-in. Run `subswitch login cursor`, or set CURSOR_API_KEY."], 0]);
  await signIn();
  for (const [name, text] of [["AuthenticationError", /subswitch login cursor/], ["NetworkError", /./], ["RateLimitError", /./], ["Error", /./]] as const) {
    install.configure({ modelsFail: { name }, errorText: PRIVATE.error });
    const result = await run(["models"]);
    assert.deepEqual([result.code, result.stderr], [0, ""]);
    const [row = "", ...rest] = modelRows(result.stdout);
    assert.deepEqual(rest, []);
    assert.ok(row.startsWith(MODELS_PREFIX + "base pool only; model list unknown: "));
    assert.match(row, text);
    checkGone();
    checkPrivate(folders, [STORED_KEY], result.stdout);
  }
});

it("doctor --json and models --json start no host and load no SDK, also with a sign-in", async (t) => {
  install.configure({ models: listed("grok-4.7") });
  const { folders, cursor, signIn, hosts, run } = await commandHome(t, {});
  const cursorOf = async (env: Readonly<Record<string, string>> = {}) => {
    const result = await run(["doctor", "--json"], env);
    assert.deepEqual([result.code, result.stderr], [0, ""]);
    checkPrivate(folders, [STORED_KEY, HOST_KEY, "marker key"], result.stdout);
    const { schema, providers } = JSON.parse(result.stdout) as { schema: number; providers: readonly { id: string }[] };
    assert.equal(schema, 1);
    return providers.find(({ id }) => id === "cursor");
  };
  const row = (state: string) => ({ id: "cursor", enabled: true, state, expiresAt: null, renewable: false, sdk: "present" });
  assert.deepEqual(await cursorOf(), row("signed_out"));
  assert.deepEqual(await cursorOf({ CURSOR_API_KEY: HOST_KEY }), row("signed_in"));
  assert.ok(!existsSync(cursor.root));
  await signIn();
  await writeFile(folders.execLog, "");
  assert.deepEqual(await cursorOf(), row("signed_in"));
  const calls = await readExecLog(folders);
  // One check of the directory entry, and no read of the file.
  assert.deepEqual(calls.filter((line) => line.includes(cursor.authFile)), [`fs.lstatSync ${cursor.authFile}`]);
  assert.ok(!calls.some((line) => line.includes("spawn ")));
  assert.deepEqual(await cursorOf({ CURSOR_API_KEY: "marker key" }), row("unknown"));
  assert.equal((await run(["models", "--json"])).code, 0);
  assert.deepEqual([hosts(), cursor.calls()], [0, []]);
});

it("a command leaves the host and the store of another command alone", async (t) => {
  install.configure({ stored: privateSignIn(), loginUrl, loginWaits: true, models: listed("grok-4.7") });
  const { folders, cursor, signIn, run, checkGone } = await commandHome(t, {});
  await signIn();
  const login = startCommand(t, folders, LOGIN, installedCommand(install));
  await login.waitFor("Press Ctrl+C to stop.");
  const stores = cursor.stores();
  assert.equal(stores.length, 1);
  for (const command of ["doctor", "models"]) {
    await run([command]);
    assert.deepEqual(cursor.stores(), stores);
  }
  assert.equal(login.child.exitCode, null);
  login.child.kill("SIGINT");
  assert.deepEqual(await login.end(), [130, null]);
  checkGone();
});

for (const command of ["doctor", "models"]) {
  it(`${command} stops its host after Ctrl+C, SIGTERM and a closed terminal`, async (t) => {
    install.configure({ slowImport: true });
    const { folders, cursor, signIn, hosts, checkGone } = await commandHome(t, {});
    await signIn();
    for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) {
      const before = hosts();
      const running = startCommand(t, folders, [command], installedCommand(install));
      await running.until("a host with its store", () => hosts() > before && cursor.stores().length === 1);
      running.child.kill(signal);
      assert.deepEqual(await running.end(), [code, null]);
      assert.equal(hosts(), before + 1);
      checkGone();
    }
  });
}
