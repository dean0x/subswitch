import "../helpers/keychain-guard.mjs";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { request as post, type IncomingMessage } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { promisify } from "node:util";
import { loadConfig, loadConfigCandidate } from "../../src/config.js";
import { buildDeps, createProxyServer, listenServer, liveApiKeyReaderDeps, type ProviderDeps } from "../../src/server.js";
import { messageFrames, nativeEvents } from "../fixtures/native-messages.js";
import { CLIENT_TOOLS, FOUND_TOOLS, searchResult, toolCall } from "../fixtures/tool-search.js";
import { renderLogLine } from "../../src/logger.js";
import { readExecLog } from "../helpers/cli-child.js";
import { startRelayChild } from "../helpers/relay-child.js";
import { refusingProviderDeps } from "../helpers/server-deps.js";
import { startFakeUpstream, startSubswitch } from "./fake-upstreams.js";

import keys from "../fixtures/zai/keys.json" with { type: "json" };
import { SUBSWITCH_VERSION } from "../../src/version.js";

const KEY = keys.primary;
const KEY_ENV = "SUBSWITCH_ZAI_API_KEY";
const MODEL = "zai:glm-5.4";
const BASE_URL = "http://127.0.0.1:11001/api/anthropic///";
const REPLY = messageFrames(nativeEvents([{ type: "text", text: "Z.ai fixture answer" }])).join("");
const jsonHeaders = { "content-type": "application/json" };
const sseHeaders = { "content-type": "text/event-stream" };
const reply = () => new Response(REPLY, { headers: sseHeaders });

const start = async (
  t: TestContext, block: Record<string, unknown> | undefined, keyEnv: Readonly<Record<string, string>> = { [KEY_ENV]: KEY },
  upstream: typeof fetch = async () => reply(),
  config: Record<string, unknown> & { providers?: Record<string, unknown> } = {},
  options: { onAnthropicBytes?: () => void; providerDeps?: ProviderDeps; fetchImpl?: typeof fetch } = {},
) => {
  const anthropic = await startFakeUpstream((_req, res) => res.end("Anthropic fixture"), options.onAnthropicBytes);
  t.after(() => anthropic.close());
  const reads: string[] = [];
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const logs: { event: string; fields: unknown }[] = [];
  const ss = await startSubswitch({ ...config, anthropic: { baseUrl: anthropic.url }, limits: { maxBufferedBodyBytes: 16384 },
    ...(block === undefined ? {} : { providers: { ...config.providers, zai: { baseUrl: BASE_URL, ...block } } }),
  }, {
    providerDeps: { ...options.providerDeps, zai: options.providerDeps?.zai ?? { transport: "fake", keyEnv: new Proxy(keyEnv, { get: (env, name, receiver) => {
      reads.push(String(name));
      return Reflect.get(env, name, receiver);
    } }), fetch: async (url, init) => { calls.push({ url: String(url), init }); return upstream(url, init); } } },
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    logger: { log: (_level, event, fields) => { logs.push({ event, fields }); } },
  });
  t.after(() => ss.close());
  const send = (body: string, path = "/v1/messages", headers: Record<string, string> = jsonHeaders) =>
    fetch(ss.url + path, { method: "POST", headers, body, signal: AbortSignal.timeout(3000) });
  return { send, reads, calls, logs, anthropic, url: ss.url };
};

const request = (model = MODEL, stream = true, extra: Record<string, unknown> = {}) => JSON.stringify({ model, stream, max_tokens: 64,
  metadata: { user_id: "FAKE-ZAI-CLIENT-METADATA" }, messages: [{ role: "user", content: [
    { type: "thinking", thinking: "FAKE-ZAI-CLIENT-THOUGHT" }, { type: "text", text: "hello" },
  ] }], ...extra,
});

const liveZai = (key?: string) => {
  const reads: string[] = [];
  const execs: string[][] = [];
  const sends: { url: string; bearer: string | null }[] = [];
  const env = Object.defineProperty({}, KEY_ENV, { get: () => { reads.push(KEY_ENV); return key; } });
  const zai = {
    transport: "live",
    reader: { env, platform: "darwin", setTimer: () => () => {}, exec: async (_file, args) => {
      execs.push(args);
      return { stdout: `${KEY}\n` };
    } },
    fetch: async (url, init) => {
      sends.push({ url: String(url), bearer: new Headers(init?.headers).get("authorization") });
      return reply();
    },
  } satisfies NonNullable<ProviderDeps["zai"]>;
  return { zai, reads, execs, sends, setKey: (replacement: string) => { key = replacement; } };
};

it("PROVIDER-ISOLATION: sends only the pinned Z.ai headers and the canonical request", async t => {
  const rig = await start(t, {});
  const single = await start(t, { baseUrl: BASE_URL.replace(/\/+$/, "/") });
  const singleReply = await single.send(request());
  assert.equal(singleReply.status, 200);
  await singleReply.text();
  assert.deepEqual(single.calls.map(call => call.url), ["http://127.0.0.1:11001/api/anthropic/v1/messages"]);
  const response = await rig.send(request(), "/v1/messages", { ...jsonHeaders, ...{
    authorization: "Bearer FAKE-ZAI-CLIENT-BEARER", "x-api-key": "FAKE-ZAI-CLIENT-KEY", "anthropic-beta": "fixture-beta",
    "user-agent": "claude-cli/fixture", "x-app": "cli",
  } });
  assert.equal(response.status, 200);
  const stream = await response.text();
  assert.match(stream, /"model":"glm-5\.4"/);
  assert.match(stream, /"text":"fixture answer"/);
  assert.match(stream, /event: message_stop/);
  assert.equal(rig.anthropic.requests.length, 0);
  assert.deepEqual(rig.reads, [KEY_ENV]);
  const call = rig.calls[0];
  assert.ok(call);
  assert.equal(call.url, "http://127.0.0.1:11001/api/anthropic/v1/messages");
  assert.equal(call.init?.redirect, "error");
  assert.deepEqual([...new Headers(call.init?.headers)], [
    ["accept", "text/event-stream"], ["anthropic-version", "2023-06-01"], ["authorization", `Bearer ${KEY}`],
    ["content-type", "application/json"], ["user-agent", `subswitch/${SUBSWITCH_VERSION}`],
  ]);
  const body = String(call.init?.body);
  assert.doesNotMatch(body, /FAKE-ZAI-CLIENT-|metadata/);
  assert.equal(JSON.parse(body).model, "glm-5.4");
});

for (const block of [undefined, { enabled: false }]) {
  it(`refuses messages and count_tokens without a key read when Z.ai is ${block === undefined ? "absent" : "off"}`, async t => {
    const recorded = liveZai();
    const opts = { providerDeps: { zai: recorded.zai } };
    const rig = await start(t, block === undefined ? undefined : { ...block, baseUrl: "https://api.z.ai/api/anthropic" }, {}, undefined, {}, opts);
    for (const path of ["/v1/messages", "/v1/messages/count_tokens"]) {
      const response = await rig.send(request(), path);
      assert.equal(response.status, 400);
      assert.match(await response.text(), /Z\.ai is not turned on\. Run `subswitch login zai`\./);
    }
    assert.deepEqual(recorded.reads, []);
    assert.deepEqual(recorded.execs, []);
    assert.deepEqual(recorded.sends, []);
    assert.equal(rig.anthropic.requests.length, 0);
    const control = await start(t, { baseUrl: "https://api.z.ai/api/anthropic" }, {}, undefined, {}, opts);
    const response = await control.send(request());
    assert.equal(response.status, 200);
    await response.text();
    assert.deepEqual(recorded.reads, [KEY_ENV]);
    assert.deepEqual(recorded.execs, [["find-generic-password", "-s", "Subswitch Z.ai Coding Plan key", "-a", "subswitch", "-w"]]);
    assert.equal(recorded.sends.length, 1);
    const anthropic = await rig.send(request("claude-sonnet-4-6"));
    assert.equal(await anthropic.text(), "Anthropic fixture");
    assert.equal(rig.anthropic.requests.length, 1);
  });
}

/** Replace execFile with a recorder on a macOS platform value, so a Keychain read can show. */
const recordExecFile = (t: TestContext): string[] => {
  const files: string[] = [];
  const execFile = Object.getOwnPropertyDescriptor(childProcess, "execFile");
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  assert.ok(execFile);
  assert.ok(platform);
  const refuse = (file: string): never => { files.push(file); throw new Error("Fixture exec refusal"); };
  const fake = Object.assign(refuse, { [promisify.custom]: async (file: string) => refuse(file) });
  Object.defineProperty(childProcess, "execFile", { ...execFile, value: fake });
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  syncBuiltinESMExports();
  t.after(() => {
    Object.defineProperty(childProcess, "execFile", execFile);
    Object.defineProperty(process, "platform", platform);
    syncBuiltinESMExports();
  });
  return files;
};

it("accepts loopback with fake transport and a fake key env but refuses live deps", async t => {
  // @ts-expect-error: Fake transport requires keyEnv, even when empty.
  void ({ transport: "fake", fetch } satisfies NonNullable<ProviderDeps["zai"]>);
  const loaded = loadConfig(configInput({ providers: { zai: { baseUrl: BASE_URL } } }));
  assert.ok(loaded.ok);
  for (const live of [{}, { liveKeyEnv: { [KEY_ENV]: KEY } }]) {
    assert.deepEqual(buildDeps(loaded.value.config, { log() {} }, live), {
      ok: false,
      error: "providers.zai.baseUrl points at a loopback address, which only test deps can serve. Remove the key to use the region host.",
    });
  }
  const execs = recordExecFile(t);
  const enabled = await start(t, {});
  const allowed = await enabled.send(request());
  assert.equal(allowed.status, 200);
  assert.match(await allowed.text(), /event: message_stop/);
  assert.deepEqual(enabled.reads, [KEY_ENV]);
  assert.equal(enabled.calls.length, 1);
  const unkeyed = await start(t, {}, {});
  const refused = await unkeyed.send(request());
  assert.equal(refused.status, 401);
  await refused.text();
  assert.deepEqual(unkeyed.reads, [KEY_ENV]);
  assert.deepEqual(unkeyed.calls, []);
  assert.deepEqual(execs, [], "fake mode must not run a Keychain exec, with or without a key");
  const live = await start(t, { baseUrl: "https://api.z.ai/api/anthropic" }, {}, undefined, {}, { providerDeps: {
    zai: { transport: "live", reader: liveApiKeyReaderDeps({}).zai, fetch: async () => assert.fail("Unexpected fetch") },
  } });
  const control = await live.send(request());
  assert.equal(control.status, 401);
  await control.text();
  assert.deepEqual(execs, ["/usr/bin/security"]);
});

it("refuses a live loopback candidate before any key or transport call", async t => {
  const config = { providers: { zai: { baseUrl: BASE_URL } } };
  const loaded = loadConfig(configInput(config));
  assert.ok(loaded.ok);
  const recorded = liveZai();
  const log = { log() {} };
  for (const opts of [{}, { liveKeyEnv: recorded.zai.reader.env }, { providerDeps: { zai: recorded.zai } }]) {
    const deps = buildDeps(loaded.value.config, log, opts);
    assert.ok(!deps.ok);
    assert.match(deps.error, /providers\.zai\.baseUrl.*loopback/);
  }
  assert.deepEqual([recorded.reads, recorded.execs, recorded.sends], [[], [], []]);
  const extraImport = new URL("../fixtures/zai/startup-preload.ts", import.meta.url).href;
  const child = await startRelayChild({ config, extraImport, env: { SUBSWITCH_MANAGED_BY: "launchd", [KEY_ENV]: KEY } });
  t.after(() => child.cleanup());
  await child.waitFor("providers.zai.baseUrl points at a loopback address");
  assert.deepEqual(await child.exited, [1, null]);
  assert.deepEqual(await readExecLog(child.folders), ["preload", "zai env read", "zai env control done"]);
  assert.equal(child.stdout, "");
});

const upload = (url: string, signal = AbortSignal.timeout(3000)) => {
  const req = post(url, { method: "POST", headers: jsonHeaders, signal });
  const response = once(req, "response").then(async ([res]) => {
    const chunks: Buffer[] = [];
    for await (const chunk of res as IncomingMessage) chunks.push(chunk);
    return { status: (res as IncomingMessage).statusCode, text: Buffer.concat(chunks).toString() };
  });
  const finished = once(req, "finish");
  req.on("error", () => {});
  void response.catch(() => {});
  void finished.catch(() => {});
  return { req, response, finished };
};

it("refuses readable invalid Z.ai names and drains over-window uploads", async t => {
  const rig = await start(t, {});
  const overlong = `zai:${"x".repeat(197)}`;
  const message = /Invalid model id after the zai: qualifier\./;
  for (const path of ["/v1/messages", "/v1/messages/count_tokens"]) {
    for (const body of [request("zai:missing"), request("zai:glm-5.4[1m]"), request(overlong)]) {
      const response = await rig.send(body, path);
      assert.equal(response.status, 400);
      assert.match(await response.text(), message);
    }
    for (const prefix of [`{"model":"${overlong}","padding":"`, '{"model":"zai:', '{"model":"za\\u0069:']) {
      const { req, response, finished } = upload(rig.url + path);
      req.write(prefix + "x".repeat(17000));
      const rejected = await response;
      assert.equal(rejected.status, 400);
      assert.match(rejected.text, message);
      assert.equal(req.writableFinished, false);
      req.end("x".repeat(8 * 1024 * 1024) + '"}');
      await assert.doesNotReject(finished, "the client must finish the full upload");
      assert.equal(req.writableFinished, true);
    }
  }
  assert.deepEqual(rig.reads, []);
  assert.deepEqual(rig.calls, []);
  assert.equal(rig.anthropic.requests.length, 0);
  assert.doesNotMatch(JSON.stringify(rig.logs), /zai:|x{197}/);
  const control = await rig.send(request());
  assert.equal(control.status, 200);
  await control.text();
  assert.equal(rig.calls.length, 1);
  assert.deepEqual(rig.reads, [KEY_ENV]);
  const anthropic = await rig.send(request("claude-sonnet-4-6"));
  assert.equal(await anthropic.text(), "Anthropic fixture");
  assert.equal(rig.anthropic.requests.length, 1);
});

it("streams a non-leading over-window model to Anthropic before the upload ends", async t => {
  const observed = new EventEmitter();
  const rig = await start(t, {}, undefined, undefined, {}, { onAnthropicBytes: () => observed.emit("bytes") });
  const signal = AbortSignal.timeout(3000);
  const heard = once(observed, "bytes", { signal });
  const { req, response, finished } = upload(rig.url + "/v1/messages", signal);
  const prefix = '{"padding":"' + "x".repeat(17000);
  const suffix = `","model":"${MODEL}"}`;
  req.write(prefix);
  await heard;
  assert.equal(req.writableEnded, false);
  assert.equal(rig.anthropic.requests.length, 0);
  req.end(suffix);
  await finished;
  assert.deepEqual(await response, { status: 200, text: "Anthropic fixture" });
  assert.equal(rig.anthropic.requests[0]?.body.toString(), prefix + suffix);
  assert.deepEqual(rig.calls, []);
  assert.deepEqual(rig.reads, []);
  assert.partialDeepStrictEqual(rig.logs.find(log => log.event === "request_complete"), {
    fields: { route: "anthropic:streamed:unsniffed", bodyMode: "streamed", status: 200 },
  });
  assert.doesNotMatch(JSON.stringify(rig.logs), /zai:|glm-5\.4/);
  const control = await rig.send(request());
  assert.equal(control.status, 200);
  await control.text();
  assert.deepEqual(rig.reads, [KEY_ENV]);
  assert.equal(rig.calls.length, 1);
  assert.partialDeepStrictEqual(rig.logs.filter(log => log.event === "request_complete").at(-1), {
    fields: { route: "zai:messages:glm-5.4", model: MODEL, status: 200 },
  });
});

it("reports closed error decisions from HTTP, JSON and SSE without leaking upstream text", async t => {
  const envelope = { type: "error", error: { code: "1308", message: KEY, next_flush_time: "FAKE-ZAI-PRIVATE-TIME" } };
  const togetherToken = "fixture_together_key_123";
  const otherCalls: string[] = [];
  let path = 0;
  const rig = await start(t, {}, { [KEY_ENV]: KEY }, async () => {
    const number = path++;
    if (number < 2) return new Response(JSON.stringify(envelope), { status: number === 0 ? 429 : 200, headers: jsonHeaders });
    return new Response(messageFrames([nativeEvents()[0] ?? {}, envelope]).join(""), { headers: sseHeaders });
  }, { providers: { together: {} } }, {
    providerDeps: { together: { env: { TOGETHER_API_KEY: togetherToken }, platform: "linux", setTimer: () => () => {},
      exec: async () => assert.fail("Unexpected Together exec") } },
    fetchImpl: async url => { otherCalls.push(String(url)); return new Response("fixture", { status: 500 }); },
  });
  const bearer = "Bearer FAKE-ZAI-CLIENT-BEARER";
  for (const stream of [true, true, false, true]) {
    const response = await rig.send(request(MODEL, stream), "/v1/messages", { ...jsonHeaders, authorization: bearer });
    assert.equal(response.status, path === 4 ? 200 : 429);
    assert.equal(response.headers.get("x-should-retry"), path === 4 ? null : "false");
    const body = await response.text();
    const expected = { type: "error", error: { type: "rate_limit_error",
      message: "You reached a Z.ai plan usage limit. Check your plan for the reset time." } };
    if (path === 4) assert.ok(body.includes(`event: error\ndata: ${JSON.stringify(expected)}\n\n`));
    else assert.deepEqual(JSON.parse(body), expected);
    assert.doesNotMatch(body, /FAKE-ZAI-/);
  }
  assert.deepEqual(rig.logs.filter(log => log.event.startsWith("zai_")).map(({ event, fields }) => [event, fields]),
    Array.from({ length: 4 }, () => ["zai_plan_limit", { errorCode: "1308" }]));
  assert.doesNotMatch(JSON.stringify(rig.logs), /FAKE-ZAI-/);
  assert.deepEqual(otherCalls, []);
  assert.equal(rig.anthropic.requests.length, 0);
  assert.deepEqual(rig.calls.map(call => new Headers(call.init?.headers).get("authorization")), Array(4).fill(`Bearer ${KEY}`));
  assert.ok(rig.calls.every(call => !String(call.init?.body).includes(bearer)));
  const anthropicBody = JSON.stringify({ model: "claude-sonnet-4-6", messages: [{ role: "user", content: "fixture control" }] });
  const control = await rig.send(anthropicBody, "/v1/messages", { ...jsonHeaders, authorization: bearer });
  assert.equal(await control.text(), "Anthropic fixture");
  assert.equal(rig.anthropic.requests.length, 1);
  const forwarded = rig.anthropic.requests[0];
  assert.ok(forwarded);
  assert.equal(forwarded.headers.authorization, bearer);
  assert.equal(forwarded.body.toString(), anthropicBody);
  assert.equal(JSON.stringify(forwarded.rawHeaders).includes(KEY), false);
  assert.equal(forwarded.body.includes(KEY), false);
  const together = await rig.send(request("together:fixture/explicit-route", false));
  await together.text();
  assert.equal(otherCalls.length, 1);
});

for (const [end, status, retry, type, message] of [
  ["idle after a complete event", 429, "false", "rate_limit_error", "You reached a Z.ai plan usage limit. Check your plan for the reset time."],
  ["idle after a partial event", 504, null, "api_error", "Z.ai request timed out"],
  ["EOF after a partial event", 502, null, "api_error", "Z.ai stream ended before the message was complete"],
] as const) {
  it(`returns one folded Z.ai reply at ${end}`, async t => {
    const frames = messageFrames([{ type: "error", error: { code: "1308" } }]).join("");
    const bytes = Buffer.from(end === "idle after a complete event" ? frames : frames.slice(0, -1));
    const rig = await start(t, { streamIdleTimeoutMs: 30 }, { [KEY_ENV]: KEY }, async () =>
      new Response(new ReadableStream<Uint8Array>({ start(sink) {
        sink.enqueue(bytes);
        if (end === "EOF after a partial event") sink.close();
      } }), { headers: sseHeaders }));
    const response = await rig.send(request(MODEL, false));

    assert.equal(response.status, status);
    assert.equal(response.headers.get("x-should-retry"), retry);
    assert.deepEqual(await response.json(), { type: "error", error: { type, message } });
    assert.equal(rig.calls.length, 1);
  });
}

it("uses a Z.ai error code only at a clean end within the peek size", async t => {
  const prefix = JSON.stringify({ error: { code: "1308", message: "FAKE-ZAI-PRIVATE-ERROR" } }).padEnd(2048, " ");
  for (const status of [429, 200]) {
    for (const end of ["clean", "overflow", "interrupted"]) {
      const encoder = new TextEncoder();
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(sink) {
          if (!sent) { sent = true; sink.enqueue(encoder.encode(prefix)); return; }
          if (end === "interrupted") { sink.error(new Error("FAKE-ZAI-READ-ERROR")); return; }
          if (end === "overflow") sink.enqueue(encoder.encode(" "));
          sink.close();
        },
      });
      const rig = await start(t, {}, { [KEY_ENV]: KEY }, async () => new Response(body, { status, headers: jsonHeaders }));
      const response = await rig.send(request());
      assert.equal(response.status, end !== "clean" && status === 200 ? 502 : 429, `${status} ${end}`);
      assert.equal(response.headers.get("x-should-retry"), end === "clean" ? "false" : null, `${status} ${end}`);
      const expected = end === "clean" ? "You reached a Z.ai plan usage limit. Check your plan for the reset time."
        : status === 429 ? "Z.ai returned a rate limit response." : "Z.ai returned an error.";
      assert.deepEqual(await response.json(), { type: "error", error: {
        type: response.status === 429 ? "rate_limit_error" : "api_error", message: expected,
      } }, `${status} ${end}`);
      const diagnostic = end === "clean" ? { event: "zai_plan_limit", fields: { errorCode: "1308" } }
        : { event: "zai_upstream_error", fields: undefined };
      assert.deepEqual(rig.logs.filter(log => log.event.startsWith("zai_")), [diagnostic]);
    }
  }
});

it("returns a fixed Z.ai error for an unknown stop reason, without a completion frame", async t => {
  const events = nativeEvents([{ type: "text", text: "partial" }]).map(event => event.type === "message_delta"
    ? { ...event, delta: { stop_reason: "FAKE-ZAI-UNKNOWN-STOP" } } : event);
  const rig = await start(t, {}, { [KEY_ENV]: KEY }, async () => new Response(messageFrames(events).join(""), { headers: sseHeaders }));
  const response = await rig.send(request());
  assert.equal(response.status, 200);
  const stream = await response.text();
  assert.match(stream, /event: error\ndata: .*Z\.ai stream contained an unknown stop reason/);
  assert.doesNotMatch(stream, /message_stop|end_turn|FAKE-ZAI-/);
  assert.doesNotMatch(JSON.stringify(rig.logs), /FAKE-ZAI-/);
});

it("counts UTF-8 bytes in the Z.ai fold", async t => {
  const rig = await start(t, { maxAggregateBytes: 3000 }, { [KEY_ENV]: KEY }, async (_url, init) => {
    const text = String(init?.body).includes("multibyte") ? "é" : "a";
    const events = nativeEvents([{ type: "text", text: text.repeat(1600) }]);
    return new Response(messageFrames(events).join(""), { headers: sseHeaders });
  });
  const ascii = await rig.send(request(MODEL, false));
  assert.equal(ascii.status, 200);
  assert.partialDeepStrictEqual(await ascii.json(), { content: [{ type: "text", text: "a".repeat(1600) }] });
  const over = await rig.send(request(MODEL, false, { messages: [{ role: "user", content: "multibyte" }] }));
  assert.equal(over.status, 502);
  assert.deepEqual(await over.json(), { type: "error", error: { type: "api_error", message: "Z.ai stream interrupted" } });
});

it("folds upstream SSE, maps family names to wire IDs and counts tokens locally", async t => {
  const rig = await start(t, {});
  for (const [model, wire] of [["zai:glm", "glm-5.4"], ["zai:glm-flash", "glm-5.3-flash"], ["zai:glm-5.3", "glm-5.3"]]) {
    const response = await rig.send(request(model, false));
    assert.equal(response.status, 200);
    assert.partialDeepStrictEqual(await response.json(), { model: wire, content: [{ type: "text", text: "Z.ai fixture answer" }] });
    assert.partialDeepStrictEqual(JSON.parse(String(rig.calls.at(-1)?.init?.body)), { model: wire, stream: true });
  }
  const control = await rig.send(request("claude-sonnet-4-6"), "/v1/messages/count_tokens");
  assert.equal(await control.text(), "Anthropic fixture");
  assert.equal(rig.anthropic.requests.length, 1);
  const count = await rig.send(request(), "/v1/messages/count_tokens");
  assert.equal(count.status, 200);
  const tokens: unknown = await count.json();
  assert.ok(tokens !== null && typeof tokens === "object" && "input_tokens" in tokens &&
    typeof tokens.input_tokens === "number" && tokens.input_tokens > 0);
  assert.equal(rig.calls.length, 3);
  assert.equal(rig.anthropic.requests.length, 1);
});

it("replays the Z.ai tool turn with only its server-side thinking", async t => {
  const hidden = { type: "thinking", thinking: "FAKE-ZAI-SERVER-THOUGHT", signature: "FAKE-ZAI-SIGNATURE" };
  const tool = { type: "tool_use", id: "toolu_fixture", name: "Read", input: { path: "file.txt" } };
  const ask = { role: "user", content: "Read file.txt" };
  const result = { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_fixture", content: "fixture result" }] };
  let turn = 0;
  const rig = await start(t, {}, { [KEY_ENV]: KEY }, async () => turn++ === 0
    ? new Response(messageFrames(nativeEvents([hidden, tool])).join(""), { headers: sseHeaders }) : reply());
  const first = await rig.send(request(MODEL, true, { messages: [ask] }));
  const text = await first.text();
  assert.equal(first.status, 200);
  assert.match(text, /"index":0,"content_block":\{"type":"tool_use","id":"toolu_fixture"/);
  assert.doesNotMatch(text, /FAKE-ZAI-SERVER-THOUGHT|FAKE-ZAI-SIGNATURE/);
  const response = await rig.send(request("zai:glm", false, { messages: [ask, {
    role: "assistant", content: [
      { ...hidden, thinking: "FAKE-ZAI-CLIENT-THOUGHT-FIRST" },
      { type: "text", text: "I will read the file" },
      { type: "redacted_thinking", data: "FAKE-ZAI-CLIENT-REDACTED" },
      tool,
      { ...hidden, thinking: "FAKE-ZAI-CLIENT-THOUGHT-LAST" },
    ],
  }, result] }));
  assert.equal(response.status, 200);
  await response.text();
  assert.deepEqual(JSON.parse(String(rig.calls[1]?.init?.body)).messages,
    [ask, { role: "assistant", content: [hidden, { type: "text", text: "I will read the file" }, tool] }, result]);
});

it("replays each thought when a tool search comes between two tool calls", async t => {
  const calls = [["toolu_read", "Read"], ["toolu_search", "ToolSearch"], ["toolu_fetch", "WebFetch"]] as const;
  const thought = (id: string) => ({ type: "thinking", thinking: `FAKE-ZAI-THOUGHT-${id}`, signature: `FAKE-ZAI-SIGNATURE-${id}` });
  const turns = calls.map(([id, name]) => messageFrames(nativeEvents([thought(id), toolCall(id, name)])).join(""));
  const rig = await start(t, {}, { [KEY_ENV]: KEY }, async () => new Response(turns.shift() ?? REPLY, { headers: sseHeaders }));
  const messages: { role: string; content: unknown }[] = [{ role: "user", content: "Read file.txt" }, { role: "system", content: "note" }];
  const sendTurn = async (tools: readonly unknown[]) => {
    const response = await rig.send(request(MODEL, true, { messages, tools, thinking: { type: "adaptive", display: "updates" } }));
    assert.equal(response.status, 200);
    await response.text();
  };
  for (const [index, [id, name]] of calls.entries()) {
    await sendTurn(index < 2 ? CLIENT_TOOLS : FOUND_TOOLS);
    messages.push({ role: "assistant", content: [toolCall(id, name)] }, { role: "user", content: [
      name === "ToolSearch" ? searchResult(id, "WebFetch") : { type: "tool_result", tool_use_id: id, content: "fixture result" }] });
  }
  await sendTurn(FOUND_TOOLS);
  const sent = JSON.parse(String(rig.calls[3]?.init?.body)) as { messages: { role: string; content: unknown }[]; tools: { name: string }[] };
  assert.deepEqual(sent.messages.filter(({ role }) => role === "assistant").map(({ content }) => content),
    calls.map(([id, name]) => [thought(id), toolCall(id, name)]));
  assert.deepEqual(sent.tools.map(({ name }) => name), ["Read", "ToolSearch", "WebFetch"]);
  assert.doesNotMatch(JSON.stringify(sent), /tool_reference|defer_loading|DeferredToolPlaceholder|"system"|display/);
});

it("does not replay Z.ai thinking when its cache entry exceeds the byte limit", async t => {
  const hidden = { type: "thinking", thinking: "fixture thought" };
  const tool = { type: "tool_use", id: "é".repeat(80), name: "Read", input: {} };
  const ask = { role: "user", content: "Read the file" };
  const assistant = { role: "assistant", content: [tool] };
  const result = { role: "user", content: [{ type: "tool_result", tool_use_id: tool.id, content: "fixture result" }] };
  const rig = await start(t, { reasoningCache: { maxEntries: 2, maxBytes: 192 } }, { [KEY_ENV]: KEY }, async (_url, init) =>
    String(init?.body).includes("fixture result") ? reply()
      : new Response(messageFrames(nativeEvents([hidden, tool])).join(""), { headers: sseHeaders }));

  const first = await rig.send(request(MODEL, true, { messages: [ask] }));
  assert.match(await first.text(), /event: message_stop/);
  const second = await rig.send(request(MODEL, false, { messages: [ask, assistant, result] }));
  assert.equal(second.status, 200);
  await second.text();
  assert.deepEqual(JSON.parse(String(rig.calls[1]?.init?.body)).messages, [ask, assistant, result]);
});

it("keeps Kimi and Z.ai tool reasoning separate even with the same wire model and tool ID", async t => {
  const kimiModel = "kimi:k3.1-pro";
  const tool = { type: "tool_use", id: "toolu_shared", name: "Read", input: { path: "file.txt" } };
  const result = { role: "user", content: [{ type: "tool_result", tool_use_id: tool.id, content: "fixture result" }] };
  const thinking = (provider: string) => ({ type: "thinking", thinking: `${provider} fixture thought`, signature: `${provider} fixture signature` });
  const turns = { kimi: [] as unknown[], zai: [] as unknown[] };
  const upstream = (provider: keyof typeof turns): typeof fetch => async (_url, init) => {
    const { messages } = JSON.parse(String(init?.body));
    turns[provider].push(messages.at(1));
    if (messages.length > 1) return reply();
    return new Response(messageFrames(nativeEvents([thinking(provider), tool])).join(""), { headers: sseHeaders });
  };
  const now = 10_000;
  const ss = await startSubswitch({ providers: { kimi: { enabled: true }, zai: { baseUrl: BASE_URL } } }, {
    resolve: name => ({ kind: "resolved", target: { id: "glm-5.4", provider: name === kimiModel ? "kimi" : "zai" } }),
    providerDeps: {
      zai: { transport: "fake", keyEnv: { [KEY_ENV]: KEY }, fetch: upstream("zai") },
      kimi: { now: () => now, fetch: upstream("kimi"), openStore: () => ({
        readMarker: async () => undefined, withLease: async () => assert.fail("Unexpected renewal"),
        coordinationKey: "fixture-cache-isolation", read: async () => ({ raw: "fixture", record: {
          access_token: randomUUID(), refresh_token: randomUUID(), token_type: "Bearer",
          scope: "fixture", expires_at: 50_000, expires_in: 3600,
        } }),
      }) },
    },
  });
  t.after(ss.close);
  const send = async (model: string, content: string, continuation = false) => {
    const ask = { role: "user", content };
    const messages = continuation ? [ask, { role: "assistant", content: [tool] }, result] : [ask];
    const response = await fetch(ss.url + "/v1/messages", {
      method: "POST", headers: jsonHeaders, body: request(model, true, { messages }), signal: AbortSignal.timeout(3000),
    });
    assert.equal(response.status, 200);
    assert.match(await response.text(), continuation ? /event: message_stop/ : /"id":"toolu_shared"/);
  };
  await send(kimiModel, "Kimi seed");
  await send(MODEL, "Z.ai seed");
  await send(MODEL, "Kimi seed", true);
  await send(kimiModel, "Z.ai seed", true);
  await send(MODEL, "Z.ai seed", true);
  await send(kimiModel, "Kimi seed", true);
  for (const provider of ["kimi", "zai"] as const) {
    assert.deepEqual(turns[provider], [undefined, { role: "assistant", content: [tool] },
      { role: "assistant", content: [thinking(provider), tool] }]);
  }
});

it("sends a tool result without thinking on a cache miss and returns fixed refusal text", async t => {
  const tool = { type: "tool_use", id: "toolu_fixture", name: "Read", input: { path: "file.txt" } };
  const ask = { role: "user", content: "Read file.txt" };
  const result = { role: "user", content: [{ type: "tool_result", tool_use_id: tool.id, content: "fixture result" }] };
  const hidden = { type: "thinking", thinking: "FAKE-ZAI-CLIENT-THOUGHT", signature: "FAKE-ZAI-CLIENT-SIGNATURE" };
  const rig = await start(t, {}, { [KEY_ENV]: KEY }, async () => new Response(
    JSON.stringify({ error: { message: "FAKE-ZAI-UPSTREAM-REFUSAL" } }), { status: 400, headers: jsonHeaders },
  ));
  const response = await rig.send(request(MODEL, true, { messages: [ask, { role: "assistant", content: [hidden, tool] }, result] }));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { type: "error", error: {
    type: "invalid_request_error", message: "Z.ai refused the request as not valid.",
  } });
  assert.deepEqual(JSON.parse(String(rig.calls[0]?.init?.body)).messages, [ask, { role: "assistant", content: [tool] }, result]);
  assert.equal(rig.anthropic.requests.length, 0);
});

it("returns fixed local 401 replies for missing or malformed keys", async t => {
  const alternateKeys = { ZAI_API_KEY: KEY, ANTHROPIC_API_KEY: KEY, ANTHROPIC_AUTH_TOKEN: KEY };
  for (const [keyEnv, reason] of [[alternateKeys, "missing"], [{ ...alternateKeys, [KEY_ENV]: "invalid" }, "malformed"]] as const) {
    const rig = await start(t, {}, keyEnv);
    const response = await rig.send(request());
    assert.equal(response.status, 401);
    const body = await response.text();
    assert.match(body, new RegExp(`Z\\.ai key is ${reason}\\. Run \`subswitch login zai\``));
    assert.doesNotMatch(body, /FAKE-ZAI|invalid"/);
    assert.deepEqual(rig.reads, [KEY_ENV]);
    assert.equal(rig.calls.length, 0);
    assert.equal(rig.anthropic.requests.length, 0);
  }
});

it("does not read the key or call upstream if the client cancels before Z.ai loads the key", async t => {
  const loaded = loadConfig({ configPath: "fixture", env: {}, readFile: () => JSON.stringify({ providers: { zai: { baseUrl: BASE_URL } } }) });
  assert.ok(loaded.ok);
  const reads: string[] = [];
  const calls: string[] = [];
  const built = buildDeps(loaded.value.config, { log() {} }, { providerDeps: {
    ...refusingProviderDeps([]), zai: { transport: "fake", keyEnv: { get [KEY_ENV]() { reads.push(KEY_ENV); return KEY; } },
      fetch: async url => { calls.push(String(url)); return reply(); } },
  } });
  assert.ok(built.ok);
  const deps = built.value;
  t.after(deps.shutdownProviders);
  const route = deps.providers.zai;
  const dispatch = new EventEmitter();
  const server = createProxyServer({ ...deps, providers: { ...deps.providers, zai: {
    ...route,
    async handleMessages(req, res, ...args) {
      // Wait for the real socket close at the dispatch boundary, without a timer race.
      const closed = once(res, "close");
      dispatch.emit("entered");
      try {
        await closed;
        return await route.handleMessages(req, res, ...args);
      } finally { dispatch.emit("finished"); }
    },
  } } });
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  assert.ok((await listenServer(server, 0, "127.0.0.1")).ok);
  const { port } = server.address() as AddressInfo;
  const controller = new AbortController();
  const entered = once(dispatch, "entered");
  const finished = once(dispatch, "finished");
  const response = assert.rejects(fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: "POST", headers: jsonHeaders, body: request(), signal: controller.signal,
  }), { name: "AbortError" });
  await Promise.all([entered.then(() => controller.abort()), response, finished]);
  assert.deepEqual(reads, []);
  assert.deepEqual(calls, []);
});

it("closes the upstream stream after the client cancels", async t => {
  let cancel = (): void => assert.fail("The upstream cancel recorder is not connected");
  const canceled = new Promise<void>(resolve => { cancel = resolve; });
  const controller = new AbortController();
  const rig = await start(t, {}, { [KEY_ENV]: KEY }, async (_url, init) => {
    const encoder = new TextEncoder();
    const first = messageFrames(nativeEvents())[0] ?? "";
    const stream = new ReadableStream<Uint8Array>({
      start(sink) { sink.enqueue(encoder.encode(first)); },
      cancel() { cancel(); },
    });
    init?.signal?.addEventListener("abort", () => cancel(), { once: true });
    return new Response(stream, { headers: sseHeaders });
  });
  const response = await fetch(rig.url + "/v1/messages", { method: "POST", headers: jsonHeaders, body: request(), signal: controller.signal });
  assert.equal(response.status, 200);
  assert.match(new TextDecoder().decode((await response.body?.getReader().read())?.value), /event: message_start/);
  controller.abort();
  const timeout = AbortSignal.timeout(2000);
  const expired = new Promise<never>((_resolve, reject) => timeout.addEventListener("abort", () => reject(timeout.reason), { once: true }));
  await Promise.race([canceled, expired]);
});

const configInput = (data: Record<string, unknown>) => ({ configPath: "fixture", env: {}, readFile: () => JSON.stringify(data) });

const useReload = async (t: TestContext, initial: object, providerDeps: ProviderDeps) => {
  const home = await mkdtemp(join(tmpdir(), "zai-reload-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, "config.json");
  let now = 0;
  const lines: string[] = [];
  const write = (data: object) => writeFile(path, JSON.stringify(data), { mode: 0o600 });
  const start = () => startSubswitch({}, { providerDeps,
    logger: { log: (level, event, fields) => lines.push(renderLogLine(level, event, fields)) },
    reload: { clock: { monotonic: () => now }, source: { paths: [path], load: parse => parse({
      configPath: path, globalConfigPath: false, env: {}, cwd: home, homeDir: home,
    }) } },
  });
  const send = (relay: Awaited<ReturnType<typeof start>>, route = "/v1/messages") =>
    fetch(relay.url + route, { method: "POST", headers: jsonHeaders, body: request(MODEL, false), signal: AbortSignal.timeout(3000) });
  const reload = async (data: object) => { await write(data); now += 1000; };
  await write(initial);
  const relay = await start();
  t.after(() => relay.close());
  return { relay, send, start, reload, lines };
};

it("turns Z.ai on and off on reload but uses a new key only after restart", async t => {
  const recorded = liveZai(KEY);
  const rig = await useReload(t, {}, { zai: recorded.zai });
  const on = { providers: { zai: {} } };
  const verify = async (relay: typeof rig.relay, enabled: boolean) => {
    if (enabled) {
      const res = await rig.send(relay);
      assert.equal(res.status, 200);
      assert.match(await res.text(), /Z\.ai fixture answer/);
      return;
    }
    for (const path of ["/v1/messages", "/v1/messages/count_tokens"]) {
      const res = await rig.send(relay, path);
      assert.equal(res.status, 400, path);
      assert.deepEqual(await res.json(), {
        type: "error", error: { type: "invalid_request_error", message: "Z.ai is not turned on. Run `subswitch login zai`." },
      }, path);
    }
  };
  await verify(rig.relay, false);
  assert.deepEqual([recorded.reads, recorded.execs, recorded.sends], [[], [], []]);
  await rig.reload(on);
  await verify(rig.relay, true);
  recorded.setKey(keys.secondary);
  await rig.reload({ providers: { zai: { requestTimeoutMs: 1000 } } });
  await verify(rig.relay, true);
  await rig.reload({});
  await verify(rig.relay, false);
  await rig.reload(on);
  await verify(rig.relay, true);
  assert.deepEqual(recorded.sends.map(call => call.bearer), Array(3).fill(`Bearer ${KEY}`));
  assert.deepEqual(recorded.reads, [KEY_ENV]);
  await rig.relay.close();
  const restarted = await rig.start();
  t.after(() => restarted.close());
  await verify(restarted, true);
  assert.equal(recorded.sends.at(-1)?.bearer, `Bearer ${keys.secondary}`);
  assert.deepEqual(recorded.reads, [KEY_ENV, KEY_ENV]);
  assert.deepEqual(recorded.execs, []);
});

it("refuses live loopback and Z.ai auth fallback reloads and preserves the active snapshot", async t => {
  const recorded = liveZai(KEY);
  const start = { providers: { zai: {} } };
  const rig = await useReload(t, start, { zai: recorded.zai });
  const baseline = await rig.send(rig.relay, "/v1/messages/count_tokens");
  assert.equal(baseline.status, 200);
  const tokens: unknown = await baseline.json();
  for (const [data, reason] of [
    [{ providers: { zai: { baseUrl: BASE_URL } } }, "host"],
    [{ authFallbacks: { "zai:glm": { claudeModel: "sonnet" } } }, "schema"],
    [{ authFallbacks: { "zai:unknown-fixture": { claudeModel: "sonnet" } } }, "schema"],
  ] as const) {
    await rig.reload(data);
    const res = await rig.send(rig.relay, "/v1/messages/count_tokens");
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), tokens);
    assert.equal(rig.lines.filter(line => line.includes("event=config_reload_rejected")).at(-1),
      `level=warn event=config_reload_rejected reason=${reason}`);
  }
  assert.deepEqual([recorded.reads, recorded.execs, recorded.sends], [[], [], []]);
  const res = await rig.send(rig.relay);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Z\.ai fixture answer/);
  assert.deepEqual(recorded.reads, [KEY_ENV]);
  assert.deepEqual(recorded.sends, [{ url: "https://api.z.ai/api/anthropic/v1/messages", bearer: `Bearer ${KEY}` }]);
});

it("keeps transient and non-retry headers local to concurrent folded replies", async t => {
  const rig = await start(t, {}, { [KEY_ENV]: KEY }, async (_url, init) => {
    const body = String(init?.body);
    const code = body.includes("fixture-quota") ? "1308" : "1302";
    return new Response(messageFrames([nativeEvents()[0] ?? {}, { type: "error", error: { code, message: KEY } }]).join(""),
      { headers: { ...sseHeaders, "retry-after": "12" } });
  });
  const requests = ["fixture-quota", "fixture-transient"].map(content =>
    rig.send(request(MODEL, false, { messages: [{ role: "user", content }] })));
  const responses = await Promise.all(requests);
  assert.deepEqual(responses.map(r => [r.status, r.headers.get("x-should-retry"), r.headers.get("retry-after")]),
    [[429, "false", null], [429, null, null]]);
  for (const r of responses) assert.doesNotMatch(await r.text(), /FAKE-ZAI-/);
});

it("passes only a digits-only retry delay for a pre-stream Z.ai 1302 reply", async t => {
  for (const [upstreamDelay, expectedDelay] of [["12", "12"], ["12s", null]] as const) {
    const rig = await start(t, {}, { [KEY_ENV]: KEY }, async () => new Response(
      JSON.stringify({ type: "error", error: { code: "1302" } }),
      { status: 429, headers: { ...jsonHeaders, "retry-after": upstreamDelay, "x-should-retry": "false" } },
    ));
    const response = await rig.send(request());
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("retry-after"), expectedDelay);
    assert.equal(response.headers.get("x-should-retry"), null);
    assert.match(await response.text(), /Z\.ai limited the request rate\. Retry later\./);
  }
});

it("passes a digits-only retry delay only when the transient reply uses HTTP error status", async t => {
  const rig = await start(t, {}, { [KEY_ENV]: KEY }, async (_url, init) => {
    const query = String(init?.body);
    return new Response(JSON.stringify({ type: "error", error: { code: "1305", message: KEY } }), {
      status: query.includes("fixture-envelope") ? 200 : 429,
      headers: { ...jsonHeaders, "retry-after": query.includes("fixture-invalid") ? "tomorrow" : "12" },
    });
  });
  for (const [content, retryAfter] of [["fixture-http", "12"], ["fixture-envelope", null], ["fixture-invalid", null]] as const) {
    const reply = await rig.send(request(MODEL, true, { messages: [{ role: "user", content }] }));
    assert.equal(reply.status, 429);
    assert.equal(reply.headers.get("retry-after"), retryAfter);
    assert.equal(reply.headers.get("x-should-retry"), null);
    assert.match(await reply.text(), /Z\.ai is temporarily overloaded/);
  }
});

it("does not send a Codex client request to the Z.ai leg", async t => {
  const openai = await startFakeUpstream((_req, res) => {
    res.writeHead(400, jsonHeaders);
    res.end(JSON.stringify({ error: { code: "model_not_found" } }));
  });
  t.after(() => openai.close());
  const rig = await start(t, {}, { [KEY_ENV]: KEY }, async () => reply(), { codexIngress: {
    enabled: true, subscriptionBaseUrl: openai.url, apiBaseUrl: openai.url,
  } });
  const body = JSON.stringify({ model: MODEL, input: "fixture", stream: false });
  const response = await rig.send(body, "/codex/v1/responses", { ...jsonHeaders, authorization: "Bearer FAKE-ZAI-CODEX-CLIENT" });
  assert.equal(response.status, 400);
  assert.match(await response.text(), /subswitch_codex_client_removed/);
  assert.equal(openai.connectionCount, 0);
  assert.deepEqual(rig.calls, []);
  assert.deepEqual(rig.reads, []);
  const control = await rig.send(request());
  assert.equal(control.status, 200);
  await control.text();
  assert.equal(rig.calls.length, 1);
});

it("does not install an auth fallback for Z.ai even with an unvalidated in-memory entry", async t => {
  const fallbacks = { "zai:glm": { claudeModel: "sonnet" },
    "zai:unknown-fixture": { claudeModel: "sonnet" }, "together:fixture/model": { claudeModel: "sonnet" } };
  const result = loadConfigCandidate(configInput({ providers: { zai: {}, together: {} }, authFallbacks: fallbacks }));
  assert.ok(result.ok);
  assert.deepEqual(result.value.config.authFallbacks, fallbacks);
  const deps = buildDeps(result.value.config, { log() {} }, { providerDeps: refusingProviderDeps([]) });
  assert.ok(deps.ok);
  t.after(() => deps.value.shutdownProviders());
  const table = deps.value.initialSnapshot.authFallbacks;
  assert.equal(table.get("zai:glm"), undefined);
  assert.equal(table.get("zai:unknown-fixture"), undefined);
  assert.ok(table.get("together:fixture/model"));
});
