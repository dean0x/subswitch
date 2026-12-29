import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { Socket, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createAgyAcp } from "../../src/agy-acp.js";
import { AGY_CONTROL_MATRIX } from "../../src/agy-controls.js";
import { AGY_ERRORS, type AgyErrorCode } from "../../src/agy-errors.js";
import { createAgyLeg } from "../../src/agy-leg.js";
import { createAgyMcp, type AgyMcpTurn } from "../../src/agy-mcp.js";
import { prepareAgyWorkspaces } from "../../src/agy-workspace.js";
import { loadConfig } from "../../src/config.js";
import { object } from "../../src/plain-object.js";
import type { ProviderHandler } from "../../src/provider-handler.js";
import { err, ok } from "../../src/result.js";
import { createProxyServer, listenServer } from "../../src/server.js";
import { fakeAgy } from "../helpers/agy-fake-acp.js";
import { agyRelayFixture, agyRequest } from "../helpers/agy-relay-fixture.js";
import { deferred } from "../helpers/relay-handover-process.js";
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

  assert.deepEqual(await acp.open({ cwd: dir, model: "gemini-4-neon-high", server: binding.value.server, timeoutMs: 2_000 }), ok(undefined));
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

it("returns 200 for two parallel first agy requests", async (t) => {
  const prompts = t.mock.fn();
  const relay = await agyRelayFixture(t, { observePrompt: prompts,
    prompts: [[{ kind: "wait", ms: 250 }, { kind: "text", deltas: ["answer"] }]] });
  const replies = await Promise.all([relay.post(agyRequest("first", false)), relay.post(agyRequest("second", false))]);
  assert.deepEqual(replies.map(({ status }) => status), [200, 200]);
  for (const reply of replies) assert.match(await reply.text(), /"text":"answer"/);
  assert.equal(prompts.mock.callCount(), 2);
  assert.equal(relay.starts, 2);
});

it("turns agy off and on by a reload without preparation and retains the started settings", async (t) => {
  const relay = await agyRelayFixture(t, { prompts: [[{ kind: "text", deltas: ["before reload"] }],
    [{ kind: "text", deltas: ["after reload"] }]] }, { initial: { enabled: false } });
  const opening = agyRequest("original prompt", false);
  assert.match(await (await relay.post(opening)).text(), /Set `providers\.agy\.enabled` to `true`\./);
  relay.reload({ binaryPath: "/fixture/before" });
  assert.match(await (await relay.post({ ...opening, messages: [] })).text(), /invalid format for agy/);
  assert.deepEqual(relay.prepares, []);
  relay.reload({ binaryPath: "/fixture/active" });
  const reply = await relay.post(opening);
  assert.equal(reply.status, 200);
  const assistant: unknown = await reply.json();
  const workspaces = join(relay.dir, "agy", String(relay.port));
  const initial = await readdir(workspaces);
  assert.equal(initial.length, 1);
  assert.deepEqual(relay.prepares, ["/fixture/active"]);
  relay.reload({ enabled: false });
  assert.match(await (await relay.post(opening)).text(), /Set `providers\.agy\.enabled` to `true`\./);
  relay.reload({ binaryPath: "/fixture/after" });
  assert.ok(relay.events.includes("config_restart_required"));
  const continuation = await relay.post({ ...opening, messages: [...opening.messages, assistant, { role: "user", content: "next" }] });
  assert.equal(continuation.status, 200);
  assert.match(await continuation.text(), /after reload/);
  assert.equal(relay.starts, 1);
  assert.deepEqual(await readdir(workspaces), initial);
  const fresh = await relay.post(agyRequest("a new conversation", false));
  assert.equal(fresh.status, 200);
  await fresh.text();
  assert.equal(relay.starts, 2);
  const live = await readdir(workspaces);
  assert.equal(live.length, 2);
  assert.ok(live.includes(initial[0] ?? ""));
  assert.deepEqual(relay.prepares, ["/fixture/active"]);
});

for (const agy of [undefined, { enabled: false }, {}]) {
  it(`refuses an over-window agy request locally with config ${JSON.stringify(agy)}`, async (t) => {
    const relay = await startSubswitch({ limits: { maxBufferedBodyBytes: 64 }, providers: { agy } });
    t.after(relay.close);
    const response = await fetch(`${relay.url}/v1/messages`, { method: "POST", body: JSON.stringify(agyRequest("x".repeat(200))),
      signal: AbortSignal.timeout(3000) });
    assert.equal(response.status, agy?.enabled === false ? 400 : 413);
    if (agy?.enabled === false) {
      assert.match(await response.text(), /agy is not turned on\. Set `providers\.agy\.enabled` to `true`\./);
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
  options: { breakWorkspace?: boolean; breakBridge?: boolean; missingHook?: boolean; idleMs?: number;
    limits?: Partial<import("../../src/config.js").Config["providers"]["agy"]>; failStart?: boolean;
    beforePrepare?: (attempt: number) => Promise<boolean>; blockOwnerRecord?: "pending" | "started";
    firstStartReadError?: "timeout" | "process_missing" | "query_failed"; onHeldCall?: () => void;
    firstGroupGone?: () => boolean; scheduleGroupCheck?: (ms: number, check: () => void) => () => void } = {}) => {
  const dir = await mkdtemp(join(tmpdir(), "subswitch-agy-wire-"));
  const signals: NodeJS.Signals[] = [];
  const cleanups: (() => Promise<unknown>)[] = [];
  const spawns = t.mock.fn(scenario?.observeSpawn);
  const fake = fakeAgy(dir, { ...scenario, observeSpawn: spawns, observeStop: (signal) => signals.push(signal) });
  const loaded = loadConfig({ configPath: "/fixture/config.json", env: {}, readFile: () => "{}" });
  assert.ok(loaded.ok);
  const logs: string[] = [];
  const logger = { log: (_level: string, event: string) => { logs.push(event); } };
  const mcp = createAgyMcp();
  let handler: ProviderHandler | undefined;
  const bridgePosts = new Set<ServerResponse>();
  const secondRequest = deferred<void>();
  let requests = 0;
  let now = 0;
  const relay = createServer(async (req, res) => {
    if (req.url === "/__subswitch/agy/mcp") {
      if (req.method === "POST") bridgePosts.add(res);
      try { await mcp.handle(req, res); }
      finally { bridgePosts.delete(res); }
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) if (Buffer.isBuffer(chunk)) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    if (handler === undefined) { res.writeHead(501).end(); return; }
    if (req.url === "/v1/messages/count_tokens") handler.handleCountTokens(req, res, bytes);
    else {
      if (++requests === 2) secondRequest.resolve();
      await handler.handleMessages(req, res, bytes, JSON.parse(bytes.toString("utf8")), "gemini-4-neon");
    }
  });
  t.after(async () => {
    const closed = handler?.close?.();
    mcp.close();
    fake.stop();
    relay.closeAllConnections();
    await new Promise<void>((resolve) => relay.close(() => resolve()));
    await closed;
    for (const cleanup of cleanups) await cleanup();
    await rm(dir, { recursive: true });
  });
  assert.ok((await listenServer(relay, 0, "127.0.0.1")).ok);
  const { port } = relay.address() as AddressInfo;
  const entryPath = scenario?.hookEntry ?? "/mock/hook.js";
  const nodePath = scenario?.hookEntry === undefined ? "/mock/node" : realpathSync(process.execPath);
  let missingHook = options.missingHook;
  const prepared = await prepareAgyWorkspaces(dir, port, { entryPath, nodePath,
    fileFs: { uid: 100, realpath: (path) => path, checkExecutable: () => {},
      lstat: (path) => ({ uid: 100, mode: 0o755, isFile: () => (path === entryPath && !missingHook) || path === nodePath,
        isDirectory: () => path !== entryPath && path !== nodePath }) } });
  let prepares = 0;
  let starts = 0;
  let exits = 0;
  const prepare = async () => {
    if (await options.beforePrepare?.(++prepares) === false) return err("controls_unavailable" as const);
    if (!prepared.ok) return err(prepared.error.code);
    const workspaces = prepared.value;
    const create = async () => {
      const item = await workspaces.create();
      if (item.ok) {
        cleanups.push(() => workspaces.remove(item.value));
        if (options.breakWorkspace) await chmod(item.value.cwd, 0o700);
      }
      return item;
    };
    const runner = { start: async (...args: Parameters<typeof fake.runner.start>) => {
      if (options.failStart) return err("start_failed" as const);
      const result = await fake.runner.start(...args);
      if (!result.ok) return result;
      const first = ++starts === 1;
      const fault = first ? options.firstStartReadError : undefined;
      let gone = false;
      void result.value.exited.then(() => { gone = true; exits++; });
      if (options.blockOwnerRecord !== "started" && options.firstStartReadError === undefined) return result;
      const time = "Thu Jan  1 00:00:00 2026";
      const startTime = fault === undefined ? ok(time) : err(fault);
      const groupGone = first ? options.firstGroupGone : undefined;
      return ok({ ...result.value, identity: { pid: 50000 + starts, startTime: Promise.resolve(startTime), gone: groupGone ?? (() => gone) } });
    } };
    const block = async () => err({ code: "controls_unavailable", cause: "workspace_unsafe" } as const);
    return ok({ runner, workspaces: { ...workspaces, create,
      ...(options.blockOwnerRecord === "pending" ? { markPending: block } : {}),
      ...(options.blockOwnerRecord === "started" ? { markStarted: block } : {}) }, port, stateDir: dir });
  };
  const bind: typeof mcp.bind = (args) => {
    if (options.breakBridge) return err("controls_unavailable");
    const onHeldCall = options.onHeldCall;
    if (onHeldCall === undefined) return mcp.bind(args);
    let observed: AgyMcpTurn | undefined;
    let wrapped: AgyMcpTurn | undefined;
    return mcp.bind({ ...args, currentTurn: () => {
      const turn = args.currentTurn();
      if (turn === undefined) return undefined;
      if (turn === observed) return wrapped;
      observed = turn;
      wrapped = { ...turn, hold: (call) => {
        const result = turn.hold(call);
        if (result.ok) onHeldCall();
        return result;
      } };
      return wrapped;
    } });
  };
  handler = createAgyLeg({ prepare, mcp: { bind },
    provider: { ...loaded.value.config.providers.agy, ...options.limits, ...(options.idleMs === undefined ? {} : { streamIdleTimeoutMs: options.idleMs }) },
    pingIntervalMs: 15, logger, now: () => now,
    ...(options.scheduleGroupCheck === undefined ? {} : { scheduleGroupCheck: options.scheduleGroupCheck }) });
  const post = (body: object, { suffix = "", signal }: { suffix?: string; signal?: AbortSignal } = {}) => {
    const timeout = AbortSignal.timeout(3000);
    return fetch(`http://127.0.0.1:${port}/v1/messages${suffix}`, { method: "POST", body: JSON.stringify(body),
      signal: signal === undefined ? timeout : AbortSignal.any([timeout, signal]) });
  };
  const usagePath = join(dir, "agy-usage", String(port));
  const readUsageFile = async () => {
    const files = await readdir(usagePath);
    assert.equal(files.length, 1);
    const [file] = files;
    assert.ok(file);
    return readFile(join(usagePath, file), "utf8");
  };
  return { post, logs, signals, spawns, bridgePosts, get exits() { return exits; },
    secondRequest: secondRequest.promise, advance: () => { now += 31_000; },
    loseHook: () => { missingHook = true; }, close: () => handler?.close?.(), readUsageFile, dir, port,
    trace: () => readFile(join(dir, "trace.jsonl"), "utf8"), files: () => readdir(dir) };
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
  const data = (await fixture.readUsageFile()).trim();
  assert.partialDeepStrictEqual(JSON.parse(data), { inputTokens: 12, outputTokens: 3, source: "acp", outcome: "end_turn" });
  assert.doesNotMatch(data, /FAKE-AGY/);
});

it("permits a retry after a start-time read times out and cleans up before it refuses", async (t) => {
  const fixture = await legFixture(t, {}, { firstStartReadError: "timeout", limits: { maxLiveProcesses: 1 } });
  const request = agyRequest("fixture", false);
  const refusal = await fixture.post(request);
  assert.equal(refusal.status, 503);
  assert.equal(refusal.headers.get("retry-after"), "30");
  assert.equal(refusal.headers.get("x-should-retry"), null);
  assert.deepEqual(await refusal.json(), { type: "error", error: { type: "api_error",
    message: "The check of the new agy process did not finish in time." } });
  assert.deepEqual(fixture.logs, ["agy_process_check_timeout"]);
  assert.deepEqual(fixture.signals, ["SIGTERM"]);
  assert.equal(fixture.exits, 1);
  assert.deepEqual(await readdir(join(fixture.dir, "agy", String(fixture.port))), []);

  const beforeDeadline = await fixture.post(request);
  assert.equal(beforeDeadline.status, 503);
  assert.equal(beforeDeadline.headers.get("retry-after"), "30");
  await beforeDeadline.text();
  assert.equal(fixture.spawns.mock.callCount(), 2);
  fixture.advance();
  const retry = await fixture.post(request);
  assert.equal(retry.status, 200);
  await retry.text();
  assert.equal(fixture.spawns.mock.callCount(), 4);
});

for (const closing of [false, true]) it(`retains the workspace after a start check timeout until ${closing ? "leg close" : "the group leaves"}`, async (t) => {
  let gone = false;
  const checks = new Set<() => void>(), intervals: number[] = [];
  const fixture = await legFixture(t, {}, {
    firstStartReadError: "timeout", firstGroupGone: () => gone, limits: { maxLiveProcesses: 1 },
    scheduleGroupCheck: (ms, check) => { intervals.push(ms); checks.add(check); return () => { checks.delete(check); }; },
  });
  const workspaces = join(fixture.dir, "agy", String(fixture.port));
  const request = agyRequest("start", false);
  const refusal = await fixture.post(request);
  assert.equal(refusal.status, 503);
  assert.equal(refusal.headers.get("retry-after"), "30");
  assert.match(await refusal.text(), /The check of the new agy process did not finish in time/);
  assert.equal(fixture.exits, 1);
  assert.equal((await readdir(workspaces)).length, 1);

  assert.deepEqual(intervals, [1_000]);

  if (closing) {
    assert.equal(checks.size, 1);
    const closed = fixture.close();
    assert.deepEqual(intervals, [1_000, 20]);
    for (let i = 0; i < 20; i++) for (const check of [...checks]) check();
    await closed;
    assert.equal(checks.size, 0);
    assert.equal((await readdir(workspaces)).length, 1);
    return;
  }
  fixture.advance();
  const capped = await fixture.post(request);
  assert.equal(capped.status, 429);
  assert.match(await capped.text(), /limit for live agy processes/);
  const [check] = checks;
  assert.ok(check);
  check();
  assert.equal(checks.size, 1);
  gone = true;
  check();
  await until(async () => (await readdir(workspaces)).length === 0);
  assert.equal(checks.size, 0);
  const retry = await fixture.post(request);
  assert.equal(retry.status, 200);
  await retry.text();
});

for (const [fault, status, code] of [
  ["process_missing", 502, "process_exited"],
  ["query_failed", 503, "controls_unavailable"],
] as const) it(`reports ${code} when the start-time reader returns ${fault}`, async (t) => {
  const fixture = await legFixture(t, {}, { firstStartReadError: fault });
  const refusal = await fixture.post(agyRequest("fixture", false));
  assert.equal(refusal.status, status);
  assert.equal(refusal.headers.get("x-should-retry"), "false");
  assert.deepEqual(await refusal.json(), { type: "error", error: { type: "api_error", message: AGY_ERRORS[code].text } });
  assert.deepEqual(fixture.logs, [AGY_ERRORS[code].event]);
});

for (const phase of ["pending", "started"] as const) it(`fails closed if it cannot write the ${phase} process record`, async (t) => {
  const fixture = await legFixture(t, {}, { blockOwnerRecord: phase });
  const response = await fixture.post(agyRequest("fixture", false));
  assert.equal(response.status, 503);
  assert.match(await response.text(), /could not set up the required agy tool controls/);
  assert.equal(fixture.spawns.mock.callCount(), phase === "pending" ? 0 : 2);
  assert.deepEqual(fixture.signals, phase === "pending" ? [] : ["SIGTERM"]);
});

it("shares a deferred first prepare between two starts and records both turns", async (t) => {
  const entered = deferred<void>();
  const resume = deferred<boolean>();
  const beforePrepare = t.mock.fn(() => { entered.resolve(); return resume.promise; });
  const fixture = await legFixture(t, { prompts: [[{ kind: "text", deltas: ["answer"] }]] }, { beforePrepare });
  const first = fixture.post(agyRequest("one", false));
  void first.catch(() => undefined);
  await Promise.race([entered.promise, first]);
  const second = fixture.post(agyRequest("two", false));
  void second.catch(() => undefined);
  // Wait until the second request enters the leg, not just the local TCP queue.
  await Promise.race([fixture.secondRequest, second]);
  resume.resolve(true);
  for (const result of await Promise.all([first, second])) assert.equal(result.status, 200);
  assert.equal(beforePrepare.mock.callCount(), 1);
  await fixture.close();
  assert.equal((await fixture.readUsageFile()).trim().split("\n").length, 2);
});

it("retries preparation after a failed first attempt", async (t) => {
  const beforePrepare = t.mock.fn(async (attempt: number) => attempt > 1);
  const fixture = await legFixture(t, { prompts: [[{ kind: "text", deltas: ["answer"] }]] }, { beforePrepare });
  assert.equal((await fixture.post(agyRequest("one", false))).status, 503);
  fixture.advance();
  assert.equal((await fixture.post(agyRequest("two", false))).status, 200);
  assert.equal(beforePrepare.mock.callCount(), 2);
});

it("returns a normal non-stream message with the estimated counts and a local token count", async (t) => {
  const fixture = await legFixture(t, { prompts: [[{ kind: "text", deltas: ["12345678"] }]] });
  const count = await fixture.post(agyRequest(), { suffix: "/count_tokens" });
  assert.deepEqual(await count.json(), { input_tokens: Math.ceil(Buffer.byteLength(JSON.stringify(agyRequest())) / 4) });
  assert.deepEqual(await readdir(fixture.dir), ["agy"]);
  const reply = await fixture.post(agyRequest("hello", false));
  assert.equal(reply.status, 200);
  assert.partialDeepStrictEqual(await reply.json(), { content: [{ type: "text", text: "12345678" }], stop_reason: "end_turn",
    usage: { output_tokens: 2 } });
  await fixture.close();
  assert.partialDeepStrictEqual(JSON.parse(await fixture.readUsageFile()), { source: "estimate" });
});

it("refuses a writable workspace before any version or ACP start", async (t) => {
  const fixture = await legFixture(t, {}, { breakWorkspace: true });
  const reply = await fixture.post(agyRequest());
  assert.equal(reply.status, 503);
  assert.equal(reply.headers.get("x-should-retry"), "false");
  assert.match(await reply.text(), /could not set up the required agy tool controls/);
  assert.equal(fixture.spawns.mock.callCount(), 0);
  assert.deepEqual(await readdir(fixture.dir), ["agy"]);
});

it("renders a fixed error once after pings without exposing tool metadata", async (t) => {
  const fixture = await legFixture(t, { prompts: [[{ kind: "wait", ms: 80 }, { kind: "update", update: {
    sessionUpdate: "tool_call", title: "FAKE-AGY", name: "search_web", rawInput: { marker: "FAKE-AGY" }, toolCallId: "FAKE-AGY",
  } }]] });
  const reply = await fixture.post(agyRequest());
  const wire = await reply.text();
  assert.equal(reply.status, 200);
  assert.match(wire, /event: ping/);
  assert.equal(wire.match(/event: error/g)?.length, 1);
  assert.match(wire, /agy tried to use a tool of its own, outside the allowed set/);
  assert.doesNotMatch(wire, /FAKE-AGY|message_stop/);
  // Claude Code 2.1.356 sends the request again without a stream after an error in an open stream.
  const spawns = fixture.spawns.mock.callCount();
  const repeat = await fixture.post(agyRequest("hello", false));
  assert.equal(repeat.status, 409);
  assert.equal(repeat.headers.get("x-should-retry"), "false");
  assert.match(await repeat.text(), /agy tried to use a tool of its own/);
  assert.equal(fixture.spawns.mock.callCount(), spawns);
  await fixture.close();
  assert.ok(fixture.logs.includes("agy_prevention_unknown"));
});

it("refuses an unbound bridge before any version or ACP start", async (t) => {
  const fixture = await legFixture(t, {}, { breakBridge: true });
  const reply = await fixture.post(agyRequest());
  assert.equal(reply.status, 503);
  assert.equal(reply.headers.get("x-should-retry"), "false");
  assert.match(await reply.text(), /could not set up the required agy tool controls/);
  assert.equal(fixture.spawns.mock.callCount(), 0);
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
  assert.deepEqual(await reply.json(), { type: "error", error: { type: "api_error", message: "agy ended the turn with an error. If you are not signed in, sign in to agy, then try again." } });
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

const readTools = [{ name: "Read", input_schema: { type: "object" } }];
const toolOpening = (text = "read") => ({ ...agyRequest(text, false), tools: readTools });
const held = async (reply: Response) => {
  assert.equal(reply.status, 200);
  const assistant = await reply.json() as { content: { type: string; id: string }[]; stop_reason: string };
  assert.equal(assistant.stop_reason, "tool_use");
  assert.deepEqual(assistant.content.map(({ type }) => type), ["tool_use"]);
  const id = assistant.content[0]?.id;
  assert.ok(id?.startsWith("toolu_agy_"));
  return { assistant, id };
};
const resultRequest = (opening: ReturnType<typeof toolOpening>, call: Awaited<ReturnType<typeof held>>, content = "result") => ({
  ...opening, messages: [...opening.messages, call.assistant, { role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content }] }],
});
const traceRows = (trace: string): { kind: string; argv?: string[]; cwd?: string; params?: { mcpServers: { url: string }[] } }[] =>
  trace.trim().split("\n").map(line => JSON.parse(line));
const assertControlsUnavailable = async (response: Response) => {
  const body = await response.text();
  assert.equal(response.status, 503, body);
  assert.match(body, /could not set up the required agy tool controls/);
  assert.doesNotMatch(body, /tool_use/);
};

for (const [label, tools, hookRuns] of [
  ["has no hook run", ["Read"], [0]],
  ["has only one record for two calls of the same tool", ["Read", "Read"], [1, 0]],
] as const) it(`does not expose a bridge batch that ${label}`, async (t) => {
  const fixture = await legFixture(t, { prompts: [[{ kind: "mcp", tools, hookRuns }]] });
  await assertControlsUnavailable(await fixture.post(toolOpening()));
});

it("does not use a surplus record to prove a later call", async (t) => {
  const fixture = await legFixture(t, { prompts: [[{ kind: "mcp", tools: ["Read"], hookRuns: [2],
    lateTools: ["Read"], lateHookRuns: [0] }]] });
  const opening = toolOpening();
  const first = await held(await fixture.post(opening));
  await assertControlsUnavailable(await fixture.post(resultRequest(opening, first)));
});

it("does not send a follow-up prompt after the hook entry disappears", async (t) => {
  const prompts: unknown[] = [];
  const fixture = await legFixture(t, { observePrompt: (prompt) => prompts.push(prompt),
    prompts: [[{ kind: "text", deltas: ["first reply"] }]] });
  const opening = toolOpening();
  const first = await fixture.post(opening);
  assert.equal(first.status, 200);
  const assistant = await first.json();
  fixture.loseHook();
  await assertControlsUnavailable(await fixture.post({ ...opening,
    messages: [...opening.messages, assistant, { role: "user", content: "second prompt" }] }));
  assert.equal(prompts.length, 1);
});

it("does not answer a held call after the hook entry disappears", async (t) => {
  const results: unknown[] = [];
  const fixture = await legFixture(t, { observeToolResult: (_pid, result) => results.push(result),
    prompts: [[{ kind: "mcp", tools: ["Read"], keepSession: true }]] });
  const opening = toolOpening();
  const first = await held(await fixture.post(opening));
  fixture.loseHook();
  await assertControlsUnavailable(await fixture.post(resultRequest(opening, first)));
  assert.ok(results.every(result => (result as { isError?: boolean } | undefined)?.isError === true));
});

for (const fault of ["unsafe", "oversized", "malformed"] as const) it(`stops at prompt end with ${fault} evidence`, async (t) => {
  const fixture = await legFixture(t, { prompts: [[{ kind: "evidence-fault", fault }]] });
  await assertControlsUnavailable(await fixture.post(toolOpening()));
});

it("keeps the allow file within its limit across more than 1200 calls", async (t) => {
  const calls = 32;
  const rounds = 38;
  const batch = { kind: "mcp", tools: Array<string>(calls).fill("Read"), keepSession: true } as const;
  const fixture = await legFixture(t, { prompts: Array.from({ length: rounds }, () => [batch, { kind: "text", deltas: ["done"] }] as const) },
    { limits: { maxHeldCalls: calls, toolCallWindowMs: 60 } });
  const opening = toolOpening();
  const messages: unknown[] = [...opening.messages];
  let reply = await fixture.post(opening);
  for (let i = 0; i < rounds; i++) {
    assert.equal(reply.status, 200, `batch ${i + 1}`);
    const assistant = await reply.json() as { stop_reason: string; content: { id: string }[] };
    assert.equal(assistant.stop_reason, "tool_use");
    assert.equal(assistant.content.length, calls);
    messages.push(assistant, { role: "user", content: assistant.content.map(({ id }) =>
      ({ type: "tool_result", tool_use_id: id, content: "ok" })) });
    reply = await fixture.post({ ...opening, messages });
    assert.equal(reply.status, 200, reply.ok ? `results ${i + 1}` : await reply.text());
    const done = await reply.json() as { stop_reason: string };
    assert.equal(done.stop_reason, "end_turn");
    messages.push(done, { role: "user", content: "keep going" });
    if (i < rounds - 1) reply = await fixture.post({ ...opening, messages });
  }
});

const assertWorkspacePath = (relay: { dir: string; port: number }, cwd: string) => {
  const root = `${realpathSync(relay.dir)}/agy/${relay.port}/`;
  assert.ok(cwd.startsWith(root));
  assert.match(cwd.slice(root.length), /^[a-f0-9-]{36}\/cwd$/);
};

it("keeps the ACP argv, env and workspace private and leaves HOME unchanged", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "subswitch-agy-home-"));
  t.after(() => rm(home, { recursive: true }));
  await mkdir(join(home, "fixture"));
  await writeFile(join(home, "fixture", "existing"), "fixture");
  const before = (await readdir(home, { recursive: true })).sort();
  const homes: boolean[] = [];
  const relay = await agyRelayFixture(t, { observeSpawn: (_argv, env) => homes.push(env["HOME"] === home) },
    { env: { HOME: home, USER: "fixture", LANG: "C", LC_ALL: "C", PRIVATE_FIXTURE: "fixture" } });
  assert.equal((await relay.post(agyRequest("test", false))).status, 200);
  await relay.shutdown();
  const spawns = traceRows(await relay.trace()).filter(({ kind }) => kind === "spawn");
  assert.deepEqual(spawns.map(({ argv }) => argv), [["--version"], ["acp"]]);
  const [version, acp] = spawns;
  assert.ok(acp?.cwd);
  assertWorkspacePath(relay, acp.cwd);
  assert.deepEqual(homes, [true, true]);
  for (const row of [version, acp]) assert.deepEqual(row, {
    kind: "spawn", argv: row?.argv, cwd: acp.cwd, envNames: ["HOME", "LANG", "LC_ALL", "PATH", "USER"],
  });
  assert.deepEqual((await readdir(home, { recursive: true })).sort(), before);
});

it("with no agy block, a turn starts agy with the same arguments, environment and controls as a configured turn", async (t) => {
  const observed = async (initial: object | false) => {
    const relay = await agyRelayFixture(t, { prompts: [[{ kind: "text", deltas: ["auto answer"] }]] }, { initial });
    const rows = object(await (await relay.health()).json())?.providers;
    assert.ok(Array.isArray(rows));
    assert.deepEqual(rows.find((value: unknown) => object(value)?.id === "agy"),
      { id: "agy", configured: initial !== false, state: "on", modelCount: 12 });
    const reply = await relay.post(agyRequest("test", false));
    assert.equal(reply.status, 200);
    assert.match(await reply.text(), /auto answer/);
    const root = join(relay.dir, "agy", String(relay.port));
    const [workspace] = await readdir(root);
    assert.ok(workspace);
    const names = (await readdir(join(root, workspace), { recursive: true })).sort();
    const files = await Promise.all(names.map(async name => [name, (await stat(join(root, workspace, name))).mode]));
    const stable = (text: string) => text.replaceAll(relay.dir, "<dir>").replaceAll(String(relay.port), "<port>")
      .replaceAll(workspace, "<workspace>").replace(/"ss[a-z0-9]{16}"/g, '"<bridge>"');
    return { trace: stable(await relay.trace()), files: stable(JSON.stringify(files)) };
  };
  const auto = await observed(false);
  assert.match(auto.trace, /"argv":\["acp"\]/);
  assert.match(auto.trace, /"kind":"session\/new"/);
  assert.deepEqual(auto, await observed({}));
});

it("with no agy block, an unverified install starts no program and gives the fixed error", async (t) => {
  const relay = await agyRelayFixture(t, { layout: "sh" }, { initial: false });
  const reply = await relay.post(agyRequest("test", false));
  assert.equal(reply.status, 503);
  assert.equal(reply.headers.get("x-should-retry"), "false");
  assert.equal(object(object(await reply.json())?.error)?.message, AGY_ERRORS.launcher_unverified.text);
  await assert.rejects(relay.trace(), { code: "ENOENT" });
});

it("stops agy after its reported write to the read-only cwd fails with EACCES", async (t) => {
  if (process.getuid?.() === 0) { t.skip("Root can write to a read-only directory"); return; }
  const fixture = await legFixture(t, { prompts: [[{ kind: "cwd-write" }, { kind: "update", update: {
    sessionUpdate: "tool_call_update", toolCallId: "write-attempt", name: "write_file", status: "failed",
  } }]] });
  const reply = await fixture.post(agyRequest("write", false));
  assert.equal(reply.status, 409);
  assert.match(await reply.text(), /outside the allowed set/);
  assert.match(await fixture.trace(), /"kind":"cwd-write","result":"EACCES"/);
  assert.deepEqual(fixture.signals, ["SIGTERM"]);
});

it("keeps injected agy stderr out of the reply and relay logs", async (t) => {
  const marker = "FAKE-AGY-STDERR";
  const relay = await agyRelayFixture(t, { stderr: `${marker}\n`, prompts: [[{ kind: "error" }]] });
  const reply = await relay.post(agyRequest("bad turn", false));
  assert.equal(reply.status, 502);
  const body = await reply.text();
  assert.match(body, /agy ended the turn with an error/);
  assert.ok(relay.logs.some(line => line.includes("agy_upstream_error")));
  assert.ok(!`${body}\n${relay.logs.join("\n")}`.includes(marker));
});

it("keeps two held conversations open and answers each call with its own result", async (t) => {
  const received = new Map<number, unknown>();
  const relay = await agyRelayFixture(t, { observeToolResult: (pid, result) => received.set(pid, result), prompts: [[
    { kind: "mcp", tools: ["Read"], keepSession: true }, { kind: "text", deltas: ["done"] },
  ]] }, { initial: { toolCallWindowMs: 15 } });
  const first = toolOpening("first");
  const second = toolOpening("second");
  const a = await held(await relay.post(first));
  const b = await held(await relay.post(second));
  assert.notEqual(a.id, b.id);
  assert.equal(received.size, 0);
  for (const [opening, call, text] of [[second, b, "result B"], [first, a, "result A"]] as const) {
    const reply = await relay.post(resultRequest(opening, call, text));
    const body = await reply.text();
    assert.equal(reply.status, 200, relay.events.join(", "));
    assert.match(body, /"text":"done"/);
    assert.equal(received.size, text === "result B" ? 1 : 2);
  }
  const [resultB, resultA] = [...received.entries()];
  assert.ok(resultA && resultB && resultA[0] < resultB[0]);
  for (const [entry, text] of [[resultA, "result A"], [resultB, "result B"]] as const) {
    assert.partialDeepStrictEqual(entry[1], { content: [{ type: "text", text }] });
  }
  assert.equal(relay.starts, 2);
});

const secretSinks = async (relay: Awaited<ReturnType<typeof agyRelayFixture>>, replies: readonly string[]) => {
  const health = await relay.health();
  assert.equal(health.status, 200);
  const body = await health.text();
  return { reply: replies.join("\n"), log: relay.logs.join("\n"), health: body };
};
const assertAbsent = (markers: Readonly<Record<string, string>>, sinks: Readonly<Record<string, string>>) => {
  for (const [source, marker] of Object.entries(markers)) {
    assert.ok(marker.length > 0, `Missing ${source} probe`);
    for (const [sink, text] of Object.entries(sinks)) assert.ok(!text.includes(marker), `${source} reached ${sink}`);
  }
};
const readTree = async (dir: string): Promise<string> => {
  const children = await readdir(dir, { recursive: true, withFileTypes: true });
  const files = children.filter(it => it.isFile());
  assert.ok(files.length > 0);
  return (await Promise.all(files.map(it => readFile(join(it.parentPath, it.name), "utf8")))).join("\n");
};

it("keeps the MCP capability and session ID out of every forbidden sink", async (t) => {
  let secrets = { capability: "", sessionId: "" };
  const invocation: { argv: readonly string[]; env: NodeJS.ProcessEnv }[] = [];
  const relay = await agyRelayFixture(t, {
    observeSpawn: (argv, env) => invocation.push({ argv, env }),
    observeMcpSession: (headers) => { secrets = { capability: headers.get("x-subswitch-capability") ?? "", sessionId: headers.get("mcp-session-id") ?? "" }; },
    prompts: [[{ kind: "evidence", decision: "allow", tool: "fixture" }, { kind: "mcp", tools: ["Read"], keepSession: true }]],
  }, { initial: { toolCallWindowMs: 15 } });
  const opening = toolOpening();
  const call = await held(await relay.post(opening));
  const trace = await relay.trace();
  const rows = traceRows(trace);
  const cwd = rows.find(({ argv }) => argv?.[0] === "acp")?.cwd;
  const url = rows.find(({ kind }) => kind === "session/new")?.params?.mcpServers[0]?.url;
  assert.ok(cwd && url);
  assertWorkspacePath(relay, cwd);
  const workspace = await readTree(cwd);
  const evidence = await readFile(join(dirname(cwd), "evidence", "hook.jsonl"), "utf8");
  const reply = await relay.post(resultRequest(opening, call));
  assert.equal(reply.status, 200, relay.events.join(", "));
  const body = await reply.text();
  await relay.shutdown();
  assert.equal(invocation.length, 2);
  assertAbsent(secrets, { ...await secretSinks(relay, [JSON.stringify(call.assistant), body]),
    argv: JSON.stringify(invocation.map(({ argv }) => argv)), env: JSON.stringify(invocation.map(({ env }) => env)),
    url, workspace, evidence, trace });
});

const resultNotUsed = async (reply: Response) => {
  assert.equal(reply.status, 409);
  assert.equal(reply.headers.get("x-should-retry"), "false");
  assert.deepEqual(await reply.json(), { type: "error", error: { type: "invalid_request_error",
    message: "The agy conversation can not use this tool result. Send a new message." } });
};
const until = async (predicate: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 100; i++) {
    if (await predicate()) return;
    await delay(10);
  }
  assert.fail("Expected fake relay state did not arrive");
};

it("stops the agy group and removes its workspace if the client leaves during startup", async (t) => {
  const abort = new AbortController();
  const prompts = t.mock.fn();
  const fixture = await legFixture(t, { stallInitialize: true, observePrompt: prompts });
  const pending = assert.rejects(fixture.post(agyRequest("fixture", false), { signal: abort.signal }), { name: "AbortError" });
  await until(() => fixture.spawns.mock.callCount() === 2);
  abort.abort();
  await pending;
  await until(async () => fixture.exits === 1 && (await readdir(join(fixture.dir, "agy", String(fixture.port)))).length === 0);
  assert.deepEqual(fixture.signals, ["SIGTERM"]);
  assert.equal(prompts.mock.callCount(), 0);
});

it("cancels and stops agy if the client leaves during the tool window", async (t) => {
  const abort = new AbortController();
  const fixture = await legFixture(t, { prompts: [[{ kind: "mcp", tools: ["Read"] }]] }, {
    limits: { toolCallWindowMs: 2_000 }, onHeldCall: () => abort.abort(),
  });
  await assert.rejects(fixture.post(toolOpening(), { signal: abort.signal }), { name: "AbortError" });
  await until(async () => fixture.exits === 1 && (await readdir(join(fixture.dir, "agy", String(fixture.port)))).length === 0);
  assert.match(await fixture.trace(), /"kind":"session\/cancel"/);
  assert.deepEqual(fixture.signals, ["SIGTERM"]);
});

for (const via of ["mcp", "prompt", "cancelled", "failed"] as const) {
  it(`stops a held call after the agy ${via} event and refuses its next result`, async (t) => {
    const ready = new AbortController();
    const fixture = await legFixture(t, { prompts: [[{ kind: "mcp", tools: ["Read"], cancelHeld: { ready: ready.signal, via } }]] },
      { limits: { toolCallWindowMs: 15 } });
    const opening = toolOpening();
    const call = await held(await fixture.post(opening));
    assert.deepEqual(fixture.signals, []);
    assert.equal(fixture.bridgePosts.size, 1);
    for (const post of fixture.bridgePosts) assert.equal(post.writableEnded || post.destroyed, false);
    ready.abort();
    await until(() => fixture.signals.length > 0);
    assert.deepEqual(fixture.signals, ["SIGTERM"]);
    await resultNotUsed(await fixture.post(resultRequest(opening, call)));
  });
}

it("stops the process group on the held-call deadline and refuses the next result", async (t) => {
  const fixture = await legFixture(t, { prompts: [[{ kind: "mcp", tools: ["Read"] }]] },
    { limits: { toolCallWindowMs: 15, holdTimeoutMs: 160, requestTimeoutMs: 1200 } });
  const opening = toolOpening();
  const call = await held(await fixture.post(opening));
  assert.deepEqual(fixture.signals, []);
  await until(() => fixture.signals.length > 0);
  assert.deepEqual(fixture.signals, ["SIGTERM"]);
  await until(async () => (await fixture.trace()).includes('"kind":"session/cancel"'));
  assert.ok(fixture.logs.includes("agy_result_not_used"));
  assert.ok(!fixture.logs.includes("agy_turn_timeout"));
  await resultNotUsed(await fixture.post(resultRequest(opening, call)));
});

it("refuses the same unmatched result after a new conversation evicts its dead entry", async (t) => {
  const relay = await agyRelayFixture(t, { prompts: [[{ kind: "mcp", tools: ["Read"] }]] },
    { initial: { maxConversations: 1, toolCallWindowMs: 15, holdTimeoutMs: 160 } });
  const opening = toolOpening();
  const request = resultRequest(opening, await held(await relay.post(opening)));
  const workspaces = join(relay.dir, "agy", String(relay.port));
  await until(async () => (await readdir(workspaces)).length === 0);
  await resultNotUsed(await relay.post(request));
  assert.equal(relay.starts, 1);
  const fresh = await relay.post(toolOpening("new"));
  assert.equal(fresh.status, 200, relay.events.join(", "));
  await fresh.text();
  assert.equal(relay.starts, 2);
  await resultNotUsed(await relay.post(request));
  assert.equal(relay.starts, 2);
});

it("renders a completed agy tool pair as history on a new process", async (t) => {
  const prompts: unknown[] = [];
  const relay = await agyRelayFixture(t, { observePrompt: prompt => prompts.push(prompt) });
  const id = `toolu_agy_${"1".repeat(32)}`;
  const reply = await relay.post({ ...toolOpening(), messages: [
    { role: "user", content: "old prompt" },
    { role: "assistant", content: [{ type: "tool_use", name: "Read", id, input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "old result" }] },
    { role: "assistant", content: "old answer" }, { role: "user", content: "new prompt" },
  ] });
  assert.equal(reply.status, 200);
  assert.equal(relay.starts, 1);
  assert.deepEqual(prompts, [[{ type: "text", text: [
    "The following JSON lines contain the conversation history in order.",
    '{"role":"user","type":"text","text":"old prompt"}',
    `{"role":"assistant","type":"tool_use","id":"${id}","name":"Read","input":{}}`,
    `{"role":"user","type":"tool_result","tool_use_id":"${id}","is_error":false,"content":"old result"}`,
    '{"role":"assistant","type":"text","text":"old answer"}',
    '{"role":"user","type":"text","text":"new prompt"}',
  ].join("\n") }]]);
});

it("refuses an over-cap prompt without starting agy", async (t) => {
  const relay = await agyRelayFixture(t, {}, { initial: { maxPromptBytes: 128 } });
  const reply = await relay.post(agyRequest("x".repeat(129), false));
  assert.equal(reply.status, 413);
  assert.equal(reply.headers.get("x-should-retry"), "false");
  assert.deepEqual(await reply.json(), { type: "error", error: { type: "request_too_large", message: "The prompt exceeds the agy prompt size limit." } });
  assert.ok(relay.events.includes("agy_prompt_too_large"));
  assert.equal(relay.starts, 0);
  assert.deepEqual(relay.prepares, []);
});

it("refuses unsupported agy input with no call of another route and counts tokens locally", async (t) => {
  let otherCalls = 0;
  const relay = await agyRelayFixture(t, {}, { onOtherRoute: () => { otherCalls++; } });
  const base = toolOpening();
  // Positive control: a request for the other route reaches the spy.
  await (await relay.post({ ...base, model: "grok:grok" })).text();
  assert.equal(otherCalls, 1);
  for (const [fields, unsupported] of [
    [{ tool_choice: { type: "tool", name: "Read" } }, "forced tool choice"],
    [{ messages: [{ role: "user", content: [{ type: "image" }] }] }, "images"],
    [{ messages: [{ role: "user", content: [{ type: "document" }] }] }, "documents"],
    [{ stop_sequences: ["stop"] }, "stop sequences"],
  ] as const) {
    const reply = await relay.post({ ...base, ...fields });
    assert.equal(reply.status, 400);
    assert.equal(reply.headers.get("x-should-retry"), "false");
    assert.deepEqual(await reply.json(), { type: "error", error: { type: "invalid_request_error",
      message: `The agy route does not support ${unsupported}.` } });
  }
  const count = await relay.post(base, "/count_tokens");
  assert.equal(count.status, 200);
  assert.deepEqual(await count.json(), { input_tokens: Math.ceil(Buffer.byteLength(JSON.stringify(base)) / 4) });
  assert.equal(otherCalls, 1);
  assert.deepEqual(relay.refusedStoreCalls, []);
  assert.equal(relay.starts, 0);
});

const usageLines = async (dir: string, port: number) => {
  const path = join(dir, "agy-usage", String(port));
  const files = await readdir(path);
  assert.equal(files.length, 1);
  assert.ok(files[0]);
  return (await readFile(join(path, files[0]), "utf8")).trim().split("\n");
};
const wireData = (wire: string, event: string): unknown[] => wire.split("\n\n")
  .filter(frame => frame.startsWith(`event: ${event}\ndata: `)).map(frame => JSON.parse(frame.slice(event.length + 14)));

it("reports per-turn usage on both wire events and writes one usage line per ACP turn", async (t) => {
  const perPrompt = [{ inputTokens: 12, outputTokens: 3 }, { inputTokens: 7, outputTokens: 5 }];
  const relay = await agyRelayFixture(t, { turnUsage: perPrompt, prompts: perPrompt.map((usage, index) => [
    { kind: "update", update: { sessionUpdate: "usage_update", usage } }, { kind: "text", deltas: [`answer ${index}`] },
  ]) });
  const first = agyRequest("first");
  const requests = [first, { ...first, messages: [...first.messages, { role: "assistant", content: "answer 0" }, { role: "user", content: "second" }] }];
  const expected = perPrompt;
  for (const [request, counts] of [[requests[0], expected[0]], [requests[1], expected[1]]] as const) {
    assert.ok(request && counts);
    const reply = await relay.post(request);
    assert.equal(reply.status, 200);
    const wire = await reply.text();
    assert.partialDeepStrictEqual(wireData(wire, "message_start"), [{ message: { usage: { input_tokens: counts.inputTokens, output_tokens: 0 } } }]);
    assert.partialDeepStrictEqual(wireData(wire, "message_delta"), [{ usage: { input_tokens: counts.inputTokens, output_tokens: counts.outputTokens } }]);
    assert.equal(wireData(wire, "message_start").length, 1);
    assert.equal(wireData(wire, "message_delta").length, 1);
  }
  assert.equal(relay.starts, 1);
  await relay.shutdown();
  const rows = (await usageLines(relay.dir, relay.port)).map(line => JSON.parse(line));
  assert.equal(rows.length, 2);
  assert.partialDeepStrictEqual(rows, expected.map(counts => ({ ...counts, source: "acp", outcome: "end_turn" })));
});

it("keeps each private ACP and workspace marker out of all public sinks", async (t) => {
  const markers = { session: "FAKE-AGY-SESSION", id: "FAKE-AGY-CALL-ID", title: "FAKE-AGY-TITLE", input: "FAKE-AGY-RAW-INPUT",
    error: "FAKE-AGY-RPC-ERROR", path: "FAKE-AGY-PRIVATE-PATH" };
  const blocked = await agyRelayFixture(t, { sessionId: markers.session, prompts: [[{ kind: "evidence", decision: "allow", tool: "fixture" },
    { kind: "update", update: { sessionUpdate: "tool_call", toolCallId: markers.id, title: markers.title,
      name: "search_web", rawInput: { marker: markers.input } } }]] }, { prefix: `${markers.path}-` });
  const failed = await agyRelayFixture(t, { sessionId: markers.session, prompts: [[{ kind: "error", message: markers.error }]] },
    { prefix: `${markers.path}-` });
  for (const [relay, status, message] of [[blocked, 409, /outside the allowed set/], [failed, 502, /agy ended the turn with an error/]] as const) {
    const reply = await relay.post(agyRequest("marker probe", false));
    assert.equal(reply.status, status);
    const body = await reply.text();
    assert.match(body, message);
    await relay.shutdown();
    const rows = traceRows(await relay.trace());
    assert.ok(rows.find(({ argv }) => argv?.[0] === "acp")?.cwd?.includes(markers.path));
    if (relay === blocked) assert.ok(rows.some(({ kind }) => kind === "evidence"));
    assertAbsent(markers, { ...await secretSinks(relay, [body]), usage: (await usageLines(relay.dir, relay.port)).join("\n") });
  }
});

const builtinUpdate = { kind: "update", update: { sessionUpdate: "tool_call", toolCallId: "fixture-call", title: "search_web",
  name: "search_web", rawInput: {} } } as const;
const assertPreventionStop = async (fixture: Awaited<ReturnType<typeof legFixture>>) => {
  const reply = await fixture.post(agyRequest("blocked", false));
  assert.equal(reply.status, 409);
  assert.deepEqual(await reply.json(), { type: "error", error: { type: "invalid_request_error",
    message: "agy tried to use a tool of its own, outside the allowed set. Subswitch stopped the turn. Send a new message to continue." } });
  assert.deepEqual(fixture.signals, ["SIGTERM"]);
  await until(() => fixture.logs.includes("agy_prevention_unknown"));
  assert.deepEqual(fixture.logs.filter(line => /agy_(?:prevention_unknown|refused_by_agy)/.test(line)), ["agy_prevention_unknown"]);
};

it("stops on each unproved prevention outcome", async (t) => {
  const hookEntry = realpathSync(fileURLToPath(new URL("../../dist/agy-deny-hook.js", import.meta.url)));
  // agy reports a built-in before its hook runs, and the stop does not wait. No hook outcome can change the result.
  for (const [name, prompts] of [
    ["denial evidence only", [{ kind: "evidence", decision: "deny", tool: "search_web" }]],
    ["outgoing reject once", [{ kind: "request", method: "session/request_permission", params: { toolCall: { toolCallId: "fixture-call" },
      options: [{ kind: "reject_once", optionId: "no" }] } }]],
    ["missing completed update", [builtinUpdate]],
    ...(["timeout", "ignore", "unloaded"] as const).map((outcome) => [outcome,
      [{ kind: "built-in", tool: "search_web", id: "fixture-call", outcome }]] as const),
  ] as const) {
    await t.test(name, async t => {
      const fixture = await legFixture(t, { hookEntry, prompts: [prompts] });
      await assertPreventionStop(fixture);
    });
  }
});

it("stops a non-bridge call even if evidence says allow", async (t) => {
  const fixture = await legFixture(t, { prompts: [[{ kind: "evidence", decision: "allow", tool: "search_web" }, builtinUpdate]] });
  await assertPreventionStop(fixture);
  assert.match(await fixture.trace(), /"kind":"evidence","decision":"allow"/);
});

it("refuses a missing hook before any version or ACP start", async (t) => {
  const fixture = await legFixture(t, {}, { missingHook: true });
  const reply = await fixture.post(agyRequest("test", false));
  assert.equal(reply.status, 503);
  assert.equal(reply.headers.get("x-should-retry"), "false");
  assert.match(await reply.text(), /could not set up the required agy tool controls/);
  assert.ok(!(await fixture.files()).includes("trace.jsonl"));
});

it("gives one fixed wire error for each limit in its applicable phase", async (t) => {
  const wait = { kind: "wait", ms: 1000 } as const;
  const mcp = { kind: "mcp", tools: ["Read"] } as const;
  const text = { kind: "text", deltas: ["start"] } as const;
  // Each update is below the line cap. The full sequence exceeds the turn cap.
  const largeUpdate = { kind: "raw", line: JSON.stringify({ jsonrpc: "2.0", method: "session/update",
    params: { sessionId: "fake-session-201", update: { sessionUpdate: "plan", entries: ["x".repeat(1_040_000)] } } }) } as const;
  const opening = toolOpening();
  type Scenario = NonNullable<Parameters<typeof legFixture>[1]>;
  type Options = NonNullable<Parameters<typeof legFixture>[2]>;
  type Case = { code: AgyErrorCode; phase: "before" | "either"; scenario?: Scenario; options?: Options;
    label?: string; setup?: "held" | "oversize-result" | "shutdown"; same?: boolean; request?: object };
  const rows: readonly Case[] = [
    { code: "start_timeout", phase: "before", scenario: { stallInitialize: true }, options: { limits: { startTimeoutMs: 100 } } },
    { code: "turn_timeout", phase: "either", scenario: { prompts: [[text, wait]] }, options: { limits: { requestTimeoutMs: 100 } } },
    { code: "stream_idle", phase: "either", scenario: { prompts: [[text, wait]] }, options: { idleMs: 100 } },
    { code: "process_cap", phase: "before", setup: "held", options: { limits: { maxLiveProcesses: 1 } } },
    { code: "busy", phase: "before", setup: "held", options: { limits: { maxActivePrompts: 1 } } },
    { code: "conversation_busy", phase: "before", setup: "held", same: true },
    { code: "conversation_cap", phase: "before", setup: "held", options: { limits: { maxConversations: 1 } } },
    { code: "too_many_tool_calls", phase: "either", scenario: { prompts: [[text, { ...mcp, tools: ["Read", "Read"] }]] },
      options: { limits: { maxHeldCalls: 1 } } },
    { code: "prompt_too_large", phase: "before", options: { limits: { maxPromptBytes: 128 } }, request: toolOpening("x".repeat(129)) },
    { code: "tool_result_too_large", phase: "before", setup: "oversize-result" },
    { code: "acp_protocol", label: "ACP line", phase: "either", scenario: { prompts: [[text, { kind: "raw", line: "x".repeat(4_194_305) }]] } },
    { code: "acp_protocol", label: "ACP turn", phase: "either", scenario: { prompts: [[text, ...Array.from({ length: 65 }, () => largeUpdate)]] } },
    { code: "acp_protocol", label: "stderr", phase: "either", scenario: { prompts: [[text, { kind: "stderr", text: "x".repeat(65_537) }, wait]] } },
    { code: "start_failed", phase: "before", options: { failStart: true } },
    { code: "relay_shutting_down", phase: "either", setup: "shutdown", scenario: { prompts: [[text, wait]] } },
  ];
  for (const row of rows) {
    for (const stream of row.phase === "either" ? [false, true] : [false]) {
      await t.test(`${row.label ?? row.code} ${stream ? "after" : "before"} headers`, async t => {
        let started = false;
        const fixture = await legFixture(t, { prompts: [[mcp]], ...row.scenario, observePrompt: () => { started = true; } },
          { ...row.options, limits: { toolCallWindowMs: 40, ...row.options?.limits } });
        let request: object = row.request ?? (row.same ? opening : toolOpening("new"));
        if (row.setup === "held" || row.setup === "oversize-result") {
          const call = await held(await fixture.post(opening));
          if (row.setup === "oversize-result") request = resultRequest(opening, call, "x".repeat(1_048_577));
        }
        const pending = fixture.post({ ...request, stream });
        if (row.setup === "shutdown") {
          if (stream) await pending;
          else await until(() => started);
          await fixture.close();
        }
        const reply = await pending;
        const { status, type, text: message, event } = AGY_ERRORS[row.code];
        const expected = { type: "error", error: { type, message } };
        if (stream) {
          assert.equal(reply.status, 200);
          assert.equal(reply.headers.get("x-should-retry"), null);
          const wire = await reply.text();
          assert.deepEqual(wireData(wire, "error"), [expected]);
          assert.doesNotMatch(wire, /event: message_stop/);
        } else {
          assert.equal(reply.status, status);
          assert.equal(reply.headers.get("x-should-retry"), "false");
          assert.deepEqual(await reply.json(), expected);
        }
        assert.ok(fixture.logs.includes(event));
      });
    }
  }
});

for (const [stopReason, stop_reason] of [
  ["refusal", "refusal"], ["max_turn_requests", "end_turn"], ["max_tokens", "max_tokens"],
] as const) it(`maps ACP ${stopReason} to wire ${stop_reason}`, async (t) => {
  // The first prompt follows three ACP setup requests. Hold back the fake's default reply.
  const line = JSON.stringify({ jsonrpc: "2.0", id: 4, result: { stopReason } });
  const fixture = await legFixture(t, { prompts: [[{ kind: "raw", line }, { kind: "wait", ms: 1000 }]] });
  const reply = await fixture.post(agyRequest("fixture", false));
  assert.equal(reply.status, 200);
  assert.partialDeepStrictEqual(await reply.json(), { stop_reason });
});

it("returns no error for an idle process expiry or normal output and tool window limits", async (t) => {
  const cases = [
    { limits: { conversationIdleMs: 40 }, action: { kind: "text", deltas: ["answer"] }, reason: "end_turn", stops: true },
    { limits: { maxRunOutputTokens: 1 }, action: { kind: "text", deltas: ["answer"] }, reason: "max_tokens", stops: true },
    { limits: { toolCallWindowMs: 15 }, action: { kind: "mcp", tools: ["Read"] }, reason: "tool_use", stops: false },
  ] as const;
  for (const { limits, action, reason, stops } of cases) {
    await t.test(reason, async t => {
      const fixture = await legFixture(t, { prompts: [[action]] }, { limits });
      const reply = await fixture.post({ ...toolOpening(), stream: true });
      assert.equal(reply.status, 200);
      const wire = await reply.text();
      assert.match(wire, new RegExp(`"stop_reason":"${reason}"`));
      assert.deepEqual(wireData(wire, "error"), []);
      if (stops) await until(() => fixture.signals.length > 0);
      assert.deepEqual(fixture.signals, stops ? ["SIGTERM"] : []);
    });
  }
});
