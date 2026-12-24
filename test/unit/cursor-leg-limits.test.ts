import assert from "node:assert/strict";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { test } from "node:test";
import { loadConfig } from "../../src/config.js";
import { CURSOR_HOST_DEADLINE_MS } from "../../src/cursor-host-connection.js";
import { createCursorLeg, createCursorView } from "../../src/cursor-leg.js";
import { cursorModelLookups, type CursorSdkLookups } from "../../src/cursor-models.js";
import { CURSOR_ENGINE_LIMITS, cursorRestartSettings } from "../../src/cursor-profile.js";
import type { ProviderHandler } from "../../src/provider-handler.js";
import { ok } from "../../src/result.js";
import { createFakeHost, settle } from "../helpers/cursor-fake-host.js";

const pool = "composer-2.5";
const paid = "claude-opus-5-5-high";
const chunkA = "a".repeat(200);
const chunkB = "b".repeat(200);
const chunkC = "c".repeat(200);

function fixture(catalog: CursorSdkLookups = cursorModelLookups, fake = createFakeHost()) {
  const config = loadConfig({ configPath: "fixture.json", globalConfigPath: false, env: {},
    readFile: () => JSON.stringify({ providers: { cursor: { allowPaidModels: true,
      maxRunOutputTokens: 100, maxConcurrentRuns: 1, requestTimeoutMs: 3000 } } }) });
  assert.ok(config.ok);
  const logger = { log: () => {} };
  const calls = { starts: 0, hosts: 0 };
  const leg = createCursorLeg({ settings: cursorRestartSettings(config.value.config.providers.cursor), pingIntervalMs: 10_000,
    clock: fake.clock, logger, catalog, host: () => { calls.hosts++; return ok(fake.host); },
    onStart: () => { calls.starts++; }, recordUsage: () => {} });
  const state = { leg: () => leg, isClosing: () => false, close: async () => {}, logger, catalog };
  const a = createCursorView(state, { allowPaidModels: true, maxRunOutputTokens: 100 });
  const b = createCursorView(state, { allowPaidModels: false, maxRunOutputTokens: 50 });
  const count = (kind: string): number => fake.children.flatMap(({ kinds }) => kinds()).filter((other) => other === kind).length;
  return { a, b, calls, fake, count };
}

function post(leg: ProviderHandler, model: string) {
  const socket = new Socket();
  const req = new IncomingMessage(socket);
  const res = new ServerResponse(req);
  let body = "";
  const end = res.end.bind(res);
  res.end = (chunk?: unknown) => { body = String(chunk ?? ""); return end(); };
  const parsed = { model: `cursor:${model}`, max_tokens: 1024, messages: [{ role: "user", content: "fixture" }] };
  const before = JSON.stringify(parsed);
  return leg.handleMessages(req, res, Buffer.from(before), parsed, model).then(() => {
    const reply: unknown = JSON.parse(body);
    assert.equal(JSON.stringify(parsed), before, "The view changed the body of the client");
    return { status: res.statusCode, reply };
  }).finally(() => { socket.destroy(); });
}

type Fixture = ReturnType<typeof fixture>;
/** Post a request, and give its run three chunks of text. */
const run = async ({ fake }: Fixture, leg: ProviderHandler, model: string) => {
  const reply = post(leg, model);
  await settle();
  const child = fake.child();
  child.emit(child.last("send").chat, ...[chunkA, chunkB, chunkC].map((text) => ({ kind: "text_delta", text })));
  await settle();
  return reply;
};

const refusal = (type: string, message: string) => ({ type: "error", error: { type, message } });
const capped = (text: string, output_tokens: number) => ({
  stop_reason: "max_tokens", content: [{ type: "text", text }], usage: { output_tokens },
});

test("refuses a paid model only in the view with paid models off", async () => {
  const relay = fixture();
  assert.deepEqual(await post(relay.b, paid), { status: 400, reply: refusal("invalid_request_error",
    "This model is not in the Cursor base pool. To use paid models, set providers.cursor.allowPaidModels to true.") });
  assert.deepEqual(relay.calls, { starts: 0, hosts: 0 });
  assert.equal((await run(relay, relay.a, paid)).status, 200);
  assert.equal(relay.count("send"), 1);
});

test("starts a run for verified included quota but never for an unverified or unknown ID", async () => {
  const relay = fixture({
    version: () => undefined,
    billing: (id) => {
      if (id === "fixture-quota") return { billing: "included-quota", verified: true };
      if (id === "fixture-unverified") return { billing: "paid-only", verified: false };
      return undefined;
    },
    selection: () => cursorModelLookups.selection(pool),
  });
  assert.equal((await run(relay, relay.b, "fixture-quota")).status, 200);
  for (const id of ["fixture-unverified", "fixture-unknown"]) assert.equal((await post(relay.a, id)).status, 400);
  assert.equal(relay.count("send"), 1);
});

test("stops each run at the output cap of its view", async () => {
  const relay = fixture();
  const old = await run(relay, relay.a, pool);
  const next = await run(relay, relay.b, pool);
  assert.equal(old.status, 200);
  assert.equal(next.status, 200);
  assert.partialDeepStrictEqual(old.reply, capped(chunkA + chunkB, 100));
  assert.partialDeepStrictEqual(next.reply, capped(chunkA, 50));
  assert.equal(relay.count("cancel"), 2);
});

test("shares the run slot before the host is ready and releases it for the other view", async () => {
  const relay = fixture(undefined, createFakeHost({ mute: ["hello"] }));
  const old = post(relay.a, pool);
  await settle();
  assert.deepEqual([relay.count("hello"), relay.count("create")], [1, 0]);
  const other = { ...await post(relay.b, "grok-4.7-high") };
  assert.deepEqual(other, { status: 429, reply: refusal("rate_limit_error",
    "Subswitch has reached the providers.cursor.maxConcurrentRuns limit. Wait until a run ends, or increase the limit.") });
  assert.deepEqual([relay.count("hello"), relay.count("create")], [1, 0]);
  const child = relay.fake.child();
  child.reply(child.last("hello"), { kind: "ready" });
  await settle();
  child.emit(child.last("send").chat, { kind: "run_end", outcome: "completed" });
  await old;
  assert.equal((await run(relay, relay.b, pool)).status, 200);
  assert.deepEqual([relay.count("send"), relay.calls.starts], [2, 2]);
});

test("gives a start more time than all limits of the host together", () => {
  const { start, create } = CURSOR_HOST_DEADLINE_MS;
  assert.ok(CURSOR_ENGINE_LIMITS.startTimeoutMs > start + create);
});
