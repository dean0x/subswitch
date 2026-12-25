import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { it } from "node:test";
import type { CursorHostDeps } from "../../src/cursor-host.js";
import type { CursorHostRun } from "../../src/cursor-host-run.js";
import { err, ok } from "../../src/result.js";
import { codeOf, COUNTS, createFakeHost, FIXTURE_KEY, settle } from "../helpers/cursor-fake-host.js";
import { MODEL, READ_TOOL } from "../helpers/cursor-host-child.js";

const MiB = 1024 * 1024;
const EVENT_BYTES = 256;
const CHAT = { model: MODEL, tools: [READ_TOOL] };
const LIMITS = { maxSteps: 256, maxOutputTokens: 1000 };
const RESULT = { content: [{ type: "text" as const, text: "done" }], isError: false };
const text = (value: string) => ({ kind: "text_delta", text: value });
const CANCELLED = { kind: "run_end", outcome: "cancelled", counts: COUNTS };
const COMPLETED = { kind: "run_end", outcome: "completed", counts: COUNTS };

/** Read a run to its end. Give short values only. */
const read = async (run: CursorHostRun) => {
  const seen: string[] = [];
  let bytes = 0;
  for (let i = 0; i < 100; i++) {
    const next = await run.next();
    if (next.kind === "run_end") return { seen, bytes, end: next.outcome, counts: next.counts };
    if (next.kind === "run_fault") return { seen, bytes, end: next.code, counts: next.counts };
    seen.push(next.kind);
    if (next.kind === "text_delta") bytes += next.text.length;
  }
  throw new Error("The run does not end");
};
/** Count how often a promise settles, and with which code. */
const track = <T>(promise: Promise<T>, code: (value: T) => string): readonly string[] => {
  const settled: string[] = [];
  void promise.then((value) => { settled.push(code(value)); }, () => { settled.push("rejected"); });
  return settled;
};

it("starts one host at the first request, also for two requests at the same time", async () => {
  const fake = createFakeHost();
  await settle();
  assert.deepEqual([fake.children.length, fake.places()], [0, 0]);
  const chats = await Promise.all([fake.chat(), fake.chat()]);
  chats.push(await fake.chat());
  assert.deepEqual(chats, [1, 2, 3]);
  assert.equal(fake.children.length, 1);
  const { commands } = fake.child();
  assert.deepEqual(fake.child().kinds(), ["hello", "create", "create", "create"]);
  assert.deepEqual(commands.map(({ operationId }) => operationId), [1, 2, 3, 4]);
  const { generation, operationId, ...hello } = fake.child().last("hello");
  assert.deepEqual(hello, { kind: "hello", roots: ["/fixture/node_modules"], store: "/fixture/store/1", auth: { source: "env", key: FIXTURE_KEY } });
  assert.ok(generation === commands[1]?.generation && operationId === 1);
  assert.deepEqual(commands.filter((command) => JSON.stringify(command).includes(FIXTURE_KEY)).map(({ kind }) => kind), ["hello"]);
});

it("sends no command before ready", async () => {
  const fake = createFakeHost({ mute: ["hello"] });
  const created = track(fake.host.create(CHAT), codeOf);
  await settle();
  assert.deepEqual([fake.child().kinds(), created], [["hello"], []]);
  fake.child().reply(fake.child().last("hello"), { kind: "ready" });
  await settle();
  assert.deepEqual([fake.child().kinds(), created], [["hello", "create"], ["ok"]]);
});

it("starts no host for a request with no valid key or sign-in, and checks each request again", async () => {
  let fault: "key_refused" | "signed_out" | "auth_file_unavailable" | undefined;
  const fake = createFakeHost({ auth: () => fault === undefined ? ok({ source: "stored" }) : err(fault) });
  for (fault of ["key_refused", "signed_out", "auth_file_unavailable"] as const) {
    assert.deepEqual([codeOf(await fake.host.create(CHAT)), codeOf(await fake.host.modelList())], [fault, fault]);
  }
  assert.equal(codeOf(await fake.host.signInState()), "auth_file_unavailable");
  fault = "signed_out";
  assert.deepEqual(await fake.host.signInState(), ok({ source: "signed_out" }));
  assert.deepEqual([fake.children.length, fake.places()], [0, 0]);
  fault = undefined;
  assert.equal(await fake.chat(), 1);
  assert.deepEqual(fake.child().last("hello").auth, { source: "stored" });
  fault = "key_refused";
  assert.equal(codeOf(await fake.host.create(CHAT)), "key_refused");
  assert.equal(fake.child().kinds().length, 2);
});

it("checks the sign-in of an open chat in the relay and in the host, and starts no host for it", async () => {
  let signedIn = true;
  const fake = createFakeHost({ auth: () => signedIn ? ok({ source: "stored" }) : err("signed_out") });
  assert.equal(codeOf(await fake.host.check(1)), "chat_ended");
  assert.equal(fake.children.length, 0);
  const chat = await fake.chat();
  assert.equal(codeOf(await fake.host.check(chat)), "ok");
  signedIn = false;
  assert.equal(codeOf(await fake.host.check(chat)), "signed_out");
  assert.equal(fake.child().kinds().filter((kind) => kind === "check").length, 1);
  signedIn = true;
  fake.muted.add("check");
  for (const [answer, code] of [
    [{ kind: "chat_state", current: false }, "chat_ended"], [{ kind: "operation_fault", code: "auth_file_unsafe" }, "auth_file_unsafe"],
  ] as const) {
    const checked = fake.host.check(chat);
    await settle();
    fake.child().reply(fake.child().last("check"), answer);
    assert.equal(codeOf(await checked), code);
  }
  assert.equal(codeOf(await fake.host.check(chat + 1)), "chat_ended");
});

it("gives the sign-in state and the model list, and signs in with no key", async () => {
  const fake = createFakeHost({ auth: () => err("signed_out") });
  const urls: string[] = [];
  assert.deepEqual(await fake.host.login((url) => { urls.push(url); }), ok("success"));
  assert.deepEqual([urls, fake.child().last("hello").auth], [["https://sign-in.example.test/login"], { source: "none" }]);
  const signedIn = createFakeHost();
  assert.deepEqual(await signedIn.host.signInState(), ok({ source: "stored", expiresAtMs: 5 }));
  assert.deepEqual(await signedIn.host.modelList(), ok([{ id: "grok-4.7", name: "Grok 4.7" }]));
  signedIn.muted.add("model_list");
  const refused = signedIn.host.modelList();
  await settle();
  signedIn.child().reply(signedIn.child().last("model_list"), { kind: "operation_fault", code: "network_error" });
  assert.equal(codeOf(await refused), "network_error");
});

it("starts a host for a login with no key and no old sign-in, so that a bad one does not stop the login", async () => {
  const signIns: readonly ReturnType<CursorHostDeps["auth"]>[] =
    [ok({ source: "stored" }), ok({ source: "env", key: FIXTURE_KEY }), err("key_refused"), err("auth_file_unavailable")];
  for (const auth of signIns) {
    const fake = createFakeHost({ auth: () => auth });
    assert.deepEqual(await fake.host.login(() => {}), ok("success"));
    assert.deepEqual(fake.child().last("hello").auth, { source: "none" });
  }
});

it("gives the events of a run in order, then its end, and frees the chat only then", async () => {
  const fake = createFakeHost();
  const chat = await fake.chat();
  const run = await fake.run(chat);
  assert.equal(codeOf(await fake.host.send(chat, "x", LIMITS)), "chat_busy");
  const waiting = run.next();
  fake.child().emit(chat, text("a"), { kind: "hidden_usage", bytes: 3 },
    { kind: "tool_call", call: 1, modelStep: 1, name: "read", input: { path: "x" } }, { kind: "usage", modelStep: 1, counts: COUNTS }, { kind: "summary_started" });
  const first = await waiting;
  assert.equal(first.kind === "text_delta" && first.text, "a");
  await settle();
  assert.equal(codeOf(await fake.host.send(chat, "x", LIMITS)), "chat_busy");
  fake.child().emit(chat, COMPLETED);
  assert.equal((await run.ended).kind, "run_end");
  assert.deepEqual(await read(run), { seen: ["hidden_usage", "tool_call", "usage", "summary_started"], bytes: 0, end: "completed", counts: COUNTS });
  assert.equal((await run.next()).kind, "run_end");
  await fake.run(chat);
  const { prompt, limits } = fake.child().last("send");
  assert.deepEqual([prompt, limits], ["prompt", LIMITS]);
});

it("gives a refused send as its fault and frees the chat", async () => {
  const fake = createFakeHost({ mute: ["send"] });
  const chat = await fake.chat();
  const sent = fake.host.send(chat, "x", LIMITS);
  await settle();
  fake.child().reply(fake.child().last("send"), { kind: "operation_fault", code: "run_failed" });
  assert.equal(codeOf(await sent), "run_failed");
  fake.muted.clear();
  assert.equal((await fake.run(chat)).ended instanceof Promise, true);
});

it("cancels only the run of a slow client at 4 MiB, and never stalls another chat", async () => {
  const fake = createFakeHost();
  const [slow, fast] = [await fake.chat(), await fake.chat()];
  const slowRun = await fake.run(slow);
  const part = text("s".repeat(MiB - EVENT_BYTES));
  for (let i = 0; i < 4; i++) fake.child().emit(slow, part);
  await settle();
  assert.equal(fake.child().kinds().includes("cancel"), false, "4 MiB is inside the limit");
  const fastRun = await fake.run(fast);
  fake.child().emit(slow, { kind: "usage", modelStep: 1, counts: COUNTS });
  fake.child().emit(slow, text("late"));
  fake.child().emit(fast, text("f"), COMPLETED);
  assert.deepEqual(await read(fastRun), { seen: ["text_delta"], bytes: 1, end: "completed", counts: COUNTS });
  await settle();
  assert.deepEqual([fake.child().kinds().filter((kind) => kind === "cancel").length, fake.child().last("cancel").chat], [1, slow]);
  assert.deepEqual(await read(slowRun), { seen: [], bytes: 0, end: "client_too_slow", counts: COUNTS });
  assert.equal(fake.child().kills(), 0);
  await fake.run(slow);
});

it("frees the queue as the client reads it, and also counts the input of a tool call", async () => {
  const fake = createFakeHost();
  const chat = await fake.chat();
  const run = await fake.run(chat);
  for (let i = 0; i < 8; i++) {
    fake.child().emit(chat, text("s".repeat(MiB)));
    await settle();
    if (i >= 2) assert.equal((await run.next()).kind, "text_delta");
  }
  assert.equal(fake.child().kinds().includes("cancel"), false);
  const input = { text: "i".repeat(200 * 1024) };
  for (let call = 1; call <= 11; call++) fake.child().emit(chat, { kind: "tool_call", call, modelStep: 1, name: "read", input });
  await settle();
  assert.equal(fake.child().kinds().includes("cancel"), true);
});

it("cancels a run one time, and the chat stays busy until the end of the run", async () => {
  const fake = createFakeHost({ mute: ["cancel"] });
  const chat = await fake.chat();
  const run = await fake.run(chat);
  const cancelled = track(Promise.all([fake.host.cancel(chat), fake.host.cancel(chat)]), () => "stopped");
  await settle();
  const command = fake.child().last("cancel");
  assert.deepEqual([command.runOperationId, cancelled], [fake.child().last("send").operationId, []]);
  fake.child().reply(command, { kind: "ack" });
  await settle();
  assert.deepEqual([cancelled, codeOf(await fake.host.send(chat, "x", LIMITS))], [["stopped"], "chat_busy"]);
  fake.child().emit(chat, CANCELLED);
  assert.deepEqual(await run.ended.then(({ kind, counts }) => ({ kind, counts })), { kind: "run_end", counts: COUNTS });
  await fake.run(chat);
  assert.equal(fake.child().kinds().filter((kind) => kind === "cancel").length, 1);
});

it("sends no cancel for a chat with no run", async () => {
  const fake = createFakeHost();
  await fake.host.cancel(1);
  const chat = await fake.chat();
  await fake.host.cancel(chat);
  assert.deepEqual(fake.child().kinds(), ["hello", "create"]);
});

it("stops a host that does not confirm a cancel in 5 s, or gives no end after it", async () => {
  for (const [confirms, limit] of [[false, 5_000], [true, 10_000]] as const) {
    const fake = createFakeHost({ mute: ["cancel"] });
    const chat = await fake.chat();
    const run = await fake.run(chat);
    const cancelled = track(fake.host.cancel(chat), () => "stopped");
    await settle();
    if (confirms) fake.child().reply(fake.child().last("cancel"), { kind: "ack" });
    await fake.advance(limit - 1);
    assert.equal(fake.child().kills(), 0);
    await fake.advance(1);
    assert.deepEqual([fake.child().kills(), cancelled], [1, ["stopped"]]);
    assert.equal((await read(run)).end, "host_stopped");
  }
});

it("stops a host that answers heartbeats but stalls an operation, and settles each waiter one time", async () => {
  const fake = createFakeHost();
  const [chat, other] = [await fake.chat(), await fake.chat()];
  const run = await fake.run(chat);
  const next = track(run.next(), (event) => event.kind === "run_fault" ? event.code : event.kind);
  fake.muted.add("send").add("answer").add("create");
  const waiters = [track(fake.host.send(other, "x", LIMITS), codeOf)];
  // The limit of the send comes first.
  await fake.advance(9_000);
  waiters.push(track(fake.host.answer(chat, 1, RESULT), codeOf), track(fake.host.create(CHAT), codeOf));
  await fake.advance(999);
  assert.deepEqual([fake.child().kills(), waiters.flat(), next], [0, [], []]);
  await fake.advance(1);
  fake.child(0).close();
  await fake.advance(60_000);
  assert.deepEqual([fake.child(0).kills(), waiters, next], [1, [["host_stopped"], ["host_stopped"], ["host_stopped"]], ["host_stopped"]]);
  assert.deepEqual([codeOf(await fake.host.send(chat, "x", LIMITS)), codeOf(await fake.host.answer(chat, 1, RESULT))], ["chat_ended", "chat_ended"]);
  assert.deepEqual([fake.pending(), fake.released], [0, ["/fixture/store/1"]]);
  fake.muted.clear();
  assert.equal(await fake.chat(), 4);
  assert.equal(fake.children.length, 2);
});

it("gives each operation its own deadline", async () => {
  const operations = [
    ["create", 65_000, (fake: ReturnType<typeof createFakeHost>) => fake.host.create(CHAT)],
    ["model_list", 35_000, (fake: ReturnType<typeof createFakeHost>) => fake.host.modelList()],
    ["check", 10_000, async (fake: ReturnType<typeof createFakeHost>) => fake.host.check(await fake.chat())],
    ["sign_in_state", 10_000, (fake: ReturnType<typeof createFakeHost>) => fake.host.signInState()],
    ["login", 26 * 60_000, (fake: ReturnType<typeof createFakeHost>) => fake.host.login(() => {})],
  ] as const;
  for (const [kind, limit, start] of operations) {
    const fake = createFakeHost({ mute: [kind] });
    const answer = track<Awaited<ReturnType<typeof start>>>(start(fake), codeOf);
    await settle();
    await fake.advance(limit - 1);
    assert.deepEqual(answer, [], kind);
    await fake.advance(1);
    assert.deepEqual([answer, fake.child().kills()], [["host_stopped"], 1], kind);
  }
});

it("limits the time to close a chat and the full time of a run", async () => {
  const fake = createFakeHost({ mute: ["close"] });
  const closed = track(fake.host.close(await fake.chat()), () => "closed");
  await settle();
  await fake.advance(14_999);
  assert.deepEqual([closed, fake.child().kills()], [[], 0]);
  await fake.advance(1);
  assert.deepEqual([closed, fake.child().kills()], [["closed"], 1]);
  const chat = await fake.chat();
  await fake.run(chat);
  await settle();
  assert.equal(fake.longest(), (24 * 60 + 5) * 60_000);
  fake.child().emit(chat, COMPLETED);
  await settle();
  assert.equal(fake.longest(), 5_000);
});

it("keeps the host when the clock jumps between heartbeats", async () => {
  const fake = createFakeHost();
  const chat = await fake.chat();
  await fake.advance(60_000);
  const beats = () => fake.child().commands.filter(({ kind }) => kind === "heartbeat").length;
  assert.equal(beats(), 12);

  await fake.jump(60_000);

  assert.deepEqual([fake.child().kills(), beats(), codeOf(await fake.host.check(chat))], [0, 13, "ok"]);
  await fake.host.stop();
});

it("keeps the host if the heartbeat answer is ready when the clock jumps", async () => {
  const fake = createFakeHost({ mute: ["heartbeat"] });
  const chat = await fake.chat();
  await fake.advance(5_000);
  const child = fake.child();
  const beat = child.last("heartbeat");
  setImmediate(() => { child.reply(beat, { kind: "heartbeat" }); });

  await fake.jump(60_000);
  await fake.advance(0);

  assert.deepEqual([child.kills(), codeOf(await fake.host.check(chat))], [0, "ok"]);
  await fake.host.stop();
});

it("stops the host 15 s after it sends an unanswered heartbeat", async () => {
  const fake = createFakeHost({ mute: ["heartbeat"] });
  const chat = await fake.chat();
  const run = await fake.run(chat);
  await fake.advance(5_000);
  assert.equal(fake.child().last("heartbeat").kind, "heartbeat");

  await fake.advance(14_999);
  assert.equal(fake.child().kills(), 0);
  await fake.advance(1);
  assert.equal(fake.child().kills(), 1);
  assert.equal((await read(run)).end, "host_stopped");
});

it("gives a start fault to each request, and tries again after 30 s", async () => {
  const fake = createFakeHost({ mute: ["hello"] });
  const both = [track(fake.host.create(CHAT), codeOf), track(fake.host.create(CHAT), codeOf)];
  await settle();
  fake.child().reply(fake.child().last("hello"), { kind: "start_fault", code: "sdk_incompatible" });
  await settle();
  assert.deepEqual(both, [["sdk_incompatible"], ["sdk_incompatible"]]);
  fake.muted.clear();
  await fake.advance(29_999);
  assert.deepEqual([codeOf(await fake.host.create(CHAT)), fake.children.length], ["sdk_incompatible", 1]);
  await fake.advance(1);
  assert.deepEqual([await fake.chat() > 0, fake.children.length, fake.child(0).kills(), fake.released], [true, 2, 1, ["/fixture/store/1"]]);
});

it("starts no process if the SDK is absent or a folder is not safe, and also waits 30 s", async () => {
  for (const fault of ["sdk_missing", "state_folder", "state_in_repository"] as const) {
    let calls = 0;
    const fake = createFakeHost({ prepare: async () => { calls++; return err(fault); } });
    assert.deepEqual([codeOf(await fake.host.create(CHAT)), codeOf(await fake.host.create(CHAT)), calls, fake.children.length], [fault, fault, 1, 0]);
    await fake.advance(30_000);
    assert.deepEqual([codeOf(await fake.host.create(CHAT)), calls], [fault, 2]);
  }
});

it("gives a closed fault for each start that fails, and removes the store", async () => {
  // Node gives no list of pipes if it has no free descriptor. It reports the error later.
  const failed = (stdio: readonly unknown[] | undefined) => ({ spawn: () => {
    const child = Object.assign(new EventEmitter(), { stdio, kill: () => false });
    setImmediate(() => child.emit("error", new Error("private text")));
    return child;
  } });
  const starts = {
    throws: { spawn: () => { throw new Error("private text"); } },
    noPipes: failed([null, null, null, null]),
    noList: failed(undefined),
    silent: { mute: ["hello"] as const },
    ends: { mute: ["hello"] as const },
    hangsUp: { mute: ["hello"] as const },
    wrongAnswer: { mute: ["hello"] as const },
  };
  for (const [name, options] of Object.entries(starts)) {
    const fake = createFakeHost(options);
    const created = track(fake.host.create(CHAT), codeOf);
    await settle();
    if (name === "silent") {
      await fake.advance(29_999);
      assert.deepEqual(created, []);
      await fake.advance(1);
    }
    if (name === "ends") fake.child().close();
    if (name === "hangsUp") fake.child().hangUp();
    if (name === "wrongAnswer") fake.child().reply(fake.child().last("hello"), { kind: "ack" });
    await settle();
    assert.deepEqual([created, codeOf(await fake.host.create(CHAT))], [["host_start_failed"], "host_start_failed"], name);
    assert.deepEqual([[...new Set(fake.released)], fake.pending()], [["/fixture/store/1"], 0], name);
  }
});

it("starts a new host at once after a crash, and ends the old chats", async () => {
  const fake = createFakeHost({ mute: ["answer"] });
  const chat = await fake.chat();
  const run = await fake.run(chat);
  fake.child().emit(chat, text("before"));
  const answered = track(fake.host.answer(chat, 1, RESULT), codeOf);
  await settle();
  fake.child().close();
  assert.deepEqual(await read(run), { seen: ["text_delta"], bytes: 6, end: "host_stopped", counts: undefined });
  assert.deepEqual([answered, fake.children.length], [["host_stopped"], 1]);
  const next = await fake.chat();
  assert.deepEqual([fake.children.length, next, codeOf(await fake.host.send(chat, "x", LIMITS))], [2, 2, "chat_ended"]);
  assert.notEqual(fake.child(0).folders.store, fake.child(1).folders.store);
  assert.ok(fake.child(1).last("hello").generation > fake.child(0).last("hello").generation);
  await fake.run(next);
});

it("discards the late messages and the late end of an old host", async () => {
  const fake = createFakeHost();
  const old = await fake.chat();
  const run = await fake.run(old);
  const send = fake.child(0).last("send");
  const header = { generation: send.generation, operationId: send.operationId, chat: old };
  // One chunk holds the fault and the late messages.
  fake.child(0).write({ ...header, event: 5, kind: "text_delta", text: "gap" }, { ...header, event: 1, kind: "text_delta", text: "late" },
    { ...header, operationId: 99, event: 1, kind: "text_delta", text: "late" });
  await settle();
  const chat = await fake.chat();
  const next = await fake.run(chat);
  fake.child(0).write({ ...header, event: 1, kind: "text_delta", text: "late" });
  fake.child(0).raw("not json\n");
  fake.child(0).fail();
  fake.child(0).close();
  await settle();
  fake.child(1).emit(chat, text("new"), COMPLETED);
  assert.deepEqual(await read(next), { seen: ["text_delta"], bytes: 3, end: "completed", counts: COUNTS });
  assert.deepEqual(await read(run), { seen: [], bytes: 0, end: "host_stopped", counts: undefined });
  assert.deepEqual([fake.children.length, fake.child(0).kills(), fake.child(1).kills()], [2, 1, 0]);
});

it("stops a host that breaks the protocol, and discards an answer to a settled operation", async () => {
  const breaks = {
    gap: { event: 2 }, repeat: { event: 0 }, otherChat: { chat: 9 }, futureOperation: { operationId: 99 }, otherGeneration: { generation: 99 },
  };
  for (const [name, change] of Object.entries({ ...breaks, notJson: undefined, wrongKind: undefined, settled: undefined })) {
    const fake = createFakeHost();
    const chat = await fake.chat();
    const run = await fake.run(chat);
    const { generation, operationId } = fake.child().last("send");
    if (name === "notJson") fake.child().raw("not json\n");
    else if (name === "wrongKind") fake.child().write({ generation, operationId, kind: "ack" });
    else if (name === "settled") fake.child().write({ generation, operationId: 2, kind: "ack" });
    else if (name === "repeat") {
      fake.child().emit(chat, text("a"));
      fake.child().write({ generation, operationId, chat, event: 1, kind: "text_delta", text: "a" });
    } else fake.child().write({ generation, operationId, chat, event: 1, kind: "text_delta", text: "a", ...change });
    await settle();
    assert.equal(fake.child().kills(), name === "settled" ? 0 : 1, name);
    if (name !== "settled") assert.equal((await read(run)).end, "host_stopped", name);
  }
});

it("gives the answer of a held call, and refuses a result that the channel can not carry before it writes", async () => {
  const fake = createFakeHost();
  const chat = await fake.chat();
  await fake.run(chat);
  assert.equal(codeOf(await fake.host.answer(chat, 7, RESULT)), "ok");
  const { call, result } = fake.child().last("answer");
  assert.deepEqual([call, result], [7, RESULT]);
  const large = { content: [{ type: "text" as const, text: "x".repeat(MiB) }], isError: false };
  assert.equal(codeOf(await fake.host.answer(chat, 8, large)), "message_refused");
  assert.equal(fake.child().kinds().filter((kind) => kind === "answer").length, 1);
  fake.muted.add("answer");
  const refused = fake.host.answer(chat, 9, RESULT);
  await settle();
  fake.child().reply(fake.child().last("answer"), { kind: "operation_fault", code: "run_failed" });
  assert.equal(codeOf(await refused), "run_failed");
  assert.equal(fake.child().kills(), 0);
});

it("closes a chat after its run stopped, and takes no new run in it", async () => {
  const fake = createFakeHost({ mute: ["cancel"] });
  const chat = await fake.chat();
  const run = await fake.run(chat);
  const closed = track(fake.host.close(chat), () => "closed");
  await settle();
  assert.deepEqual([fake.child().kinds().at(-1), codeOf(await fake.host.send(chat, "x", LIMITS))], ["cancel", "chat_ended"]);
  fake.child().reply(fake.child().last("cancel"), { kind: "ack" });
  fake.child().emit(chat, CANCELLED);
  await settle();
  assert.deepEqual([closed, fake.child().last("close").chat, (await read(run)).end], [["closed"], chat, "cancelled"]);
  await fake.host.close(chat);
  assert.equal(fake.child().kinds().filter((kind) => kind === "close").length, 1);
});

it("stops the host in order, gives the last counts and refuses each later request", async () => {
  const fake = createFakeHost({ mute: ["shutdown"] });
  const chat = await fake.chat();
  const run = await fake.run(chat);
  const stopped = track(Promise.all([fake.host.stop(), fake.host.stop()]), () => "stopped");
  await settle();
  assert.deepEqual([fake.child().kinds().filter((kind) => kind === "shutdown").length, stopped, fake.child().kills()], [1, [], 0]);
  assert.deepEqual([codeOf(await fake.host.create(CHAT)), codeOf(await fake.host.send(chat, "x", LIMITS)), codeOf(await fake.host.answer(chat, 1, RESULT))],
    ["relay_shutting_down", "chat_busy", "relay_shutting_down"]);
  const cancelled = track(fake.host.cancel(chat), () => "stopped");
  await settle();
  assert.deepEqual([cancelled, fake.child().kinds().includes("cancel")], [[], false]);
  fake.child().emit(chat, CANCELLED);
  fake.child().reply(fake.child().last("shutdown"), { kind: "ack" });
  assert.deepEqual(await read(run), { seen: [], bytes: 0, end: "cancelled", counts: COUNTS });
  fake.child().close();
  await settle();
  assert.deepEqual([stopped, fake.pending(), fake.released, fake.children.length], [["stopped"], 0, ["/fixture/store/1"], 1]);
  assert.deepEqual([codeOf(await fake.host.create(CHAT)), fake.places(), cancelled], ["relay_shutting_down", 1, ["stopped"]]);
});

it("stops only after the process of a lost host is gone, but not later than the stop limit", async () => {
  for (const exits of [true, false]) {
    const fake = createFakeHost();
    await fake.chat();
    // The process stays for some time after the kill signal.
    fake.child().process.kill = () => true;
    fake.child().hangUp();
    await settle();
    const stopped = track(fake.host.stop(), () => "stopped");
    await settle();
    assert.deepEqual([stopped, fake.released], [[], []]);
    if (exits) fake.child().close();
    else await fake.advance(2_750);
    await settle();
    assert.deepEqual([stopped, fake.released, fake.pending()], [["stopped"], exits ? ["/fixture/store/1"] : [], 0]);
  }
});

it("kills a host that does not stop in time, before the 3 s of the relay pass", async () => {
  const fake = createFakeHost({ mute: ["shutdown", "answer", "cancel"] });
  const chat = await fake.chat();
  const run = await fake.run(chat);
  const waiters = [track(fake.host.answer(chat, 1, RESULT), codeOf), track(fake.host.cancel(chat), () => "stopped")];
  const stopped = track(fake.host.stop(), () => "stopped");
  await fake.advance(2_749);
  assert.deepEqual([fake.child().kills(), stopped, waiters], [0, [], [[], []]]);
  await fake.advance(1);
  assert.deepEqual([fake.child().kills(), stopped, waiters], [1, ["stopped"], [["relay_shutting_down"], ["stopped"]]]);
  assert.equal((await read(run)).end, "relay_shutting_down");
  assert.equal(fake.pending(), 0);
});

it("stops during a start, and starts nothing after it", async () => {
  await createFakeHost().host.stop();
  const early = createFakeHost();
  const first = track(early.host.create(CHAT), codeOf);
  await early.host.stop();
  await settle();
  assert.deepEqual([first, early.children.length, early.released], [["relay_shutting_down"], 0, ["/fixture/store/1"]]);
  const starting = createFakeHost({ mute: ["hello"] });
  const second = track(starting.host.create(CHAT), codeOf);
  await settle();
  await starting.host.stop();
  assert.deepEqual([second, starting.child().kills(), starting.pending()], [["relay_shutting_down"], 1, 0]);
});
