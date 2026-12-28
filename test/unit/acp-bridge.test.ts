import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createAcpBridge, type AcpBridgeCall, type AcpBridgeTurn } from "../../src/acp-bridge.js";
import { GROK_DEFAULT_HOLD_MS } from "../../src/grok-contract.js";
import { ok } from "../../src/result.js";

const PRIMARY = { path: "/sample/mcp", capabilityHeader: "x-sample-capability", requestRefused: "Request refused.",
  callRefused: "Call refused.", methodNotFound: "Sample method not found." };
const OTHER = { path: "/other/mcp", capabilityHeader: "x-other-capability", requestRefused: "Other request refused.",
  callRefused: "Other call refused.", methodNotFound: "Other method not found." };
const SESSION = "mcp-session-id";
const INITIALIZE = { protocolVersion: "2025-03-26" };
const TOOL = { name: "Read", inputSchema: { type: "object" } };
const TOOL_RESULT = { content: [{ type: "text", text: "Done." }] } as const;
const BODY_CAP = 1024 * 1024;
const INPUT_CAP = 256 * 1024;
const frame = (method: string, id: number, params?: object) => JSON.stringify({ jsonrpc: "2.0", method, id, params });

const listen = async (t: TestContext, configs = [PRIMARY]) => {
  const entries = configs.map((config) => ({ config, bridge: createAcpBridge(config) }));
  const first = entries[0];
  assert.ok(first);
  // Use loopback HTTP to match the local bridge transport.
  const server = http.createServer((req, res) => {
    const path = req.url?.split("?", 1)[0];
    const entry = entries.find(({ config }) => config.path === path) ?? first;
    void entry.bridge.handle(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const { bridge } of entries) bridge.close();
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  let next = 0;
  return { bind: (options: { entry?: number; autoAnswer?: boolean; maxHeldCalls?: number; maxTurnCalls?: number; holdTimeoutMs?: number;
    callBudget?: { bridgeCalls: number } } = {}) => {
    const entry = entries[options.entry ?? 0];
    assert.ok(entry);
    const calls: AcpBridgeCall[] = [];
    const lost: (boolean | undefined)[] = [];
    const failures: string[] = [];
    const events = new AbortController();
    const turn: AcpBridgeTurn = { ...(options.callBudget === undefined ? {} : { callBudget: options.callBudget }), tools: [TOOL], callWindow: () => "open", hold: (call) => {
      calls.push(call);
      if (options.autoAnswer ?? true) call.answer(TOOL_RESULT);
      events.abort();
      return ok(undefined);
    }, lost: (_call, expired?: boolean) => lost.push(expired), fail: (error) => failures.push(error) };
    const joined = entry.bridge.bind({ port: address.port, bridgeName: "ssabcdefghijklmnop",
      process: { exited: new Promise(() => {}) }, conversationId: `sample-${++next}`, maxHeldCalls: options.maxHeldCalls ?? 1,
      maxTurnCalls: options.maxTurnCalls ?? 5, holdTimeoutMs: options.holdTimeoutMs ?? (options.autoAnswer === false ? 100 : 2_500), currentTurn: () => turn });
    if (!joined.ok) return joined;
    const { server: descriptor, revoke } = joined.value;
    assert.equal(new URL(descriptor.url).origin, `http://127.0.0.1:${address.port}`);
    const capability = descriptor.headers[0]?.value;
    assert.ok(capability);
    let session = "";
    const headers = () => ({ [entry.config.capabilityHeader]: capability, ...(session ? { [SESSION]: session } : {}) });
    const post = (body: string, requestHeaders = headers(), url = descriptor.url) =>
      fetch(url, { method: "POST", headers: requestHeaders, body, redirect: "error", signal: AbortSignal.timeout(3_000) });
    const rpc = (method: string, id: number, params?: object) => post(frame(method, id, params));
    const initialize = async () => {
      const response = await rpc("initialize", 0, INITIALIZE);
      assert.equal(response.status, 200);
      session = response.headers.get(SESSION) ?? "";
      assert.ok(/^[A-Za-z0-9_-]{43}$/u.test(session), "Expected a session handle.");
      await response.text();
    };
    const send = (requestHeaders: Record<string, string>) => {
      const request = http.request(descriptor.url, { method: "POST", headers: { ...headers(), ...requestHeaders },
        signal: AbortSignal.timeout(3_000) });
      const response = new Promise<number | undefined>((resolve) => {
        request.once("error", () => resolve(undefined)).once("response", (reply) => {
          reply.resume();
          resolve(reply.statusCode);
        });
      });
      t.after(() => { request.destroy(); });
      return { request, response };
    };
    const stall = async () => {
      const arrived = once(server, "request", { signal: AbortSignal.timeout(3_000) });
      const upload = send({ "content-length": "20" });
      upload.request.flushHeaders();
      await arrived;
      return upload;
    };
    const call = (id = 1, input: object = {}) => rpc("tools/call", id, { name: TOOL.name, arguments: input });
    const firstHeld = async (pending: Promise<Response>) => {
      if (!events.signal.aborted) await Promise.race([pending, once(events.signal, "abort", { signal: AbortSignal.timeout(3_000) })]);
      const held = calls[0];
      assert.ok(held, "Expected an admitted call.");
      return held;
    };
    return ok({ descriptor, revoke, capability, headers, post, rpc, initialize, send, stall, call, firstHeld, calls, lost, failures });
  } };
};

type Binding = Awaited<ReturnType<typeof listen>>["bind"];
const peer = (result: ReturnType<Binding>) => {
  assert.ok(result.ok);
  return result.value;
};

const refused = async (response: Response, status = 404, message = PRIMARY.requestRefused) => {
  assert.equal(response.status, status);
  assert.deepEqual(await response.json(), { jsonrpc: "2.0", id: null, error: { code: -32600, message } });
};
const declined = async (response: Response, id: number) => {
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { jsonrpc: "2.0", id,
    result: { isError: true, content: [{ type: "text", text: PRIMARY.callRefused }] } });
};
const answered = async (response: Response, id: number) => {
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { jsonrpc: "2.0", id, result: TOOL_RESULT });
};

it("refuses a capability of a different length", async (t) => {
  const target = peer((await listen(t)).bind());
  const short = target.capability.slice(1);
  await refused(await target.post(frame("initialize", 0, INITIALIZE), { [PRIMARY.capabilityHeader]: short }));
  await target.initialize();
});

it("refuses a path with the correct prefix but accepts its own pathname with a query", async (t) => {
  const target = peer((await listen(t)).bind());
  const body = frame("initialize", 0, INITIALIZE);
  await refused(await target.post(body, target.headers(), `${target.descriptor.url}/extra`));
  assert.equal((await target.post(body, target.headers(), `${target.descriptor.url}?sample=1`)).status, 200);
});

it("keeps two bridge paths and capability headers separate on one server", async (t) => {
  const { bind } = await listen(t, [PRIMARY, OTHER]);
  const first = peer(bind());
  const second = peer(bind({ entry: 1 }));
  assert.equal(new URL(first.descriptor.url).pathname, PRIMARY.path);
  assert.equal(new URL(second.descriptor.url).pathname, OTHER.path);
  assert.equal(first.descriptor.headers[0]?.name, PRIMARY.capabilityHeader);
  assert.equal(second.descriptor.headers[0]?.name, OTHER.capabilityHeader);
  const body = frame("initialize", 0, INITIALIZE);
  await refused(await second.post(body, { [PRIMARY.capabilityHeader]: second.capability }), 404, OTHER.requestRefused);
  await refused(await second.post(body, { [OTHER.capabilityHeader]: first.capability }), 404, OTHER.requestRefused);
  await first.initialize();
  await second.initialize();
  await answered(await first.call(), 1);
  await answered(await second.call(), 1);
  assert.deepEqual(await (await second.rpc("unknown", 2)).json(),
    { jsonrpc: "2.0", id: 2, error: { code: -32601, message: OTHER.methodNotFound } });
});

it("caps open POSTs per binding at maxHeldCalls plus two", async (t) => {
  const { bind } = await listen(t);
  const target = peer(bind());
  const other = peer(bind());
  await target.initialize();
  await other.initialize();
  const uploads = [await target.stall(), await target.stall(), await target.stall()];
  await refused(await target.rpc("tools/list", 1), 429);
  assert.equal((await other.rpc("tools/list", 1)).status, 200);
  target.revoke();
  assert.deepEqual(await Promise.all(uploads.map(({ response }) => response)), [404, 404, 404]);
});

it("caps a body with a content length at one MiB", async (t) => {
  const target = peer((await listen(t)).bind());
  await target.initialize();
  const body = frame("tools/list", 1).padEnd(BODY_CAP);
  assert.equal((await target.post(body)).status, 200);
  await refused(await target.post(body + " "), 413);
});

it("caps a chunked body at one MiB", async (t) => {
  const target = peer((await listen(t)).bind());
  await target.initialize();
  const body = frame("tools/list", 1).padEnd(BODY_CAP);
  const chunked = (suffix: string) => {
    const { request, response } = target.send({ "transfer-encoding": "chunked" });
    request.write(body);
    request.end(suffix);
    return response;
  };
  assert.equal(await chunked(""), 200);
  assert.equal(await chunked(" "), 413);
});

it("caps a tool input at 256 KiB", async (t) => {
  const target = peer((await listen(t)).bind());
  await target.initialize();
  const text = "x".repeat(INPUT_CAP - '{"text":""}'.length);
  await answered(await target.call(1, { text }), 1);
  await declined(await target.call(2, { text: text + "x" }), 2);
  assert.equal(target.calls.length, 1);
});

it("caps simultaneous held calls at the caller's limit", async (t) => {
  const target = peer((await listen(t)).bind({ autoAnswer: false }));
  await target.initialize();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = target.call(1);
  void pending.catch(() => {});
  const held = await target.firstHeld(pending);
  await declined(await target.call(2), 2);
  assert.deepEqual(target.failures, ["too_many_tool_calls"]);
  assert.equal(held.answer(TOOL_RESULT), true);
  await answered(await pending, 1);
});

it("expires an unresolved call while the owner checks the result", async (t) => {
  const target = peer((await listen(t)).bind({ autoAnswer: false }));
  await target.initialize();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = target.call();
  void pending.catch(() => {});
  const held = await target.firstHeld(pending);
  t.mock.timers.tick(99);
  assert.equal(held.isOpen(), true);
  t.mock.timers.tick(1);
  await declined(await pending, 1);
  assert.deepEqual(target.lost, [true]);
  assert.equal(held.answer(TOOL_RESULT), false);
});

it("sends the answer when the owner completes its check before the hold limit", async (t) => {
  const target = peer((await listen(t)).bind({ autoAnswer: false }));
  await target.initialize();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = target.call();
  void pending.catch(() => {});
  const held = await target.firstHeld(pending);
  t.mock.timers.tick(99);
  assert.equal(held.answer(TOOL_RESULT), true);
  await answered(await pending, 1);
  t.mock.timers.tick(1);
  assert.equal(target.lost.length, 0);
});

it("applies the inherited bridge count without inheriting request IDs", async (t) => {
  const server = await listen(t);
  const budget = { bridgeCalls: 0 };
  const first = peer(server.bind({ maxTurnCalls: 2, callBudget: budget }));
  await first.initialize();
  await answered(await first.call(1), 1);
  first.revoke();
  const replacement = peer(server.bind({ maxTurnCalls: 2, callBudget: budget }));
  await replacement.initialize();
  await answered(await replacement.call(1), 1);
  await declined(await replacement.call(2), 2);
  assert.deepEqual(replacement.failures, ["too_many_tool_calls"]);
  assert.equal(budget.bridgeCalls, 2);
});

const EVENTS = { accept: "application/json, text/event-stream" };
const SIGNS = { ...PRIMARY, keepAliveMs: 20 };
/** Send one call that an event stream can answer, and keep it held. */
const heldStream = async (t: TestContext, options: { config?: typeof PRIMARY; accept?: Record<string, string>; meta?: object } = {}) => {
  const server = await listen(t, [options.config ?? SIGNS]);
  const target = peer(server.bind({ autoAnswer: false, holdTimeoutMs: 2_500 }));
  await target.initialize();
  const params = { name: TOOL.name, arguments: {}, ...(options.meta === undefined ? {} : { _meta: options.meta }) };
  const pending = target.post(frame("tools/call", 1, params), { ...target.headers(), ...(options.accept ?? EVENTS) });
  return { target, pending, held: await target.firstHeld(pending) };
};
/** Read the stream until it has this many blocks, then give the whole text at its end. */
const readStream = async (response: Response, blocks: number, then: () => void): Promise<string[]> => {
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  const decoder = new TextDecoder();
  let text = "", done = false;
  for await (const part of response.body ?? []) {
    text += decoder.decode(part, { stream: true });
    if (!done && text.split("\n\n").length > blocks) { done = true; then(); }
  }
  return text.split("\n\n").filter(Boolean);
};
const eventData = (block: string): unknown => {
  assert.ok(block.startsWith("event: message\ndata: "), block);
  return JSON.parse(block.slice("event: message\ndata: ".length));
};

it("sends progress on a held call with a token, and then the result", async (t) => {
  const { pending, held } = await heldStream(t, { meta: { progressToken: "token-1" } });
  const blocks = await readStream(await pending, 2, () => { held.answer(TOOL_RESULT); });
  const events = blocks.map(eventData);
  assert.deepEqual(events.at(-1), { jsonrpc: "2.0", id: 1, result: TOOL_RESULT });
  const progress = events.slice(0, -1) as { method: string; params: { progressToken: string; progress: number } }[];
  assert.ok(progress.length >= 2);
  assert.deepEqual(progress.map(({ method, params }) => [method, params.progressToken, params.progress]),
    progress.map((_, index) => ["notifications/progress", "token-1", index + 1]));
});

for (const [label, meta] of [["no token", undefined], ["a token of a wrong form", { progressToken: { a: 1 } }]] as const) {
  it(`sends only comments on a held call with ${label}`, async (t) => {
    const { pending, held } = await heldStream(t, meta === undefined ? {} : { meta });
    const blocks = await readStream(await pending, 2, () => { held.answer(TOOL_RESULT); });
    assert.deepEqual(eventData(blocks.at(-1) ?? ""), { jsonrpc: "2.0", id: 1, result: TOOL_RESULT });
    assert.ok(blocks.length >= 3 && blocks.slice(0, -1).every((block) => block.startsWith(":")), blocks.join("|"));
  });
}

for (const [label, options] of [["a client that takes only JSON", { accept: { accept: "application/json" } }],
  ["a bridge with no signs of life", { config: PRIMARY }]] as const) {
  it(`answers a late result with one JSON object for ${label}`, async (t) => {
    const { pending, held } = await heldStream(t, options);
    await delay(80);
    held.answer(TOOL_RESULT);
    await answered(await pending, 1);
  });
}

it("ends the stream of a revoked call with the notice and reports the loss once", async (t) => {
  const { target, pending, held } = await heldStream(t);
  const blocks = await readStream(await pending, 1, target.revoke);
  assert.deepEqual(eventData(blocks.at(-1) ?? ""),
    { jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text: PRIMARY.callRefused }] } });
  assert.deepEqual([held.isOpen(), held.answer(TOOL_RESULT), target.lost], [false, false, [false]]);
});

it("holds a Grok call for 55 minutes with signs of life, and then ends it", async (t) => {
  const server = await listen(t, [SIGNS]);
  const target = peer(server.bind({ autoAnswer: false, holdTimeoutMs: GROK_DEFAULT_HOLD_MS }));
  await target.initialize();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = target.post(frame("tools/call", 1, { name: TOOL.name, arguments: {} }), { ...target.headers(), ...EVENTS });
  void pending.catch(() => {});
  const held = await target.firstHeld(pending);
  t.mock.timers.tick(55 * 60_000 - 1);
  assert.equal(held.isOpen(), true);
  t.mock.timers.tick(1);
  assert.equal(held.isOpen(), false);
  assert.deepEqual(target.lost, [true]);
});

it("stops the signs of life when the call ends", async (t) => {
  const stopped = t.mock.method(globalThis, "clearInterval");
  const { pending, held } = await heldStream(t);
  const blocks = await readStream(await pending, 2, () => { held.answer(TOOL_RESULT); });
  assert.ok(blocks.length >= 3);
  assert.equal(stopped.mock.callCount(), 1);
});
