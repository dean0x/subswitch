import assert from "node:assert/strict";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { Readable, Writable } from "node:stream";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { loadConfig } from "../../src/config.js";
import { createCursorLegCore } from "../../src/cursor-cli-leg.js";
import type { CursorModelLookups } from "../../src/cursor-models.js";
import type { WorkspaceDir } from "../../src/cursor-runner.js";
import { err, ok } from "../../src/result.js";
import { createCursorHandlerView } from "../../src/cursor-cli-provider.js";
import type { ProviderHandler } from "../../src/provider-handler.js";
import { assistant, init, result } from "../fixtures/cursor-events.js";
import { signedInProcess } from "../helpers/cursor-fake-agent.js";

const pool = "composer-2.5";
const paid = "claude-opus-5-5-high";
const chunkA = "a".repeat(200);
const chunkB = "b".repeat(200);
const chunkC = "c".repeat(200);

function fixture(check: (signal?: AbortSignal) => Promise<void> = async () => {},
  modelLookups?: CursorModelLookups) {
  const config = loadConfig({ configPath: "fixture.json", globalConfigPath: false, env: {},
    readFile: () => JSON.stringify({ providers: { cursor: { allowPaidModels: true,
      maxRunOutputTokens: 100, maxConcurrentRuns: 1, requestTimeoutMs: 3000 } } }) });
  assert.ok(config.ok);
  const workspace = { cwd: "/state/workspace", configDir: "/state/config" } as WorkspaceDir;
  const calls = { preflights: 0, admissions: 0, runs: 0, stops: 0 };
  const logger = { log: () => {} };
  const core = createCursorLegCore({
    provider: config.value.config.providers.cursor,
    registry: {
      closed: false, registerLeg: () => { calls.admissions++; return ok(() => {}); },
      registerWorkspace: () => ok(undefined), adoptWorkspace: () => {}, removeWorkspace: async () => {},
    },
    runner: { start: ({ kind }) => {
      if (kind === "status") return ok(signedInProcess());
      assert.equal(kind, "run");
      calls.runs++;
      return ok({
        stdin: new Writable({ write(_data, _encoding, done) { done(); } }),
        stdout: Readable.from([init, assistant(chunkA), assistant(chunkB), assistant(chunkC), result]
          .map((event) => Buffer.from(`${JSON.stringify(event)}\n`))),
        stderr: Promise.resolve(ok(Buffer.alloc(0))),
        exited: Promise.resolve(ok({ code: 0, signal: null })),
        killGroup: () => { calls.stops++; },
      });
    } },
    workspaces: { create: async () => ok(workspace), writeRunFiles: async () => ok(undefined), enable: async () => ok(undefined) },
    conversations: { acquire: () => err("history_mismatch"), insert: async () => false },
    preflight: { check: async (signal) => { calls.preflights++; await check(signal); return ok(undefined); } },
    usage: { record: () => {} },
    logger,
  });
  const ready = Promise.resolve(ok(core));
  const state = { startup: () => ready, isClosing: () => false, close: async () => {} };
  const a = createCursorHandlerView(state, { allowPaidModels: true, maxRunOutputTokens: 100 }, logger, modelLookups);
  const b = createCursorHandlerView(state, { allowPaidModels: false, maxRunOutputTokens: 50 }, logger, modelLookups);
  return { a, b, calls };
}

async function post(leg: ProviderHandler, model: string) {
  const socket = new Socket();
  const req = new IncomingMessage(socket);
  const res = new ServerResponse(req);
  let body = "";
  const end = res.end.bind(res);
  res.end = (chunk?: unknown) => { body = String(chunk ?? ""); return end(); };
  const parsed = { model: `cursor:${model}`, max_tokens: 1024, messages: [{ role: "user", content: "fixture" }] };
  try {
    await leg.handleMessages(req, res, Buffer.from(JSON.stringify(parsed)), parsed, model);
    const reply: unknown = JSON.parse(body);
    return { status: res.statusCode, reply };
  } finally {
    socket.destroy();
  }
}

const refusal = (type: string, message: string) => ({ type: "error", error: { type, message } });
const capped = (text: string, output_tokens: number) => ({
  stop_reason: "max_tokens", content: [{ type: "text", text }], usage: { output_tokens },
});

test("refuses a paid model only in the view with paid models off", async () => {
  const { a, b, calls } = fixture();
  assert.deepEqual(await post(b, paid), { status: 400, reply: refusal("invalid_request_error",
    "This model is not in the Cursor base pool. To use paid models, set providers.cursor.allowPaidModels to true.") });
  assert.equal(calls.runs, 0);
  assert.equal((await post(a, paid)).status, 200);
  assert.equal(calls.runs, 1);
});

test("starts a run for verified included quota but never for an unverified or unknown ID", async () => {
  const { a, b, calls } = fixture(undefined, {
    version: () => undefined,
    billing: (id) => {
      if (id === "fixture-quota") return { billing: "included-quota", verified: true };
      if (id === "fixture-unverified") return { billing: "paid-only", verified: false };
      return undefined;
    },
  });
  assert.equal((await post(b, "fixture-quota")).status, 200);
  for (const id of ["fixture-unverified", "fixture-unknown"]) assert.equal((await post(a, id)).status, 400);
  assert.equal(calls.runs, 1);
});

test("stops each run at the output cap of its view", async () => {
  const { a, b, calls } = fixture();
  const old = await post(a, pool);
  const next = await post(b, pool);
  assert.equal(old.status, 200);
  assert.equal(next.status, 200);
  assert.partialDeepStrictEqual(old.reply, capped(chunkA + chunkB, 100));
  assert.partialDeepStrictEqual(next.reply, capped(chunkA, 50));
  assert.equal(calls.stops, 2);
});

test("shares the run slot before preflight and releases it for the other view", async () => {
  let enter = (): void => {};
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const release = new AbortController();
  let first = true;
  const { a, b, calls } = fixture(async (signal) => {
    if (!first) return;
    first = false;
    enter();
    assert.ok(signal);
    await delay(2000, undefined, { signal: AbortSignal.any([signal, release.signal]) }).catch(() => {});
  });
  const old = post(a, pool);
  try {
    await Promise.race([entered, old.then(() => assert.fail("The first run did not wait at preflight"))]);
    assert.equal(calls.admissions, 0);
    assert.deepEqual(await post(b, pool), { status: 429, reply: refusal("rate_limit_error",
      "Cursor CLI has reached the providers.cursor.maxConcurrentRuns limit.") });
    assert.equal(calls.preflights, 1);
    assert.equal(calls.admissions, 0);
  } finally {
    release.abort();
    await old;
  }
  assert.equal((await post(b, pool)).status, 200);
  assert.equal(calls.runs, 2);
});
