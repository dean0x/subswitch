import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { PassThrough, Readable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { loadConfig } from "../../src/config.js";
import type { CursorArgv } from "../../src/cursor-runner.js";
import { cursorUsageRecordSchema } from "../../src/cursor-usage.js";
import { noopLogger } from "../../src/logger.js";
import { cursorModelLookups } from "../../src/cursor-models.js";
import { buildRoutingTable, MODEL_REGISTRY, resolveModel } from "../../src/models.js";
import { emptyAliases } from "../helpers/provider-aliases.js";
import type { LegOutcome, ProviderMessageOptions } from "../../src/provider-handler.js";
import { err, ok } from "../../src/result.js";
import { createCursorHandlerView, createProxyServer, listenServer, liveCursorDeps } from "../../src/server.js";
import { assistant, builtins, CHAT_ID, init, mcp, result, thinking, tool } from "../fixtures/cursor-events.js";
import { writeFakeCursorAgent, type FakeCursorScenario } from "../helpers/cursor-fake-agent.js";
import { buildTestDeps } from "../helpers/server-deps.js";
import { startFakeUpstream } from "./fake-upstreams.js";

const model = "cursor:composer-2.5";
const system = "Respond with fixture data.";
const tools = ["alpha", "beta", "late"].map((name) => ({ name, input_schema: { type: "object" } }));
const user = (content: unknown) => ({ role: "user", content });
const request = (prompt: string) => ({ model, max_tokens: 1024, system, tools, messages: [user(prompt)] });
const textBlock = (text: string) => ({ type: "text", text });
const mcpStart = (name: string) => tool("mcpToolCall", name, mcp(name, { name }));
const success = (text: string, sessionId = CHAT_ID) => ({ sessionId, events: [init, assistant(text), result] });
const errorBody = (type: string, message: string) => ({ type: "error", error: { type, message } });
const issue = async (response: Response, status: number, type: string, message: string) => {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("x-should-retry"), "false");
  assert.deepEqual(await response.json(), errorBody(type, message));
};
const paidRefusal = "This model is not in the Cursor base pool. To use paid models, set providers.cursor.allowPaidModels to true.";
const runFailedText = "Cursor CLI run failed. Cursor can refuse a run, for example at a usage limit. Check your Cursor account.";
const signInFailedText = "The Cursor sign-in is absent or expired. Run `agent login` in your own Terminal.";
const signInSourceText = "Cursor CLI did not use a Cursor sign-in. Run `agent login` in your own Terminal.";
const runFailed = (response: Response) => issue(response, 502, "api_error", runFailedText);
const messageSchema = z.object({ id: z.string(), content: z.array(z.looseObject({ type: z.string(),
  name: z.string().optional(), id: z.string().optional() })), usage: z.unknown(), stop_reason: z.string() });
const messageOf = async (response: Response) => messageSchema.parse(await response.json());
const sse = (body: string): Record<string, unknown>[] => body.split("\n\n").flatMap((event) => {
  const line = event.split("\n").find((row) => row.startsWith("data: "));
  return line === undefined ? [] : [JSON.parse(line.slice(6))];
});

const fixture = async (t: TestContext, scenario: FakeCursorScenario, overrides: Record<string, unknown> = {},
  files: { readonly missingEntry?: boolean; readonly unsafeState?: boolean; readonly staleWorkspace?: boolean;
    readonly allowPrepare?: () => Promise<boolean>; readonly onSnapshot?: () => void;
    readonly kimi?: Readonly<{ enabled: boolean }>; readonly auto?: boolean; readonly gemini?: Readonly<{ enabled: boolean }>; readonly authFallbacks?: Readonly<Record<string, { readonly claudeModel: string }>> } = {}) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "cursor-leg-")));
  const cleanup: (() => Promise<void>)[] = [() => rm(home, { recursive: true, force: true, maxRetries: 3 })];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
  });
  const binary = await writeFakeCursorAgent(home, scenario);
  const cache = join(home, "cache");
  const stateDir = join(cache, "subswitch");
  const entryPath = join(home, "cursor-mcp.js");
  if (!files.missingEntry) await writeFile(entryPath, "// Mock entry for the fake agent.\n");
  if (files.unsafeState) await mkdir(stateDir, { recursive: true, mode: 0o755 });
  const upstream = await startFakeUpstream((_req, res) => res.end("upstream"));
  t.after(() => upstream.close());
  const forms: CursorArgv[] = [];
  const preparedPorts: number[] = [];
  const logs: unknown[] = [];
  const makeRelay = (port?: number) => {
    const parse = (cursor: Record<string, unknown> | undefined, notEnabled?: string) => {
      const parsed = loadConfig({ configPath: "inline-test-config.json", globalConfigPath: false, env: {},
        readFile: () => JSON.stringify({ port, anthropic: { baseUrl: upstream.url }, hints: { notEnabled },
          authFallbacks: files.authFallbacks, providers: { cursor, kimi: files.kimi, gemini: files.gemini, codex: { authFile: join(home, "absent.json") } } }) });
      assert.ok(parsed.ok);
      return parsed.value;
    };
    let previousFile = parse(files.auto ? undefined : overrides);
    const deps = buildTestDeps(previousFile.config, { log: (_level, event, fields) => logs.push({ event, fields }) }, {
      providerDeps: { cursor: { prepare: async (port: number) => {
        preparedPorts.push(port);
        if (files.allowPrepare !== undefined && !await files.allowPrepare()) return err("state_folder");
        const ready = await liveCursorDeps({ binaryPath: binary, port }, { XDG_CACHE_HOME: cache, HOME: home }, home);
        if (!ready.ok) return ready;
        if (files.staleWorkspace) {
          const stale = "00000000-0000-4000-8000-000000000099";
          for (const root of ["cursor", "cursor-config"]) {
            await mkdir(join(stateDir, root, String(port), stale), { recursive: true, mode: 0o700 });
            await mkdir(join(stateDir, root, String(port === 3131 ? 3132 : 3131), stale), { recursive: true, mode: 0o700 });
          }
        }
        return ok({ stateDir, entryPath, runnerFor: () => ({ start: (form: CursorArgv) => {
          forms.push(form);
          return ready.value.runner.start(form);
        } }) });
      } } },
    });
    assert.ok(deps.ok);
    let snapshot = deps.value.initialSnapshot;
    const server = createProxyServer(deps.value, () => { files.onSnapshot?.(); return snapshot; });
    const reload = (cursor: Record<string, unknown> | undefined, notEnabled?: string) => {
      const candidate = parse(cursor, notEnabled);
      const next = deps.value.buildReloadSnapshot(candidate, previousFile, snapshot);
      assert.ok(next.ok);
      snapshot = next.value;
      previousFile = candidate;
      return snapshot;
    };
    return { server, reload, handler: deps.value.providers.cursor };
  };
  const relay = makeRelay();
  const listened = await listenServer(relay.server, 0, "127.0.0.1");
  assert.ok(listened.ok);
  const address = relay.server.address();
  assert.ok(address !== null && typeof address === "object");
  const port = address.port;
  cleanup.push(async () => {
    await relay.handler.close?.();
    await new Promise<void>((resolve) => {
      relay.server.close(() => resolve());
      relay.server.closeAllConnections();
    });
  });
  const post = (body: unknown, path = "/v1/messages", signal = AbortSignal.timeout(7000)) => fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal,
  });
  const workspaces = () => readdir(join(stateDir, "cursor", String(port)));
  const siblingWorkspaces = () => readdir(join(stateDir, "cursor", port === 3131 ? "3132" : "3131"));
  const configs = () => readdir(join(stateDir, "cursor-config", String(port)));
  const trace = async (): Promise<readonly { readonly kind: string; readonly cwd: string; readonly stdin: string;
    readonly configDir: string; readonly hasAgents: boolean }[]> =>
    (await readFile(join(home, "trace.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  const setScenario = (next: FakeCursorScenario) => writeFile(join(home, "scenario.json"), JSON.stringify(next));
  const usage = async () => {
    await relay.handler.close?.();
    const data = await readFile(join(stateDir, "cursor-usage", String(port), "cursor-usage.jsonl"), "utf8");
    return data.trim().split("\n").map((line) => cursorUsageRecordSchema.parse(JSON.parse(line)));
  };
  return { ...relay, makeRelay, post, forms, preparedPorts, logs, workspaces, siblingWorkspaces, configs, upstream, trace,
    setScenario, usage, port };
};

test("relays only text deltas, keeps the same content in both reply forms, and estimates counts locally", async (t) => {
  const events = [init, thinking("FAKE-CURSOR-HIDDEN"), assistant("delta"), assistant("duplicate", false), result];
  const relay = await fixture(t, { runs: { stream: { events }, folded: { events, sessionId: "00000000-0000-4000-8000-000000000002" } } });
  const count = await relay.post(request("count"), "/v1/messages/count_tokens");
  assert.equal(count.status, 200);
  assert.ok(z.object({ input_tokens: z.number().positive() }).safeParse(await count.json()).success);
  assert.deepEqual(relay.forms, []);
  const stream = await relay.post({ ...request("stream"), stream: true });
  assert.match(stream.headers.get("content-type") ?? "", /text\/event-stream/);
  const body = await stream.text();
  assert.match(body, /"id":"msg_cursor_[0-9a-f]{32}"/);
  assert.doesNotMatch(body, /FAKE-CURSOR-HIDDEN|duplicate|thinking/);
  const frames = sse(body);
  const delta = frames.find(({ type }) => type === "content_block_delta")?.["delta"];
  assert.deepEqual(delta, { type: "text_delta", text: "delta" });
  const folded = await relay.post({ ...request("folded"), stream: false });
  const message = await messageOf(folded);
  assert.match(message.id, /^msg_cursor_[0-9a-f]{32}$/);
  assert.deepEqual(message.content, [textBlock("delta")]);
  assert.deepEqual(message.usage, { input_tokens: 17, output_tokens: 11, cache_read_input_tokens: 23, cache_creation_input_tokens: 7 });
  assert.deepEqual(relay.forms.map(({ kind }) => kind), ["mcp-list", "status", "mcp-enable", "run", "status", "mcp-enable", "run"]);
});

test("starts one Cursor run for a paid model after explicit opt-in (TP-15)", async (t) => {
  const paidModel = "claude-opus-5-5-high";
  const relay = await fixture(t, { runs: { paid: success("paid reply") } }, { allowPaidModels: true });

  const response = await relay.post({ ...request("paid"), model: `cursor:${paidModel}` });

  assert.equal(response.status, 200);
  assert.deepEqual((await messageOf(response)).content, [textBlock("paid reply")]);
  assert.deepEqual(relay.forms.flatMap((form) => form.kind === "run" ? [form.model] : []), [paidModel]);
});

test("refuses a paid model before any CLI start when the Cursor block is empty", async (t) => {
  const relay = await fixture(t, { runs: { paid: success("paid reply") } });

  const response = await relay.post({ ...request("paid"), model: "cursor:claude-opus-5-5-high" });

  assert.deepEqual(relay.forms.map(({ kind }) => kind), []);
  await issue(response, 400, "invalid_request_error", paidRefusal);
});

for (const enabled of [false, true, undefined]) {
  test(`TP-23: Gemini state ${enabled} cannot permit a paid Cursor model`, async t => {
    const relay = await fixture(t, { runs: {} }, {}, enabled === undefined ? {} : { gemini: { enabled } });
    await issue(await relay.post({ ...request("paid"), model: "cursor:claude-opus-5-5-high" }), 400,
      "invalid_request_error", paidRefusal);
    assert.deepEqual(relay.forms, []);
  });
}

for (const [label, cursor, files] of [
  ["Kimi on", {}, { kimi: { enabled: true } }],
  ["Kimi off", {}, { kimi: { enabled: false } }],
  ["Cursor on", { enabled: true }, {}],
  ["Cursor auto", {}, { auto: true }],
] as const) {
  test(`TP-23: ${label} does not allow paid Cursor use`, async t => {
    const relay = await fixture(t, { runs: {} }, cursor, files);
    await issue(await relay.post({ ...request("paid"), model: "cursor:claude-opus-5-5-high" }), 400,
      "invalid_request_error", paidRefusal);
    assert.deepEqual(relay.forms, []);
  });
}

test("refuses a paid model with explicit opt-out before any Cursor CLI start (TP-92)", async (t) => {
  const relay = await fixture(t, { runs: {} }, { allowPaidModels: false });

  const response = await relay.post({ ...request("paid"), model: "cursor:claude-opus-5-5-high" });

  await issue(response, 400, "invalid_request_error",
    paidRefusal);
  assert.deepEqual(relay.forms, []);
});

test("refuses a paid Cursor pin at every effort without a paid opt-in", async (t) => {
  const relay = await fixture(t, { runs: {} });
  for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
    const body = { ...request("paid"), model: "cursor:claude-opus-5-5", output_config: { effort },
      allowPaidModels: true, provider: "cursor", billing: "included", verified: true };
    await issue(await relay.post(body), 400, "invalid_request_error", paidRefusal);
  }
  assert.deepEqual(relay.forms, []);
});

test("refuses the final paid ID from a Cursor alias before any CLI run (TP-23, TP-46)", async (t) => {
  const relay = await fixture(t, { runs: {} }, { aliases: { paid: "gpt-6.3-astra" } });
  const body = { ...request("paid"), model: "cursor:paid", output_config: { effort: "low" } };

  await issue(await relay.post(body), 400, "invalid_request_error", paidRefusal);
  assert.deepEqual(relay.forms, []);
});

test("bare Cursor families send the mapped CLI ID and get the fixed reply when off (TP-103, TP-105)", async (t) => {
  const relay = await fixture(t, { runs: {
    grok: success("grok reply"), composer: success("composer reply", "00000000-0000-4000-8000-000000000002"),
  } }, {}, { gemini: { enabled: false } });
  for (const name of ["grok", "composer"]) {
    const response = await relay.post({ ...request(name), model: name, output_config: { effort: "medium" } });
    assert.equal(response.status, 200);
    assert.deepEqual((await messageOf(response)).content, [textBlock(`${name} reply`)]);
  }
  const expectGeminiOff = async () => {
    const reply = await relay.post({ ...request("carbon"), model: "carbon" });
    assert.equal(reply.status, 400);
    assert.deepEqual(await reply.json(), errorBody("invalid_request_error", "Gemini is not turned on."));
  };
  await expectGeminiOff();
  relay.reload({ enabled: false });
  for (const name of ["grok", "cursor:grok"]) {
    const reply = await relay.post({ ...request(name), model: name });
    assert.equal(reply.status, 400);
    assert.deepEqual(await reply.json(), errorBody("invalid_request_error", "Cursor is not turned on."));
  }
  await expectGeminiOff();
  assert.deepEqual(relay.forms.flatMap(form => form.kind === "run" ? [form.model] : []), ["grok-4.7-medium", "composer-2.5"]);
  assert.equal(relay.upstream.requests.length, 0);
});

test("refuses a simulated paid effort from a bare Cursor family without startup (TP-23)", async t => {
  const { table } = buildRoutingTable(MODEL_REGISTRY, emptyAliases(), { cursorFamilies: true });
  const resolved = resolveModel(table, "grok");
  assert.equal(resolved.kind, "resolved");
  assert.equal(resolved.target.provider, "cursor");
  const row = cursorModelLookups.billing("grok-4.7-medium");
  assert.ok(row);
  const events: string[] = [];
  const view = createCursorHandlerView({ startup: async () => { events.push("start"); return err("binary_missing"); },
    isClosing: () => false, close: async () => {} }, { allowPaidModels: false, maxRunOutputTokens: 1024 },
  { log: (_level, event) => { events.push(event); } }, { ...cursorModelLookups,
    billing: id => id === "grok-4.7-medium" ? { ...row, billing: "paid-only" } : cursorModelLookups.billing(id) });
  const req = new IncomingMessage(new Socket());
  t.after(() => { req.socket.destroy(); });
  const res = new ServerResponse(req);
  const body = { ...request("paid effort"), model: "grok", output_config: { effort: "medium" } };
  await view.handleMessages(req, res, Buffer.alloc(0), body, resolved.target.id);
  assert.equal(res.statusCode, 400);
  assert.deepEqual(events, ["cursor_model_not_in_pool"]);
});

test("TP-123: auto Cursor refuses invalid and paid requests before two valid requests share startup", async t => {
  let allow = () => {};
  const permit = new Promise<void>(resolve => { allow = resolve; });
  let holdStartup = false;
  const relay = await fixture(t, { runs: {
    first: success("first reply"), second: success("second reply", "00000000-0000-4000-8000-000000000002"),
  } }, {}, { auto: true, allowPrepare: async () => { if (holdStartup) await permit; return true; } });

  await issue(await relay.post({ ...request("bad id"), model: "cursor:bad id" }), 400,
    "invalid_request_error", "The cursor: qualifier must name a valid Cursor model ID.");
  await issue(await relay.post({ ...request("unknown id"), model: "cursor:fixture-unknown" }), 400,
    "invalid_request_error", "Subswitch has no verified billing for this Cursor model.");
  await issue(await relay.post({ ...request("bad body"), max_tokens: 0 }), 400,
    "invalid_request_error", "The request is not a valid Cursor Messages request.");
  await issue(await relay.post({ ...request("paid"), model: "cursor:claude-opus-5-5-high" }), 400,
    "invalid_request_error", paidRefusal);
  assert.deepEqual(relay.preparedPorts, []);
  assert.deepEqual(relay.forms, []);
  await assert.rejects(relay.workspaces(), { code: "ENOENT" });

  let received = () => {};
  const uploads = new Promise<void>(resolve => { received = resolve; });
  let remaining = 2;
  relay.server.on("request", req => req.once("end", () => { if (--remaining === 0) received(); }));
  holdStartup = true;
  const replies = Promise.all([relay.post(request("first")), relay.post(request("second"))]);
  try {
    await Promise.race([uploads, replies.then(() => assert.fail("Replies arrived before startup"))]);
    await setImmediate();
    assert.deepEqual(relay.preparedPorts, [relay.port]);
    assert.deepEqual(relay.forms, []);
  } finally {
    allow();
    await replies.catch(() => {});
  }
  const responses = await replies;
  assert.deepEqual(responses.map(reply => reply.status), [200, 200]);
  assert.deepEqual(await Promise.all(responses.map(async reply => (await messageOf(reply)).content)),
    [[textBlock("first reply")], [textBlock("second reply")]]);
  assert.deepEqual(relay.preparedPorts, [relay.port]);
});

test("keeps both captured limits when Cursor turns off and back on before startup", async (t) => {
  let capture = (): void => {};
  const captured = new Promise<void>((resolve) => { capture = resolve; });
  const chunks = ["a".repeat(200), "b".repeat(200), "c".repeat(200)] as const;
  const capped = { events: [init, ...chunks.map((text) => assistant(text))], hold: true };
  const relay = await fixture(t, { runs: { old: capped, new: capped } },
    { allowPaidModels: true, maxRunOutputTokens: 100, maxConcurrentRuns: 1 }, {
      onSnapshot: capture,
    });
  const paidModel = "cursor:claude-opus-5-5-high";
  const raw = JSON.stringify({ ...request("old"), model: paidModel });
  const pending = new PassThrough();
  const options = { method: "POST", signal: AbortSignal.timeout(5000), redirect: "error", duplex: "half",
    headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(raw)) },
    body: Readable.toWeb(pending) } as const;
  const reply = fetch(`http://127.0.0.1:${relay.port}/v1/messages`, options);
  void reply.catch(() => {});
  try {
    pending.write(raw.slice(0, 1));
    await Promise.race([captured, reply.then(() => assert.fail("The body is incomplete"))]);
    relay.reload({ enabled: false }, "Ask about {id}.");
    const off = await relay.post({ ...request("off"), model: paidModel });
    assert.equal(off.status, 400);
    assert.deepEqual(await off.json(), errorBody("invalid_request_error", "Cursor is not turned on. Ask about cursor."));
    const next = relay.reload({ allowPaidModels: false, maxRunOutputTokens: 50, maxConcurrentRuns: 1, binaryPath: "/unused/fixture" });
    assert.equal(next.config.providers.cursor.binaryPath, "/unused/fixture");
    assert.deepEqual(relay.preparedPorts, []);
    await issue(await relay.post({ ...request("new"), model: paidModel }), 400, "invalid_request_error",
      paidRefusal);
    const count = await relay.post({ ...request("new"), model: paidModel }, "/v1/messages/count_tokens");
    assert.equal(count.status, 200);
    assert.ok(z.object({ input_tokens: z.number().positive() }).safeParse(await count.json()).success);
    assert.deepEqual(relay.forms, []);
    assert.deepEqual(relay.preparedPorts, []);
    const newResponse = await relay.post(request("new"));
    assert.equal(newResponse.status, 200);
    const newReply = await messageOf(newResponse);
    assert.equal(newReply.stop_reason, "max_tokens");
    assert.deepEqual(newReply.content, [textBlock(chunks[0])]);
    assert.partialDeepStrictEqual(newReply.usage, { output_tokens: 50 });
    pending.end(raw.slice(1));
    const oldResponse = await reply;
    assert.equal(oldResponse.status, 200);
    const oldReply = await messageOf(oldResponse);
    assert.equal(oldReply.stop_reason, "max_tokens");
    assert.deepEqual(oldReply.content, [textBlock(chunks.slice(0, 2).join(""))]);
    assert.partialDeepStrictEqual(oldReply.usage, { output_tokens: 100 });
    assert.deepEqual(relay.preparedPorts, [relay.port]);
  } finally {
    pending.destroy();
  }
});

test("refuses invalid and unpaid Cursor requests and estimates tokens without a startup call", async () => {
  let starts = 0;
  const view = createCursorHandlerView({ startup: () => { starts++; return Promise.resolve(err("binary_missing")); },
    isClosing: () => false, close: async () => {} }, { allowPaidModels: false, maxRunOutputTokens: 1024 }, noopLogger);
  const req = new IncomingMessage(new Socket());
  try {
    const bad = new ServerResponse(req);
    await view.handleMessages(req, bad, Buffer.alloc(0), { ...request("invalid"), max_tokens: 0 }, "composer-2.5");
    const unpaid = new ServerResponse(req);
    const paid = { ...request("paid"), model: "cursor:claude-opus-5-5" };
    await view.handleMessages(req, unpaid, Buffer.alloc(0), paid, "claude-opus-5-5");
    const count = new ServerResponse(req);
    await view.handleCountTokens(req, count, Buffer.from(JSON.stringify(paid)));

    assert.deepEqual({ invalid: bad.statusCode, unpaid: unpaid.statusCode, count: count.statusCode, starts },
      { invalid: 400, unpaid: 400, count: 200, starts: 0 });
  } finally { req.socket.destroy(); }
});

test("bounds the wait for a Cursor record that does not start in time", async (t) => {
  const start = new AbortController();
  const relay = await fixture(t, { runs: {} }, { requestTimeoutMs: 100 }, {
    allowPrepare: async () => { await delay(2000, undefined, { signal: start.signal }).catch(() => {}); return false; },
  });
  try {
    const reply = await Promise.race([relay.post(request("wait")),
      delay(1000, undefined, { ref: false }).then(() => assert.fail("Cursor startup did not time out"))]);
    await issue(reply, 504, "api_error",
      "Subswitch timed out while it prepared Cursor. Subswitch tries the start again on the next valid request after 30 seconds.");
    assert.deepEqual(relay.forms, []);
  } finally {
    start.abort();
  }
});

test("returns the exact outcome from the Cursor core (TP-63)", async () => {
  const outcome: LegOutcome = { kind: "sign_in_failed", reason: "upstream_auth",
    error: { kind: "auth", message: "Fixture sign-in failure" } };
  const options: ProviderMessageOptions = { handOff: { mode: "take" } };
  const startup = Promise.resolve(ok({
    async handlePrepared(_res: ServerResponse, _request: unknown, received?: ProviderMessageOptions) {
      assert.equal(received, options);
      return outcome;
    },
  }));
  const view = createCursorHandlerView({ startup: () => startup, isClosing: () => false, close: async () => {} },
    { allowPaidModels: true, maxRunOutputTokens: 1024 }, noopLogger);
  const req = new IncomingMessage(new Socket());
  try {
    assert.equal(await view.handleMessages(req, new ServerResponse(req), Buffer.alloc(0), request("fixture"), "composer-2.5", options), outcome);
  } finally { req.socket.destroy(); }
});

test("releases a closed response before the Cursor record is ready", async (t) => {
  const start = new AbortController();
  t.after(() => start.abort());
  const relay = await fixture(t, { runs: {} }, {}, {
    allowPrepare: async () => { await delay(2000, undefined, { signal: start.signal }).catch(() => {}); return false; },
  });
  const req = new IncomingMessage(new Socket());
  const res = new ServerResponse(req);
  const parsed = request("disconnect");
  const waiting = relay.handler.handleMessages(req, res, Buffer.from(JSON.stringify(parsed)), parsed, "composer-2.5");
  try {
    res.emit("close");
    await Promise.race([waiting, delay(500, undefined, { ref: false }).then(() => assert.fail("The response still waits for startup"))]);
    assert.deepEqual(relay.forms, []);
  } finally {
    start.abort();
    req.socket.destroy();
    await waiting;
  }
});

test("closes the original registry once after a snapshot turns Cursor off", async (t) => {
  const relay = await fixture(t, { runs: { first: success("reply") } });
  assert.equal((await messageOf(await relay.post(request("first")))).stop_reason, "end_turn");
  assert.equal((await relay.workspaces()).length, 1);
  relay.reload({ enabled: false });
  assert.equal((await relay.workspaces()).length, 1);
  const close = relay.handler.close?.();
  assert.ok(close);
  assert.equal(relay.handler.close?.(), close);
  await close;
  assert.deepEqual(await relay.workspaces(), []);
  assert.deepEqual(await relay.configs(), ["cli"]);
  assert.deepEqual((await relay.usage()).map(({ outcome }) => outcome), ["end_turn"]);
});

test("refuses a prompt over the echo cap before any Cursor CLI start", async (t) => {
  const relay = await fixture(t, { runs: {} });

  const response = await relay.post(request('"'.repeat(2 * 1024 * 1024)));

  await issue(response, 400, "invalid_request_error", "The request exceeds a Cursor input size limit.");
  assert.deepEqual(relay.forms, []);
});

test("refuses an unknown model exit without sending stderr or falling back", async (t) => {
  const relay = await fixture(t, { runs: { unknown: { exit: 1, stderr: "Cannot use this model: composer-2.5. Available models: FAKE-CURSOR-STDERR" } } });
  await issue(await relay.post(request("unknown")), 400, "invalid_request_error", "Cursor CLI does not know this model.");
  assert.equal(relay.upstream.requests.length, 0);
  assert.doesNotMatch(JSON.stringify(relay.logs), /FAKE-CURSOR-STDERR/);
});

const signInStderr = "You are not logged in.\nFAKE-CURSOR-STDERR";
const usageRefusal = "You have reached your usage limit. FAKE-CURSOR-USAGE";

test("returns the fixed 502 for a Cursor usage refusal on stderr", async t => {
  const relay = await fixture(t, { runs: { refused: { exit: 1, stderr: usageRefusal } } });
  await runFailed(await relay.post(request("refused")));
  assert.match(JSON.stringify(relay.logs), /"event":"cursor_run_failed"/);
  assert.doesNotMatch(JSON.stringify(relay.logs), /FAKE-CURSOR-USAGE/);
  assert.equal(relay.upstream.requests.length, 0);
});

test("passes a Cursor refusal in assistant text to the client unchanged", async t => {
  const relay = await fixture(t, { runs: { refused: success(usageRefusal) } });
  const reply = await relay.post(request("refused"));
  assert.equal(reply.status, 200);
  assert.deepEqual((await messageOf(reply)).content, [textBlock(usageRefusal)]);
  assert.doesNotMatch(JSON.stringify(relay.logs), /FAKE-CURSOR-USAGE/);
});

for (const [label, stderr] of [
  ["signed out", signInStderr],
  ["authentication required", "Authentication required. Please run 'agent login' first.\nFAKE-CURSOR-STDERR"],
  ["unauthorized", "Error: Unauthorized\nFAKE-CURSOR-STDERR"],
] as const) {
  test(`returns a local sign-in error for ${label} on exit 1 even with a fallback row`, async t => {
    const relay = await fixture(t, { runs: { refused: { exit: 1, stderr } } }, {}, {
      authFallbacks: { [model]: { claudeModel: "opus" } },
    });
    await issue(await relay.post(request("refused")), 401, "authentication_error", signInFailedText);
    const logs = JSON.stringify(relay.logs);
    assert.match(logs, /"event":"cursor_sign_in_failed"/);
    // The fallback route logs the catalog ID, not the qualified request name.
    assert.match(logs, /"model":"composer-2\.5"/);
    assert.doesNotMatch(logs, /FAKE-CURSOR-STDERR/);
    assert.equal(relay.upstream.requests.length, 0);
    assert.deepEqual(await relay.workspaces(), []);
  });
}

for (const [label, stderr] of [
  ["an upgrade prompt", "You have reached your usage limit. Log in to upgrade your plan."],
  ["an API key mention", "Usage limit reached for your API key."],
] as const) {
  test(`returns the general Cursor run error for a usage refusal with ${label}`, async t => {
    const relay = await fixture(t, { runs: { refused: { exit: 1, stderr: `${stderr}\nFAKE-CURSOR-STDERR` } } });
    await runFailed(await relay.post(request("refused")));
    const logs = JSON.stringify(relay.logs);
    assert.match(logs, /"event":"cursor_run_failed"/);
    assert.doesNotMatch(logs, /cursor_sign_in_failed|FAKE-CURSOR-STDERR/);
    assert.equal(relay.upstream.requests.length, 0);
  });
}

const signedOutText = "The Cursor sign-in is absent. Run `agent login` in your own Terminal.";
const signInUnknownText = "Subswitch could not verify the Cursor sign-in.";
const cursorFallback = { [model]: { claudeModel: "opus" } };

for (const authFallbacks of [{}, cursorFallback]) {
  test(`refuses a signed-out Cursor workspace ${Object.keys(authFallbacks).length === 0 ? "without" : "with"} a fallback row`, async t => {
    const relay = await fixture(t, { status: { stdout: "Not logged in\n" }, neutralStatus: { stdout: "Logged in\n" } }, {}, { authFallbacks });
    await issue(await relay.post(request("not for the CLI")), 401, "authentication_error", signedOutText);
    assert.deepEqual((await relay.trace()).map(({ kind, stdin, hasAgents }) => [kind, stdin, hasAgents]),
      [["list", "", false], ["status", "", false]]);
    assert.equal(relay.upstream.requests.length, 0);
    assert.deepEqual(await relay.workspaces(), []);
    assert.deepEqual(await relay.configs(), ["cli"]);
  });
}

for (const [name, status] of [
  ["oversize output", { stdout: `Logged in\n${"x".repeat(4096)}` }],
  ["garbled text", { stdout: "FAKE-CURSOR-UNEXPECTED", stderr: "Logged in\n" }],
  ["a nonzero exit", { stdout: "Logged in\n", exit: 1 }],
] as const) {
  test(`keeps ${name} from Cursor status local even with a fallback row`, async t => {
    const relay = await fixture(t, { status }, {}, { authFallbacks: cursorFallback });
    await issue(await relay.post(request("not for the CLI")), 503, "api_error", signInUnknownText);
    assert.deepEqual(relay.forms.map(({ kind }) => kind), ["mcp-list", "status"]);
    assert.equal((await relay.trace()).find(row => row.kind === "status")?.stdin, "");
    assert.equal(relay.upstream.requests.length, 0);
    assert.doesNotMatch(JSON.stringify(relay.logs), /FAKE-CURSOR-UNEXPECTED/);
    assert.deepEqual(await relay.workspaces(), []);
  });
}

test("checks the same Cursor workspace again on resume and refuses a new sign-out", async t => {
  const runs = { first: success("answer"), next: success("again") };
  const relay = await fixture(t, { runs });
  const first = request("first");
  const response = await relay.post(first);
  assert.equal(response.status, 200);
  const answer = { role: "assistant", content: (await messageOf(response)).content };
  const follow = { ...first, messages: [...first.messages, answer, user("next")] };
  await relay.setScenario({ runs, neutralStatus: { stdout: "Logged in\n" }, status: { stdout: "Not logged in\n" } });
  await issue(await relay.post(follow), 401, "authentication_error", signedOutText);
  const trace = (await relay.trace()).filter(row => row.kind === "status" || row.kind === "-p");
  assert.deepEqual(trace.map(row => [row.kind, row.stdin]), [["status", ""], ["-p", "first"], ["status", ""]]);
  assert.equal(new Set(trace.map(row => row.cwd)).size, 1);
  assert.equal(new Set(trace.map(row => row.configDir)).size, 1);
  assert.equal(trace[0]?.hasAgents, false);
  await relay.setScenario({ runs });
  const next = await relay.post(follow);
  assert.equal(next.status, 200);
  assert.deepEqual((await messageOf(next)).content, [textBlock("again")]);
});

for (const [label, run] of [
  ["after stdout", { events: [init], exit: 1 }],
  ["on exit 0", { exit: 0 }],
] as const) {
  test(`does not classify stderr as a sign-in error ${label}`, async t => {
    const relay = await fixture(t, { runs: { refused: { ...run, stderr: signInStderr } } });
    await runFailed(await relay.post(request("refused")));
    assert.doesNotMatch(JSON.stringify(relay.logs), /cursor_sign_in_failed|FAKE-CURSOR-STDERR/);
  });
}

for (const [label, event, expectedStatus, expectedType, message] of [
  ["non-UUID init", { ...init, session_id: "FAKE-CURSOR-INVALID-ID" }, 502, "api_error", runFailedText],
  ["non-login init", { ...init, apiKeySource: "FAKE-CURSOR-NOT-LOGIN" }, 401, "authentication_error", signInSourceText],
  ["unexpected built-in result", tool("readToolCall", "read", {}, { success: "FAKE-CURSOR-TOOL-CANARY" }), 502, "api_error", "Cursor CLI returned an unexpected built-in tool result."],
] as const) {
  test(`stops a run on ${label} and removes its workspace`, async (t) => {
    const events = label === "unexpected built-in result" ? [init, tool("readToolCall", "read"), event] : [event];
    const relay = await fixture(t, { runs: { stop: { events, hold: true } } });
    await issue(await relay.post(request("stop")), expectedStatus, expectedType, message);
    assert.equal((await relay.trace()).filter(({ kind }) => kind === "term").length, 1);
    assert.deepEqual(await relay.workspaces(), []);
    assert.deepEqual(await relay.configs(), ["cli"]);
    assert.equal(relay.upstream.requests.length, 0);
    assert.ok(relay.logs.some((entry) => JSON.stringify(entry).includes(label === "non-login init" ? "cursor_sign_in_source" :
      label === "non-UUID init" ? "cursor_run_failed" : "cursor_builtin_result_not_denied")));
    assert.doesNotMatch(JSON.stringify(relay.logs), /FAKE-CURSOR|00000000-0000-4000/);
    const [row] = await relay.usage();
    assert.equal(row?.source, "estimate");
    assert.ok((row?.inputTokens ?? 0) > 8000);
  });
}

test("continues after a denied built-in result", async (t) => {
  const { kind, denial } = builtins[0];
  const relay = await fixture(t, { runs: { denied: { events: [init, tool(kind, "read"), tool(kind, "read", {}, denial), assistant("allowed"), result] } } });
  const response = await relay.post(request("denied"));
  assert.equal(response.status, 200);
  assert.deepEqual((await messageOf(response)).content, [textBlock("allowed")]);
  assert.equal((await relay.trace()).filter(({ kind: k }) => k === "term").length, 0);
});

test("refuses unsafe startup state before any CLI start", async (t) => {
  const relay = await fixture(t, {}, {}, { unsafeState: true });
  await issue(await relay.post(request("state")), 503, "api_error",
    "Subswitch could not use a private Cursor state folder. Subswitch tries the start again on the next valid request after 30 seconds.");
  assert.deepEqual(relay.forms, []);
});

test("refuses a missing MCP entry and starts no chat", async (t) => {
  const relay = await fixture(t, {}, {}, { missingEntry: true });
  await issue(await relay.post(request("entry")), 503, "api_error", "The Cursor MCP entry is missing. Use a built Subswitch package.");
  assert.deepEqual(relay.forms.map(({ kind }) => kind), ["mcp-list"]);
  assert.deepEqual(await relay.workspaces(), []);
});

for (const [label, list, timeout] of [
  ["failed", { exit: 1 }, 3000], ["over cap", { stdout: "x".repeat(65537) }, 3000],
  ["timed-out", { hold: true }, 600],
] as const) {
  test(`refuses a ${label} MCP list before it creates a workspace`, async (t) => {
    const relay = await fixture(t, { list }, { requestTimeoutMs: timeout });
    await issue(await relay.post(request("list")), 503, "api_error", "Cursor CLI could not complete its MCP checks.");
    assert.deepEqual(relay.forms.map(({ kind }) => kind), ["mcp-list"]);
    assert.deepEqual(await relay.workspaces(), []);
  });
}

test("refuses a new chat when MCP enable fails and removes its workspace", async (t) => {
  const relay = await fixture(t, { enable: { exit: 1 }, runs: { enable: success("unexpected reply") } });
  await issue(await relay.post(request("enable")), 503, "api_error", "Cursor CLI could not complete its MCP checks.");
  assert.deepEqual(relay.forms.map(({ kind }) => kind), ["mcp-list", "status", "mcp-enable"]);
  assert.deepEqual(await relay.workspaces(), []);
});

describe("Cursor prompt-free command deadlines", { concurrency: 2 }, () => {
  test("keeps a status timeout local even with a fallback row", async t => {
    const relay = await fixture(t, { status: { hold: true } }, {}, { authFallbacks: cursorFallback });
    await issue(await relay.post(request("not for the CLI")), 503, "api_error", signInUnknownText);
    assert.deepEqual((await relay.trace()).map(({ kind, stdin }) => [kind, stdin]),
      [["list", ""], ["status", ""], ["term", undefined]]);
    assert.equal(relay.upstream.requests.length, 0);
    assert.deepEqual(await relay.workspaces(), []);
  });

  test("stops the MCP list child at its own deadline", { timeout: 14_000 }, async (t) => {
    const relay = await fixture(t, { list: { hold: true } }, { requestTimeoutMs: 12_000 });
    const reply = await relay.post(request("list"), undefined, AbortSignal.timeout(13_000));
    await issue(reply, 503, "api_error", "Cursor CLI could not complete its MCP checks.");
    assert.deepEqual(relay.forms.map(({ kind }) => kind), ["mcp-list"]);
    assert.deepEqual(await relay.workspaces(), []);
    for (let i = 0; i < 50 && (await relay.trace()).length < 2; i++) await delay(20);
    assert.deepEqual((await relay.trace()).map(({ kind }) => kind), ["list", "term"]);
  });
});

test("does not sweep another relay's live workspace when the port is busy", async (t) => {
  const relay = await fixture(t, { runs: { owner: success("owner") } }, {}, { staleWorkspace: true });
  const owner = await relay.post(request("owner"));
  assert.equal(owner.status, 200);
  await owner.text();
  const original = await relay.workspaces();
  assert.equal(original.length, 1);
  assert.deepEqual(await relay.siblingWorkspaces(), ["00000000-0000-4000-8000-000000000099"]);
  const second = relay.makeRelay(relay.port);
  const bind = await listenServer(second.server, relay.port, "127.0.0.1");
  await second.handler.close?.();
  assert.ok(!bind.ok && bind.error.code === "EADDRINUSE");
  assert.deepEqual(relay.preparedPorts, [relay.port]);
  assert.deepEqual(await relay.workspaces(), original);
  assert.deepEqual((await relay.configs()).sort(), [...original, "cli"].sort());
});

test("returns one tool call in a window, stops the group, and records estimated usage", async (t) => {
  const relay = await fixture(t, { runs: { one: { events: [init, mcpStart("alpha")], hold: true } } });
  const response = await relay.post(request("one"));
  assert.equal(response.status, 200);
  const message = await messageOf(response);
  assert.equal(message.stop_reason, "tool_use");
  assert.equal(message.content.length, 1);
  assert.match(message.content[0]?.id ?? "", /^toolu_[0-9a-f]{32}$/);
  assert.deepEqual(message.content[0], { type: "tool_use", id: message.content[0]?.id, name: "alpha", input: { name: "alpha" } });
  assert.equal((await relay.trace()).filter(({ kind }) => kind === "term").length, 1);
  const rows = await relay.usage();
  const bytes = Buffer.byteLength("one" + system + JSON.stringify(tools));
  assert.deepEqual(rows.map(({ source, outcome, inputTokens }) => ({ source, outcome, inputTokens })),
    [{ source: "estimate", outcome: "tool_use", inputTokens: 8000 + Math.ceil(bytes / 4) }]);
});

test("rejects a tool run that exits before the relay stops it", async (t) => {
  const relay = await fixture(t, { runs: { early: { events: [init, mcpStart("alpha")], exit: 1 } } }, { toolCallWindowMs: 2000 });
  await runFailed(await relay.post(request("early")));
  assert.deepEqual(await relay.workspaces(), []);
  assert.deepEqual((await relay.usage()).map(({ outcome, source }) => [outcome, source]), [["error", "estimate"]]);
});

test("resumes ordered tool results and reports late sibling names as not run", async (t) => {
  const relay = await fixture(t, { runs: {
    pair: { events: [init, mcpStart("alpha"), mcpStart("beta")], hold: true, onTerm: [mcpStart("late")] },
    after: success("resumed"),
  } });
  const first = request("pair");
  const response = await relay.post(first);
  assert.equal(response.status, 200);
  const message = await messageOf(response);
  assert.equal(message.stop_reason, "tool_use");
  assert.deepEqual(message.content.map((block) => block.name), ["alpha", "beta"]);
  const results = message.content.map((block) =>
    ({ type: "tool_result", tool_use_id: block.id, content: `result-${block.name}` }));
  const resumed = await relay.post({ ...first, messages: [...first.messages,
    { role: "assistant", content: message.content }, user([...results, textBlock("after")])] });
  assert.equal(resumed.status, 200);
  assert.deepEqual((await messageOf(resumed)).content, [textBlock("resumed")]);
  const runs = (await relay.trace()).filter(({ kind }) => kind === "-p");
  assert.equal(runs.length, 2);
  assert.equal(runs[0]?.cwd, runs[1]?.cwd);
  const lines = runs[1]?.stdin.split("\n") ?? [];
  assert.deepEqual(lines.slice(0, 2).map((line) => JSON.parse(line)), results);
  assert.match(lines[2] ?? "", /late.*did not run/);
  assert.equal(lines[3], "after");
  const resumeForm = relay.forms.at(-1);
  assert.ok(resumeForm?.kind === "run" && resumeForm.resume === CHAT_ID);
  assert.equal(relay.forms.filter(({ kind }) => kind === "mcp-enable").length, 1);
});

test("passes a call that breaks the tool schema to the client unchanged and its error result back to the CLI", async (t) => {
  const relay = await fixture(t, { runs: {
    "bad-read": { events: [init, tool("mcpToolCall", "bad-read", mcp("Read", { path: "/fixture/package.json" }))], hold: true },
    after: success("retried"),
  } });
  const read = { name: "Read", input_schema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] } };
  const first = { ...request("bad-read"), tools: [read] };
  const response = await relay.post(first);
  assert.equal(response.status, 200);
  const message = await messageOf(response);
  assert.equal(message.stop_reason, "tool_use");
  assert.deepEqual(message.content.map(({ name, input }) => ({ name, input })), [{ name: "Read", input: { path: "/fixture/package.json" } }]);
  const failure = { type: "tool_result", tool_use_id: message.content[0]?.id, is_error: true,
    content: "<tool_use_error>InputValidationError: The required parameter `file_path` is missing</tool_use_error>" };
  const resumed = await relay.post({ ...first, messages: [...first.messages,
    { role: "assistant", content: message.content }, user([failure, textBlock("after")])] });
  assert.equal(resumed.status, 200);
  assert.deepEqual((await messageOf(resumed)).content, [textBlock("retried")]);
  const runs = (await relay.trace()).filter(({ kind }) => kind === "-p");
  assert.equal(runs.length, 2);
  const [line] = runs[1]?.stdin.split("\n") ?? [];
  assert.deepEqual(JSON.parse(line ?? ""), failure);
});

test("PROVIDER-ISOLATION Cursor: client thinking and headers do not reach the CLI", async (t) => {
  const relay = await fixture(t, { runs: { open: success("answer"), next: success("again") } });
  const headers = { "content-type": "application/json", authorization: "Bearer isolation-client-bearer",
    "x-api-key": "isolation-client-key", "anthropic-beta": "isolation-client-beta" };
  const send = (body: unknown) => fetch(`http://127.0.0.1:${relay.port}/v1/messages`,
    { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(7000) });
  const first = request("open");
  const response = await send(first);
  assert.equal(response.status, 200);
  const answer = { role: "assistant", content: [
    { type: "thinking", thinking: "isolation-private-thought", signature: "isolation-private-signature" },
    { type: "redacted_thinking", data: "isolation-private-redacted" },
    ...(await messageOf(response)).content] };
  const resumed = await send({ ...first, messages: [...first.messages, answer, user("next")] });
  assert.equal(resumed.status, 200);
  assert.deepEqual((await messageOf(resumed)).content, [textBlock("again")]);
  assert.equal(relay.upstream.requests.length, 0);
  const runs = (await relay.trace()).filter(({ kind }) => kind === "-p");
  assert.equal(runs.length, 2);
  const seen = JSON.stringify(await relay.trace()) + await readFile(join(runs[0]?.cwd ?? "", "AGENTS.md"), "utf8");
  assert.doesNotMatch(seen, /isolation-(?:private|client)/);
});

test("starts a new chat from user and later system messages and resumes it", async (t) => {
  const reminder = "<system-reminder>context</system-reminder>";
  const system = (content: unknown) => ({ role: "system", content });
  const relay = await fixture(t, { runs: { after: success("answer"), late: success("again") } });
  const first = { ...request("open"), messages: [user([textBlock(reminder)]), user("open"), system("after")] };
  const response = await relay.post(first);
  assert.equal(response.status, 200);
  const answer = { role: "assistant", content: (await messageOf(response)).content };
  const resumed = await relay.post({ ...first, messages: [...first.messages, answer, user("next"), system([textBlock("late")])] });
  assert.equal(resumed.status, 200);
  assert.deepEqual((await messageOf(resumed)).content, [textBlock("again")]);
  const runs = (await relay.trace()).filter(({ kind }) => kind === "-p");
  assert.deepEqual(runs.map(({ stdin }) => stdin.split("\n")), [[reminder, "open", "after"], ["next", "late"]]);
  assert.equal(runs[0]?.cwd, runs[1]?.cwd);
  const forms = relay.forms.filter((form) => form.kind === "run");
  assert.ok(forms[1]?.kind === "run" && forms[1].resume === CHAT_ID);
});

test("rejects histories that do not match after an edit, rewind, or relay restart", async (t) => {
  const relay = await fixture(t, { runs: { first: success("answer") } });
  const first = request("first");
  const response = await relay.post(first);
  assert.equal(response.status, 200);
  const answer = { role: "assistant", content: (await messageOf(response)).content };
  const historyError = (reply: Response) => issue(reply, 400, "invalid_request_error",
    "The conversation history does not match an active Cursor session. Start a new session, or use /compact.");
  const follow = (head: readonly unknown[]) => ({ ...first, messages: [...head, user("next")] });
  await historyError(await relay.post(follow([user("edited"), answer])));
  await relay.handler.close?.();
  const restarted = await fixture(t, {});
  await historyError(await restarted.post(follow([...first.messages, answer])));
  assert.deepEqual(restarted.forms, []);
  assert.equal(relay.forms.filter(({ kind }) => kind === "run").length, 1);
});

test("keeps equal histories in different chats and refuses to resume either", async (t) => {
  const relay = await fixture(t, { runs: { same: { ...success("same answer"), workspaceSession: true } } });
  const first = request("same");
  const a = await relay.post(first);
  assert.equal(a.status, 200);
  const aReply = await messageOf(a);
  const b = await relay.post(first);
  assert.equal(b.status, 200);
  assert.deepEqual((await messageOf(b)).content, aReply.content);
  const runs = relay.forms.filter((form) => form.kind === "run");
  assert.equal(runs.length, 2);
  assert.notEqual(runs[0]?.workspace.cwd, runs[1]?.workspace.cwd);
  assert.ok(runs.every((run) => run.resume === undefined));
  await issue(await relay.post({ ...first, messages: [...first.messages, { role: "assistant", content: aReply.content }, user("next")] }),
    400, "invalid_request_error", "The Cursor session can not resume. Start a new session, or use /compact.");
});

test("releases a busy chat's slot and bounds concurrent runs in distinct workspaces", async (t) => {
  const relay = await fixture(t, { runs: {
    first: success("first"), busy: { events: [init, assistant("busy-only")], hold: true },
    other: { events: [init, assistant("other-only")], sessionId: "00000000-0000-4000-8000-000000000002", hold: true },
  } }, { maxConcurrentRuns: 2 });
  const first = request("first");
  const initial = await relay.post(first);
  assert.equal(initial.status, 200);
  const content = (await messageOf(initial)).content;
  const follow = { ...first, messages: [...first.messages, { role: "assistant", content }, user("busy")], stream: true };
  const controller = new AbortController();
  t.after(() => controller.abort());
  const busy = await relay.post(follow, undefined, controller.signal);
  assert.equal(busy.status, 200);
  await issue(await relay.post(follow), 429, "rate_limit_error", "The Cursor session already has a request in progress.");
  const other = await relay.post({ ...request("other"), stream: true }, undefined, controller.signal);
  assert.equal(other.status, 200);
  await issue(await relay.post(request("over")), 429, "rate_limit_error", "Cursor CLI has reached the providers.cursor.maxConcurrentRuns limit.");
  const busyText = await busy.body?.getReader().read();
  const otherText = await other.body?.getReader().read();
  assert.match(Buffer.from(busyText?.value ?? []).toString(), /busy-only/);
  assert.match(Buffer.from(otherText?.value ?? []).toString(), /other-only/);
  assert.doesNotMatch(Buffer.from(busyText?.value ?? []).toString(), /other-only/);
  assert.doesNotMatch(Buffer.from(otherText?.value ?? []).toString(), /busy-only/);
  const runs = relay.forms.filter((form) => form.kind === "run");
  assert.equal(runs.length, 3);
  assert.notEqual(runs[1]?.workspace.cwd, runs[2]?.workspace.cwd);
  controller.abort();
});

test("runs two new chats at once in separate workspaces", { timeout: 8000 }, async (t) => {
  const relay = await fixture(t, { runs: {
    left: { events: [init, assistant("left-only")], hold: true },
    right: { events: [init, assistant("right-only")], hold: true },
  } }, { maxConcurrentRuns: 2 });
  const controller = new AbortController();
  t.after(() => controller.abort());
  const responses = await Promise.all(["left", "right"].map((side) =>
    relay.post({ ...request(side), stream: true }, undefined, controller.signal)));
  assert.deepEqual(responses.map(({ status }) => status), [200, 200]);
  assert.equal((await relay.workspaces()).length, 2);
  for (const [index, side] of ["left", "right"].entries()) {
    const reader = responses[index]?.body?.getReader();
    let body = "";
    for (let i = 0; i < 30 && !body.includes(`${side}-only`); i++) {
      const part = await reader?.read();
      if (!part || part.done) break;
      body += Buffer.from(part.value).toString();
    }
    assert.ok(body.includes(`${side}-only`));
    assert.ok(!body.includes(`${side === "left" ? "right" : "left"}-only`));
  }
  controller.abort();
});

for (const [label, limits] of [["total", { requestTimeoutMs: 800 }], ["idle", { streamIdleTimeoutMs: 400 }]] as const) {
  test(`stops the group at the ${label} timeout and records the attempt`, async (t) => {
    const relay = await fixture(t, { runs: { timeout: { events: [init], hold: true } } }, limits);
    await issue(await relay.post(request("timeout")), 504, "api_error", "Cursor CLI timed out.");
    assert.deepEqual(await relay.workspaces(), []);
    const rows = await relay.usage();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.source, "estimate");
    assert.equal(rows[0]?.outcome, "error");
    assert.equal((await relay.trace()).filter(({ kind }) => kind === "term").length, 1);
  });
}

test("does not take a slot or start a CLI process for an already closed response", async (t) => {
  const relay = await fixture(t, { runs: { good: success("good") } }, { maxConcurrentRuns: 1 });
  for (const closed of ["ended", "destroyed"]) {
    const req = new IncomingMessage(new Socket());
    const res = new ServerResponse(req);
    if (closed === "ended") res.end();
    else res.destroy();
    const input = request("bad");
    await relay.handler.handleMessages(req, res, Buffer.from(JSON.stringify(input)), input, "composer-2.5");
    assert.deepEqual(relay.forms, []);
  }
  const response = await relay.post(request("good"));
  assert.equal(response.status, 200);
  await response.text();
});

test("removes a cancelled new chat and records one stopped run", { timeout: 8000 }, async (t) => {
  const relay = await fixture(t, { runs: { cancel: { events: [init, assistant("started")], hold: true } } });
  const controller = new AbortController();
  t.after(() => controller.abort());
  const response = await relay.post({ ...request("cancel"), stream: true }, undefined, controller.signal);
  assert.equal(response.status, 200);
  controller.abort();
  for (let i = 0; i < 50 && (await relay.workspaces()).length > 0; i++) await delay(20);
  assert.deepEqual(await relay.workspaces(), []);
  assert.deepEqual(await relay.configs(), ["cli"]);
  assert.equal((await relay.trace()).filter(({ kind }) => kind === "term").length, 1);
  assert.deepEqual((await relay.usage()).map(({ source, outcome }) => [source, outcome]), [["estimate", "stopped"]]);
});

test("stops a new chat at max_tokens and removes both workspace folders", async (t) => {
  const relay = await fixture(t, { runs: { capped: { events: [init, assistant("0123456789")], hold: true } } }, { maxRunOutputTokens: 2 });
  const response = await relay.post(request("capped"));
  assert.equal(response.status, 200);
  assert.equal((await messageOf(response)).stop_reason, "max_tokens");
  assert.deepEqual(await relay.workspaces(), []);
  assert.deepEqual(await relay.configs(), ["cli"]);
  assert.equal((await relay.trace()).filter(({ kind }) => kind === "term").length, 1);
});

for (const capped of [false, true]) {
  test(`refuses another turn after a resumed run ${capped ? "stops mid-text" : "fails"}`, async (t) => {
    const relay = await fixture(t, { runs: { first: success("ok"), next: { events: [init, assistant("long text")] } } });
    const initial = request("first");
    const response = await relay.post(initial);
    assert.equal(response.status, 200);
    const follow = { ...initial, max_tokens: capped ? 1 : 1024,
      messages: [...initial.messages, { role: "assistant", content: (await messageOf(response)).content }, user("next")] };
    const resumed = await relay.post(follow);
    if (capped) assert.equal((await messageOf(resumed)).stop_reason, "max_tokens");
    else await runFailed(resumed);
    await issue(await relay.post(follow), 400, "invalid_request_error", "The Cursor session can not resume. Start a new session, or use /compact.");
    assert.equal(relay.forms.filter(({ kind }) => kind === "run").length, 2);
  });
}

test("does not stream a different chat's text if the resumed session ID changes", async (t) => {
  const relay = await fixture(t, { runs: {
    first: success("first"), next: success("FAKE-CURSOR-WRONG-CHAT", "00000000-0000-4000-8000-000000000002"),
  } });
  const first = request("first");
  const response = await relay.post(first);
  assert.equal(response.status, 200);
  const content = (await messageOf(response)).content;
  await runFailed(await relay.post({ ...first, stream: true,
    messages: [...first.messages, { role: "assistant", content }, user("next")] }));
});

test("counts write cache and not read cache in the conversation budget", async (t) => {
  const relay = await fixture(t, { runs: { first: success("first"), second: success("second") } }, { maxConversationTokens: 35 });
  const initial = request("first");
  const a = await relay.post(initial);
  assert.equal(a.status, 200);
  const follow = (head: readonly unknown[], content: unknown, prompt: string) =>
    [...head, { role: "assistant", content }, user(prompt)];
  const second = follow(initial.messages, (await messageOf(a)).content, "second");
  const b = await relay.post({ ...initial, messages: second });
  assert.equal(b.status, 200);
  const third = follow(second, (await messageOf(b)).content, "third");
  await issue(await relay.post({ ...initial, messages: third }), 400, "invalid_request_error",
    "The Cursor session exceeds providers.cursor.maxConversationTokens. Start a new session, or use /compact.");
  assert.equal(relay.forms.filter(({ kind }) => kind === "run").length, 2);
});

test("records and charges the stdin size of a near-1 MiB tool result in a stopped resume", async (t) => {
  const relay = await fixture(t, { runs: {
    call: { events: [init, mcpStart("alpha")], hold: true }, large: { events: [init, mcpStart("beta")], hold: true },
  } }, { maxConversationTokens: 10_000 });
  const first = request("call");
  const initial = await relay.post(first);
  assert.equal(initial.status, 200);
  const message = await messageOf(initial);
  const frame = { type: "tool_result", tool_use_id: message.content[0]?.id, content: "x".repeat(1024 * 1024 - 256) };
  const messages = [...first.messages, { role: "assistant", content: message.content }, user([frame, textBlock("large")])];
  const reply = await relay.post({ ...first, messages });
  assert.equal(reply.status, 200);
  const stopped = await messageOf(reply);
  assert.equal(stopped.stop_reason, "tool_use");
  await issue(await relay.post({ ...first, messages: [...messages, { role: "assistant", content: stopped.content },
    user([{ type: "tool_result", tool_use_id: stopped.content[0]?.id, content: "done" }])] }), 400, "invalid_request_error",
    "The Cursor session exceeds providers.cursor.maxConversationTokens. Start a new session, or use /compact.");
  const usage = await relay.usage();
  assert.equal(usage.length, 2);
  assert.equal(usage[1]?.source, "estimate");
  assert.equal(usage[1]?.inputTokens, Math.ceil(Buffer.byteLength(`${JSON.stringify(frame)}\nlarge`) / 4));
});

test("reports fixed errors before and after the SSE head and keeps diagnostics out of replies and logs", async (t) => {
  const stderr = "FAKE-CURSOR-STDERR";
  const raw = "FAKE-CURSOR-RAW-EVENT";
  const relay = await fixture(t, { runs: {
    absent: { events: [init, { type: "future", raw }], stderr },
    partial: { events: [init, assistant("visible"), { type: "future", raw }], stderr },
    exit: { events: [init, assistant("visible"), result], stderr, exit: 1 },
    resultError: { events: [init, assistant("visible"), { ...result, subtype: "error", is_error: true, raw }], stderr: signInStderr, exit: 1 },
  } });
  await runFailed(await relay.post({ ...request("absent"), stream: true }));
  for (const prompt of ["partial", "exit", "resultError"]) {
    const streamed = await relay.post({ ...request(prompt), stream: true });
    assert.equal(streamed.status, 200);
    const body = await streamed.text();
    assert.doesNotMatch(body, /FAKE-CURSOR|message_stop|message_delta/);
    const frames = sse(body);
    const error = errorBody("api_error", runFailedText);
    assert.deepEqual(frames.filter(({ type }) => type === "error"), [error]);
    assert.deepEqual(frames.at(-1), error);
  }
  assert.doesNotMatch(JSON.stringify(relay.logs), /FAKE-CURSOR|00000000-0000-4000/);
  assert.deepEqual(await relay.workspaces(), []);
  assert.deepEqual((await relay.usage()).map(({ source, outcome }) => [source, outcome]),
    [["estimate", "error"], ["estimate", "error"], ["estimate", "error"], ["estimate", "error"]]);
});

test("starts one Cursor run with grok-4.7-high for cursor:grok from the included pool (TP-53)", async (t) => {
  const relay = await fixture(t, { runs: { grok: success("grok reply") } });

  const response = await relay.post({ ...request("grok"), model: "cursor:grok" });

  assert.equal(response.status, 200);
  assert.deepEqual((await messageOf(response)).content, [textBlock("grok reply")]);
  assert.deepEqual(relay.forms.flatMap((form) => form.kind === "run" ? [form.model] : []), ["grok-4.7-high"]);
});

test("sends only declared wire IDs for family, version and old Cursor pins", async (t) => {
  const relay = await fixture(t, { runs: { hello: success("reply") } });
  for (const name of ["grok", "grok-4.7", "grok-4.7-high", "cursor-grok-4.6-high"]) {
    const body = { ...request("hello"), model: `cursor:${name}`, output_config: { effort: "medium" } };
    const response = await relay.post(body);
    assert.equal(response.status, 200);
    assert.deepEqual((await messageOf(response)).content, [textBlock("reply")]);
  }
  await issue(await relay.post({ ...request("hello"), model: "cursor:-bad" }), 400,
    "invalid_request_error", "The cursor: qualifier must name a valid Cursor model ID.");
  assert.deepEqual(relay.forms.flatMap((form) => form.kind === "run" ? [form.model] : []),
    ["grok-4.7-medium", "grok-4.7-medium", "grok-4.7-high", "cursor-grok-4.6-high"]);
});

test("logs a fixed label for unsupported effort and keeps the default Cursor wire ID", async (t) => {
  const relay = await fixture(t, { runs: { hello: success("reply") } });
  const response = await relay.post({ ...request("hello"), model: "cursor:grok",
    output_config: { effort: "client-text-fixture" } });
  assert.equal(response.status, 200);
  await response.text();
  assert.deepEqual(relay.logs.filter((row) => JSON.stringify(row).includes("unsupported_effort_dropped")),
    [{ event: "unsupported_effort_dropped", fields: { provider: "cursor", effort: "other" } }]);
  assert.doesNotMatch(JSON.stringify(relay.logs), /client-text-fixture/);
  assert.deepEqual(relay.forms.flatMap((form) => form.kind === "run" ? [form.model] : []), ["grok-4.7-high"]);
});

test("refuses unknown Cursor IDs with paid models allowed", async (t) => {
  const relay = await fixture(t, { runs: { hello: success("reply") } }, { allowPaidModels: true });
  await issue(await relay.post({ ...request("hello"), model: "cursor:unknown-model" }), 400,
    "invalid_request_error", "Subswitch has no verified billing for this Cursor model.");
  assert.deepEqual(relay.forms, []);
});

test("refuses a tool continuation at a changed Cursor effort and resumes it at the original effort", async (t) => {
  const relay = await fixture(t, { runs: { tool: { events: [init, mcpStart("alpha")], hold: true }, after: success("resumed") } });
  const first = { ...request("tool"), model: "cursor:grok", output_config: { effort: "high" } };
  const message = await messageOf(await relay.post(first));
  assert.equal(message.stop_reason, "tool_use");
  const toolResult = { type: "tool_result", tool_use_id: message.content[0]?.id, content: "fixture" };
  const follow = { ...first, messages: [...first.messages, { role: "assistant", content: message.content },
    user([toolResult, textBlock("after")])] };
  const originalForms = [...relay.forms];
  await issue(await relay.post({ ...follow, output_config: { effort: "medium" } }), 400,
    "invalid_request_error", "The conversation history does not match an active Cursor session. Start a new session, or use /compact.");
  assert.deepEqual(relay.forms, originalForms);
  assert.deepEqual((await messageOf(await relay.post(follow))).content, [textBlock("resumed")]);
  const run = relay.forms.at(-1);
  assert.ok(run?.kind === "run" && run.model === "grok-4.7-high" && run.resume === CHAT_ID);
});
