import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, it } from "node:test";
import { textDelta } from "../fixtures/cursor-sdk-events.js";
import { cleanUp } from "../helpers/clean-up.js";
import { readExecLog, runCliChild } from "../helpers/cli-child.js";
import {
  checkPrivate, commandHomes, type CursorBlock, cursorRows, installedCommand, modelRows, MODELS_PREFIX, PRIVATE, ROUTE_ENV,
} from "../helpers/cursor-command.js";
import { installCursorServe } from "../helpers/cursor-fake-sdk.js";
import { HOST_KEY, STORED_KEY } from "../helpers/cursor-host-child.js";
import { messageOf, request, script, textBlock } from "../helpers/cursor-leg-fixture.js";
import { startRelayChild } from "../helpers/relay-child.js";

const install = installCursorServe();
after(() => install.remove());
const commandHome = commandHomes(install);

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
        await writeFile(join(folders.cacheHome, "agent"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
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
