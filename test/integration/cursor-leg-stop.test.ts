import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { CURSOR_SESSION_ERRORS } from "../../src/cursor-errors.js";
import { modelCallCompleted, SDK_CALL, textDelta, toolEvent } from "../fixtures/cursor-sdk-events.js";
import { COUNTS, settle } from "../helpers/cursor-fake-host.js";
import { installCursorHost, type FakeSdkInstall } from "../helpers/cursor-fake-sdk.js";
import {
  END, errorBody, fixture, issue, messageOf, realHostFixture, request, say, script, textBlock, until,
} from "../helpers/cursor-leg-fixture.js";
import { toolCall } from "../helpers/cursor-session-rig.js";

let install: FakeSdkInstall;
before(() => { install = installCursorHost(); });
after(() => install.remove());

const HOST_STOPPED = JSON.stringify(errorBody("api_error", CURSOR_SESSION_ERRORS.host_stopped.text));

test("cancels a run with an open call one time when its client closes, and frees the slot", async (t) => {
  const relay = await fixture(t, { cursor: { maxConcurrentRuns: 1 } });
  const client = new AbortController();
  const { reply, chat } = await relay.after("send", { ...request("close"), stream: true }, [say("open"), toolCall(1, 1, {}, "alpha")], client.signal);
  assert.equal((await reply).status, 200);
  client.abort();
  await until("the cancel", () => relay.count("cancel") === 1);
  await settle();
  // The call window is gone with the run.
  await relay.fake.advance(1_000);
  assert.deepEqual(relay.commands("cancel").map((command) => command.chat), [chat]);
  assert.equal(relay.count("answer"), 0);
  assert.equal((await relay.run(request("next"), say("next"), END)).status, 200);
  assert.equal(relay.count("cancel"), 1);
  assert.deepEqual((await relay.usage()).map(({ source, outcome }) => [source, outcome]), [["result", "stopped"], ["estimate", "end_turn"]]);
});

test("settles the open call in the real host one time when the client closes", async (t) => {
  const relay = await realHostFixture(t, install, { cursor: { maxConcurrentRuns: 1, toolCallWindowMs: 2_000 } });
  const client = new AbortController();
  const steps = script(["update", textDelta("open")], ["update", toolEvent("alpha")], ["call", "alpha", {}, { toolCallId: SDK_CALL }], ["results"]);
  const reply = await relay.post({ ...request(steps), stream: true }, undefined, client.signal);
  const reader = reply.body?.getReader();
  assert.ok(reader);
  let seen = "";
  for (let i = 0; i < 20 && !seen.includes("open"); i++) seen += Buffer.from((await reader.read()).value ?? []).toString();
  assert.ok(seen.includes("open"));
  client.abort();
  // The fake SDK writes this record when the call settles.
  let settled: readonly unknown[] = [];
  const read = () => void relay.records("results").then((rows) => { settled = rows; });
  await until("the end of the call", () => { read(); return settled.length > 0; });
  const next = await relay.post(request(script(["update", textDelta("next")], ["update", modelCallCompleted()])));
  assert.deepEqual((await messageOf(next)).content, [textBlock("next")]);
  assert.deepEqual([(await relay.records("results")).length, (await relay.records("cancel")).length], [1, 1]);
  assert.equal(relay.children.length, 1);
  assert.deepEqual((await relay.usage()).map(({ outcome }) => outcome), ["stopped", "end_turn"]);
});

test("stops a host that does not answer a cancel, and ends each other run one time", async (t) => {
  const relay = await fixture(t);
  relay.fake.muted.add("cancel");
  const client = new AbortController();
  const closed = await relay.after("send", { ...request("closed"), stream: true }, [say("closed")], client.signal);
  assert.equal((await closed.reply).status, 200);
  const live = await relay.start({ ...request("live"), stream: true }, say("live"));
  const body = (await live.reply).text();
  client.abort();
  await until("the cancel", () => relay.count("cancel") === 1);
  await settle();
  await relay.fake.advance(4_999);
  assert.equal(relay.fake.child().kills(), 0);
  await relay.fake.advance(1);
  assert.equal(relay.fake.child().kills(), 1);
  assert.equal((await body).split(HOST_STOPPED).length, 2);
  assert.deepEqual([relay.count("cancel"), relay.fake.released.length], [1, 1]);
  // The next request gets a new host.
  relay.fake.muted.delete("cancel");
  assert.equal((await relay.run(request("next"), say("next"), END)).status, 200);
  assert.equal(relay.fake.children.length, 2);
  assert.deepEqual((await relay.usage()).map(({ source, outcome }) => [source, outcome]),
    // The host fault is the end of both runs, because the cancel got no answer.
    [["estimate", "error"], ["estimate", "error"], ["estimate", "end_turn"]]);
});

test("waits for the late end of a timed-out run before it records the usage", async (t) => {
  const relay = await fixture(t, { cursor: { requestTimeoutMs: 800 } });
  relay.fake.muted.add("cancel");
  const { reply, chat } = await relay.start(request("late"), say("late"));
  await relay.fake.advance(800);
  const { status, type, text } = CURSOR_SESSION_ERRORS.turn_timeout;
  await issue(await reply, status, type, text);
  await relay.fake.advance(2_400);
  await assert.rejects(readdir(join(relay.stateDir, "cursor-usage", String(relay.port))), { code: "ENOENT" });
  const child = relay.fake.child();
  child.reply(child.last("cancel"), { kind: "ack" });
  await relay.emit(chat, { kind: "run_end", outcome: "cancelled", counts: COUNTS });
  assert.equal((await relay.run(request("next"), say("next"), END)).status, 200);
  assert.deepEqual([relay.count("cancel"), relay.fake.children.length], [1, 1]);
  assert.deepEqual((await relay.usage()).map(({ source, outcome, outputTokens }) => [source, outcome, outputTokens]),
    [["result", "error", 10], ["estimate", "end_turn", 1]]);
});
