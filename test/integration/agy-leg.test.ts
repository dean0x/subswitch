import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { Socket, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { createAgyAcp } from "../../src/agy-acp.js";
import { AGY_CONTROL_MATRIX } from "../../src/agy-controls.js";
import { createAgyLeg } from "../../src/agy-leg.js";
import { createAgyMcp, type AgyMcpTurn } from "../../src/agy-mcp.js";
import { prepareAgyWorkspaces } from "../../src/agy-workspace.js";
import { loadConfig } from "../../src/config.js";
import type { ProviderHandler } from "../../src/provider-handler.js";
import { err, ok } from "../../src/result.js";
import { createProxyServer, listenServer } from "../../src/server.js";
import { fakeAgy } from "../helpers/agy-fake-acp.js";
import { agyRelayFixture, agyRequest } from "../helpers/agy-relay-fixture.js";
import { buildTestDeps } from "../helpers/server-deps.js";
import { rawHttpRequest, startFakeUpstream, startSubswitch } from "./fake-upstreams.js";

it("PROVIDER-ISOLATION: the agy handler refuses a turn without provider activity", async (t) => {
  const loaded = loadConfig({ configPath: "/fixture/config.json", env: {},
    readFile: () => JSON.stringify({ providers: { agy: {} } }) });
  assert.ok(loaded.ok);
  const refused: string[] = [];
  const deps = buildTestDeps(loaded.value.config, { log: () => {} }, { refusedStoreCalls: refused });
  assert.ok(deps.ok);
  t.after(deps.value.shutdownProviders);
  const req = new IncomingMessage(new Socket());
  t.after(() => req.socket.destroy());
  const res = new ServerResponse(req);

  await deps.value.providers.agy.handleMessages(req, res, Buffer.alloc(0), { model: "agy:fixture", messages: [] }, "fixture");

  assert.equal(res.statusCode, 400);
  assert.deepEqual(refused, []);
});

it("reserves the MCP route behind the host gate and logs only its fixed path", async (t) => {
  const upstream = await startFakeUpstream((_req, res) => res.writeHead(200).end("fixture"));
  t.after(upstream.close);
  const paths: string[] = [];
  const proxy = await startSubswitch({ anthropic: { baseUrl: upstream.url } }, {
    logger: { log: (_level, event, fields) => { if (event === "request_complete" && fields?.path) paths.push(fields.path); } },
  });
  t.after(proxy.close);
  const path = "/__subswitch/agy/mcp";
  assert.equal((await rawHttpRequest(`${proxy.url}${path}`, {
    method: "POST", rawHeaders: ["Host", "fixture.test"],
  })).status, 403);
  const res = await fetch(`${proxy.url}${path}?ignored=fixture`, { method: "POST", body: "{}" });
  assert.equal(res.status, 404);
  const body: unknown = await res.json();
  assert.ok(body && typeof body === "object" && "jsonrpc" in body && body.jsonrpc === "2.0");
  assert.deepEqual(paths, [path, path]);
  assert.deepEqual(upstream.requests, []);
  assert.deepEqual(proxy.refusedStoreCalls, []);
});

it("does not forward the MCP capability header to Anthropic", async (t) => {
  const upstream = await startFakeUpstream((_req, res) => res.writeHead(200).end("fixture"));
  t.after(upstream.close);
  const proxy = await startSubswitch({ anthropic: { baseUrl: upstream.url } });
  t.after(proxy.close);
  const res = await fetch(`${proxy.url}/fixture`, { headers: { "x-subswitch-capability": "fixture" } });
  assert.equal(await res.text(), "fixture");
  assert.equal(upstream.requests.length, 1);
  assert.equal(upstream.requests[0]?.headers["x-subswitch-capability"], undefined);
});

it("exchanges a tool result over the relay bridge with the fake ACP peer", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "subswitch-agy-protocol-"));
  const fake = fakeAgy(dir, { prompts: [[{ kind: "mcp", tools: ["Read"], duplicate: "parallel" }]] });
  const loaded = loadConfig({ configPath: "/fixture/config.json", env: {}, readFile: () => "{}" });
  assert.ok(loaded.ok);
  const built = buildTestDeps(loaded.value.config, { log: () => {} });
  assert.ok(built.ok);
  const relay = createProxyServer(built.value);
  t.after(async () => {
    fake.stop();
    await built.value.shutdownProviders();
    relay.closeAllConnections();
    await new Promise<void>((resolve) => relay.close(() => resolve()));
    await rm(dir, { recursive: true });
  });
  assert.ok((await listenServer(relay, 0, "127.0.0.1")).ok);
  const { port } = relay.address() as AddressInfo;
  const child = await fake.runner.start(dir);
  assert.ok(child.ok);
  const bridgeName = "ssabcdefghijklmnop";
  const calls: string[] = [];
  const turn: AgyMcpTurn = {
    tools: [{ name: "Read", inputSchema: { type: "object" } }], callWindow: () => "open",
    hold: (call) => {
      calls.push(call.name);
      call.answer({ content: [] });
      return ok(undefined);
    },
    lost: () => assert.fail("The tool call must receive its result"),
    fail: () => assert.fail("The fake prompt must succeed"),
  };
  const binding = built.value.agyMcp?.bind({ port, bridgeName, process: child.value, conversationId: "fixture",
    maxHeldCalls: 2, holdTimeoutMs: 1_000, currentTurn: () => turn });
  assert.ok(binding?.ok);
  const acp = createAgyAcp(child.value, { bridgeName, tools: () => new Set(["Read"]),
    onUpdate: () => {}, onFailure: () => binding.value.revoke(), onPermissionRejected: () => {} });

  assert.deepEqual(await acp.open({ cwd: dir, model: "neon", server: binding.value.server, timeoutMs: 2_000 }), ok(undefined));
  assert.deepEqual(await acp.prompt([{ type: "text", text: "fixture" }], 3_000), ok({ stopReason: "end_turn" }));
  assert.deepEqual(calls, ["Read"]);
  const trace = await readFile(join(dir, "trace.jsonl"), "utf8");
  assert.ok(trace.includes('"value":"REDACTED"'));
  assert.ok(binding.value.server.headers.every(({ value }) => !trace.includes(value)));
});

it("selects the wire effort before ACP start and reuses only an equivalent model", async (t) => {
  const relay = await agyRelayFixture(t, { prompts: [[{ kind: "text", deltas: ["hello"] }], [{ kind: "text", deltas: ["again"] }]] });
  const first = agyRequest("initial question", false);
  const reply = await relay.post(first);
  assert.equal(reply.status, 200);
  const messages = [...first.messages, await reply.json(), { role: "user", content: "follow-up" }];
  const pinned = await relay.post({ ...first, messages, model: "agy:gemini-4-neon-high", output_config: { effort: "xhigh" } });
  assert.equal(pinned.status, 200);
  assert.match(await pinned.text(), /"text":"again"/);
  const switched = await relay.post({ ...first, messages, model: "agy:gemini-4-neon", output_config: { effort: "xhigh" } });
  assert.equal(switched.status, 200);
  assert.match(await switched.text(), /"text":"hello"/);
  assert.deepEqual((await relay.trace()).split("\n").filter(line => line.includes("session/set_model")), [
    '{"kind":"session/set_model","modelId":"gemini-4-neon-high"}',
    '{"kind":"session/set_model","modelId":"gemini-4-neon-xhigh"}',
  ]);
});

it("refuses long agy names locally for buffered and over-window requests", async (t) => {
  const upstream = await startFakeUpstream((_req, res) => res.writeHead(200).end());
  t.after(upstream.close);
  const relay = await startSubswitch({ anthropic: { baseUrl: upstream.url }, providers: { agy: {} }, limits: { maxBufferedBodyBytes: 512 } });
  t.after(relay.close);
  for (const text of ["hello", "x".repeat(600)]) {
    for (const endpoint of ["/v1/messages", "/v1/messages/count_tokens"]) {
      const response = await fetch(`${relay.url}${endpoint}`, { method: "POST", signal: AbortSignal.timeout(3000),
        body: JSON.stringify({ ...agyRequest(text), model: `agy:${"x".repeat(201)}` }) });
      assert.equal(response.status, 400);
      assert.equal(response.headers.get("x-should-retry"), "false");
      assert.match(await response.text(), /must name a listed agy model ID/);
    }
  }
  assert.deepEqual(upstream.requests, []);
  assert.deepEqual(relay.refusedStoreCalls, []);
});

it("keeps a failed agy start local and permits a new start after the retry deadline", async (t) => {
  const relay = await agyRelayFixture(t, { prompts: [[{ kind: "text", deltas: ["answer"] }]] }, { failFirstStart: true });
  for (const elapsed of [0, 29_999]) {
    relay.advance(elapsed);
    const refusal = await relay.post(agyRequest());
    assert.equal(refusal.status, 503, `Elapsed time: ${elapsed} ms`);
    assert.equal(refusal.headers.get("x-should-retry"), "false");
    assert.match(await refusal.text(), /Subswitch could not start agy/);
    assert.equal(relay.starts, 1);
  }
  relay.advance(1);
  const success = await relay.post(agyRequest());
  assert.equal(success.status, 200);
  assert.match(await success.text(), /"text":"answer"/);
  assert.equal(relay.starts, 2);
  assert.deepEqual(relay.prepares, ["default"]);
});

it("reloads agy opt-in without preparation and retains the started settings", async (t) => {
  const relay = await agyRelayFixture(t, { prompts: [[{ kind: "text", deltas: ["before reload"] }],
    [{ kind: "text", deltas: ["after reload"] }]] }, { initial: false });
  const opening = agyRequest("original prompt", false);
  assert.match(await (await relay.post(opening)).text(), /Run `subswitch login agy`/);
  relay.reload({ binaryPath: "/fixture/before" });
  assert.match(await (await relay.post({ ...opening, messages: [] })).text(), /invalid format for agy/);
  assert.deepEqual(relay.prepares, []);
  relay.reload({ binaryPath: "/fixture/active" });
  const reply = await relay.post(opening);
  assert.equal(reply.status, 200);
  const assistant: unknown = await reply.json();
  assert.deepEqual(relay.prepares, ["/fixture/active"]);
  relay.reload({ enabled: false });
  assert.match(await (await relay.post(opening)).text(), /Run `subswitch login agy`/);
  relay.reload({ binaryPath: "/fixture/after" });
  assert.ok(relay.events.includes("config_restart_required"));
  const continuation = await relay.post({ ...opening, messages: [...opening.messages, assistant, { role: "user", content: "next" }] });
  assert.equal(continuation.status, 200);
  assert.match(await continuation.text(), /after reload/);
  assert.equal(relay.starts, 1);
  assert.deepEqual(relay.prepares, ["/fixture/active"]);
});

for (const agy of [undefined, { enabled: false }, {}]) {
  it(`refuses an over-window agy request locally with config ${JSON.stringify(agy)}`, async (t) => {
    const relay = await startSubswitch({ limits: { maxBufferedBodyBytes: 64 }, providers: { agy } });
    t.after(relay.close);
    const response = await fetch(`${relay.url}/v1/messages`, { method: "POST", body: JSON.stringify(agyRequest("x".repeat(200))),
      signal: AbortSignal.timeout(3000) });
    assert.equal(response.status, agy?.enabled === undefined && agy !== undefined ? 413 : 400);
    if (agy === undefined || agy.enabled === false) {
      assert.match(await response.text(), /agy is not turned on\. Run `subswitch login agy`\./);
    } else {
      assert.equal(response.headers.get("x-should-retry"), "false");
      assert.match(await response.text(), /request_too_large/);
    }
    assert.deepEqual(relay.refusedStoreCalls, []);
  });
}

it("does not prepare agy on bind, health, a token count, a bad ID or an invalid turn", async (t) => {
  const relay = await startSubswitch({ providers: { agy: {} } });
  t.after(relay.close);
  const post = (path: string, body: object) => fetch(`${relay.url}${path}`, { method: "POST", body: JSON.stringify(body),
    signal: AbortSignal.timeout(3000) });
  const health = await fetch(`${relay.url}/__subswitch/health`, { signal: AbortSignal.timeout(3000) });
  assert.equal(health.status, 200);
  await health.text();
  const count = await post("/v1/messages/count_tokens", agyRequest());
  assert.equal(count.status, 200);
  assert.match(await count.text(), /input_tokens/);
  const badId = await post("/v1/messages", { ...agyRequest(), model: "agy:helium" });
  assert.match(await badId.text(), /must name a listed agy model ID/);
  const invalid = await post("/v1/messages", { ...agyRequest(), messages: [] });
  assert.match(await invalid.text(), /invalid format for agy/);
  assert.deepEqual(relay.refusedStoreCalls, []);
});

const legFixture = async (t: TestContext, scenario: Parameters<typeof fakeAgy>[1],
  options: { breakWorkspace?: boolean; breakBridge?: boolean; idleMs?: number } = {}) => {
  const dir = await mkdtemp(join(tmpdir(), "subswitch-agy-wire-"));
  const fake = fakeAgy(dir, scenario);
  const loaded = loadConfig({ configPath: "/fixture/config.json", env: {}, readFile: () => "{}" });
  assert.ok(loaded.ok);
  const logs: string[] = [];
  const logger = { log: (_level: string, event: string) => { logs.push(event); } };
  const mcp = createAgyMcp();
  let handler: ProviderHandler | undefined;
  const relay = createServer(async (req, res) => {
    if (req.url === "/__subswitch/agy/mcp") { await mcp.handle(req, res); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) if (Buffer.isBuffer(chunk)) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    if (handler === undefined) { res.writeHead(501).end(); return; }
    if (req.url === "/v1/messages/count_tokens") handler.handleCountTokens(req, res, bytes);
    else await handler.handleMessages(req, res, bytes, JSON.parse(bytes.toString("utf8")), "neon");
  });
  t.after(async () => {
    await handler?.close?.();
    mcp.close();
    fake.stop();
    relay.closeAllConnections();
    await new Promise<void>((resolve) => relay.close(() => resolve()));
    await rm(dir, { recursive: true });
  });
  assert.ok((await listenServer(relay, 0, "127.0.0.1")).ok);
  const { port } = relay.address() as AddressInfo;
  const prepared = await prepareAgyWorkspaces(dir, port, { entryPath: "/mock/hook.js", nodePath: "/mock/node",
    fileFs: { uid: 100, realpath: (path) => path, checkExecutable: () => {},
      lstat: (path) => ({ uid: 100, mode: 0o755, isFile: () => path === "/mock/hook.js" || path === "/mock/node",
        isDirectory: () => path === "/" || path === "/mock" }) } });
  assert.ok(prepared.ok);
  const workspaces = prepared.value;
  const broken = { ...workspaces, create: async () => { const item = await workspaces.create();
    if (item.ok) await chmod(item.value.cwd, 0o700);
    return item;
  } };
  handler = createAgyLeg({ prepare: async () => ok({ runner: fake.runner, workspaces: options.breakWorkspace ? broken : workspaces,
    port, stateDir: dir }), mcp: options.breakBridge ? { bind: () => err("controls_unavailable") } : mcp,
    provider: { ...loaded.value.config.providers.agy, streamIdleTimeoutMs: options.idleMs ?? 300_000 },
    pingIntervalMs: 15, logger });
  const post = (body: object, suffix = "") => fetch(`http://127.0.0.1:${port}/v1/messages${suffix}`,
    { method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(3000) });
  return { post, logs, close: () => handler?.close?.(), usagePath: join(dir, "agy-usage", String(port)), dir };
};

it("streams only text and pings, sends per-turn usage, and records one line per prompt", async (t) => {
  const fixture = await legFixture(t, { prompts: [[{ kind: "update", update: { sessionUpdate: "usage_update", inputTokens: 12, outputTokens: 0 } },
    { kind: "text", deltas: ["answer"], intervalMs: 80 }]], usage: { inputTokens: 12, outputTokens: 3, opaque: "FAKE-AGY" } });
  const reply = await fixture.post(agyRequest());
  assert.equal(reply.status, 200);
  const wire = await reply.text();
  assert.match(wire, /event: ping/);
  assert.match(wire, /"id":"msg_agy_[a-f0-9-]+"/);
  assert.match(wire, /"usage":\{"input_tokens":12,"output_tokens":0\}/);
  assert.match(wire, /"text":"answer"/);
  assert.match(wire, /"usage":\{"input_tokens":12,"output_tokens":3\}/);
  assert.doesNotMatch(wire, /FAKE-AGY/);
  await fixture.close();
  const files = await readdir(fixture.usagePath);
  assert.equal(files.length, 1);
  const data = (await readFile(join(fixture.usagePath, files[0] ?? ""), "utf8")).trim();
  assert.partialDeepStrictEqual(JSON.parse(data), { inputTokens: 12, outputTokens: 3, source: "acp", outcome: "end_turn" });
  assert.doesNotMatch(data, /FAKE-AGY/);
});

it("returns a normal non-stream message with the estimated counts and a local token count", async (t) => {
  const fixture = await legFixture(t, { prompts: [[{ kind: "text", deltas: ["12345678"] }]] });
  const count = await fixture.post(agyRequest(), "/count_tokens");
  assert.deepEqual(await count.json(), { input_tokens: Math.ceil(Buffer.byteLength(JSON.stringify(agyRequest())) / 4) });
  assert.deepEqual(await readdir(fixture.dir), ["agy"]);
  const reply = await fixture.post(agyRequest("hello", false));
  assert.equal(reply.status, 200);
  assert.partialDeepStrictEqual(await reply.json(), { content: [{ type: "text", text: "12345678" }], stop_reason: "end_turn",
    usage: { output_tokens: 2 } });
  await fixture.close();
  const files = await readdir(fixture.usagePath);
  assert.equal(files.length, 1);
  assert.partialDeepStrictEqual(JSON.parse(await readFile(join(fixture.usagePath, files[0] ?? ""), "utf8")), { source: "estimate" });
});

it("refuses an unsafe workspace before any version or ACP start", async (t) => {
  const fixture = await legFixture(t, {}, { breakWorkspace: true });
  const reply = await fixture.post(agyRequest());
  assert.equal(reply.status, 503);
  assert.equal(reply.headers.get("x-should-retry"), "false");
  assert.deepEqual(await readdir(fixture.dir), ["agy"]);
});

it("renders a fixed error once after pings without exposing tool metadata", async (t) => {
  const fixture = await legFixture(t, { prompts: [[{ kind: "wait", ms: 80 }, { kind: "update", update: {
    sessionUpdate: "tool_call", title: "FAKE-AGY", rawInput: { toolName: "search_web", marker: "FAKE-AGY" }, toolCallId: "FAKE-AGY",
  } }]] });
  const reply = await fixture.post(agyRequest());
  const wire = await reply.text();
  assert.equal(reply.status, 200);
  assert.match(wire, /event: ping/);
  assert.equal(wire.match(/event: error/g)?.length, 1);
  assert.match(wire, /Subswitch stopped the turn because agy reported a tool call outside the allowed set/);
  assert.doesNotMatch(wire, /FAKE-AGY|message_stop/);
  await fixture.close();
  assert.ok(fixture.logs.includes("agy_prevention_unknown"));
});

it("refuses an unbound bridge before any version or ACP start", async (t) => {
  const fixture = await legFixture(t, {}, { breakBridge: true });
  const reply = await fixture.post(agyRequest());
  assert.equal(reply.status, 503);
  assert.deepEqual(await readdir(fixture.dir), ["agy"]);
});

it("keeps all matrix status values unknown", () => {
  assert.deepEqual(AGY_CONTROL_MATRIX.map(({ id, status }) => `${id}:${status}`),
    ["A:unknown", "B:unknown", "C:unknown", "D:unknown", "E:unknown", "F:unknown", "G:unknown"]);
});

it("uses the fixed agy error before headers and never copies the untrusted error", async (t) => {
  const fixture = await legFixture(t, { prompts: [[{ kind: "error" }]] });
  const reply = await fixture.post(agyRequest("hello", false));
  assert.equal(reply.status, 502);
  assert.equal(reply.headers.get("x-should-retry"), "false");
  assert.deepEqual(await reply.json(), { type: "error", error: { type: "api_error", message: "agy ended the turn with an error." } });
});

for (const signInErrorAt of ["initialize", "session/new", "session/prompt"] as const) {
  it(`gives the fixed sign-in reply for the ACP auth-required code at ${signInErrorAt}`, async (t) => {
    const fixture = await legFixture(t, { signInErrorAt });
    const reply = await fixture.post(agyRequest("hello", false));
    assert.equal(reply.status, 401);
    assert.equal(reply.headers.get("x-should-retry"), "false");
    assert.deepEqual(await reply.json(), { type: "error", error: {
      type: "authentication_error", message: "agy is not signed in. Sign in to agy, then try again.",
    } });
  });
}

it("does not forward thought or plan content and ends an idle stream with one error", async (t) => {
  const fixture = await legFixture(t, { prompts: [[{ kind: "update", update: { sessionUpdate: "agent_thought_chunk",
    content: { type: "text", text: "FAKE-AGY" } } }, { kind: "update", update: { sessionUpdate: "plan", entries: ["FAKE-AGY"] } },
  { kind: "wait", ms: 120 }]] }, { idleMs: 65 });
  const reply = await fixture.post(agyRequest());
  assert.equal(reply.status, 200);
  const wire = await reply.text();
  assert.match(wire, /event: ping/);
  assert.equal(wire.match(/event: error/g)?.length, 1);
  assert.match(wire, /agy did not send an update before the stream idle limit/);
  assert.doesNotMatch(wire, /FAKE-AGY|message_stop/);
});
