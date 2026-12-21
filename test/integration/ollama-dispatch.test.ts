import assert from "node:assert/strict";
import { Agent, request, type IncomingMessage } from "node:http";
import { test, type TestContext } from "node:test";
import { SharedRouting } from "../../src/routing/shared-routing.js";
import { nativeCredential } from "../fixtures/native-profile.js";
import { startFakeUpstream, startSubswitch } from "./fake-upstreams.js";

const MODEL = "ollama:gemma4";
const GUARD_BYTES = 8192;
const PATHS = ["/v1/messages", "/v1/messages/count_tokens"] as const;
const UNREAD = /Subswitch could not read the model .* Put the model field first in the request body\./;
const TOO_LARGE = /request body exceeds/;
const jsonHeaders = { "content-type": "application/json" };

async function start(t: TestContext, overrides: Record<string, unknown> = {}) {
  const anthropic = await startFakeUpstream((_req, res) => res.end("Anthropic fixture"));
  t.after(() => anthropic.close());
  const ss = await startSubswitch({ anthropic: { baseUrl: anthropic.url },
    limits: { maxBufferedBodyBytes: GUARD_BYTES }, ...overrides }, {
    fetchImpl: async () => new Response("Unexpected explicit route", { status: 500 }),
  });
  t.after(() => ss.close());
  const send = (path: string, body: string) => fetch(ss.url + path, {
    method: "POST", headers: jsonHeaders, body, signal: AbortSignal.timeout(3000),
  });
  return { anthropic, send, url: ss.url };
}

type Rig = Awaited<ReturnType<typeof start>>;

async function receive(res: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of res) chunks.push(chunk);
  return { status: res.statusCode, text: Buffer.concat(chunks).toString() };
}

// Use real HTTP chunks, independent of how the socket groups writes.
function upload(url: string, contentLength?: number, agent?: Agent) {
  const { port, pathname } = new URL(url);
  const req = request({ hostname: "127.0.0.1", port, path: pathname, agent, method: "POST", signal: AbortSignal.timeout(3000), headers: {
    ...jsonHeaders, ...(contentLength === undefined ? { "transfer-encoding": "chunked" } : { "content-length": contentLength }),
  } });
  const response = new Promise<Awaited<ReturnType<typeof receive>>>((resolve, reject) => {
    req.once("error", reject);
    req.once("response", res => { void receive(res).then(resolve, reject); });
  });
  return { req, response };
}

async function refused(rig: Rig, path: string, body: string, status: number, message?: RegExp) {
  const response = await rig.send(path, body);
  const text = await response.text();
  assert.equal(response.status, status, text);
  if (message !== undefined) assert.match(text, message);
  assert.equal(rig.anthropic.requests.length, 0);
  assert.equal(rig.anthropic.connectionCount, 0);
}

async function passed(rig: Rig, path: string, body: string) {
  const response = await rig.send(path, body);
  assert.equal(await response.text(), "Anthropic fixture");
  assert.equal(response.status, 200);
  assert.deepEqual(rig.anthropic.requests.at(-1)?.body, Buffer.from(body));
  assert.equal(rig.anthropic.requests.at(-1)?.url, path);
}

const leadingAtEdge = (extra: number) => {
  const prefix = '{"model":';
  const literal = '"ollama:';
  return prefix + " ".repeat(GUARD_BYTES + extra - prefix.length - literal.length) + literal;
};

test("refuses invalid and overlong Ollama ids locally", async t => {
  const rig = await start(t);
  for (const path of PATHS) {
    for (const model of ["ollama:../gemma4", `ollama:${"x".repeat(194)}`]) {
      await refused(rig, path, JSON.stringify({ model }), 400, /Invalid model id after the ollama: qualifier\./);
    }
  }
});

test("reserves Ollama ahead of explicit routes when on or off", async t => {
  // Config route labels cannot contain a colon. Give the real matcher an alias
  // for the qualified name so this guard can fail independently of that schema.
  const match = SharedRouting.prototype.match;
  const matcher = t.mock.method(SharedRouting.prototype, "match", function (this: SharedRouting,
    body: Parameters<SharedRouting["match"]>[0], client: Parameters<SharedRouting["match"]>[1]) {
    return match.call(this, body.model === MODEL ? { model: "fixture" } : body, client);
  });
  const ollama = await startFakeUpstream((_req, res) => res.end("Ollama fixture"));
  t.after(() => ollama.close());
  const profile = { provider: "codex", product: "chatgpt-codex", billing: "subscription", account: "fixture",
    credential: nativeCredential("codex", "ollama-dispatch-fixture") };
  for (const enabled of [true, false]) {
    const rig = await start(t, {
      configVersion: 2, accessProfiles: { fixture: profile },
      routes: { fixture: { clients: ["claude-code"], primary: { profile: "fixture", model: "gpt-5.6-sol", effort: "high" } } },
      providers: { ollama: { enabled, address: new URL(ollama.url).host } },
    });
    const before = matcher.mock.callCount();
    for (const path of PATHS) {
      const body = JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "fixture" }],
        ...(path === "/v1/messages" ? { max_tokens: 1 } : {}) });
      await refused(rig, path, body, enabled ? 503 : 400, enabled ? undefined : /Ollama is not turned on\./);
    }
    assert.equal(matcher.mock.callCount(), before);
    const control = await rig.send("/v1/messages/count_tokens", '{"model":"fixture"}');
    assert.equal(control.status, 200);
    assert.equal(control.headers.get("x-subswitch-token-count"), "estimated");
    await control.text();
    assert.equal(ollama.connectionCount, 0);
  }
});

test("refuses over-window Ollama on both endpoints, with off before 413", async t => {
  for (const enabled of [true, false]) {
    const rig = await start(t, { providers: { ollama: { enabled } } });
    const padding = "x".repeat(GUARD_BYTES);
    for (const path of PATHS) {
      await refused(rig, path, JSON.stringify({ model: MODEL, padding }), enabled ? 413 : 400,
        enabled ? TOO_LARGE : /Ollama is not turned on\./);
      // A second key is not read by the leading-model sniff.
      await refused(rig, path, JSON.stringify({ stream: false, model: MODEL, padding }), 400, UNREAD);
    }
  }
});

test("refuses a complete literal at byte 8192 before the upload ends", async t => {
  const rig = await start(t);
  const prefix = leadingAtEdge(0);
  // A tail above the socket high-water mark needs the relay to resume the upload.
  const tail = 'gemma4","padding":"' + "x".repeat(128 * 1024) + '"}';
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  const { req, response } = upload(rig.url + PATHS[0], prefix.length + tail.length, agent);
  req.write(prefix);
  const reply = await response;
  assert.equal(reply.status, 400);
  assert.match(reply.text, UNREAD);
  assert.equal(req.writableEnded, false);
  await new Promise<void>((resolve, reject) => {
    req.once("error", reject);
    req.end(tail, resolve);
  });
  const next = request(`${rig.url}/__subswitch/health`, { agent, signal: AbortSignal.timeout(3000) });
  const health = new Promise<number | undefined>((resolve, reject) => {
    next.once("error", reject);
    next.once("response", res => { res.resume(); resolve(res.statusCode); });
  });
  next.end();
  assert.equal(await health, 200);
  assert.equal(next.reusedSocket, true);
  assert.equal(rig.anthropic.requests.length, 0);
  assert.equal(rig.anthropic.connectionCount, 0);
});

test("passes through an Ollama literal split by the 8192-byte edge", async t => {
  const rig = await start(t);
  await passed(rig, PATHS[0], leadingAtEdge(1) + 'gemma4"}');
  assert.equal(rig.anthropic.requests.length, 1);
});

test("keeps the guard window for declared and split chunked bodies below 8 KiB", async t => {
  const rig = await start(t, { limits: { maxBufferedBodyBytes: 128 } });
  const prefix = leadingAtEdge(0);
  const tail = 'gemma4"}';
  for (const declared of [true, false]) {
    const { req, response } = upload(rig.url + PATHS[1], declared ? prefix.length + tail.length : undefined);
    req.write(prefix.slice(0, -2));
    req.write(prefix.slice(-2));
    req.end(tail);
    const reply = await response;
    assert.equal(reply.status, 400, reply.text);
    assert.match(reply.text, UNREAD);
    assert.equal(rig.anthropic.requests.length, 0);
    assert.equal(rig.anthropic.connectionCount, 0);
  }
});

test("refuses unread complete bodies with the literal and passes the others unchanged", async t => {
  const rig = await start(t);
  for (const path of PATHS) {
    await refused(rig, path, '{"model":"ollama:gemma4",', 400, UNREAD);
    await refused(rig, path, '{"model":42,"metadata":"ollama:gemma4"}', 400, UNREAD);
  }
  // A read model wins over incidental occurrences of the literal.
  await refused(rig, PATHS[0], '{"model":"zai:unknown",', 400, /Invalid model id after the zai: qualifier\./);
  for (const body of ['{"model":"claude-sonnet-4-6",', '{"model":42}', '{"model":"claude-sonnet-4-6","metadata":"ollama:gemma4"}']) {
    await passed(rig, PATHS[0], body);
  }
  assert.equal(rig.anthropic.requests.length, 3);
});

test("passes an unread body that ends inside the guard window unchanged", async t => {
  const rig = await start(t, { limits: { maxBufferedBodyBytes: 128 } });
  const body = JSON.stringify({ padding: "x".repeat(200), model: "claude-sonnet-4-6" });
  await passed(rig, PATHS[0], body);
  const { req, response } = upload(rig.url + PATHS[1]);
  req.write(body.slice(0, 150));
  req.end(body.slice(150));
  assert.deepEqual(await response, { status: 200, text: "Anthropic fixture" });
  assert.deepEqual(rig.anthropic.requests.map(({ body: sent }) => sent), [Buffer.from(body), Buffer.from(body)]);
});
