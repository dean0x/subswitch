import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import { after, before, it } from "node:test";
import { cursorParentToHost, type CursorParentToHost } from "../../src/cursor-host-protocol.js";
import { SDK_CALL, textDelta, toolEvent } from "../fixtures/cursor-sdk-events.js";
import { cleanUp } from "../helpers/clean-up.js";
import { installCursorHost, type FakeSdkInstall } from "../helpers/cursor-fake-sdk.js";
import { HOST_KEY, MODEL, READ_TOOL, startHost, STORED_KEY, storedSignIn, writeSignIn, type HostFolders } from "../helpers/cursor-host-child.js";

let install: FakeSdkInstall;
before(() => { install = installCursorHost(); });
after(() => install.remove());

const STORED = { source: "stored" } as const;
const OTHER_KEY = randomBytes(16).toString("hex");
const encode = (message: CursorParentToHost): Buffer => {
  const line = cursorParentToHost.encode(message);
  assert.ok(line.ok);
  return Buffer.from(line.value);
};

for (const { title, step, text, refused } of [
  { title: "a connection to another machine", step: ["connect", 8080, "192.0.2.1"], text: "ENETUNREACH ", refused: "connect 192.0.2.1" },
  { title: "a name query", step: ["lookup", "fixture.invalid"], text: "ENETUNREACH ", refused: "dns.lookup fixture.invalid" },
  { title: "a connection to this machine", step: ["connect", "local", "127.0.0.1"], text: "connected ", refused: undefined },
] as const) {
  it(`checks the network use of the host child at the end: ${title}`, async (t) => {
    const own = installCursorHost();
    cleanUp(t, () => own.remove());
    const server = createServer((socket) => { socket.destroy(); }).listen(0, "127.0.0.1");
    cleanUp(t, () => { server.close(); });
    await new Promise((resolve) => { server.once("listening", resolve); });
    const { port } = server.address() as AddressInfo;
    const host = startHost(t, own);
    await host.ready();
    const [name, ...args] = step;
    const run = host.run(await host.chat(), [name, ...args.map((arg) => arg === "local" ? port : arg)]);
    assert.equal((await host.end(run)).kind, "run_end");
    assert.equal(host.text(run), text);
    host.kill("SIGKILL");
    await host.exit;
    if (refused === undefined) assert.doesNotThrow(() => own.remove());
    else assert.throws(() => own.remove(), { message: `The host child left this machine. Network call refused: ${refused}\n` });
    assert.equal(host.output(), refused === undefined ? "" : `Network call refused: ${refused}\n`);
  });
}

it("gives the SDK only the isolation options, the explicit key and the custom tools", async (t) => {
  const host = startHost(t, install);
  await host.ready();
  const chat = await host.chat();
  await host.end(host.run(chat, ["update", textDelta("x")]));
  const schema = { read: { description: READ_TOOL.description, inputSchema: READ_TOOL.inputSchema } };
  assert.deepEqual(host.records("create"), [{
    apiKey: HOST_KEY, model: MODEL, tools: ["mcp"], mcpServers: {},
    local: {
      cwd: host.records("create").map((value) => (value as { local: { cwd: string } }).local.cwd)[0], settingSources: [], fs: { empty: true },
      store: { folder: join(host.folders.store, "1") }, enableAgentRetries: false, customTools: schema,
    },
  }]);
  const [sent] = host.records("send") as readonly { readonly promptBytes: number }[];
  assert.deepEqual(sent, {
    mcpServers: {}, limits: { maxSteps: 256, maxOutputTokens: 1000 }, local: { fs: { empty: true }, customTools: schema },
    promptBytes: sent?.promptBytes, signal: true,
  });
});

it("uses the stored key, checks it again for each chat and makes no SDK call without it", async (t) => {
  const host = startHost(t, install, { auth: STORED, prepare: ({ home }) => { writeSignIn(home, { apiKeyExpiresAtMs: 4_102_444_800_000 }); } });
  await host.ready();
  assert.deepEqual((await host.wait(host.send({ kind: "sign_in_state" }), "sign_in_state")).state, { source: "stored", expiresAtMs: 4_102_444_800_000 });
  await host.chat();
  assert.equal((host.records("create")[0] as { apiKey: string }).apiKey, STORED_KEY);
  chmodSync(join(host.folders.home, ".cursor/sdk/auth.json"), 0o644);
  const create = host.send({ kind: "create", chat: 2, model: MODEL, tools: [] });
  assert.equal((await host.wait(create, "operation_fault")).code, "auth_file_unsafe");
  assert.equal((await host.wait(host.send({ kind: "model_list" }), "operation_fault")).code, "auth_file_unsafe");
  assert.equal((await host.wait(host.send({ kind: "sign_in_state" }), "operation_fault")).code, "auth_file_unsafe");
  assert.deepEqual([host.records("create").length, host.records("models").length], [1, 0]);
});

it("tells if a chat still has the present key, and refuses the check after a sign-out", async (t) => {
  const host = startHost(t, install, { auth: STORED, prepare: ({ home }) => { writeSignIn(home); } });
  await host.ready();
  const file = join(host.folders.home, ".cursor/sdk/auth.json");
  const chat = await host.chat();
  const check = async (id = chat) => (await host.wait(host.send({ kind: "check", chat: id }), "chat_state")).current;
  assert.deepEqual([await check(), await check(chat + 1)], [true, false]);
  writeSignIn(host.folders.home, { apiKey: OTHER_KEY });
  assert.equal(await check(), false);
  assert.equal(await check(await host.chat()), true);
  for (const [code, change] of [
    ["signed_out", () => { writeSignIn(host.folders.home, { apiKeyExpiresAtMs: 1 }); }],
    ["signed_out", () => rmSync(file)],
  ] as const) {
    change();
    assert.equal((await host.wait(host.send({ kind: "check", chat }), "operation_fault")).code, code);
  }
  assert.deepEqual([host.output(), host.raw().includes(STORED_KEY), host.raw().includes(OTHER_KEY)], ["", false, false]);
});

it("does not start with an unusable sign-in, SDK or folder, and makes no agent", async (t) => {
  const starts = [
    ["signed_out", { auth: STORED }],
    ["signed_out", { auth: STORED, prepare: ({ home }: HostFolders) => { writeSignIn(home, { apiKeyExpiresAtMs: 1 }); } }],
    ["auth_file_unsafe", { auth: STORED, prepare: ({ home }: HostFolders) => { writeSignIn(home, {}, 0o644); } }],
    ["key_refused", { auth: STORED, prepare: ({ home }: HostFolders) => { writeSignIn(home, { backendUrl: "https://example.test" }); } }],
    ["host_start_failed", { prepare: ({ home }: HostFolders) => chmodSync(home, 0o755) }],
    ["host_start_failed", { prepare: ({ cwd }: HostFolders) => chmodSync(cwd, 0o755) }],
    ["host_start_failed", { prepare: ({ store }: HostFolders) => chmodSync(store, 0o755) }],
    ["host_start_failed", { prepare: ({ path }: HostFolders) => writeFileSync(join(path, "git"), "") }],
    ["host_start_failed", { env: { PATH: "" } }],
    ["host_start_failed", { env: { HOME: userInfo().homedir } }],
  ] as const;
  await Promise.all(starts.map(async ([code, options], index) => {
    const host = startHost(t, install, options);
    assert.equal((await host.wait(1, "start_fault")).code, code, `start ${index}`);
    assert.equal(await host.exit, 1);
    assert.deepEqual([host.records("create"), host.output()], [[], ""]);
  }));
  const broken = startHost(t, install, { sdk: { failImport: true } });
  const fault = await broken.wait(1, "start_fault");
  assert.match(fault.code, /^sdk_/);
  assert.equal(await broken.exit, 1);
  assert.deepEqual([broken.output(), broken.raw().includes("sdk-secret-text")], ["", false]);
});

it("removes the stores of an old host before the SDK starts", async (t) => {
  const host = startHost(t, install, { prepare: ({ store }) => {
    mkdirSync(join(store, "7"));
    writeFileSync(join(store, "7", "agents.ndjson"), "{}");
  } });
  await host.ready();
  assert.deepEqual(readdirSync(host.folders.store), []);
});

it("cancels, settles, closes and then disposes of the stores at a shutdown", async (t) => {
  const host = startHost(t, install);
  await host.ready();
  const chat = await host.chat();
  const run = host.run(chat, ["update", toolEvent("read")], ["call", "read", {}, { toolCallId: SDK_CALL }], ["hang"]);
  await host.wait(run, "tool_call");
  const stop = host.send({ kind: "shutdown" });
  await host.wait(stop, "ack");
  assert.equal(await host.exit, 0);
  assert.deepEqual(host.order(["cancel", "close", "dispose"]), ["cancel", "close", "dispose"]);
  assert.deepEqual(host.messages.slice(-2).map(({ kind }) => kind), ["run_end", "ack"]);
  assert.deepEqual(readdirSync(host.folders.store), []);
});

it("stops in the same order when the channel ends", async (t) => {
  const host = startHost(t, install);
  await host.ready();
  const run = host.run(await host.chat(), ["hang"]);
  await host.wait(run, "ack");
  host.channel.destroy();
  assert.equal(await host.exit, 1);
  assert.deepEqual(host.order(["cancel", "close", "dispose"]), ["cancel", "close", "dispose"]);
});

it("stops itself when the SDK does not confirm a cancel at the shutdown", async (t) => {
  const host = startHost(t, install);
  await host.ready();
  await host.wait(host.run(await host.chat(), ["stuckCancel"], ["hang"]), "ack");
  const from = Date.now();
  host.send({ kind: "shutdown" });
  assert.equal(await host.exit, 1);
  assert.ok(Date.now() - from < 3_000);
});

it("stops on a message with a wrong form, order or generation", async (t) => {
  const hello = (store: string): CursorParentToHost =>
    ({ generation: 1, operationId: 1, kind: "hello", store, roots: [...install.roots], auth: { source: "env", key: HOST_KEY } });
  const beat = { generation: 1, operationId: 2, kind: "heartbeat" } as const;
  const samples: readonly ((store: string) => readonly Buffer[])[] = [
    () => [Buffer.from("not json\n")],
    () => [Buffer.from(`${JSON.stringify({ ...beat, extra: 1 })}\n`)],
    () => [encode(beat)],
    (store) => [encode(hello(store)), encode({ ...hello(store), operationId: 2 })],
    (store) => [encode(hello(store)), encode({ ...beat, generation: 2 })],
    (store) => [encode(hello(store)), encode(beat), encode(beat)],
    (store) => [encode(hello(store)), encode({ generation: 1, operationId: 2, kind: "model_list" })],
  ];
  await Promise.all(samples.map(async (sample, index) => {
    const host = startHost(t, install, { silent: true });
    host.channel.write(Buffer.concat(sample(host.folders.store)));
    assert.equal(await host.exit, 1, `sample ${index}`);
    assert.deepEqual([host.records("create"), host.records("models"), host.output()], [[], [], ""]);
  }));
});

it("sends no key, SDK text or SDK ID to the relay or to an output", async (t) => {
  const host = startHost(t, install);
  await host.ready();
  const chat = await host.chat();
  await host.end(host.run(chat, ["print"], ["update", toolEvent("read", "sdk-call-id")], ["call", "read", {}, { toolCallId: "other" }], ["reject", {}]));
  host.run(chat, ["print"], ["crash"], ["hang"]);
  assert.equal(await host.exit, 1);
  assert.equal(host.output(), "");
  for (const text of [HOST_KEY, "sdk-secret-text", "agent-", "sdk-call-id", "run-"]) assert.equal(host.raw().includes(text), false, text);
});

it("shows only the URL and the state of a sign-in", async (t) => {
  const host = startHost(t, install, { sdk: { stored: storedSignIn() } });
  await host.ready();
  const login = host.send({ kind: "login" });
  const second = host.send({ kind: "login" });
  assert.equal((await host.wait(login, "login_url")).url, "https://sign-in.example.test/login?flow=1");
  assert.equal((await host.wait(second, "login_end")).status, "login_failed");
  assert.equal((await host.wait(login, "login_end")).status, "success");
  assert.deepEqual(host.records("login"), [{ openBrowser: false, path: join(host.folders.home, ".cursor/sdk/auth.json") }]);
  for (const text of [STORED_KEY, "person@"]) assert.equal(host.raw().includes(text), false);
  assert.equal(host.output(), "");
});
