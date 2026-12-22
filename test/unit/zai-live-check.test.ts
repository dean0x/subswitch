import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat } from "node:fs/promises";
import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { URL as NodeURL } from "node:url";
import pkg from "../../package.json" with { type: "json" };
import { cancelStream, capTransport, continuationMatches, exerciseDry, hasCompleteTextStream, LIVE_PHRASE, main, simulatedWire, TOOL_SEARCH_REQUEST } from "../../e2e/gates/zai-live-check.js";
import { messageFrames, nativeEvents } from "../fixtures/native-messages.js";
import { SUBSWITCH_VERSION } from "../../src/version.js";

it("runs the registered probe offline in CI and records only simulated results", async t => {
  const command = Object.entries(pkg.scripts).find(([name]) => name === "probe:zai")?.[1];
  assert.equal(command, "tsx e2e/gates/zai-live-check.ts");
  const root = await mkdtemp(join(await realpath(tmpdir()), "zai-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const evidence = join(root, "evidence");
  const log = join(root, "probe.log");
  await mkdir(evidence, { mode: 0o700 });
  const preload = new NodeURL("../fixtures/zai/probe-preload.ts", import.meta.url).href;
  const child = spawnSync(process.execPath, ["--import", "tsx", "--import", preload,
    "e2e/gates/zai-live-check.ts", "--dry-run", "--evidence-root", evidence], {
    env: { PATH: process.env["PATH"], TMPDIR: process.env["TMPDIR"], HOME: root, CLAUDE_CONFIG_DIR: join(root, "client-absent"),
      CI: "true", TSX_DISABLE_CACHE: "1", SUBSWITCH_CONFIG: join(root, "absent.json"), PROBE_TEST_LOG: log },
    encoding: "utf8", timeout: 10_000,
  });
  assert.equal(child.status, 0, child.stdout);
  const [boot, setup, ...connections] = (await readFile(log, "utf8")).trimEnd().split("\n");
  assert.equal(boot, "preload");
  assert.ok(setup !== undefined && setup.startsWith("scratch "));
  const scratch = setup.slice("scratch ".length);
  // Allow only the Unix socket for this run. TCP, TLS, DNS and fetch attempts fail.
  assert.ok(connections.length > 0);
  assert.deepEqual(connections, connections.map(() => `unix ${join(scratch, "relay.sock")}`));
  await assert.rejects(stat(scratch), { code: "ENOENT" });
  const dirs = await readdir(evidence);
  assert.equal(dirs.length, 1);
  const report: unknown = JSON.parse(await readFile(join(evidence, dirs[0] ?? "", "report.json"), "utf8"));
  assert.deepEqual(report, { mode: "dry-run", success: true, attempts: 9, checks: [
    { name: "stream_and_effort", source: "simulated", ok: true },
    { name: "tool_call_and_fold", source: "simulated", ok: true },
    { name: "tool_replay", source: "simulated", ok: true },
    { name: "tool_cache_miss", source: "simulated", ok: true },
    { name: "count_tokens", source: "simulated", ok: true },
    { name: "cancel", source: "simulated", ok: true },
    { name: "bad_key", source: "simulated", ok: true },
    { name: "plan_limit", source: "simulated", code: 1308, ok: true },
    { name: "rate_limit", source: "simulated", code: 1302, ok: true },
    { name: "tool_search", source: "simulated", ok: true },
  ] });
});

type Simulate = typeof simulatedWire;
const PROVIDER_TEXT = "text of the provider";
const textStream = messageFrames(nativeEvents([{ type: "text", text: "ready" }])).join("");
const errorReply = (status: number, error: object) => () => Response.json({ type: "error", error }, { status });
const sse = (body: string) => () => new Response(body, { headers: { "content-type": "text/event-stream" } });

/** Give each other case a normal reply. `answer` replies to one case only. */
async function runToolSearch(t: TestContext, answer: () => Response, answered = "tool_search") {
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "zai-search-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const sent: Record<string, unknown>[] = [];
  const simple: Record<string, unknown>[] = [];
  const simulate: Simulate = async (fixture, name, init) => {
    (name === "tool_search" ? sent : simple).push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return name === answered ? answer() : simulatedWire(fixture, name, init);
  };
  const result = await exerciseDry(scratch, new AbortController().signal, simulate);
  assert.ok(result);
  return { result, sent, simple, last: result.checks.at(-1), others: result.checks.slice(0, -1) };
}

for (const [label, answer, expected] of [
  ["a status 400 with a code that is not known", errorReply(400, { code: "1210", message: PROVIDER_TEXT }), { status: 400, errorClass: "invalid_request_error" }],
  ["an error type that is not known", errorReply(422, { type: PROVIDER_TEXT, message: PROVIDER_TEXT }), { status: 422, errorClass: "invalid_request_error" }],
  ["a rate limit", errorReply(429, { code: 1302, message: PROVIDER_TEXT }), { status: 429, errorClass: "rate_limit_error" }],
  ["an error in a reply with status 200", errorReply(200, { code: 1210, message: PROVIDER_TEXT }), { status: 200, errorClass: "api_error" }],
  ["a message without content", sse(messageFrames(nativeEvents([])).join("")), { status: 200, errorClass: "no_normal_message" }],
  ["a different stop reason", sse(textStream.replace('"end_turn"', '"stop_sequence"')), { status: 200, errorClass: "no_normal_message" }],
  ["a transport fault", () => { throw new Error(PROVIDER_TEXT); }, { errorClass: "api_error" }],
] as const) {
  it(`reports ${label} in the tool search case and keeps the other results`, async t => {
    const { result, sent, last, others } = await runToolSearch(t, answer);
    assert.deepEqual(last, { name: "tool_search", source: "simulated", ok: false, ...expected });
    assert.equal(others.length, 9);
    assert.ok(others.every(check => check.ok));
    assert.equal(result.success, false);
    assert.equal(sent.length, 1);
    assert.doesNotMatch(JSON.stringify(result), /text of the provider/);
  });
}

const CUT_THOUGHT = messageFrames(nativeEvents([{ type: "thinking", thinking: PROVIDER_TEXT }])).join("").replace('"end_turn"', '"max_tokens"');
for (const [label, body] of [
  ["text", textStream.replace('"end_turn"', '"max_tokens"')],
  ["thought", CUT_THOUGHT],
] as const) {
  it(`reports a ${label} that uses all output tokens as accepted in the tool search case`, async t => {
    const { result, sent, last } = await runToolSearch(t, sse(body));
    assert.deepEqual(last, { name: "tool_search", source: "simulated", ok: true, result: "accepted_but_cut" });
    assert.equal(result.success, true);
    assert.equal(sent.length, 1);
    assert.doesNotMatch(JSON.stringify(result), /text of the provider/);
  });
}

for (const [label, answer, errorClass] of [
  ["no output tokens", sse(CUT_THOUGHT.replace(/"output_tokens":\d+/g, '"output_tokens":0')), "no_normal_message"],
  ["no end of the stream", sse(CUT_THOUGHT.replace(/event: message_stop[^]*$/, "")), "api_error"],
] as const) {
  it(`does not accept a cut reply with ${label} in the tool search case`, async t => {
    const { result, last } = await runToolSearch(t, answer);
    assert.equal(last?.ok, false);
    assert.equal(last.errorClass, errorClass);
    assert.equal(last.result, undefined);
    assert.equal(result.success, false);
  });
}

it("reports a cut reply in another case as a failure", async t => {
  const { result } = await runToolSearch(t, sse(textStream.replace('"end_turn"', '"max_tokens"')), "stream_and_effort");
  assert.deepEqual(result.checks[0], { name: "stream_and_effort", source: "simulated", ok: false });
  assert.equal(result.success, false);
});

it("sends only plain forms to Z.ai in the tool search case", async t => {
  const { sent, last } = await runToolSearch(t, sse(textStream));
  assert.deepEqual(last, { name: "tool_search", source: "simulated", ok: true });
  assert.equal(sent.length, 1);
  const { tools, messages, max_tokens } = sent[0] as { tools: { name: string }[]; messages: { role: string; content: unknown }[]; max_tokens: number };
  assert.deepEqual(tools.map(tool => tool.name), ["ToolSearch", "read_fixture"]);
  assert.deepEqual(messages.map(({ role }) => role), ["user", "assistant", "user"]);
  assert.deepEqual(messages[0]?.content, [
    { type: "text", text: "This is the context of the session." },
    { type: "text", text: "Find the tool read_fixture. Do not call it. Then reply with the word ready." },
    { type: "text", text: "<system-reminder>\nThis is a note.\n</system-reminder>" },
  ]);
  assert.deepEqual(messages.at(-1)?.content, [
    { type: "tool_result", tool_use_id: "toolu_search", content: [{ type: "text", text: "Tool found: read_fixture" }] },
    { type: "text", text: "<system-reminder>\nThe search is complete.\n</system-reminder>" },
  ]);
  assert.doesNotMatch(JSON.stringify(sent), /tool_reference|defer_loading|DeferredToolPlaceholder|"role":"system"/);
  assert.equal(max_tokens, 256);
});

it("gives the relay the client forms that Z.ai does not get", () => {
  const { metadata, context_management, thinking, tools, messages } = TOOL_SEARCH_REQUEST;
  assert.deepEqual(context_management, { edits: [{ type: "clear_thinking_20251015", keep: "all" }] });
  assert.deepEqual(metadata, { user_id: "fixture-client" });
  assert.deepEqual(thinking, { type: "adaptive", display: "updates" });
  assert.deepEqual(tools.filter(tool => "defer_loading" in tool).map(tool => tool.name), ["other_fixture", "read_fixture", "DeferredToolPlaceholder"]);
  assert.deepEqual(messages.map(({ role }) => role), ["user", "system", "assistant", "user", "system"]);
  assert.deepEqual(messages[1]?.content, [{ type: "text", text: "This is a note." }]);
  assert.match(JSON.stringify(messages), /"type":"tool_reference","tool_name":"read_fixture"/);
});

it("sends the other fields of a Claude Code request in the tool search case only", async t => {
  const { sent, simple } = await runToolSearch(t, sse(textStream));
  const { tools: _tools, messages: _messages, ...fields } = sent[0] ?? {};
  assert.deepEqual(fields, {
    model: "glm-5.4", max_tokens: 256, stream: true,
    system: [{ type: "text", text: "You are a coding agent.", cache_control: { type: "ephemeral" } }],
    thinking: { type: "adaptive" }, output_config: { effort: "high" },
  });
  assert.equal(simple.length, 8);
  assert.deepEqual(simple.flatMap(body => body["output_config"] ?? []), [{ effort: "low" }]);
  for (const body of simple) {
    for (const field of ["system", "thinking", "context_management"]) assert.equal(Object.hasOwn(body, field), false);
  }
});

it("reports that the tool search case was not sent after an earlier local refusal", async t => {
  // A tool call without a thought: the check refuses the replay, and the refusal stops the run.
  const call = { type: "tool_use", id: "toolu_probe", name: "read_fixture", input: {} };
  const { sent, last } = await runToolSearch(t, sse(messageFrames(nativeEvents([call])).join("")), "tool_call_and_fold");
  assert.deepEqual(last, { name: "tool_search", source: "simulated", ok: false, errorClass: "not_sent" });
  assert.equal(sent.length, 0);
});

it("accepts a call of the found tool as a normal message", async t => {
  const call = { type: "tool_use", id: "toolu_found", name: "read_fixture", input: {} };
  const { last } = await runToolSearch(t, sse(messageFrames(nativeEvents([call])).join("")));
  assert.equal(last?.ok, true);
});

it("sends a tool search request only with the exact fields of the client request", async t => {
  const { sent } = await runToolSearch(t, sse(textStream));
  const body = sent[0] ?? {};
  const attemptsFor = async (changed: Record<string, unknown>) => {
    const cap = capTransport("live", async () => new Response(null, { status: 204 }), "fixed", new AbortController().signal);
    cap.begin("tool_search");
    await cap.capped(URL, request(changed));
    return cap.attempts;
  };
  assert.equal(await attemptsFor(body), 1);
  for (const field of ["system", "thinking", "output_config", "tools", "messages"]) {
    const { [field]: removed, ...rest } = body;
    assert.notEqual(removed, undefined, field);
    assert.equal(await attemptsFor(rest), 0, field);
  }
  assert.equal(await attemptsFor({ ...body, thinking: { type: "adaptive", display: "updates" } }), 0);
  assert.equal(await attemptsFor({ ...body, context_management: { edits: [] } }), 0);
  assert.equal(await attemptsFor({ ...body, other: true }), 0);
});

const fixtureName = "probe-12345678-1234-1234-1234-123456789abc";

for (const replyText of ["ready", `${fixtureName}-other`]) {
  it(`rejects unrelated continuation text: ${replyText}`, () => {
    const message = { type: "message", model: "glm-5.4", stop_reason: "end_turn", content: [{ type: "text", text: replyText }] };
    assert.equal(continuationMatches(message, fixtureName), false);
  });
}

const framesFor = (text: string) => messageFrames(nativeEvents([{ type: "text", text }]).map(event =>
  event.type === "message_start" ? { ...event, message: {
    id: "msg_probe", type: "message", model: "glm-5.4", role: "assistant", content: [],
  } } : event));

function streamReply(body: string): IncomingMessage {
  const reply = new IncomingMessage(new Socket());
  reply.statusCode = 200;
  reply.headers["content-type"] = "text/event-stream";
  reply.push(Buffer.from(body));
  return reply;
}

const validFrames = framesFor("ready");
const fullStream = validFrames.join("");
for (const [name, body] of [
  ["bare event labels", "event: message_start\n\nevent: message_stop\n\n"],
  ["no text blocks", [validFrames[0], ...validFrames.slice(-2)].join("")],
  ["only whitespace text", framesFor(" \t").join("")],
  ["an incomplete stop frame", fullStream.slice(0, -1)],
  ["a non-normal stop", fullStream.replace('"end_turn"', '"max_tokens"')],
] as const) {
  it(`rejects a stream with ${name}`, async () => {
    const reply = streamReply(body);
    reply.push(null);
    assert.equal(await hasCompleteTextStream(reply), false);
  });
}

function cancelFixture(firstChunk: string) {
  const reply = streamReply(firstChunk);
  const state = { name: "cancel" as const, sent: true, cancelled: false, complete: false };
  reply.once("close", () => { state.cancelled = true; });
  return { reply, state };
}

const firstFrame = validFrames[0] ?? "";
for (const [name, firstChunk] of [
  ["an incomplete frame", firstFrame.slice(0, -1)],
  ["a mismatched event and payload", firstFrame.replace('"message_start"', '"message_stop"')],
] as const) {
  it(`does not count ${name} as a frame before cancellation`, { timeout: 3000 }, async () => {
    const { reply, state } = cancelFixture(firstChunk);
    reply.push(null);
    assert.equal(await cancelStream(reply, state, new AbortController().signal), false);
  });
}

it("waits for the end of a split frame before cancellation", { timeout: 3000 }, async () => {
  const { reply, state } = cancelFixture(firstFrame.slice(0, -1));
  const check = cancelStream(reply, state, new AbortController().signal);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(reply.destroyed, false);
  reply.push(Buffer.from("\n"));
  assert.equal(await check, true);
  assert.equal(state.cancelled, true);
});

it("checks CI, both terminal handles, and the exact cap phrase before live setup", async () => {
  const args = ["--live", "--evidence-root", "/probe-evidence"];
  const io = { env: {}, stdinIsTTY: true, stdoutIsTTY: true, out() {},
    ask: async (prompt: string) => { assert.match(prompt, /7 requests, 256 output tokens per request, no retry/); return LIVE_PHRASE; },
    run: async () => { assert.fail("A refused run must not reach setup"); },
  };
  for (const change of [{ env: { CI: "false" } }, { env: { GITHUB_ACTIONS: "true" } },
    { stdinIsTTY: false }, { stdoutIsTTY: false }, { ask: async () => "yes" }]) {
    assert.equal(await main(args, { ...io, ...change }), 2);
  }
  assert.equal(await main(args, { ...io, run: async args => args.mode === "live" }), 0);
});

const URL = "https://api.z.ai/api/anthropic/v1/messages";
const base = { model: "glm-5.4", max_tokens: 256, stream: true, messages: [{ role: "user", content: "ready" }],
  output_config: { effort: "low" } };
const request = (body: Record<string, unknown> = base): RequestInit => ({ method: "POST", redirect: "error",
  body: JSON.stringify(body), headers: { accept: "text/event-stream", "anthropic-version": "2023-06-01",
    authorization: "Bearer offline-fixture-value", "content-type": "application/json", "user-agent": `subswitch/${SUBSWITCH_VERSION}` },
});

it("checks the bad-key wire envelope, not just the relay's fixed 401 text", async () => {
  const auth = JSON.stringify({ error: { code: "1002" } });
  for (const [body, expected] of [[auth, true], [JSON.stringify({ type: "error", error: { type: "authentication_error" } }), true],
    ["not JSON", false], [JSON.stringify({ error: { code: 1308 } }), false], [auth.padEnd(2049), false]] as const) {
    const cap = capTransport("live", async (_name, _url, init) => {
      assert.equal(new Headers(init.headers).get("authorization"), "Bearer invalid-for-zai-probe");
      return new Response(body, { status: 401 });
    }, "fixed", new AbortController().signal);
    const attempt = cap.begin("bad_key");
    const response = await cap.capped(URL, request());
    assert.equal(await response.text(), body);
    assert.equal(attempt.authEnvelope, expected);
  }
});

it("makes one transport attempt per case, even after a transport fault", async () => {
  let calls = 0;
  const cap = capTransport("live", async () => { calls++; throw new Error("fixture fault"); }, "fixed", new AbortController().signal);
  cap.begin("stream_and_effort");
  await assert.rejects(cap.capped(URL, request()), /fixture fault/);
  assert.equal((await cap.capped(URL, request())).status, 502);
  assert.equal(calls, 1);
});

it("refuses requests over the run cap", async () => {
  let calls = 0;
  const cap = capTransport("live", async () => { calls++; return new Response(null, { status: 204 }); }, "fixed", new AbortController().signal);
  for (let attempt = 0; attempt < 8; attempt++) {
    cap.begin("stream_and_effort");
    assert.equal((await cap.capped(URL, request())).status, attempt < 7 ? 204 : 502);
  }
  assert.equal(calls, 7);
});

it("does not send an unexpected destination, model, or output cap", async () => {
  for (const [url, body] of [[URL + "?other", base], [URL, { ...base, model: "glm-5.4[1m]" }],
    [URL, { ...base, max_tokens: 257 }], [URL, { ...base, max_tokens: 1.5 }]] as const) {
    const cap = capTransport("live", async () => assert.fail("Must not send"), "fixed", new AbortController().signal);
    cap.begin("stream_and_effort");
    assert.equal((await cap.capped(url, request(body))).status, 502);
    assert.equal(cap.attempts, 0);
  }
});

it("checks every tool result against the exact per-run fixture", async () => {
  const fixture = '1\t{"name":"probe-current"}';
  const tool = (content: string) => ({ type: "tool_result", tool_use_id: "toolu_probe", content });
  for (const [results, expected] of [[[tool(fixture)], 204], [[tool(fixture), tool(fixture + " ")], 502], [[], 502]] as const) {
    const cap = capTransport("live", async () => new Response(null, { status: 204 }), fixture, new AbortController().signal);
    cap.begin("tool_cache_miss");
    assert.equal((await cap.capped(URL, request({ ...base, messages: [{ role: "user", content: results }] }))).status, expected);
  }
});
