import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { estimateTokens } from "../../src/codex-request.js";
import { loadConfig } from "../../src/config.js";
import { inspectOllama } from "../../src/doctor-json.js";
import { renderOllamaError, type OllamaErrorCode } from "../../src/ollama-errors.js";
import { withOllamaConnection } from "../../src/ollama-http.js";
import { createLsofRunner, createOllamaOwnerProver } from "../../src/ollama-owner.js";
import { object } from "../../src/plain-object.js";
import { createOllamaRuntime, type OllamaRuntimeDeps, type OllamaRuntimeGeneration } from "../../src/ollama-runtime.js";
import { err, ok } from "../../src/result.js";
import type { LogFields } from "../../src/logger.js";
import { homebrewEntries, homebrewOllama, homebrewPaths } from "../fixtures/ollama-homebrew.js";
import { OLLAMA_DISCOVERY_VERSION, ollamaChatChunk, ollamaChatErrorReplies, ollamaShowReply, ollamaTagsRow } from "../fixtures/ollama-replies.js";
import { doctorOwner, noOllama } from "../helpers/ollama-doctor.js";
import { makeAccessToken, makeAuthFileContent, startFakeUpstream, startSubswitch, type RecordedRequest, type UpstreamHandler } from "./fake-upstreams.js";

const MODEL = "ollama:gemma4";
const CANONICAL = "gemma4:latest";
const SOURCE = "claude-sonnet-4-6";
const MESSAGES = [{ role: "user", content: "fixture prompt" }];
const CHAT = "/api/chat";
const VERSION = "/api/version";
const TAGS = "/api/tags";
const SHOW = "/api/show";
const PROOF = [VERSION, TAGS, SHOW];
/** One control, one bidi and one format character. */
const SPECIAL = "\u001b\u202e\u200d";
const ROW = { ...ollamaTagsRow, name: CANONICAL, model: CANONICAL };
const DONE = { ...ollamaChatChunk, model: CANONICAL, done: true, done_reason: "stop", prompt_eval_count: 17, eval_count: 3,
  message: { role: "assistant", content: "local answer" } };
const requestBody = (overrides: Record<string, unknown> = {}) => ({ model: MODEL, messages: MESSAGES, max_tokens: 32, ...overrides });
const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const event = () => {
  let resolve = () => {};
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
};
const waitFor = (promise: Promise<void>, ms = 3_000) => Promise.race([
  promise, delay(ms, undefined, { ref: false }).then(() => assert.fail("The upstream did not close or receive data")),
]);
const json = (res: Parameters<UpstreamHandler>[1], body: unknown, status = 200) =>
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

interface RigOptions {
  /** The Anthropic reply. Without it, the rig requires that Anthropic gets no request. */
  readonly origin?: UpstreamHandler;
  readonly providers?: Record<string, unknown>;
  readonly config?: Record<string, unknown>;
  readonly handle?: (req: Parameters<UpstreamHandler>[0], res: Parameters<UpstreamHandler>[1]) => boolean;
  readonly binaryFs?: OllamaRuntimeDeps["binaryFs"];
  readonly spawn?: OllamaRuntimeDeps["spawn"];
  readonly after?: OllamaRuntimeDeps["after"];
  readonly proveOwner?: OllamaRuntimeDeps["proveOwner"];
  readonly generation?: (generation: OllamaRuntimeGeneration) => OllamaRuntimeGeneration;
  readonly withConnection?: OllamaRuntimeDeps["withConnection"];
  readonly readSnapshot?: OllamaRuntimeDeps["readSnapshot"];
  readonly clock?: Pick<OllamaRuntimeDeps, "now" | "after">;
  readonly limits?: { readonly requestTimeoutMs: number; readonly streamIdleTimeoutMs: number };
}

async function start(t: TestContext, options: RigOptions = {}) {
  const logs: { event: string; fields: LogFields | undefined }[] = [];
  const anthropic = await startFakeUpstream(options.origin ?? ((_req, res) => res.end("unexpected Anthropic request")));
  // Every test of this rig proves that no log event holds prompt, reply or server error text.
  t.after(() => assert.doesNotMatch(JSON.stringify(logs), /fixture prompt|local answer|private fixture|\\u001b|[\u202e\u200d]/));
  let show: unknown = ollamaShowReply;
  let tags: readonly unknown[] = [ROW];
  let chat: UpstreamHandler = (_req, res) => res.writeHead(200, { "content-type": "application/x-ndjson" }).end(line(DONE));
  const fake = await startFakeUpstream((req, res, body, index) => {
    if (options.handle?.(req, res)) return;
    switch (req.url) {
      case VERSION: return json(res, { version: OLLAMA_DISCOVERY_VERSION });
      case TAGS: return json(res, { models: tags });
      case SHOW: return json(res, show);
      case CHAT: return chat(req, res, body, index);
      default: return res.writeHead(500).end();
    }
  });
  t.after(() => Promise.all([fake.close(), anthropic.close()]));
  const address = new URL(fake.url).host;
  const startCalls: string[] = [];
  const ownerPorts: number[] = [];
  let first = true;
  const result = createOllamaRuntime(address, {
    now: Date.now, after: options.after ?? (() => () => {}), snapshotDirectory: "unused-fixture",
    binaryFs: options.binaryFs ?? { realpath: () => { startCalls.push("install"); throw new Error("ENOENT"); },
      lstat: () => { throw new Error("ENOENT"); }, readlink: () => { throw new Error("ENOENT"); },
      checkExecutable: () => { throw new Error("ENOENT"); }, readBundleExecutable: () => undefined, uid: 501 },
    spawn: options.spawn ?? (async () => { startCalls.push("spawn"); return err("start_failed"); }),
    readSnapshot: options.readSnapshot ?? (() => err("unsafe")),
    proveOwner: (peer, budget) => {
      ownerPorts.push(peer.client.port);
      return options.proveOwner?.(peer, budget) ?? Promise.resolve(ok({ pid: 123 }));
    },
    withConnection: (host, budget, use, deps) => {
      assert.equal(host, address);
      if (first) { first = false; return Promise.resolve(err({ code: "unreachable" })); }
      return (options.withConnection ?? withOllamaConnection)(host, budget, use, deps);
    },
  });
  assert.ok(result.ok);
  const runtime = result.value;
  const ss = await startSubswitch({ anthropic: { baseUrl: anthropic.url }, ...options.config,
    providers: { ...options.providers, ollama: { address, enabled: true, ...options.limits } } }, { logger: { log: (_level, event, fields) => logs.push({ event, fields }) },
    providerDeps: { ollama: () => ok({ ...runtime, clock: options.clock ?? runtime.clock,
      apply(enabled, timeout) {
        const accepted = runtime.apply(enabled, timeout);
        return accepted.ok && options.generation !== undefined ? ok(options.generation(accepted.value)) : accepted;
      },
      get enabled() { return runtime.enabled; },
    }) } });
  t.after(() => ss.close());
  assert.ok(runtime.activate().ok);
  if (options.origin === undefined) t.after(() => assert.deepEqual(anthropic.requests, []));
  const send = (body: unknown = requestBody(), path = "/v1/messages", headers?: Record<string, string>, signal?: AbortSignal) =>
    fetch(ss.url + path, { method: "POST", headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body), signal: signal ?? AbortSignal.timeout(10_000) });
  return { fake, anthropic, logs, ss, runtime, ownerPorts, startCalls, send, paths: () => fake.requests.map(req => req.url),
    chats: () => fake.requests.filter(req => req.url === CHAT), setShow: (value: unknown) => { show = value; },
    setTags: (value: readonly unknown[]) => { tags = value; }, setChat: (value: UpstreamHandler) => { chat = value; } };
}

async function expectError(response: Response, code: OllamaErrorCode, retryAfter?: string) {
  const reply = renderOllamaError(code, "before_headers", { retryAfter });
  assert.equal(reply.form, "http");
  const actual: unknown = await response.json();
  assert.equal(response.status, reply.status, JSON.stringify(actual));
  assert.deepEqual(actual, { type: "error", error: { type: reply.type, message: reply.message } });
  assert.equal(response.headers.get("retry-after"), reply.headers["retry-after"] ?? null);
}

function bodyOf(req: RecordedRequest | undefined) {
  const body = req?.body;
  if (!Buffer.isBuffer(body)) assert.fail("Expected an Ollama chat body");
  const parsed = object(JSON.parse(body.toString()));
  assert.ok(parsed);
  return parsed;
}

const evidence = (rig: Awaited<ReturnType<typeof start>>) => rig.runtime.readEvidence({
  canonicalName: CANONICAL, address: new URL(rig.fake.url).host, serverVersion: OLLAMA_DISCOVERY_VERSION,
});

test("PROVIDER-ISOLATION: an Ollama redirect sends no client identity or private blocks", async t => {
  const rig = await start(t, { config: { modelRedirects: { [SOURCE]: { target: MODEL, enabled: true } } } });
  const response = await rig.send(requestBody({ model: SOURCE, metadata: { user_id: "fixture-private-account" }, messages: [
    ...MESSAGES, { role: "assistant", content: [{ type: "thinking", thinking: "fixture-private-thought" },
      { type: "redacted_thinking", data: "fixture-private-data" }, { type: "text", text: "visible fixture" }] },
    { role: "user", content: "Continue." },
  ] }), "/v1/messages", { authorization: "Bearer fixture-private-auth", cookie: "fixture-private-cookie",
    "x-api-key": "fixture-private-key", "anthropic-version": "fixture-private-version", "anthropic-beta": "fixture-private-beta" });
  assert.equal(response.status, 200, await response.text());
  const [chat] = rig.chats();
  assert.ok(chat);
  assert.match(chat.body.toString(), /visible fixture/);
  assert.doesNotMatch(chat.body.toString(), /metadata|redacted_thinking|fixture-private-/);
  assert.equal(bodyOf(chat)["model"], CANONICAL);
  for (const req of rig.fake.requests) assert.doesNotMatch(req.rawHeaders.join("\n"), /auth|cookie|api-key|anthropic|fixture-private-/i);
  assert.deepEqual(rig.ss.refusedStoreCalls, []);
});

test("checks discovery and each chat on its own single socket", async t => {
  const rig = await start(t);
  for (const name of [MODEL, `ollama:${CANONICAL}`]) {
    const reply = await rig.send(requestBody({ model: name }));
    assert.equal(reply.status, 200, JSON.stringify({ body: await reply.text(), paths: rig.paths(), logs: rig.logs }));
  }
  assert.deepEqual(rig.paths(), [...PROOF, SHOW, CHAT, ...PROOF, CHAT]);
  assert.equal(rig.fake.connectionCount, 2);
  assert.equal(new Set(rig.ownerPorts).size, 2);
  assert.deepEqual(rig.chats().map(req => bodyOf(req)["model"]), [CANONICAL, CANONICAL]);
  assert.ok(rig.logs.some(({ fields }) => fields?.model === MODEL));
  assert.ok(rig.logs.some(({ fields }) => fields?.model === `ollama:${CANONICAL}`));
});

test("does not use fresh tags in place of cold discovery evidence", async t => {
  let discovery = 0;
  const rig = await start(t, { generation: owner => ({ ...owner, finishDiscovery: async () => {
    discovery++;
    return err("model_pending");
  } }) });
  await expectError(await rig.send(), "model_pending");
  assert.equal(discovery, 1);
  assert.deepEqual(rig.paths(), [VERSION, TAGS]);
});

test("checks the epoch at the chat send after the fresh show", async t => {
  let allowed = true;
  let shows = 0;
  const rig = await start(t, { generation: owner => ({ ...owner,
    request: { ...owner.request, allowed: () => allowed },
  }), handle: (req, res) => {
    if (req.url !== SHOW || ++shows !== 2) return false;
    allowed = false;
    json(res, ollamaShowReply);
    return true;
  } });
  await expectError(await rig.send(), "owner_unverified");
  assert.deepEqual(rig.paths(), [...PROOF, SHOW]);
});

test("does not resend a chat after its socket resets", async t => {
  let starts = 0;
  const rig = await start(t, { generation: owner => ({ ...owner, request: { ...owner.request, start: async () => {
    starts++;
    return ok(undefined);
  } } }) });
  rig.setChat(req => req.socket.resetAndDestroy());
  await expectError(await rig.send(), "unreachable");
  assert.equal(rig.chats().length, 1);
  assert.equal(rig.fake.connectionCount, 1);
  assert.equal(starts, 0);
  assert.deepEqual(rig.startCalls, []);
});

test("closes the socket if the client disconnects inside the first chat line", async t => {
  const rig = await start(t);
  const client = new AbortController();
  const seen = event();
  const closed = event();
  rig.setChat((req, res) => {
    req.socket.once("close", closed.resolve);
    res.writeHead(200, { "content-type": "application/x-ndjson" }).write('{"model":');
    seen.resolve();
  });
  const response = assert.rejects(rig.send(requestBody({ stream: true }), "/v1/messages", {}, client.signal), { name: "AbortError" });
  await waitFor(seen.promise);
  client.abort();
  await response;
  await waitFor(closed.promise);
  assert.equal(rig.chats().length, 1);
  assert.equal(rig.fake.connectionCount, 1);
});

test("counts local tokens without a connection or start", async t => {
  const rig = await start(t);
  const body = JSON.stringify({ model: MODEL, messages: MESSAGES });
  const response = await rig.send(body, "/v1/messages/count_tokens");
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(response.headers.get("x-subswitch-token-count"), "estimated");
  assert.deepEqual(await response.json(), { input_tokens: estimateTokens(Buffer.from(body)) });
  assert.equal(rig.fake.connectionCount, 0);
  assert.deepEqual(rig.startCalls, []);
});

const tool = { name: "weather", input_schema: { type: "object", properties: { City: { type: "string" } } } };
const call = { type: "tool_use", name: "weather", id: "call_prior", input: { City: "Paris" } };
const resultBlock = (content: unknown) => ({ type: "tool_result", tool_use_id: call.id, content });
const userBlocks = (...content: unknown[]) => [{ role: "user", content }];
const toolHistory = (...content: unknown[]) => [...MESSAGES, { role: "assistant", content: [call] }, ...userBlocks(...content)];

test("refuses unsupported fields and invalid history before any provider work", async t => {
  const rig = await start(t);
  const errors: [OllamaErrorCode, Record<string, unknown>][] = [
    ["forced_tool_choice", { tool_choice: { type: "any" } }],
    ["forced_tool_choice", { tool_choice: { type: "tool", name: "weather" } }],
    ["field_unsupported", { tool_choice: { type: "auto", disable_parallel_tool_use: true } }],
    ["field_unsupported", { tools: [{ ...tool, strict: true }] }],
    ["field_unsupported", { tools: [{ ...tool, extra: true }] }],
    ["field_unsupported", { output_config: { format: {} } }],
    ["field_unsupported", { Model: MODEL }], ["field_unsupported", { MODEL }],
    ["field_unsupported", { thinking: { type: "alternate" } }],
    ["tool_unsupported", { tools: [{ ...tool, type: "web_search_20250305" }] }],
    ["tool_unsupported", { tools: [{ ...tool, type: "other" }] }],
    ["tool_unsupported", { tools: [{ ...tool, type: "web_search_20250305", defer_loading: true }] }],
    ["field_unsupported", { thinking: { type: "adaptive", display: "other" } }],
    ["request_invalid", { messages: toolHistory(resultBlock([{ type: "tool_reference", tool_name: "bad name" }])) }],
    ["image_url", { messages: userBlocks({ type: "image", source: { type: "url", url: "https://example.test" } }) }],
    ["request_invalid", { messages: userBlocks({ type: "image", source: { type: "base64", media_type: "image/png", data: "?" } }) }],
    ["request_invalid", { messages: toolHistory(resultBlock("ok"), resultBlock("duplicate")) }],
    ["request_invalid", { messages: [...MESSAGES, { role: "assistant", content: [call, call] }] }],
    ["request_invalid", { messages: userBlocks(resultBlock("unpaired")) }],
    ["request_invalid", { tools: [{ ...tool, name: "bad name" }] }],
    ["request_invalid", { messages: [...MESSAGES, { role: "assistant", content: [{ ...call, input: [] }] }] }],
    ["content_unsupported", { messages: userBlocks({ type: "document" }) }],
    ["content_unsupported", { messages: userBlocks({ type: "server_tool_use" }) }],
    ["content_unsupported", { system: [{ type: "image" }] }],
    ["content_unsupported", { messages: toolHistory(resultBlock([{ type: "document" }])) }],
    ["request_invalid", { messages: toolHistory(resultBlock([{ type: "text", text: 42 }])) }],
    ["request_invalid", { messages: toolHistory(resultBlock(42)) }],
    ...["x:cloud", "x:CLOUD", "x:8b-cloud", "x:8b-Cloud", "x:cloudy", "x:local", "ns/x:8b-cloud"]
      .map((name): [OllamaErrorCode, Record<string, unknown>] => ["cloud_refused", { model: `ollama:${name}` }]),
  ];
  for (const [code, body] of errors) await expectError(await rig.send(requestBody(body)), code);
  assert.equal(rig.fake.connectionCount, 0);
  assert.deepEqual(rig.startCalls, []);
});

// The forms of Claude Code 2.1.355, recorded with the real client and a test server.
const CLIENT = { stream: true, thinking: { type: "adaptive", display: "updates" }, output_config: { effort: "high" },
  context_management: { edits: [{ type: "clear_thinking_20251015", keep: "all" }] } };
const clientTool = (name: string, defer = false) => ({ name, description: name, input_schema: { type: "object" }, ...(defer ? { defer_loading: true } : {}) });
const CLIENT_TOOLS = [clientTool("Agent"), clientTool("Read"), clientTool("ToolSearch"), clientTool("DeferredToolPlaceholder", true)];
const FOUND_TOOLS = [...CLIENT_TOOLS.slice(0, 3), clientTool("WebFetch", true), clientTool("DeferredToolPlaceholder", true)];
const clientCall = (id: string, name: string) => ({ role: "assistant", content: [{ type: "tool_use", id, name, input: {} }] });
const clientResult = (id: string, content: unknown) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] });
const note = (content: unknown) => ({ role: "system", content });
const answer = { role: "assistant", content: [{ type: "text", text: "answer" }] };
const OPENING = [...userBlocks({ type: "text", text: "context" }, { type: "text", text: "fixture prompt" }), note([{ type: "text", text: "note" }])];
const SEARCHED = [...OPENING, clientCall("call_1", "ToolSearch"), clientResult("call_1", [{ type: "tool_reference", tool_name: "WebFetch" }])];

for (const [label, steps] of [
  ["from a tool search to the use of the found tool", [
    [CLIENT_TOOLS, OPENING, ["Agent", "Read", "ToolSearch"]],
    [FOUND_TOOLS, SEARCHED, ["Agent", "Read", "ToolSearch", "WebFetch"]],
    [FOUND_TOOLS, [...SEARCHED, clientCall("call_2", "WebFetch"), clientResult("call_2", "page")], ["Agent", "Read", "ToolSearch", "WebFetch"]],
  ]],
  ["after a compact, with a new search for the same tool", [
    [FOUND_TOOLS, [{ role: "user", content: "summary" }, answer, ...OPENING], ["Agent", "Read", "ToolSearch"]],
    [FOUND_TOOLS, [{ role: "user", content: "summary" }, answer, ...SEARCHED], ["Agent", "Read", "ToolSearch", "WebFetch"]],
  ]],
  ["with a subagent", [
    [CLIENT_TOOLS, OPENING, ["Agent", "Read", "ToolSearch"]],
    [CLIENT_TOOLS.slice(1), OPENING, ["Read", "ToolSearch"], "omitted"],
    [CLIENT_TOOLS.slice(1), [...OPENING, clientCall("call_3", "Read"), clientResult("call_3", "file"), note("late note")], ["Read", "ToolSearch"], "omitted"],
    [CLIENT_TOOLS, [...OPENING, clientCall("call_4", "Agent"), clientResult("call_4", "done")], ["Agent", "Read", "ToolSearch"]],
  ]],
] as const) {
  test(`takes each request of a Claude Code conversation ${label}`, async t => {
    const rig = await start(t);
    rig.setShow({ ...ollamaShowReply, capabilities: ["tools", "thinking"] });
    for (const [tools, messages, , display = "updates"] of steps) {
      const reply = await rig.send(requestBody({ ...CLIENT, thinking: { type: "adaptive", display }, tools, messages }));
      assert.equal(reply.status, 200, await reply.text());
    }
    const bodies = rig.chats().map(bodyOf);
    assert.deepEqual(bodies.map(({ tools }) => (tools as { function: { name: string } }[]).map(row => row.function.name)), steps.map(([, , names]) => names));
    for (const body of bodies) {
      assert.equal(body["think"], true);
      assert.doesNotMatch(JSON.stringify(body), /display|defer|tool_reference/i);
      assert.match(JSON.stringify(body["messages"]), /<system-reminder>\\nnote\\n<\/system-reminder>/);
    }
  });
}

test("maps allowed fields and logs only codes for drops", async t => {
  const rig = await start(t);
  rig.setShow({ ...ollamaShowReply, capabilities: ["tools", "thinking"] });
  const overrides = { tools: [{ ...tool, strict: false }], messages: toolHistory(resultBlock("clear")),
    system: [{ type: "text", text: "one" }, { type: "text", text: "two" }], stop_sequences: ["finish"],
    output_config: { effort: "fixture effort" }, context_management: { fixture: "private" },
    metadata: { user_id: "private" }, thinking: { type: "enabled", budget_tokens: 256 } };
  for (const type of ["auto", "none"]) {
    const reply = await rig.send(requestBody({ ...overrides, tool_choice: { type, disable_parallel_tool_use: false } }));
    assert.equal(reply.status, 200, await reply.text());
  }
  const [first, second] = rig.chats();
  const auto = bodyOf(first);
  assert.deepEqual(auto["tools"], [{ type: "function", function: { name: "weather", parameters: tool.input_schema } }]);
  assert.equal(bodyOf(second)["tools"], undefined);
  assert.equal(auto["think"], true);
  assert.equal(auto["stream"], true);
  assert.deepEqual(auto["options"], { num_ctx: 39_936, num_predict: 32, stop: ["finish"] });
  assert.deepEqual(auto["messages"], [
    { role: "system", content: "one\n\ntwo" }, MESSAGES[0],
    { role: "assistant", content: "", tool_calls: [{ id: call.id, function: { name: "weather", arguments: call.input } }] },
    { role: "tool", content: "clear", tool_name: "weather", tool_call_id: call.id },
  ]);
  assert.deepEqual(Object.keys(auto).sort(), ["keep_alive", "messages", "model", "options", "runner", "shift", "stream", "think", "tools", "truncate"]);
  assert.deepEqual(rig.logs.filter(log => log.event === "ollama_field_dropped" || log.event === "unsupported_effort_dropped")
    .map(log => log.fields), ["budget_tokens", "unsupported_effort_dropped", "context_management", "tool_choice_none",
    "budget_tokens", "unsupported_effort_dropped", "context_management"].map(errorCode => ({ errorCode })));
});

test("uses the last model field as the checked canonical name", async t => {
  const rig = await start(t);
  const body = `{"model":"ollama:wrong",${JSON.stringify(requestBody()).slice(1)}`;
  const reply = await rig.send(body);
  assert.equal(reply.status, 200, await reply.text());
  assert.equal(bodyOf(rig.chats()[0])["model"], CANONICAL);
});

test("accepts the local tag from the shared cloud name vectors", async t => {
  const rig = await start(t);
  rig.setTags([{ ...ROW, name: "x:8b", model: "x:8b" }]);
  const reply = await rig.send(requestBody({ model: "ollama:x:8b" }));
  assert.equal(reply.status, 200, await reply.text());
  assert.equal(bodyOf(rig.chats()[0])["model"], "x:8b");
});

test("refuses an image without vision and a prompt that fills the context", async t => {
  const rig = await start(t);
  await expectError(await rig.send(requestBody({ messages: userBlocks({ type: "image", source: {
    type: "base64", media_type: "image/png", data: "YQ==",
  } }) })), "content_unsupported");
  await expectError(await rig.send(requestBody({ messages: [{ role: "user", content: "a".repeat(40_000 * 4) }] })), "prompt_too_long");
  assert.deepEqual(rig.paths(), [...PROOF, SHOW, ...PROOF]);
});

for (const [label, tags, show, code] of [
  ["changed tags digest", [{ ...ROW, digest: "a".repeat(64) }], ollamaShowReply, "model_changed"],
  ["changed show digest", [ROW], { ...ollamaShowReply, manifests: [{ digest: `sha256:${"a".repeat(64)}`, selected: true }] }, "model_changed"],
  ["duplicate rows", [ROW, { ...ROW, name: MODEL.slice(7), model: MODEL.slice(7) }], ollamaShowReply, "model_unverified"],
  ["conflicting name fields", [{ ...ROW, model: "other:latest" }], ollamaShowReply, "model_unverified"],
  ["remote tag", [{ ...ROW, remote_host: "" }], ollamaShowReply, "cloud_refused"],
  ["remote show", [ROW], { ...ollamaShowReply, remote_model: "" }, "cloud_refused"],
  ["removed model", [], ollamaShowReply, "model_not_found"],
] as const) {
  test(`refuses a ${label} after discovery without another chat`, async t => {
    const rig = await start(t);
    const initial = await rig.send();
    assert.equal(initial.status, 200, await initial.text());
    assert.ok(evidence(rig));
    rig.setTags(tags);
    rig.setShow(show);
    await expectError(await rig.send(), code);
    assert.equal(rig.chats().length, 1);
    if (code !== "model_unverified") assert.equal(evidence(rig), undefined);
  });
}

for (const [version, code] of [["0.40.22", "too_old"], [`fixture${SPECIAL}`, "not_ollama"],
  ["0.41.0", "model_unverified"], ["1.0.0", "model_unverified"], ["0.40.24-rc1", "model_unverified"]] as const) {
  test(`refuses a version with verdict ${code}: ${JSON.stringify(version)}`, async t => {
    const rig = await start(t, { handle: (req, res) => {
      if (req.url !== VERSION) return false;
      json(res, { version });
      return true;
    } });
    await expectError(await rig.send(), code);
    assert.equal(rig.chats().length, 0);
    assert.equal(rig.logs.filter(log => log.fields?.errorCode === code).length, 1);
  });
}

const NEWER = "0.40.27";
const NEW_KEY = { extra: "private fixture" };

test("serves one chat on a newer 0.40 release that gives the known replies", async t => {
  const rig = await start(t, { handle: (req, res) => {
    if (req.url !== VERSION) return false;
    json(res, { version: NEWER });
    return true;
  } });
  const reply = await rig.send();
  const text = await reply.text();
  assert.equal(reply.status, 200, text);
  assert.match(text, /local answer/);
  assert.deepEqual(rig.paths(), [...PROOF, SHOW, CHAT]);
});

for (const [label, path, body, code] of [
  ["version reply", VERSION, { version: NEWER, ...NEW_KEY }, "not_ollama"],
  ["list envelope", TAGS, { models: [ROW], ...NEW_KEY }, "bad_reply"],
  ["model row", TAGS, { models: [{ ...ROW, ...NEW_KEY }] }, "model_unverified"],
  ["details of the model row", TAGS, { models: [{ ...ROW, details: { ...ROW.details, ...NEW_KEY } }] }, "model_unverified"],
  ["model details reply", SHOW, { ...ollamaShowReply, ...NEW_KEY }, "model_unverified"],
  ["fixed part of the model details", SHOW, { ...ollamaShowReply, details: { ...ollamaShowReply.details, ...NEW_KEY } }, "model_unverified"],
] as const) {
  test(`sends no chat to a newer 0.40 release with a new key in the ${label}`, async t => {
    const rig = await start(t, { handle: (req, res) => {
      if (req.url !== path && req.url !== VERSION) return false;
      json(res, req.url === path ? body : { version: NEWER });
      return true;
    } });
    await expectError(await rig.send(), code);
    assert.equal(rig.chats().length, 0);
  });
}

for (const code of ["owner_refused", "owner_unverified", "listener_exposed"] as const) {
  test(`sends no HTTP bytes after ${code}`, async t => {
    const rig = await start(t, { proveOwner: async () => err(code) });
    await expectError(await rig.send(), code);
    assert.equal(rig.fake.connectionCount, 1);
    assert.deepEqual(rig.paths(), []);
    assert.deepEqual(rig.startCalls, []);
  });
}

test("uses only the proven runner pair to classify overflow and memory replies", async t => {
  const rig = await start(t);
  for (const row of ollamaChatErrorReplies[OLLAMA_DISCOVERY_VERSION]) {
    const mlx = row.kind === "mlx";
    rig.setShow({ ...ollamaShowReply, details: { ...ollamaShowReply.details, format: mlx ? "safetensors" : "gguf" },
      ...(row.kind === "llama-no-shift" ? { projector_info: {} } : {}) });
    rig.setTags([{ ...ROW, details: { ...ROW.details, runner: mlx ? "mlx" : "llamacpp" } }]);
    rig.setChat((_req, res) => res.writeHead(row.status).end(row.body));
    await expectError(await rig.send(requestBody({ stream: true })), row.code);
  }
  const last = ollamaChatErrorReplies[OLLAMA_DISCOVERY_VERSION][0];
  rig.setChat((_req, res) => res.writeHead(last.status).end(last.body));
  await expectError(await rig.send(), "request_refused");
  assert.equal(rig.chats().length, ollamaChatErrorReplies[OLLAMA_DISCOVERY_VERSION].length + 1);
});

test("uses fixed status replies, never hands off 401 and drops a removed model", async t => {
  const rig = await start(t, { config: { authFallbacks: { [MODEL]: { claudeModel: "sonnet" } } } });
  const marker = `private fixture ${SPECIAL}`;
  for (const [status, code, retry] of [[401, "request_refused"], [403, "request_refused"], [422, "request_refused"],
    [429, "busy", "200"], [503, "busy", "Wed, 21 Oct 2015 07:28:00 GMT"], [599, "server_error"],
    [404, "model_not_found"]] as const) {
    const startLog = rig.logs.length;
    rig.setChat((_req, res) => res.writeHead(status, retry === undefined ? {} : { "retry-after": retry }).end(JSON.stringify({ error: marker })));
    await expectError(await rig.send(), code, retry);
    assert.deepEqual(rig.logs.slice(startLog).filter(log => log.event !== "request_complete").map(log => log.fields), [{ errorCode: code }]);
  }
  assert.equal(evidence(rig), undefined);
  assert.equal(rig.chats().length, 7);
});

test("uses the JSON reply handler once for a JSON 200", async t => {
  const rig = await start(t);
  rig.setChat((_req, res) => json(res, DONE));
  await expectError(await rig.send(requestBody({ stream: true })), "bad_reply");
  assert.deepEqual(rig.logs.filter(log => log.event !== "request_complete").map(log => log.fields), [{ errorCode: "bad_reply" }]);
});

const START = { ...DONE, done: false, done_reason: undefined };
const ndjson = (...chunks: unknown[]): UpstreamHandler => (_req, res) =>
  res.writeHead(200, { "content-type": "application/x-ndjson" }).end(chunks.map(line).join(""));

test("keeps special characters in model names out of replies and logs", async t => {
  const rig = await start(t);
  const name = CANONICAL + SPECIAL;
  await expectError(await rig.send(requestBody({ model: `ollama:${name}` })), "invalid_id");
  rig.setTags([{ ...ROW, name, model: name }]);
  await expectError(await rig.send(), "model_not_found");
  rig.setTags([ROW]);
  rig.setChat(ndjson({ ...DONE, model: name }));
  await expectError(await rig.send(), "bad_reply");
});

test("presents the first line once and reports final usage in both modes", async t => {
  const rig = await start(t);
  rig.setChat(ndjson(START, { ...DONE, message: { ...DONE.message, content: " tail" } }));
  const streamed = await rig.send(requestBody({ stream: true }));
  assert.equal(streamed.status, 200);
  const text = await streamed.text();
  assert.equal(text.match(/local answer/g)?.length, 1);
  assert.deepEqual([...text.matchAll(/^event: (\w+)/gm)].map(match => match[1]), [
    "message_start", "content_block_start", "content_block_delta", "content_block_delta", "content_block_stop", "message_delta", "message_stop",
  ]);
  assert.match(text, /"input_tokens":17,"output_tokens":3/);
  const aggregated = await rig.send();
  assert.equal(aggregated.status, 200);
  const body = await aggregated.json();
  assert.ok(typeof body === "object" && body !== null && "content" in body && "usage" in body);
  assert.deepEqual(body.content, [{ type: "text", text: "local answer tail" }]);
  assert.deepEqual(body.usage, { input_tokens: 17, output_tokens: 3 });
});

for (const mode of ["first", "stream", "aggregate"] as const) {
  for (const code of ["cloud_refused", "bad_reply", "stream_error"] as const) {
    test(`returns one ${code} in ${mode} and sends once`, async t => {
      const rig = await start(t);
      const invalid = code === "cloud_refused" ? { ...DONE, remote_host: "" } : code === "bad_reply" ?
        { ...DONE, extra: "private fixture" } : { error: `private fixture ${SPECIAL}` };
      const closed = event();
      rig.setChat((req, res) => {
        req.socket.once("close", closed.resolve);
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        if (mode !== "first") res.write(line(START));
        res.write(line(invalid));
      });
      const response = await rig.send(requestBody({ stream: mode !== "aggregate" }));
      if (mode === "stream") {
        assert.equal(response.status, 200);
        const text = await response.text();
        assert.equal(text.match(/^event: error$/gm)?.length, 1);
        assert.match(text, new RegExp(renderOllamaError(code, "after_headers").message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
        assert.doesNotMatch(text, /message_stop|private fixture|\\u001b|[\u001b\u202e\u200d]/);
      } else await expectError(response, code);
      await waitFor(closed.promise);
      assert.equal(rig.chats().length, 1);
      assert.deepEqual(rig.logs.filter(log => log.event !== "request_complete").map(log => log.fields), [{ errorCode: code }]);
      if (code !== "stream_error") {
        assert.equal(evidence(rig)?.hasUnverifiedKeys, true);
        rig.setChat(ndjson(DONE));
        await expectError(await rig.send(), "model_unverified");
        assert.equal(rig.chats().length, 1);
      }
    });
  }
}

for (const mode of ["first", "stream", "aggregate"] as const) {
  test(`keeps cloud_refused in ${mode} when the socket resets after the remote marker`, async t => {
    let reset: (() => void) | undefined;
    const rig = await start(t, { withConnection: (host, budget, use, deps) => withOllamaConnection(host, budget, use, {
      ...deps, connect: (port, address) => {
        const socket = createConnection(port, address);
        // This listener runs before the relay reads the marker, so the peer is always reset first.
        socket.on("data", bytes => { if (bytes.includes('"remote_model"')) reset?.(); });
        return socket;
      },
    }) });
    const closed = event();
    let resets = 0;
    rig.setChat((req, res) => {
      req.socket.once("close", closed.resolve);
      reset = () => { resets++; req.socket.resetAndDestroy(); };
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      if (mode !== "first") res.write(line(START));
      res.write(line({ ...DONE, done: false, message: { role: "assistant", content: "" }, remote_model: "" }));
    });
    const response = await rig.send(requestBody({ stream: mode !== "aggregate" }));
    if (mode === "stream") {
      assert.equal(response.status, 200);
      const text = await response.text();
      assert.deepEqual(text.match(/^event: (?:error|message_stop)$/gm), ["event: error"]);
      assert.ok(text.includes(renderOllamaError("cloud_refused", "after_headers").message));
    } else await expectError(response, "cloud_refused");
    await waitFor(closed.promise);
    assert.equal(resets, 1);
    assert.equal(rig.chats().length, 1);
    assert.equal(rig.fake.connectionCount, 1);
    assert.deepEqual(rig.startCalls, []);
    assert.equal(evidence(rig)?.hasUnverifiedKeys, true);
    assert.deepEqual(rig.logs.filter(log => log.event !== "request_complete").map(log => log.fields), [{ errorCode: "cloud_refused" }]);
  });
}

test("sends no chat from a request that is in its checks when another chat gets the remote marker", async t => {
  const firstChat = event();
  const secondChecks = event();
  let sendMarker = () => {};
  let finishChecks = () => {};
  let shows = 0;
  const rig = await start(t, { handle: (req, res) => {
    // The first request reads two shows. The third show belongs to the checks of the second request.
    if (req.url !== SHOW || ++shows !== 3) return false;
    finishChecks = () => { json(res, ollamaShowReply); };
    secondChecks.resolve();
    return true;
  } });
  rig.setChat((_req, res) => {
    sendMarker = () => { res.writeHead(200, { "content-type": "application/x-ndjson" }).end(line({ ...DONE, remote_host: "" })); };
    firstChat.resolve();
  });
  const first = rig.send();
  await waitFor(firstChat.promise);
  rig.setChat(ndjson(DONE));
  const second = rig.send();
  await waitFor(secondChecks.promise);
  assert.equal(evidence(rig)?.locality, "local");
  sendMarker();
  await expectError(await first, "cloud_refused");
  assert.equal(evidence(rig)?.hasUnverifiedKeys, true);
  finishChecks();
  await expectError(await second, "model_unverified");
  assert.deepEqual(rig.paths(), [...PROOF, SHOW, CHAT, ...PROOF]);
});

async function startWithFallbacks(t: TestContext, options: Pick<RigOptions, "proveOwner"> = {}) {
  const codex = await startFakeUpstream((_req, res) => res.writeHead(500).end());
  t.after(codex.close);
  const authDir = await mkdtemp(join(tmpdir(), "subswitch-ollama-fallback-"));
  t.after(() => rm(authDir, { recursive: true, force: true }));
  const authFile = join(authDir, "auth.json");
  await writeFile(authFile, makeAuthFileContent(makeAccessToken(Date.now() + 3_600_000)), { mode: 0o600 });
  const rig = await start(t, {
    ...options,
    origin: (_req, res) => res.writeHead(429, {
      "content-type": "application/json", "anthropic-ratelimit-unified-status": "rejected",
    }).end('{"type":"error","error":{"type":"rate_limit_error","message":"origin limit"}}'),
    config: { modelRedirects: { [SOURCE]: { primary: "anthropic", fallbacks: [{ target: MODEL }, { target: "codex:gpt-6.2-sol" }] } } },
    providers: { codex: { baseUrl: codex.url, oauthTokenUrl: `${codex.url}/token`, authFile } },
  });
  return { ...rig, codex };
}

test("TP-49 serves a user Ollama fallback after one Anthropic limit and sends to no later provider", async t => {
  const rig = await startWithFallbacks(t);
  const response = await rig.send(requestBody({ model: SOURCE }));
  const text = await response.text();
  assert.equal(response.status, 200, text);
  assert.match(text, /local answer/);
  assert.equal(rig.anthropic.requests.length, 1);
  assert.equal(rig.chats().length, 1);
  assert.deepEqual(rig.codex.requests, []);
});

for (const [label, code, proveOwner] of [
  ["owner check", "owner_unverified", async () => err("owner_unverified" as const)],
  ["chat", "unreachable", undefined],
] as const) {
  test(`TP-49 keeps the prompt local when the ${label} of an Ollama fallback fails`, async t => {
    const rig = await startWithFallbacks(t, proveOwner === undefined ? {} : { proveOwner });
    rig.setChat(req => req.socket.resetAndDestroy());
    const body = requestBody({ model: SOURCE });
    await expectError(await rig.send(body), code);
    assert.equal(rig.chats().length, proveOwner === undefined ? 1 : 0);
    const { bytesReceived } = rig.anthropic;
    assert.ok(bytesReceived > 0);
    const second = await rig.send(body);
    assert.equal(rig.codex.requests.length, 0);
    assert.equal(rig.codex.bytesReceived, 0);
    await expectError(second, code);
    assert.equal(rig.anthropic.requests.length, 1);
    assert.equal(rig.anthropic.bytesReceived, bytesReceived);
    assert.equal(rig.chats().length, proveOwner === undefined ? 2 : 0);
  });
}

test("rejects broken NDJSON without a terminal event", async t => {
  const rig = await start(t);
  for (const chunks of [["{"], ["x".repeat(4 * 1024 * 1024 + 1)]] as const) {
    rig.setChat((_req, res) => res.writeHead(200).end(chunks[0] + "\n"));
    await expectError(await rig.send(requestBody({ stream: true })), "bad_reply");
  }
  for (const chunks of [[START], [DONE, START]] as const) {
    rig.setChat(ndjson(...chunks));
    const reply = await rig.send(requestBody({ stream: true }));
    assert.equal(reply.status, 200);
    const wire = await reply.text();
    assert.equal(wire.match(/^event: error$/gm)?.length, 1);
    assert.doesNotMatch(wire, /message_stop/);
  }
});

for (const stream of [true, false]) {
  test(`replays verified tool history only for its model and conversation (stream ${stream})`, async t => {
    const rig = await start(t);
    rig.setShow({ ...ollamaShowReply, capabilities: ["tools", "thinking"] });
    const toolReply = { ...DONE, message: { role: "assistant", content: "", thinking: "relay fixture thought",
      tool_calls: [{ id: "call_sample", function: { name: "weather", index: 0, arguments: { City: "Paris" } } }] } };
    rig.setChat(ndjson(toolReply));
    const thinking = { type: "enabled" };
    const reply = await rig.send(requestBody({ stream, thinking }));
    assert.equal(reply.status, 200);
    const wire = await reply.text();
    assert.doesNotMatch(wire, /relay fixture thought/);
    const id = /"id":"(call_replay_[\w-]+)"/.exec(wire)?.[1];
    assert.ok(id);
    rig.setChat(ndjson(DONE));
    const continuation = (prompt: string, model = `ollama:${CANONICAL}`) => requestBody({ model, stream, thinking, messages: [
      { role: "user", content: prompt }, { role: "assistant", content: [{ ...call, id }, { type: "thinking", thinking: "client thought" }] },
      { role: "user", content: [{ ...resultBlock("clear"), tool_use_id: id }] },
    ] });
    const asSent = async (request: unknown) => {
      const response = await rig.send(request);
      assert.equal(response.status, 200, await response.text());
      const messages = bodyOf(rig.chats().at(-1))["messages"];
      assert.ok(Array.isArray(messages));
      const assistant = object(messages[1]);
      assert.ok(assistant);
      return assistant;
    };
    const same = await asSent(continuation(MESSAGES[0]?.content ?? ""));
    assert.equal(same["thinking"], "relay fixture thought");
    assert.deepEqual(same["tool_calls"], [{ id, function: { name: call.name, arguments: call.input } }]);
    assert.equal((await asSent(continuation("different prompt")))["thinking"], undefined);
    rig.setTags([ROW, { ...ROW, model: "other:latest", name: "other:latest" }]);
    assert.equal((await asSent(continuation(MESSAGES[0]?.content ?? "", "ollama:other")))["thinking"], undefined);
    rig.setTags([{ ...ROW, digest: "d".repeat(64) }]);
    await expectError(await rig.send(continuation(MESSAGES[0]?.content ?? "")), "model_changed");
    assert.equal((await asSent(continuation(MESSAGES[0]?.content ?? "")))["thinking"], undefined);
  });
}

function manualClock() {
  let time = Date.now();
  const timers = new Map<() => void, number>();
  return {
    now: () => time,
    after(ms: number, run: () => void) {
      const timer = () => run();
      timers.set(timer, time + ms);
      return () => { timers.delete(timer); };
    },
    advance(ms: number) {
      time += ms;
      for (const [run, at] of [...timers]) if (at <= time) { timers.delete(run); run(); }
    },
    pending: () => [...timers.values()].map(at => at - time).sort((a, b) => a - b),
  };
}

for (const phase of ["owner proof", VERSION, TAGS, SHOW, "first line", "idle", "absolute"] as const) {
  test(`uses the applicable deadline and closes the socket at ${phase}`, async t => {
    const total = 60_000;
    const idle = 10_000;
    const check = phase === "owner proof" || phase === VERSION || phase === TAGS || phase === SHOW;
    const failure = check ? "unreachable" : "timeout";
    const clock = manualClock();
    const seen = event();
    const closed = event();
    const stalled = (_req: Parameters<UpstreamHandler>[0], res: Parameters<UpstreamHandler>[1]) => {
      res.once("close", closed.resolve);
      if (phase === "absolute") clock.advance(total - 100);
      if (phase === "first line" || phase === "idle" || phase === "absolute") {
        res.writeHead(200).write(phase === "first line" ? '{"model":' : line(START));
      }
      seen.resolve();
      return true;
    };
    const proofPeer = event();
    const rig = await start(t, {
      clock, limits: { requestTimeoutMs: total, streamIdleTimeoutMs: idle },
      withConnection: (address, budget, use, deps) => withOllamaConnection(address, budget, use, {
        ...deps, connect(port, host) {
          const socket = createConnection(port, host);
          if (phase === "owner proof") socket.once("close", closed.resolve);
          return socket;
        },
      }),
      proveOwner: async (_peer, { signal }) => {
        if (phase !== "owner proof") return ok({ pid: 123 });
        if (signal.aborted) proofPeer.resolve();
        else signal.addEventListener("abort", proofPeer.resolve, { once: true });
        seen.resolve();
        return new Promise(() => {});
      },
      handle: (req, res) => req.url === phase && stalled(req, res),
    });
    if (phase === "first line" || phase === "idle" || phase === "absolute") rig.setChat(stalled);
    const response = rig.send(requestBody({ stream: true }));
    await waitFor(seen.promise);
    if (phase === "idle" || phase === "absolute") {
      const reply = await response;
      assert.equal(reply.status, 200);
      const reader = reply.clone().body?.getReader();
      assert.ok(reader);
      const first = await reader.read();
      assert.match(Buffer.from(first.value ?? []).toString(), /event: message_start/);
      assert.deepEqual(clock.pending(), phase === "idle" ? [idle, total] : [100, 100]);
      clock.advance(phase === "idle" ? idle : 100);
      const text = await reply.text();
      await reader.cancel();
      assert.ok(text.includes(renderOllamaError("timeout", "after_headers").message));
      assert.doesNotMatch(text, /event: message_stop/);
      await waitFor(closed.promise);
      assert.equal(rig.chats().length, 1);
    } else {
      assert.deepEqual(clock.pending(), check ? [10_000, total] : [total]);
      clock.advance(check ? 10_000 : total);
      await expectError(await response, failure);
      await waitFor(closed.promise);
      if (phase === "owner proof") await waitFor(proofPeer.promise);
      assert.equal(rig.chats().length, phase === "first line" ? 1 : 0);
      assert.equal(rig.fake.connectionCount, 1);
      assert.deepEqual(rig.startCalls, []);
    }
    assert.deepEqual(rig.logs.filter(log => log.event !== "request_complete").map(log => log.fields), [{ errorCode: failure }]);
  });
}

test("closes the proven socket with no chat if the client disconnects during show", async t => {
  const seen = event();
  const closed = event();
  const rig = await start(t, { handle: (req, res) => {
    if (req.url !== SHOW) return false;
    res.once("close", closed.resolve);
    seen.resolve();
    return true;
  } });
  const client = new AbortController();
  const response = assert.rejects(rig.send(requestBody(), "/v1/messages", {}, client.signal), { name: "AbortError" });
  await waitFor(seen.promise);
  client.abort();
  await response;
  await waitFor(closed.promise);
  assert.deepEqual(rig.paths(), PROOF);
});

test("does not dial a replacement socket when the proven connection ends after show", async t => {
  let shows = 0;
  const rig = await start(t, { handle: (req, res) => {
    if (req.url !== SHOW || ++shows !== 2) return false;
    res.writeHead(200, { connection: "close" }).end(JSON.stringify(ollamaShowReply));
    return true;
  } });
  await expectError(await rig.send(), "unreachable");
  assert.deepEqual(rig.paths(), [...PROOF, SHOW]);
  assert.equal(rig.fake.connectionCount, 1);
});

test("waits for one start after a refused connect and sends only once", async t => {
  let attempts = 0;
  let starts = 0;
  const clock = manualClock();
  const rig = await start(t, {
    clock, limits: { requestTimeoutMs: 60_000, streamIdleTimeoutMs: 12_000 },
    withConnection: (address, budget, use, deps) => ++attempts === 1
      ? Promise.resolve(err({ code: "unreachable", connectCause: "refused" }))
      : withOllamaConnection(address, budget, use, deps),
    generation: owner => ({ ...owner, request: { ...owner.request, start: async ({ signal, deadline }) => {
      assert.equal(signal?.aborted, false);
      assert.equal(deadline - clock.now(), 60_000);
      clock.advance(15_000);
      starts++;
      return ok(undefined);
    } } }),
    proveOwner: async () => {
      assert.deepEqual(clock.pending(), [10_000, 45_000]);
      return ok({ pid: 123 });
    },
  });
  const response = await rig.send();
  assert.equal(response.status, 200, await response.text());
  assert.equal(starts, 1);
  assert.equal(attempts, 2);
  assert.equal(rig.chats().length, 1);
});

test("starts a stopped Homebrew Ollama and serves the chat", async t => {
  const plans: unknown[] = [];
  const rig = await start(t, { binaryFs: homebrewOllama(),
    after: (ms, run) => { const timer = setTimeout(run, ms).unref(); return () => clearTimeout(timer); },
    spawn: async plan => { plans.push(plan); return ok({ exited: () => false }); },
    withConnection: (address, budget, use, deps) => plans.length === 0
      ? Promise.resolve(err({ code: "unreachable", connectCause: "refused" }))
      : withOllamaConnection(address, budget, use, deps) });
  const reply = await rig.send();
  assert.equal(reply.status, 200, await reply.text());
  assert.deepEqual(plans, [{ kind: "homebrew", launcher: "server", command: homebrewPaths().program, args: ["serve"] }]);
  assert.equal(rig.chats().length, 1);
});

test("does not start a stopped Homebrew Ollama when all users can write to its folder", async t => {
  const lookups: string[] = [];
  const { bin, link } = homebrewPaths();
  const rig = await start(t, { binaryFs: homebrewOllama(lookups, { [bin]: { ...homebrewEntries.folder, mode: 0o40777 } }),
    withConnection: async () => err({ code: "unreachable", connectCause: "refused" }) });
  const reply = await rig.send();
  assert.equal(reply.status, 400);
  const body = object(await reply.json());
  assert.match(String(object(body?.["error"])?.["message"]), /Subswitch found no Ollama that it can start\./);
  assert.ok(lookups.includes(link));
  assert.deepEqual(rig.startCalls, []);
});

test("serves chat without an install check when a Homebrew Ollama already runs", async t => {
  const lookups: string[] = [];
  const rig = await start(t, { binaryFs: homebrewOllama(lookups) });
  const reply = await rig.send();
  const body = await reply.text();
  assert.equal(reply.status, 200, body);
  assert.match(body, /local answer/);
  assert.equal(rig.chats().length, 1);
  assert.deepEqual(lookups, []);
  assert.deepEqual(rig.startCalls, []);
});

for (const code of ["not_installed", "start_failed", "start_timeout"] as const) {
  test(`keeps the ${code} reply local when the start wait fails`, async t => {
    let attempts = 0;
    let starts = 0;
    const rig = await start(t, {
      withConnection: async () => { attempts++; return err({ code: "unreachable", connectCause: "refused" }); },
      generation: owner => ({ ...owner, request: { ...owner.request, start: async () => { starts++; return err(code); } } }),
    });
    await expectError(await rig.send(), code);
    assert.deepEqual([attempts, starts, rig.fake.connectionCount], [1, 1, 0]);
  });
}

test("does not reuse evidence from another name or server version", async t => {
  let version = OLLAMA_DISCOVERY_VERSION;
  let waitForDiscovery = false;
  const rig = await start(t, {
    handle(req, res) {
      if (req.url !== VERSION) return false;
      json(res, { version });
      return true;
    },
    generation: owner => ({ ...owner, finishDiscovery: (...args) => waitForDiscovery
      ? Promise.resolve(err("model_pending")) : owner.finishDiscovery(...args) }),
  });
  const first = await rig.send();
  assert.equal(first.status, 200, await first.text());
  rig.setTags([ROW, { ...ROW, name: "alias:latest", model: "alias:latest" }]);
  waitForDiscovery = true;
  await expectError(await rig.send(requestBody({ model: "ollama:alias" })), "model_pending");
  version = "0.40.24";
  await expectError(await rig.send(), "model_pending");
  assert.equal(rig.chats().length, 1);
});

test("refuses a remote alias even if it has the same digest as a local model", async t => {
  const rig = await start(t);
  const first = await rig.send();
  assert.equal(first.status, 200, await first.text());
  rig.setTags([ROW, { ...ROW, name: "alias:latest", model: "alias:latest", remote_host: "" }]);
  await expectError(await rig.send(requestBody({ model: "ollama:alias" })), "cloud_refused");
  assert.deepEqual(rig.paths().slice(-2), [VERSION, TAGS]);
  assert.equal(rig.chats().length, 1);
});

test("uses the configured address instead of OLLAMA_HOST for chat, discovery and doctor", async t => {
  const different = await startFakeUpstream((_req, res) => res.writeHead(500).end());
  t.after(() => different.close());
  const previous = process.env["OLLAMA_HOST"];
  process.env["OLLAMA_HOST"] = different.url;
  t.after(() => {
    if (previous === undefined) delete process.env["OLLAMA_HOST"];
    else process.env["OLLAMA_HOST"] = previous;
  });
  const rig = await start(t);
  const reply = await rig.send();
  assert.equal(reply.status, 200, await reply.text());
  assert.deepEqual(rig.paths(), [...PROOF, SHOW, CHAT]);

  const discovery = rig.runtime.apply(true);
  assert.ok(discovery.ok);
  await discovery.value.refresh();
  assert.deepEqual(rig.paths().slice(5), [VERSION, TAGS]);

  const address = new URL(rig.fake.url).host;
  const loaded = loadConfig({ configPath: "fixture", globalConfigPath: false,
    readFile: () => JSON.stringify({ providers: { ollama: { address } } }) });
  assert.ok(loaded.ok);
  const report = await inspectOllama(loaded.value.config.providers.ollama,
    { ...noOllama, connect: createConnection, proveOwner: doctorOwner }, true);
  assert.equal(report.kind, "live");
  assert.deepEqual(rig.paths().slice(7), [VERSION, TAGS]);
  assert.equal(different.connectionCount, 0);
});

test("does not store thinking from an incomplete tool turn", async t => {
  const rig = await start(t);
  const thinking = { type: "enabled" };
  rig.setShow({ ...ollamaShowReply, capabilities: ["tools", "thinking"] });
  rig.setChat(ndjson({ ...START, message: { role: "assistant", content: "", thinking: "incomplete fixture thought",
    tool_calls: [{ id: "call_sample", function: { name: "weather", index: 0, arguments: call.input } }] } }));
  const initial = await rig.send(requestBody({ stream: true, thinking }));
  const wire = await initial.text();
  assert.match(wire, /event: error/);
  assert.doesNotMatch(wire, /message_stop/);
  const id = /"id":"(call_replay_[\w-]+)"/.exec(wire)?.[1];
  assert.ok(id);
  rig.setChat(ndjson(DONE));
  const next = await rig.send(requestBody({ thinking, messages: [...MESSAGES,
    { role: "assistant", content: [{ ...call, id }] }, ...userBlocks({ ...resultBlock("clear"), tool_use_id: id })] }));
  assert.equal(next.status, 200, await next.text());
  assert.doesNotMatch(rig.chats().at(-1)?.body.toString() ?? "", /incomplete fixture thought/);
});

test("closes the Ollama socket when the client disconnects after an SSE frame", async t => {
  const rig = await start(t);
  const client = new AbortController();
  const closed = event();
  rig.setChat((req, res) => {
    req.socket.once("close", closed.resolve);
    res.writeHead(200).write(line(START));
  });
  const reply = await rig.send(requestBody({ stream: true }), "/v1/messages", {}, client.signal);
  const reader = reply.body?.getReader();
  assert.ok(reader);
  assert.match(Buffer.from((await reader.read()).value ?? []).toString(), /event: message_start/);
  client.abort();
  await waitFor(closed.promise, 1_000);
  assert.equal(rig.chats().length, 1);
});

test("logs no provider fault if a client disconnects from an aggregate reply", async t => {
  const rig = await start(t);
  const client = new AbortController();
  const seen = event();
  const closed = event();
  rig.setChat((req, res) => {
    req.socket.once("close", closed.resolve);
    res.writeHead(200, { "content-type": "application/x-ndjson" }).write(line(START), () => { setImmediate(seen.resolve); });
  });
  const response = assert.rejects(rig.send(requestBody({ stream: false }), "/v1/messages", {}, client.signal), { name: "AbortError" });
  await waitFor(seen.promise);
  await delay(100);
  client.abort();
  await response;
  await waitFor(closed.promise);
  await delay(50);
  assert.equal(rig.chats().length, 1);
  assert.deepEqual(rig.logs.filter(log => log.fields?.errorCode !== undefined), []);
});

for (const failure of ["ETIMEDOUT", "ENOENT", "nonzero exit", "unsupported platform"] as const) {
  test(`does not send a request when the owner helper reports ${failure}`, async t => {
    let calls = 0;
    const runLsof = createLsofRunner((file, _args, options, done) => {
      calls++;
      assert.equal(file, "/usr/sbin/lsof");
      assert.equal(options.killSignal, "SIGKILL");
      assert.ok(options.timeout > 0 && options.timeout <= 2_000);
      done(new Error(failure), "", "");
    });
    const rig = await start(t, { proveOwner: createOllamaOwnerProver({
      platform: failure === "unsupported platform" ? "unsupported" : "darwin", uid: 501, runLsof,
    }) });
    await expectError(await rig.send(), "owner_unverified");
    assert.equal(calls, failure === "unsupported platform" ? 0 : 1);
    assert.deepEqual(rig.paths(), []);
  });
}

test("cancels a waiting client without sending or rejoining the start", async t => {
  let attempts = 0;
  let joins = 0;
  const waiting = event();
  const detached = event();
  const rig = await start(t, {
    withConnection: async () => { attempts++; return err({ code: "unreachable", connectCause: "refused" }); },
    generation: owner => ({ ...owner, request: { ...owner.request, start: async ({ signal }) => {
      joins++;
      assert.ok(signal && !signal.aborted);
      const result = new Promise<ReturnType<typeof err<"aborted">>>(resolve => {
        signal.addEventListener("abort", () => { resolve(err("aborted")); detached.resolve(); }, { once: true });
      });
      waiting.resolve();
      return result;
    } } }),
  });
  const client = new AbortController();
  const response = assert.rejects(rig.send(requestBody(), "/v1/messages", {}, client.signal), { name: "AbortError" });
  await waitFor(waiting.promise);
  client.abort();
  await response;
  await waitFor(detached.promise);
  assert.deepEqual([attempts, joins, rig.fake.connectionCount], [1, 1, 0]);
});

test("does not use a routable snapshot row as permission when fresh show fails", async t => {
  const rig = await start(t, {
    readSnapshot: (_directory, address) => ok({ endpointId: "fixture", serverVersion: OLLAMA_DISCOVERY_VERSION,
      revision: 1, rows: [{ verdict: { routable: true, numCtx: 39_936 }, evidence: {
        key: { address, serverVersion: OLLAMA_DISCOVERY_VERSION, canonicalName: CANONICAL, digest: ROW.digest },
        locality: "local", hasTools: true, runner: "llamacpp", runnerKind: "llama-shift", hasUnverifiedKeys: false,
        trainedContext: 40_001,
      } }] }),
    handle: (req, res) => {
      if (req.url !== SHOW) return false;
      res.writeHead(403).end();
      return true;
    },
  });
  await expectError(await rig.send(), "model_unverified");
  assert.deepEqual(rig.paths(), PROOF);
});

test("does not accept cold discovery evidence with a different manifest digest", async t => {
  let shows = 0;
  const rig = await start(t, { handle: (req, res) => {
    if (req.url !== SHOW || ++shows !== 1) return false;
    json(res, { ...ollamaShowReply, manifests: [{ digest: `sha256:${"e".repeat(64)}`, selected: true }] });
    return true;
  } });
  await expectError(await rig.send(), "model_changed");
  assert.equal(evidence(rig), undefined);
  assert.deepEqual(rig.paths(), PROOF);
});
