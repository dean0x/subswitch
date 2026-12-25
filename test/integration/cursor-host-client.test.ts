import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { Duplex } from "node:stream";
import type { CursorHostClock } from "../../src/cursor-host-connection.js";
import { createFakeHost } from "../helpers/cursor-fake-host.js";
import { dirname, join } from "node:path";
import { after, before, it, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createCursorHost, type CursorHostFault } from "../../src/cursor-host.js";
import type { CursorHostRun } from "../../src/cursor-host-run.js";
import { ok, type Result } from "../../src/result.js";
import { liveCursorHostDeps } from "../../src/server.js";
import { CHANNEL_COUNTS, SDK_CALL, textDelta, toolEvent } from "../fixtures/cursor-sdk-events.js";
import { cleanUp } from "../helpers/clean-up.js";
import { installCursorHost, type FakeSdkInstall } from "../helpers/cursor-fake-sdk.js";
import { HOST_KEY, MODEL, READ_TOOL } from "../helpers/cursor-host-child.js";

let install: FakeSdkInstall;
before(() => { install = installCursorHost(); });
after(() => install.remove());

const PROBE = fileURLToPath(new URL("../fixtures/cursor-host-probe.mjs", import.meta.url));
const CHAT = { model: MODEL, tools: [READ_TOOL] };

/** The real client, folders and process start, with the host entry next to the fake SDK. The end of the test kills each host. */
const startClient = (t: TestContext, options: {
  readonly hostEntry?: string; readonly env?: Readonly<Record<string, string>>; readonly install?: FakeSdkInstall;
  readonly clock?: CursorHostClock;
} = {}) => {
  const { base: folder, entry, roots } = options.install ?? install;
  const base = mkdtempSync(join(folder, "client-"));
  const deps = liveCursorHostDeps({
    scope: 4141, sweep: () => true, modelCatalog: "[]", home: base, hostEntry: options.hostEntry ?? entry,
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    env: { ...process.env, XDG_CACHE_HOME: join(base, "cache"), CURSOR_API_KEY: HOST_KEY, ...options.env },
    locate: () => ok({ root: roots[0] ?? "", entryUrl: pathToFileURL(entry), version: "1.6.1" }),
  });
  const children: ChildProcess[] = [];
  const host = createCursorHost({ ...deps, spawn: (folders) => {
    const child = deps.spawn(folders) as ChildProcess;
    children.push(child);
    return child;
  } });
  cleanUp(t, () => { for (const child of children) child.kill("SIGKILL"); });
  const own = join(base, "cache/subswitch/cursor-sdk/4141");
  return { host, children, own, stores: () => readdirSync(join(own, "store")) };
};
const valueOf = <T>(result: Result<T, CursorHostFault>): T => {
  if (!result.ok) throw new Error(`The host client gave ${result.error}`);
  return result.value;
};
const play = async (host: ReturnType<typeof startClient>["host"], chat: number, ...steps: readonly (readonly [string, ...unknown[]])[]) =>
  valueOf(await host.send(chat, JSON.stringify(steps), { maxSteps: 256, maxOutputTokens: 1000 }));
const read = async (run: CursorHostRun) => {
  let text = "";
  for (let i = 0; i < 100; i++) {
    const next = await run.next();
    if (next.kind === "text_delta") text += next.text.slice(0, 1000);
    if (next.kind === "run_end") return { text, end: next.outcome, counts: next.counts };
    if (next.kind === "run_fault") return { text, end: next.code, counts: next.counts };
  }
  throw new Error("The run does not end");
};
const isGone = ({ exitCode, signalCode }: ChildProcess): boolean => exitCode !== null || signalCode !== null;

it("runs two chats at the same time in one real host, with a tool call", async (t) => {
  const { host, children } = startClient(t);
  const [first, second] = (await Promise.all([host.create(CHAT), host.create(CHAT)])).map(valueOf);
  assert.ok(first !== undefined && second !== undefined);
  const held = await play(host, first, ["update", toolEvent("read")], ["call", "read", { path: "a" }, { toolCallId: SDK_CALL }], ["results"]);
  const call = await held.next();
  assert.equal(call.kind, "tool_call");
  assert.deepEqual(await read(await play(host, second, ["update", textDelta("b")])), { text: "b", end: "completed", counts: CHANNEL_COUNTS });
  const result = { content: [{ type: "text" as const, text: "file" }], isError: false };
  valueOf(await host.answer(first, 1, result));
  assert.deepEqual(await read(held), { text: JSON.stringify([result]), end: "completed", counts: CHANNEL_COUNTS });
  assert.equal(children.length, 1);
  assert.deepEqual(valueOf(await host.signInState()), { source: "env" });
  assert.deepEqual(valueOf(await host.modelList()), []);
  await host.close(first);
  await host.stop();
});

it("starts a new real host after a crash, with its own store", async (t) => {
  const { host, children, stores } = startClient(t);
  const chat = valueOf(await host.create(CHAT));
  const run = await play(host, chat, ["update", textDelta("a")], ["crash"], ["hang"]);
  assert.deepEqual(await read(run), { text: "a", end: "host_stopped", counts: undefined });
  const next = valueOf(await host.create(CHAT));
  assert.deepEqual(await read(await play(host, next, ["update", textDelta("b")])), { text: "b", end: "completed", counts: CHANNEL_COUNTS });
  assert.deepEqual([children.length, stores().length], [2, 1]);
  await host.stop();
});

it("stops a real host with a held call in less than 3 s, gives the counts and leaves no process and no store", async (t) => {
  const { host, children, stores } = startClient(t);
  const chat = valueOf(await host.create(CHAT));
  const run = await play(host, chat, ["update", toolEvent("read")], ["call", "read", {}, { toolCallId: SDK_CALL }], ["hang"]);
  await run.next();
  const started = performance.now();
  await host.stop();
  assert.ok(performance.now() - started < 3_000);
  assert.deepEqual(await read(run), { text: "", end: "cancelled", counts: CHANNEL_COUNTS });
  assert.deepEqual([children.map(isGone), stores()], [[true], []]);
});

async function shutdownProbe(t: TestContext, mode: "soon" | "hang", clock?: CursorHostClock) {
  const hostEntry = fileURLToPath(new URL("../fixtures/cursor-host-shutdown-probe.mjs", import.meta.url));
  const { host, children, own } = startClient(t, { hostEntry, ...(clock === undefined ? {} : { clock }) });
  const chat = valueOf(await host.create(CHAT));
  const [child] = children;
  assert.ok(child !== undefined);
  const channel = child.stdio[3];
  assert.ok(channel instanceof Duplex);
  writeFileSync(join(own, "cwd/exit-mode"), mode);
  return { host, chat, child, ended: once(channel, "end"), closed: once(child, "close") };
}

it("lets a stopped host exit normally after it closes the channel", async (t) => {
  const { host, child, ended, closed } = await shutdownProbe(t, "soon");
  await Promise.all([host.stop(), ended, closed]);
  assert.deepEqual([child.exitCode, child.signalCode], [0, null]);
});

it("kills a stopped host that closes the channel but outlasts its deadline", async (t) => {
  const time = createFakeHost();
  const { host, child, ended, closed } = await shutdownProbe(t, "hang", time.clock);
  const stopping = host.stop();
  await ended;
  await time.advance(2_749);
  assert.equal(isGone(child), false);
  await time.advance(1);
  await Promise.all([stopping, closed]);
  assert.equal(child.signalCode, "SIGKILL");
});

it("loses a host at once if its channel closes without a stop", async (t) => {
  const time = createFakeHost();
  const { host, chat, child, closed } = await shutdownProbe(t, "hang", time.clock);
  assert.deepEqual(await host.check(chat), { ok: false, error: "host_stopped" });
  await closed;
  assert.equal(child.signalCode, "SIGKILL");
});

it("fails the test file if a real host of the relay tries to leave this machine", async (t) => {
  const own = installCursorHost();
  // The second call of remove finds no record.
  cleanUp(t, () => own.remove());
  const { host } = startClient(t, { install: own });
  const run = await play(host, valueOf(await host.create(CHAT)), ["connect", 8080, "192.0.2.1"], ["lookup", "fixture.invalid"]);
  assert.deepEqual(await read(run), { text: "ENETUNREACH ENETUNREACH ", end: "completed", counts: CHANNEL_COUNTS });
  await host.stop();
  assert.throws(() => own.remove(), /refused: connect 192\.0\.2\.1\nNetwork call refused: dns\.lookup fixture\.invalid\n$/);
});

it("gives a real host only its env, its entry and the channel", async (t) => {
  const coverage = process.env.NODE_V8_COVERAGE;
  process.env.NODE_V8_COVERAGE = join(install.base, "coverage");
  cleanUp(t, () => {
    if (coverage === undefined) delete process.env.NODE_V8_COVERAGE;
    else process.env.NODE_V8_COVERAGE = coverage;
  });
  const { host, own } = startClient(t, { hostEntry: PROBE, env: {
    USER: "user", LOGNAME: "user", LANG: "C", TMPDIR: "/tmp", NODE_OPTIONS: "--no-warnings", HTTPS_PROXY: "http://127.0.0.1:1", GROK_BUILD_API_KEY: HOST_KEY,
  } });
  valueOf(await host.create(CHAT));
  const text = readFileSync(join(own, "cwd/probe.json"), "utf8");
  const { env, ...rest } = JSON.parse(text) as { readonly env: Record<string, string> };
  assert.deepEqual(rest, { argv: [PROBE], execArgv: [], cwd: join(own, "cwd"), ignored: [true, true, true] });
  // macOS adds one name to each process.
  const names = Object.keys(env).filter((name) => !name.startsWith("LC_") && name !== "__CF_USER_TEXT_ENCODING").sort();
  assert.deepEqual(names, ["CURSOR_DATA_DIR", "CURSOR_SDK_LOCAL_MODEL_CATALOG_JSON", "HOME", "LANG", "LOGNAME", "NO_OPEN_BROWSER", "PATH", "TMPDIR", "USER"]);
  assert.equal(dirname(env["CURSOR_DATA_DIR"] ?? ""), join(own, "store"));
  assert.equal(text.includes(HOST_KEY), false);
  await host.stop();
});

it("makes no folder and no process without the SDK or without a key", async (t) => {
  const base = mkdtempSync(join(install.base, "absent-"));
  const options = { scope: 4141, sweep: () => true, modelCatalog: "[]", home: base } as const;
  const cache = { XDG_CACHE_HOME: join(base, "cache") };
  const absent = createCursorHost(liveCursorHostDeps({ ...options, env: { ...cache, CURSOR_API_KEY: HOST_KEY } }));
  cleanUp(t, () => absent.stop());
  const [missing, noKey] = [await absent.create(CHAT), await createCursorHost(liveCursorHostDeps({ ...options, env: cache })).create(CHAT)];
  assert.deepEqual([missing.ok || missing.error, noKey.ok || noKey.error, existsSync(join(base, "cache"))], ["sdk_missing", "signed_out", false]);
});
