import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, link, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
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

const scenario = {
  "--version": { stdout: "2026.11.29 Fixture build\n" },
  status: { stdout: "Unparsed fixture status\n" },
  models: { stdout: "Available models\n\ncomposer-2.5 - ​Fixture label\nclaude-opus-5-5-max - Fixture paid label\ncursor-grok-4.5-high - Fixture label\nclaude-opus-5-5-high - Fixture paid label\nunknown-model - Fixture label\n\nTip: Fixture tip\n" },
};

const paidOnlyCatalog = "Available models\n\nclaude-opus-5-5-max - Fixture paid label\nclaude-opus-5-5-high - Fixture paid label\nunknown-model - Fixture label\n\nTip: Fixture tip\n";

const setup = async (t: TestContext, catalog = scenario.models.stdout) => {
  const folders = await cliChildFolders();
  t.after(() => rm(folders.home, { recursive: true, force: true }));
  const binaryPath = await writeFakeCursorAgent(folders.home, { ...scenario, models: { stdout: catalog } });
  return { folders, binaryPath, state: join(folders.cacheHome, "subswitch") };
};

const options = (path: string, watch: string) => ({
  env: { PATH: path, NO_COLOR: "1", SUBSWITCH_TEST_CURSOR_FAKE: "1", SUBSWITCH_LIMIT_RECORDING: "0" },
  recordFsUnder: watch,
});

const modelLine = (stdout: string): string => {
  const rows = stdout.split("\n").filter((line) => /^\s+cursor:/.test(line));
  assert.equal(rows.length, 1, "Show exactly one Cursor summary");
  return rows.join("");
};

for (const command of ["doctor", "models"] as const) {
  it(`${command} probes neither PATH nor Cursor folders before opt-in`, async (t) => {
    const { folders, binaryPath } = await setup(t);
    const candidate = join(folders.cacheHome, "agent");
    await mkdir(folders.cacheHome);
    await link(binaryPath, candidate);
    const opts = options(folders.cacheHome, folders.cacheHome);
    await writeFile(folders.configFile, JSON.stringify(await offlineDoctorConfig({ providers: { ollama: { enabled: false } } })));
    const absent = await runCliChild(folders, [command], opts);
    const calls = await readExecLog(folders);
    assert.deepEqual(calls.filter((line) => line !== "execFile /usr/bin/security"), ["preload"]);

    // The preload refuses the hard link as an executable. It still records discovery.
    await writeFile(folders.execLog, "");
    await writeFile(folders.configFile, JSON.stringify(await offlineDoctorConfig({ providers: { cursor: {} } })));
    await runCliChild(folders, [command], opts);
    const optedIn = await readExecLog(folders);
    assert.ok(optedIn.includes(`fs.lstatSync ${candidate}`), "Record PATH discovery with the block");
    assert.ok(optedIn.includes(`fs/promises.mkdir ${join(folders.cacheHome, "subswitch", "cursor-cwd")}`));
    assert.ok(optedIn.includes(`spawn ${candidate}`), "Record the refused start with the block");
    if (command === "models") {
      assert.match(modelLine(absent.stdout), /cursor:<model-id>.*auto \(no block\)$/);
    }
  });
}

it("serve waits for a valid Cursor turn before the folder setup and the host start", async (t) => {
  const install = installCursorServe();
  cleanUp(t, () => install.remove());
  for (const active of [false, true]) {
    const earlier = install.hosts().length;
    const relay = await startRelayChild({
      install, config: { anthropic: { baseUrl: "http://127.0.0.1:9" }, providers: active ? { cursor: {} } : {} },
      env: (folders) => ({ ...options(folders.cacheHome, folders.cacheHome).env, CURSOR_API_KEY: HOST_KEY }),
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

const install = installCursorServe();
after(() => install.remove());

/** A scratch home. Its state folder does not exist before the command. */
const commandHome = async (t: TestContext, config: Readonly<Record<string, unknown>> = { providers: { cursor: {} } }) => {
  const folders = await cliChildFolders();
  cleanUp(t, () => rm(folders.home, { recursive: true, force: true }));
  await writeFile(folders.configFile, JSON.stringify(await offlineDoctorConfig(config)));
  const from = install.hosts().length;
  return {
    folders, cursor: cursorFolders(folders), hosts: () => install.hosts().length - from,
    run: (args: readonly string[], env: Readonly<Record<string, string>> = {}) => runCliChild(folders, args, installedCommand(install, env)),
    checkGone: () => checkNoHostStays(install, folders, from),
  };
};
const LOGIN = ["login", "cursor"];
const loginUrl = "https://sign-in.example.test/login?flow=marker";

it("login signs in through the real host with no terminal, prints the URL and no private text, and leaves no host (TP-10)", async (t) => {
  const stored = privateSignIn();
  install.configure({ stored, loginUrl });
  const { folders, cursor, hosts, run, checkGone } = await commandHome(t);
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
  assert.deepEqual((await readExecLog(folders)).filter((line) => line !== "preload"), [`allowed spawn ${process.execPath}`]);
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

it("a relay uses a new sign-in with no restart, also after an expired one, and the login leaves its open chat alone", async (t) => {
  install.configure({ stored: privateSignIn(), loginUrl });
  const relay = await startRelayChild({
    install, config: { anthropic: { baseUrl: "http://127.0.0.1:9" }, providers: {} }, env: { NO_COLOR: "1", SUBSWITCH_LIMIT_RECORDING: "0" },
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
  const login = async () => assert.equal((await runCliChild(relay.folders, LOGIN, installedCommand(install))).code, 0);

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
  assert.deepEqual(cursor.stores(relay.port), stores);
  await say("second");
  const call = held.content.find(({ type }) => type === "tool_use");
  const resumed = await messageOf(await send(follow(body, held, [resultFor(call ?? {}, "fixture result")])));
  assert.match(JSON.stringify(resumed.content), /fixture result/);
  // Three starts: the relay and two logins. So the held run went on in the first host of the relay.
  assert.equal(install.hosts().length, from + 3);
  assert.deepEqual(cursor.stores(), []);
  checkPrivate(relay.folders, [], relay.stdout, relay.stderr);
});

const pathNotice = "  The Cursor route does not use providers.cursor.binaryPath. You can remove this key.";
const noticesIn = (output: string): readonly string[] => output.split("\n").filter((line) => /binaryPath/.test(line));

it("doctor gives one fixed notice for binaryPath, also in a block that is off, and keeps its exit code (TP-3)", async (t) => {
  const { folders, binaryPath, state } = await setup(t);
  const opts = options(folders.home, state);
  const doctor = async (cursor: Record<string, unknown>, ...flags: readonly string[]) => {
    await writeFile(folders.configFile, JSON.stringify(await offlineDoctorConfig({ providers: { cursor } })));
    return runCliChild(folders, ["doctor", ...flags], opts);
  };
  const off = await doctor({ enabled: false });
  const offWithPath = await doctor({ enabled: false, binaryPath });
  const on = await doctor({ binaryPath });
  assert.deepEqual([off, offWithPath, on].map(({ stdout }) => noticesIn(stdout)), [[], [pathNotice], [pathNotice]]);
  assert.equal(offWithPath.code, off.code);
  assert.ok(!offWithPath.stdout.includes(binaryPath));

  const json = await doctor({ enabled: false }, "--json");
  const jsonWithPath = await doctor({ enabled: false, binaryPath }, "--json");
  assert.equal(jsonWithPath.code, json.code);
  assert.deepEqual(noticesIn(jsonWithPath.stdout + jsonWithPath.stderr), []);
});

for (const enabled of [true, false]) {
  it(`serve gives one fixed warning at its start for binaryPath in a block with enabled ${enabled} (TP-3)`, async (t) => {
    const relay = await startRelayChild({
      config: { anthropic: { baseUrl: "http://127.0.0.1:9" }, providers: { cursor: { enabled, binaryPath: "/fixture/private/agent" } } },
      env: { NO_COLOR: "1", PATH: "", SUBSWITCH_LIMIT_RECORDING: "0" }, offlineDarwin: true,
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
    const { folders, binaryPath, state } = await setup(t);
    await writeFile(join(folders.home, "subswitch.config.json"), JSON.stringify({ providers: { cursor: { binaryPath } } }));
    const opts = options(folders.home, state);
    const result = await runCliChild(folders, args, { ...opts, env: { ...opts.env, SUBSWITCH_CONFIG: "" } });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /providers\.cursor not allowed in project configuration/);
    assert.deepEqual(await readExecLog(folders), ["preload"]);
  });
}

it("reads the fake catalog once per doctor or models invocation from the neutral folder", async (t) => {
  const { folders, binaryPath, state } = await setup(t);
  const linkPath = join(folders.home, "cursor-link");
  await symlink(binaryPath, linkPath);
  const opts = options(folders.home, state);
  const configure = async (cursor: { readonly allowPaidModels?: boolean }) => writeFile(folders.configFile,
    JSON.stringify(await offlineDoctorConfig({ providers: { cursor: { binaryPath: linkPath, ...cursor } } })));

  await configure({});
  const doctor = await runCliChild(folders, ["doctor"], opts);
  assert.ok(doctor.stdout.includes(binaryPath));
  assert.ok(!doctor.stdout.includes(linkPath));
  assert.match(doctor.stdout, /cursor sign-in: +WARN .*unknown/);
  const base = await runCliChild(folders, ["models"], opts);
  assert.equal(base.code, 0);
  assert.match(modelLine(base.stdout), /cursor:<model-id>.*base pool only.*base pool: cursor:composer-2\.5, cursor:cursor-grok-4\.5-high$/);
  assert.doesNotMatch(base.stdout, /paid:|cursor:claude-opus-5-5-max|cursor:claude-opus-5-5-high|unknown-model|Fixture/);
  await configure({ allowPaidModels: true });
  const paid = await runCliChild(folders, ["models"], opts);
  assert.equal(paid.code, 0);
  assert.match(modelLine(paid.stdout),
    /paid models allowed.*base pool: cursor:composer-2\.5, cursor:cursor-grok-4\.5-high; paid: cursor:claude-opus-5-5-max, cursor:claude-opus-5-5-high.*can incur charges/);
  assert.doesNotMatch(base.stdout + paid.stdout, /providers\.cursor\.allowPaidModels/);
  assert.doesNotMatch(doctor.stdout + doctor.stderr + paid.stdout, /Fixture|Unparsed/);

  const trace = await readFile(join(folders.home, "trace.jsonl"), "utf8");
  assert.deepEqual([...trace.matchAll(/"kind":"([^"]+)"/g)].map(([, kind]) => kind), ["--version", "status", "models", "models", "models"]);
  assert.deepEqual([...trace.matchAll(/"cwd":"([^"]+)"/g)].map(([, cwd]) => cwd),
    Array<string>(5).fill(join(state, "cursor-cwd")));
});

it("lists only the paid group when the catalog has only paid models and the user opts in", async (t) => {
  const { folders, binaryPath, state } = await setup(t, paidOnlyCatalog);
  const cursor = { binaryPath, allowPaidModels: true };
  await writeFile(folders.configFile, JSON.stringify(await offlineDoctorConfig({ providers: { cursor } })));
  const result = await runCliChild(folders, ["models"], options(folders.home, state));
  assert.equal(result.code, 0);
  assert.match(modelLine(result.stdout),
    /paid models allowed; paid: cursor:claude-opus-5-5-max, cursor:claude-opus-5-5-high \(can incur charges\)$/);
  assert.doesNotMatch(result.stdout, /base pool:/);
});

it("lists no eligible models when the catalog has only paid models and the policy refuses them", async (t) => {
  const { folders, binaryPath, state } = await setup(t, paidOnlyCatalog);
  const cursor = { binaryPath, allowPaidModels: false };
  await writeFile(folders.configFile, JSON.stringify(await offlineDoctorConfig({ providers: { cursor } })));
  const result = await runCliChild(folders, ["models"], options(folders.home, state));
  assert.equal(result.code, 0);
  assert.match(modelLine(result.stdout), /base pool only; no eligible models listed$/);
  assert.doesNotMatch(result.stdout, /claude-opus-5-5-max|claude-opus-5-5-high/);
});

it("fails doctor before a spawn when the Cursor neutral folder is not private", async (t) => {
  const { folders, binaryPath, state } = await setup(t);
  await mkdir(state, { recursive: true, mode: 0o700 });
  await symlink(folders.home, join(state, "cursor-cwd"));
  await writeFile(folders.configFile, JSON.stringify(await offlineDoctorConfig({ providers: { cursor: { binaryPath } } })));
  const doctor = await runCliChild(folders, ["doctor"], options(folders.home, state));
  assert.equal(doctor.code, 1);
  assert.match(doctor.stdout, /cursor\.binary: +FAIL .*Subswitch could not use a private Cursor state folder\./);
  assert.ok((await readExecLog(folders)).every((line) => !line.includes("spawn ")));
});
