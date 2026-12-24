import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { after, before, test } from "node:test";
import { CURSOR_SESSION_ERRORS } from "../../src/cursor-errors.js";
import { modelCallCompleted, REFUSAL_TEXT, SDK_CALL, textDelta, toolEvent } from "../fixtures/cursor-sdk-events.js";
import { installCursorHost, type FakeSdkInstall } from "../helpers/cursor-fake-sdk.js";
import { HOST_KEY } from "../helpers/cursor-host-child.js";
import { errorBody, follow, issue, messageOf, realHostFixture, request, resultFor, script, textBlock } from "../helpers/cursor-leg-fixture.js";

// The real relay, the real host client and the real host process, with the fake SDK.
let install: FakeSdkInstall;
before(() => { install = installCursorHost(); });
after(() => install.remove());

const PRIVATE = /sdk-secret-text|agent-|run-|call-fixture|model-call/;
const isGone = ({ exitCode, signalCode }: ChildProcess): boolean => exitCode !== null || signalCode !== null;
const callAlpha = [["update", toolEvent("alpha")], ["call", "alpha", { path: "a" }, { toolCallId: SDK_CALL }]] as const;

test("streams the text before the run ends, and gives the same content with stream false", async (t) => {
  const relay = await realHostFixture(t, install);
  const parts = [["update", textDelta("one ")], ["print"], ["sleep", 300], ["update", textDelta("two")], ["update", modelCallCompleted()]] as const;
  const stream = await relay.post({ ...request(script(...parts)), stream: true });
  const reader = stream.body?.getReader();
  assert.ok(reader);
  let body = "";
  for (let i = 0; i < 20 && !body.includes("one "); i++) body += Buffer.from((await reader.read()).value ?? []).toString();
  assert.deepEqual([body.includes("one "), body.includes("two")], [true, false]);
  for (let i = 0; i < 50; i++) {
    const { done, value } = await reader.read();
    if (done) break;
    body += Buffer.from(value).toString();
  }
  const text = [...body.matchAll(/"text_delta","text":"([^"]*)"/g)].map(([, delta]) => delta).join("");
  const whole = await messageOf(await relay.post(request(script(...parts))));
  assert.deepEqual([text, whole.content], ["one two", [textBlock("one two")]]);
  const usage = await relay.usage();
  assert.deepEqual(usage.map(({ source, inputTokens, outputTokens }) => [source, inputTokens, outputTokens]), [["result", 55, 10], ["result", 55, 10]]);
  assert.doesNotMatch([body, JSON.stringify([whole, relay.logs, usage])].join(), PRIVATE);
  assert.equal([body, JSON.stringify([whole, relay.logs, usage])].join().includes(HOST_KEY), false);
});

test("gives a tool call to the client and its native result to the waiting run", async (t) => {
  const relay = await realHostFixture(t, install);
  const first = request(script(...callAlpha, ["results"]));
  const message = await messageOf(await relay.post(first));
  assert.equal(message.stop_reason, "tool_use");
  assert.deepEqual(message.content.map(({ name, input }) => [name, input]), [["alpha", { path: "a" }]]);
  assert.doesNotMatch(JSON.stringify(message), PRIVATE);
  const reply = await messageOf(await relay.post(follow(first, message, [resultFor(message.content[0] ?? {}, "file", true), textBlock("after")])));
  assert.equal(reply.stop_reason, "end_turn");
  assert.deepEqual(await relay.records("results"), [[{ content: [textBlock("file"), textBlock("Additional user text follows:\nafter")], isError: true }]]);
  assert.equal((await relay.records("send")).length, 1);
});

test("sends a refused request one time, and answers equal requests from memory in both reply forms", async (t) => {
  const relay = await realHostFixture(t, install, { authFallbacks: { "cursor:composer-2.5": { claudeModel: "opus" } } });
  const body = request(script(["reject", { code: "OPENAI", message: REFUSAL_TEXT }]));
  const { status, type, text } = CURSOR_SESSION_ERRORS.provider_refused;
  assert.equal(status, 409);
  for (const stream of [false, false, true]) await issue(await relay.post({ ...body, stream }), status, type, text);
  assert.equal((await relay.records("send")).length, 1);
  assert.equal(relay.upstream.requests.length, 0);
  assert.doesNotMatch(JSON.stringify(relay.logs), /usage guidelines|OPENAI/);
  assert.deepEqual((await relay.usage()).map(({ outcome }) => outcome), ["error"]);
});

test("starts a new host for the next request after a crash", async (t) => {
  const relay = await realHostFixture(t, install);
  const crashed = await relay.post({ ...request(script(["update", textDelta("a")], ["crash"], ["hang"])), stream: true });
  const body = await crashed.text();
  assert.ok(body.includes(JSON.stringify(errorBody("api_error", CURSOR_SESSION_ERRORS.host_stopped.text))));
  assert.doesNotMatch(body, PRIVATE);
  assert.deepEqual((await messageOf(await relay.post(request(script(["update", textDelta("b")]))))).content, [textBlock("b")]);
  assert.deepEqual(relay.children.map(isGone), [true, false]);
});

test("stops a held run, a live run and the host in less than 3 s, and writes both usage lines", async (t) => {
  const relay = await realHostFixture(t, install);
  const held = await messageOf(await relay.post(request(script(...callAlpha, ["results"]))));
  assert.equal(held.stop_reason, "tool_use");
  const live = await relay.post({ ...request(script(["update", textDelta("live")], ["hang"])), stream: true });
  const started = performance.now();
  await relay.handler.close?.();
  assert.ok(performance.now() - started < 3_000);
  assert.deepEqual(relay.children.map(isGone), [true]);
  assert.ok((await live.text()).includes(CURSOR_SESSION_ERRORS.relay_shutting_down.text));
  assert.deepEqual((await relay.usage()).map(({ source, outcome, inputTokens }) => [source, outcome, inputTokens]),
    [["result", "stopped", 55], ["result", "stopped", 55]]);
  await issue(await relay.post(request("late")), 503, "api_error", CURSOR_SESSION_ERRORS.relay_shutting_down.text);
  assert.equal(relay.children.length, 1);
});
