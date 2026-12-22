import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { it, type TestContext } from "node:test";
import { AGY_FIXED_LIMITS } from "../../src/agy-limits.js";
import { createAgyMcp, type AgyMcpCall, type AgyMcpTurn } from "../../src/agy-mcp.js";
import type { AgyProcess } from "../../src/agy-runner.js";
import { ok } from "../../src/result.js";

const PATH = "/__subswitch/agy/mcp";
const CAP = "x-subswitch-capability";
const SESSION = "mcp-session-id";
const TOOL = { name: "Read", description: "Read a file", inputSchema: { type: "object" } };
const deferred = <T>() => {
  let resolve = (_value: T): void => {};
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
};

const rig = async (t: TestContext, onRequest?: (req: http.IncomingMessage, res: http.ServerResponse) => void) => {
  const mcp = createAgyMcp();
  const uploads: { path: string; received: () => void }[] = [];
  const server = http.createServer((req, res) => {
    onRequest?.(req, res);
    void mcp.handle(req, res);
    for (const { path, received } of uploads) if (path === req.url) received();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { mcp.close(); server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())); });
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}${PATH}`;
  let next = 0;
  const bind = (options: { idle?: boolean; notStarted?: boolean; tools?: readonly typeof TOOL[]; maxHeldCalls?: number;
    holdTimeoutMs?: number; onLost?: (calls: readonly AgyMcpCall[]) => void } = {}) => {
    const { promise: exited, resolve: exit } = deferred<Awaited<AgyProcess["exited"]>>();
    const arrivals = Array.from({ length: 5 }, () => deferred<AgyMcpCall>());
    const { promise: lost, resolve: lose } = deferred<void>();
    const calls: AgyMcpCall[] = [];
    const failures: string[] = [];
    let lostCalls = 0;
    let window: ReturnType<AgyMcpTurn["callWindow"]> = options.notStarted ? "not_started" : "open";
    let turn: AgyMcpTurn | undefined;
    const newTurn = () => {
      turn = { tools: options.tools ?? [TOOL], callWindow: () => window,
        hold: (call) => { arrivals[calls.length]?.resolve(call); calls.push(call); return ok(undefined); },
        lost: () => { lostCalls++; options.onLost?.(calls); lose(); }, fail: (code) => failures.push(code) };
    };
    if (!options.idle) newTurn();
    const result = mcp.bind({ port, bridgeName: "ssabcdefghijklmnop", process: { exited }, conversationId: `fixture-${++next}`,
      maxHeldCalls: options.maxHeldCalls ?? 2, holdTimeoutMs: options.holdTimeoutMs ?? 2_500, currentTurn: () => turn });
    assert.ok(result.ok);
    const capability = result.value.server.headers.find((header) => header.name === CAP)?.value;
    assert.ok(capability);
    let session: string | null = null;
    const send = async (method: string, body?: string, options?: { cap?: string | null; sid?: string | null; signal?: AbortSignal }) => {
      const headers = new Headers({ accept: "application/json, text/event-stream", "content-type": "application/json" });
      const cap = options?.cap === undefined ? capability : options.cap;
      const sid = options?.sid === undefined ? session : options.sid;
      if (cap != null) headers.set(CAP, cap);
      if (sid != null) headers.set(SESSION, sid);
      return fetch(url, { method, headers, ...(body === undefined ? {} : { body }),
        signal: options?.signal ?? AbortSignal.timeout(5_000) });
    };
    const rpc = (method: string, id?: number, params?: object, options?: Parameters<typeof send>[2]) =>
      send("POST", JSON.stringify({ jsonrpc: "2.0", method, id, params }), options);
    const initialize = async (protocolVersion = "2025-03-26") => {
      const response = await rpc("initialize", 0, { protocolVersion, capabilities: {}, clientInfo: { name: "fixture", version: "1" } });
      session = response.headers.get(SESSION);
      return response;
    };
    const call = (id = 1, name = "Read", args: unknown = {}, options?: Parameters<typeof send>[2]) =>
      rpc("tools/call", id, { name, arguments: args }, options);
    const delayedPost = async (name: string, frame: object) => {
      assert.ok(session);
      const target = new URL(`?upload=${name}`, url);
      const received = deferred<void>();
      uploads.push({ path: `${target.pathname}${target.search}`, received: received.resolve });
      const body = JSON.stringify({ jsonrpc: "2.0", ...frame });
      const request = http.request(target, { method: "POST", signal: AbortSignal.timeout(3000),
        headers: { [CAP]: capability, [SESSION]: session, "content-length": Buffer.byteLength(body) } });
      const result = new Promise<string>((resolve, reject) => {
        request.once("error", reject).once("response", response => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.once("end", () => resolve(Buffer.concat(chunks).toString()));
        });
      });
      request.flushHeaders();
      await received.promise;
      return () => { request.end(body); return result; };
    };
    const stallUpload = (name: string) => {
      assert.ok(session);
      const target = new URL(`?upload=${name}`, url);
      const received = deferred<void>();
      uploads.push({ path: `${target.pathname}${target.search}`, received: received.resolve });
      const request = http.request(target, { method: "POST", signal: AbortSignal.timeout(3_000),
        headers: { [CAP]: capability, [SESSION]: session, "content-length": "20" } });
      const status = new Promise<number | undefined>((resolve) => {
        request.once("error", () => resolve(undefined)).once("response", (response) => {
          response.resume();
          resolve(response.statusCode);
        });
      });
      t.after(() => { request.destroy(); });
      request.flushHeaders();
      return { received: received.promise, status };
    };
    return { capability, binding: result.value, calls, entered: (i = 0) => arrivals[i]?.promise, lost, lostCount: () => lostCalls,
      send, rpc, initialize, call, newTurn, stallUpload, delayedPost, session: () => session, failures,
      stopAccepting: () => { window = "closed"; }, exit: () => exit(ok({ code: 0, signal: null })) };
  };
  return { bind, close: mcp.close };
};

const init = async (peer: ReturnType<Awaited<ReturnType<typeof rig>>["bind"]>) => {
  const reply = await peer.initialize();
  assert.equal(reply.status, 200);
  assert.match(peer.session() ?? "", /^[A-Za-z0-9_-]{43}$/);
  await reply.text();
};
const isError = async (response: Response) => {
  const body: unknown = await response.json();
  assert.ok(body && typeof body === "object" && "result" in body && body.result && typeof body.result === "object"
    && "isError" in body.result && body.result.isError === true);
};
const completed = { content: [{ type: "text", text: "result" }] } as const;

it("issues one session after initialize and gives notifications no response body", async (t) => {
  const { bind } = await rig(t);
  const peer = bind();
  assert.equal((await peer.rpc("tools/list", 1)).status, 400);
  await init(peer);
  assert.equal((await peer.initialize()).status, 400);
  assert.equal((await peer.send("GET")).status, 405);
});

for (const [requested, expected] of [
  ["2025-06-18", "2025-06-18"],
  ["2025-11-25", "2025-11-25"],
  ["2099-01-01", "2025-03-26"],
] as const) {
  it(`negotiates MCP ${expected} for ${requested}`, async (t) => {
    const peer = (await rig(t)).bind();
    const reply = await peer.initialize(requested);
    assert.equal(reply.status, 200);
    const body: unknown = await reply.json();
    assert.partialDeepStrictEqual(body, { result: { protocolVersion: expected } });
  });
}

it("refuses a seventeenth live binding", (t) => {
  const mcp = createAgyMcp();
  t.after(mcp.close);
  const bind = (id: number) => mcp.bind({ port: 4020, bridgeName: "ssabcdefghijklmnop",
    process: { exited: new Promise(() => {}) }, conversationId: `fixture-${id}`,
    maxHeldCalls: 2, holdTimeoutMs: 2_500, currentTurn: () => undefined });
  for (let id = 1; id <= 16; id++) assert.ok(bind(id).ok);
  const result = bind(17);
  assert.equal(result.ok ? "accepted" : result.error, "process_cap");
});

it("refuses a second initialize even without a session header", async (t) => {
  const { bind } = await rig(t);
  const peer = bind();
  await init(peer);
  const repeated = await peer.rpc("initialize", 2, { protocolVersion: "2025-03-26" }, { sid: null });
  assert.equal(repeated.status, 404);
  const notified = await peer.rpc("notifications/initialized");
  assert.equal(notified.status, 202);
  assert.equal(await notified.text(), "");
});

it("refuses missing, unknown and cross-paired handles without work", async (t) => {
  const { bind } = await rig(t);
  const first = bind();
  const second = bind();
  await init(first);
  await init(second);
  for (const options of [{ cap: null }, { cap: "A".repeat(43) }, { sid: null }, { sid: "B".repeat(43) },
    { sid: second.session() }, { cap: second.capability }]) {
    assert.equal((await first.call(1, "Read", {}, options)).status, 404);
  }
  assert.deepEqual(first.calls, []);
  assert.deepEqual(second.calls, []);
  assert.equal((await first.rpc("tools/list", 2)).status, 200);
});

for (const cause of ["delete", "exit", "conversation", "shutdown"] as const) {
  it(`revokes the pair and loses the held call at ${cause}`, async (t) => {
    const { bind, close } = await rig(t);
    const peer = bind();
    await init(peer);
    const pending = peer.call();
    assert.ok(await peer.entered());
    if (cause === "delete") assert.equal((await peer.send("DELETE")).status, 204);
    else if (cause === "exit") peer.exit();
    else if (cause === "conversation") peer.binding?.revoke();
    else close();
    await peer.lost;
    await isError(await pending);
    assert.equal((await peer.rpc("tools/list", 2)).status, 404);
  });
}

it("reports session loss when DELETE has no held POST", async (t) => {
  const peer = (await rig(t)).bind();
  await init(peer);
  assert.equal((await peer.send("DELETE")).status, 204);
  assert.deepEqual(peer.failures, ["result_not_used"]);
});

it("lists only the effective tools and refuses calls outside the prompt window", async (t) => {
  const { bind } = await rig(t);
  const live = bind();
  const empty = bind({ tools: [] });
  const idle = bind({ notStarted: true });
  for (const peer of [live, empty, idle]) await init(peer);
  assert.deepEqual(await (await live.rpc("tools/list", 1)).json(), { jsonrpc: "2.0", id: 1, result: { tools: [TOOL] } });
  assert.deepEqual(await (await empty.rpc("tools/list", 1)).json(), { jsonrpc: "2.0", id: 1, result: { tools: [] } });
  assert.equal((await idle.rpc("tools/list", 1)).status, 200);
  live.stopAccepting();
  for (const peer of [live, empty, idle]) await isError(await peer.call());
  assert.deepEqual(live.failures, ["late_tool_call"]);
  assert.deepEqual(idle.failures, []);
  assert.equal(live.calls.length + empty.calls.length + idle.calls.length, 0);
});

it("rejects unsafe names and inputs without a held call", async (t) => {
  const { bind } = await rig(t);
  const peer = bind();
  const badList = bind({ tools: [{ ...TOOL, name: "not a tool" }] });
  await init(peer);
  await init(badList);
  assert.equal((await badList.rpc("tools/list", 1)).status, 400);
  await isError(await peer.call(1, "Edit"));
  await isError(await peer.call(2, "Read", []));
  await isError(await peer.call(3, "Read", { text: "é".repeat(AGY_FIXED_LIMITS.maxToolInputBytes / 2) }));
  assert.deepEqual(peer.calls, []);
});

it("refuses a body over the byte limit", async (t) => {
  const { bind } = await rig(t);
  const peer = bind();
  await init(peer);
  assert.equal((await peer.send("POST", " ".repeat(AGY_FIXED_LIMITS.maxMcpBodyBytes + 1))).status, 413);
  assert.deepEqual(peer.calls, []);
});

it("returns 408 when the MCP body deadline expires", async (t) => {
  const peer = (await rig(t)).bind();
  await init(peer);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const upload = peer.stallUpload("deadline");
  await upload.received;
  t.mock.timers.tick(10_000);
  assert.equal(await upload.status, 408);
  assert.deepEqual(peer.calls, []);
});

it("bounds the number of open posts for one capability", async (t) => {
  const { bind } = await rig(t);
  const peer = bind({ maxHeldCalls: 1 });
  const other = bind();
  await init(peer);
  await init(other);
  await Promise.all(["one", "two", "three"].map((name) => peer.stallUpload(name).received));
  assert.equal((await peer.rpc("tools/list", 1)).status, 429);
  assert.equal((await other.rpc("tools/list", 1)).status, 200);
});

it("marks every held call lost before it notifies the owner of revocation", async (t) => {
  const { bind } = await rig(t);
  const peer = bind({ onLost: (calls) => calls[1]?.answer(completed) });
  await init(peer);
  const first = peer.call(1);
  assert.ok(await peer.entered());
  const second = peer.call(2);
  assert.ok(await peer.entered(1));
  assert.equal((await peer.send("DELETE")).status, 204);
  await isError(await first);
  await isError(await second);
  assert.equal(peer.lostCount(), 2);
});

it("fails the turn if the tool result write loses its socket", async (t) => {
  const response = deferred<http.ServerResponse>();
  const peer = (await rig(t, (req, res) => {
    if (req.headers[SESSION] !== undefined) response.resolve(res);
  })).bind();
  await init(peer);
  const disconnected = assert.rejects(peer.call());
  const call = await peer.entered();
  assert.ok(call);
  const res = await response.promise;
  const socket = res.socket;
  assert.ok(socket);
  const closed = once(res, "close");
  t.mock.method(res, "end", () => { socket.destroy(); return res; });
  assert.equal(call.answer(completed), true);
  await Promise.all([closed, disconnected]);
  assert.deepEqual(peer.failures, ["process_exited"]);
  assert.equal(peer.lostCount(), 0);
});

it("reserves a request id before holding and keeps it until a new turn", async (t) => {
  const { bind } = await rig(t);
  const peer = bind();
  await init(peer);
  const pending = peer.call();
  const call = await peer.entered();
  assert.ok(call);
  await isError(await peer.call());
  const failedTool = { ...completed, isError: true };
  assert.equal(call.requestId, 1);
  assert.equal(call.isOpen(), true);
  assert.equal(call.answer(failedTool), true);
  assert.equal(call.isOpen(), false);
  assert.equal(call.answer(completed), false);
  assert.deepEqual(await (await pending).json(), { jsonrpc: "2.0", id: 1, result: failedTool });
  await isError(await peer.call());
  assert.equal(peer.calls.length, 1);
  peer.newTurn();
  const next = peer.call();
  // A late answer to the old POST must not affect a new POST with its ID.
  const nextCall = await peer.entered(1);
  assert.ok(nextCall);
  call.answer(failedTool);
  nextCall.answer(completed);
  assert.deepEqual(await (await next).json(), { jsonrpc: "2.0", id: 1, result: completed });
  assert.equal(peer.calls.length, 2);
});

it("does not transfer a delayed call or cancellation to the next prompt", async (t) => {
  const peer = (await rig(t)).bind();
  await init(peer);
  const call = await peer.delayedPost("call", { id: 2, method: "tools/call", params: { name: "Read", arguments: {} } });
  const cancel = await peer.delayedPost("cancel", { method: "notifications/cancelled", params: { requestId: 1 } });
  peer.newTurn();
  const pending = peer.call(1);
  const fresh = await peer.entered();
  assert.ok(fresh);
  assert.equal(await cancel(), "");
  assert.equal(fresh.isOpen(), true);
  assert.equal(JSON.parse(await call()).result.isError, true);
  assert.equal(peer.calls.length, 1);
  assert.deepEqual(peer.failures, []);
  assert.equal(fresh.answer(completed), true);
  assert.deepEqual(await (await pending).json(), { jsonrpc: "2.0", id: 1, result: completed });
});

it("fails the turn when its bounded request-id reserve is full", async (t) => {
  const { bind } = await rig(t);
  const peer = bind({ maxHeldCalls: 1 });
  await init(peer);
  // Lost calls still leave their request IDs reserved in this turn.
  for (let id = 1; id <= 4; id++) {
    const pending = peer.call(id);
    const call = await peer.entered(id - 1);
    assert.ok(call);
    call.answer(completed);
    await (await pending).text();
  }
  await isError(await peer.call(5));
  assert.deepEqual(peer.failures, ["too_many_tool_calls"]);
  assert.equal(peer.calls.length, 4);
});

for (const cause of ["notification", "disconnect", "deadline"] as const) {
  it(`loses an unanswered call on ${cause}`, async (t) => {
    const { bind } = await rig(t);
    const peer = bind({ holdTimeoutMs: cause === "deadline" ? 100 : 2_500 });
    await init(peer);
    const abort = new AbortController();
    const pending = peer.call(3, "Read", {}, { signal: abort.signal }).then(ok, () => ({ ok: false } as const));
    const call = await peer.entered();
    assert.ok(call);
    if (cause === "notification") assert.equal((await peer.rpc("notifications/cancelled", undefined, { requestId: 3 })).status, 202);
    if (cause === "disconnect") abort.abort();
    await peer.lost;
    call.answer(completed);
    const result = await pending;
    if (cause === "disconnect") assert.equal(result.ok, false);
    else { assert.ok(result.ok); await isError(result.value); }
  });
}
