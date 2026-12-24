import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { delimiter, join } from "node:path";
import { it } from "node:test";
import { loadConfig } from "../../src/config.js";
import { CURSOR_SESSION_ERRORS } from "../../src/cursor-errors.js";
import { readExecLog } from "../helpers/cli-child.js";
import { cleanUp } from "../helpers/clean-up.js";
import { startRelayChild } from "../helpers/relay-child.js";
import { buildTestDeps, missingCursorBinaryDeps, refusingProviderDeps } from "../helpers/server-deps.js";
import { startFakeUpstream, startSubswitch } from "./fake-upstreams.js";

const missingCursorBinary = { providerDeps: { cursor: missingCursorBinaryDeps } };

const post = (url: string, path: string, model: string) => fetch(`${url}${path}`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ model, max_tokens: 16, messages: [{ role: "user", content: "Hello" }] }),
  signal: AbortSignal.timeout(5000),
});

it("records and throws on a default Cursor test dep call (TP-112)", () => {
  const refused: string[] = [];
  const { cursor } = refusingProviderDeps(refused);

  assert.throws(() => cursor.createHost(), { message: "Unexpected Cursor start: inject the Cursor deps" });
  assert.deepEqual(refused, ["cursor.createHost"]);
});

const notOptedIn = {
  type: "error",
  error: {
    type: "invalid_request_error",
    message: "Cursor is not turned on.",
  },
};

it("refuses Cursor messages and token counts locally when not opted in", async (t) => {
  const upstream = await startFakeUpstream((_req, res) => res.end("upstream"));
  t.after(() => upstream.close());
  const relay = await startSubswitch({ anthropic: { baseUrl: upstream.url }, providers: { cursor: { enabled: false } } });
  t.after(() => relay.close());

  const control = await post(relay.url, "/v1/messages", "composer-2.5");
  assert.equal(await control.text(), "upstream");
  for (const path of ["/v1/messages", "/v1/messages/count_tokens"]) {
    const response = await post(relay.url, path, "cursor:composer-2.5");
    assert.equal(response.status, 400, path);
    assert.deepEqual(await response.json(), notOptedIn, path);
  }
  assert.equal(upstream.requests.length, 1);
  assert.deepEqual(relay.refusedStoreCalls, []);
});

for (const path of ["/v1/messages", "/v1/messages/count_tokens"]) {
  it(`refuses ${path} locally when the over-window prefix names Cursor`, async (t) => {
    const relay = await startSubswitch({ limits: { maxBufferedBodyBytes: 64 }, providers: { cursor: { enabled: false } } });
    t.after(() => relay.close());

    const response = await post(relay.url, path, "cursor:composer-2.5");
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), notOptedIn);
    assert.deepEqual(relay.refusedStoreCalls, []);
  });
}

it("does not let an alias send a Cursor request to a different provider", async (t) => {
  const relay = await startSubswitch({ providers: { cursor: { enabled: false }, codex: { aliases: { "cursor:composer-2.5": "gpt-5.6-sol" } } } });
  t.after(() => relay.close());

  const response = await post(relay.url, "/v1/messages/count_tokens", "cursor:composer-2.5");
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), notOptedIn);
  assert.deepEqual(relay.refusedStoreCalls, []);
});

it("refuses Cursor but forwards Claude requests when the Cursor binary is absent (TP-20, TP-93)", async (t) => {
  const upstream = await startFakeUpstream((_req, res) => res.end("upstream"));
  t.after(() => upstream.close());
  const relay = await startSubswitch({ anthropic: { baseUrl: upstream.url }, providers: { cursor: {} } }, missingCursorBinary);
  t.after(() => relay.close());

  const response = await post(relay.url, "/v1/messages", "cursor:composer-2.5");
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("x-should-retry"), "false");
  assert.deepEqual(await response.json(), {
    type: "error", error: { type: "api_error",
      message: "Subswitch could not find a usable Cursor CLI binary. Subswitch tries the start again on the next valid request after 30 seconds." },
  });
  assert.equal(upstream.requests.length, 0);

  const control = await post(relay.url, "/v1/messages", "claude-sonnet-4-6");
  assert.equal(control.status, 200);
  assert.equal(await control.text(), "upstream");
  assert.equal(upstream.requests.length, 1);
  assert.deepEqual(relay.refusedStoreCalls, []);
});

for (const active of [false, true]) {
  it(`reports Cursor health without a host or probe when ${active ? "opted in" : "not opted in"}`, async (t) => {
    const relay = await startSubswitch(
      active ? { providers: { cursor: { binaryPath: "/fixture/bin/agent" } } } : {},
      active ? missingCursorBinary : {},
    );
    t.after(() => relay.close());

    const response = await fetch(`${relay.url}/__subswitch/health`, { signal: AbortSignal.timeout(5000) });
    const body: unknown = await response.json();
    assert.ok(body !== null && typeof body === "object" && "providers" in body && Array.isArray(body.providers));
    const providers: readonly unknown[] = body.providers;
    const cursor = providers.find((row) => row !== null && typeof row === "object" && "id" in row && row.id === "cursor");
    assert.deepEqual(cursor, { id: "cursor", configured: active, modelCount: 0 });
    assert.deepEqual(relay.refusedStoreCalls, []);
  });
}

it("uses the SDK route with no injected deps, and never looks for a Cursor binary", async (t) => {
  // The home of the child has no Cursor sign-in, so the request ends before a host start.
  const relay = await startRelayChild({
    config: { anthropic: { baseUrl: "http://127.0.0.1:9" }, providers: { cursor: {} } }, recordFsUnder: "bin",
    env: ({ home }) => ({ PATH: `${join(home, "bin")}${delimiter}${process.env["PATH"]}` }),
    prepare: async ({ home }) => {
      await mkdir(join(home, "bin"));
      for (const name of ["agent", "cursor-agent"]) await writeFile(join(home, "bin", name), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    },
  });
  cleanUp(t, relay.cleanup);
  await relay.waitFor("subswitch ready");
  const response = await fetch(`http://127.0.0.1:${relay.port}/v1/messages`, { method: "POST", signal: AbortSignal.timeout(5000),
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "cursor:composer-2.5", max_tokens: 16, messages: [{ role: "user", content: "fixture" }] }) });
  const { status, type, text } = CURSOR_SESSION_ERRORS.signed_out;
  assert.deepEqual([response.status, await response.json()], [status, { type: "error", error: { type, message: text } }]);
  assert.deepEqual(await readExecLog(relay.folders), ["preload"]);
});

it("starts no Cursor host for a relay with no port", async (t) => {
  const config = loadConfig({ configPath: "fixture.json", globalConfigPath: false, env: {},
    readFile: () => JSON.stringify({ providers: { cursor: {} } }) });
  assert.ok(config.ok);
  const refusedStoreCalls: string[] = [];
  const events: string[] = [];
  const deps = buildTestDeps(config.value.config, { log: (_level, event) => { events.push(event); } }, { refusedStoreCalls });
  assert.ok(deps.ok);
  cleanUp(t, () => deps.value.shutdownProviders());
  const req = new IncomingMessage(new Socket());
  cleanUp(t, () => { req.socket.destroy(); });
  const res = new ServerResponse(req);
  const body = { model: "cursor:composer-2.5", max_tokens: 16, messages: [{ role: "user", content: "fixture" }] };
  await deps.value.providers.cursor.handleMessages(req, res, Buffer.from(JSON.stringify(body)), body, "composer-2.5");
  const { status, event } = CURSOR_SESSION_ERRORS.host_start_failed;
  assert.deepEqual([res.statusCode, events.includes(event), refusedStoreCalls], [status, true, []]);
});
