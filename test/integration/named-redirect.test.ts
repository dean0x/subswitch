import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import type { LogFields } from "../../src/logger.js";
import { object } from "../../src/plain-object.js";
import {
  makeAccessToken, makeAuthFileContent, rawHttpRequest, sseHandler, startFakeUpstream, startSubswitch,
  type RecordedRequest, type UpstreamHandler,
} from "./fake-upstreams.js";

const claude = "claude-opus-5-5";
const short = "review";
const long = "review-with-more-context";
const sol = "gpt-6.2-sol";
const astra = "gpt-6.2-astra";
const rule = (id = sol) => ({ primary: "anthropic", claudeModel: claude, fallbacks: [{ target: `codex:${id}` }] });
const turn = (model: string, text = "é") =>
  ` { "model" : "${model}", "max_tokens":64, "messages":[{"role":"user","content":"${text}"}] }\n`;
const headers = [
  "Anthropic-Beta", "feature-one", "Anthropic-Beta", "feature-two", "Anthropic-Version", "2023-06-01",
  "X-Client-Trace", "named-redirect-test",
];
const requestHeaders = (length: string) => ["Content-Type", "application/json", "Content-Length", length, ...headers];
const limited: UpstreamHandler = (_req, res) => res.writeHead(429, { "anthropic-ratelimit-unified-status": "rejected" }).end("origin limit");
const refused = {
  type: "error", error: { type: "invalid_request_error", message: "Model redirect is not available for this request." },
};

const startFallback = async (t: TestContext) => {
  const sse = await readFile(new URL("../fixtures/response/text-only.sse", import.meta.url), "utf8");
  const upstream = await startFakeUpstream(sseHandler(sse));
  t.after(upstream.close);
  const dir = await mkdtemp(join(tmpdir(), "subswitch-named-redirect-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const authFile = join(dir, "test-auth.json");
  await writeFile(authFile, makeAuthFileContent(makeAccessToken(Date.now() + 3_600_000)), { mode: 0o600 });
  return { upstream, config: { baseUrl: upstream.url, oauthTokenUrl: `${upstream.url}/token`, authFile } };
};

const fixture = async (t: TestContext, modelRedirects: Record<string, unknown>, options: {
  origin?: UpstreamHandler; window?: number;
} = {}) => {
  const origin = await startFakeUpstream(options.origin ?? ((_req, res) => res.writeHead(200).end("origin ok")));
  t.after(origin.close);
  const fallback = await startFallback(t);
  const log: Array<{ event: string; fields: LogFields | undefined }> = [];
  const resolved: string[] = [];
  const relay = await startSubswitch({ anthropic: { baseUrl: origin.url }, modelRedirects,
    limits: { maxBufferedBodyBytes: options.window }, providers: { codex: fallback.config },
  }, {
    logger: { log: (_level, event, fields) => { log.push({ event, fields }); } },
    resolve: name => { resolved.push(name); return { kind: "unresolved" }; },
  });
  t.after(relay.close);
  const post = (body: string, path = "/v1/messages") => rawHttpRequest(`${relay.url}${path}`, {
    method: "POST", body: Buffer.from(body), rawHeaders: requestHeaders(String(Buffer.byteLength(body))),
  });
  return { origin, fallback: fallback.upstream, url: relay.url, log, resolved, post };
};

const modelIn = (body: unknown): unknown => {
  if (!Buffer.isBuffer(body)) return undefined;
  const parsed: unknown = JSON.parse(body.toString());
  return object(parsed)?.["model"];
};
const wireBody = (req: RecordedRequest | undefined) => ({ body: req?.body, length: req?.headers["content-length"] });
const wireHeaders = (raw: readonly string[], include: (name: string) => boolean) =>
  raw.filter((_value, i) => include(raw[i - (i % 2)]?.toLowerCase() ?? ""));
const expectedBody = (body: string) => ({ body: Buffer.from(body), length: String(Buffer.byteLength(body)) });

it("uses each named source's own fallback after a rejected 429", async t => {
  const rig = await fixture(t, { [short]: rule(), [long]: rule(astra) }, { origin: limited });
  const first = await rig.post(turn(short));
  const second = await rig.post(turn(long));
  assert.deepEqual({
    replies: [first, second].map(reply => [reply.status, reply.status === 200 ? modelIn(reply.body) : reply.body.toString()]),
    modelsAtOrigin: rig.origin.requests.map(req => modelIn(req.body)),
    modelsAtFallback: rig.fallback.requests.map(req => modelIn(req.body)),
    routes: rig.log.filter(entry => entry.event === "request_complete").map(({ fields }) =>
      [fields?.model, fields?.route, fields?.redirect]),
  }, {
    replies: [[200, sol], [200, astra]], modelsAtOrigin: [claude, claude], modelsAtFallback: [sol, astra],
    routes: [[short, `codex:messages:${sol}`, `${short}->codex:${sol}`], [long, `codex:messages:${astra}`, `${long}->codex:${astra}`]],
  });
});

for (const [source, size] of [[short, "longer"], [long, "shorter"]] as const) {
  it(`sets the byte length for a ${size} Claude id and preserves origin-bound header lines`, async t => {
    const rig = await fixture(t, { [source]: rule() });
    const reply = await rig.post(turn(source));
    const request = rig.origin.requests[0];
    const expected = expectedBody(turn(claude));
    const originHeaders = wireHeaders(request?.rawHeaders ?? [], name => name !== "host" && name !== "connection");
    assert.deepEqual([reply.status, request?.body, originHeaders],
      [200, expected.body, ["Content-Type", "application/json", ...headers, "content-length", expected.length]]);
  });
}

it("sends one origin Host and byte length for a buffered chunked named request", async t => {
  const rig = await fixture(t, { [short]: rule() });
  const reply = await rawHttpRequest(`${rig.url}/v1/messages`, {
    method: "POST", body: Buffer.from(turn(short)), rawHeaders: [
      "Content-Type", "application/json", "Transfer-Encoding", "chunked",
      "Connection", "close, X-Local-Hop", "X-Local-Hop", "test-hop", "x-subswitch-capability", "test-only",
    ],
  });
  const request = rig.origin.requests[0];
  const expected = expectedBody(turn(claude));
  const framing = wireHeaders(request?.rawHeaders ?? [], name =>
    ["host", "content-length", "transfer-encoding", "x-local-hop", "x-subswitch-capability"].includes(name));
  assert.deepEqual([reply.status, request?.body, framing],
    [200, expected.body, ["Host", new URL(rig.origin.url).host, "content-length", expected.length]]);
});

it("does not match a second rule or resolve the rewritten model", async t => {
  const rig = await fixture(t, { [short]: rule(), [claude]: { target: `codex:${astra}` } });
  const reply = await rig.post(turn(short));
  const control = await rig.post(turn(claude));
  assert.deepEqual([reply.status, reply.body.toString(), rig.origin.requests.map(req => modelIn(req.body)),
    control.status, rig.fallback.requests.map(req => modelIn(req.body)), rig.resolved],
  [200, "origin ok", [claude], 200, [astra], []]);
});

it("preserves all origin-bound headers and bytes for a reserved primary source", async t => {
  const rig = await fixture(t, { [claude]: { primary: "anthropic", fallbacks: [{ target: `codex:${sol}` }] } });
  const input = turn(claude);
  const reply = await rig.post(input);
  const request = rig.origin.requests[0];
  assert.deepEqual([reply.status, request?.body, wireHeaders(request?.rawHeaders ?? [], name => name !== "host" && name !== "connection")],
    [200, Buffer.from(input), requestHeaders(String(Buffer.byteLength(input)))]);
});

it("rewrites a disabled named rule without a resolve or a hop after a rejected 429", async t => {
  const rig = await fixture(t, { [short]: { ...rule(), enabled: false }, [long]: rule() }, { origin: limited });
  const reply = await rig.post(turn(short));
  assert.deepEqual([reply.status, reply.body.toString(), wireBody(rig.origin.requests[0]), rig.resolved, rig.fallback.connectionCount],
    [429, "origin limit", expectedBody(turn(claude)), [], 0]);
  assert.deepEqual({
    unresolvedWarnings: rig.log.filter(entry => entry.event === "model_unresolved").length,
    route: rig.log.find(entry => entry.event === "request_complete")?.fields?.route,
  }, { unresolvedWarnings: 0, route: "anthropic" });
});

it("splices the leading model of an over-window body and does not hop after a rejected 429", async t => {
  const rig = await fixture(t, { [short]: rule() }, { origin: limited, window: 128 });
  const text = "é".repeat(70_000);
  const reply = await rig.post(turn(short, text));
  assert.deepEqual([reply.status, wireBody(rig.origin.requests[0]), rig.fallback.connectionCount,
    rig.log.find(entry => entry.event === "request_complete")?.fields?.bodyMode],
  [429, expectedBody(turn(claude, text)), 0, "streamed"]);
});

it("refuses an over-window splice whose length would overflow and closes the incomplete upload", { timeout: 6_000 }, async t => {
  const rig = await fixture(t, { [short]: rule() }, { window: 128 });
  const socket = new Socket();
  t.after(() => { socket.destroy(); });
  let received = "";
  socket.setEncoding("utf8").on("data", (chunk: string) => { received += chunk; });
  const closed = new Promise<boolean>((resolve, reject) => {
    socket.once("error", reject).once("close", () => resolve(true));
    socket.setTimeout(4_000, () => resolve(false));
  });
  const port = Number(new URL(rig.url).port);
  socket.connect(port, "127.0.0.1").write(`POST /v1/messages HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n` +
    `Content-Length: 9007199254740991\r\nConnection: keep-alive\r\n\r\n${turn(short, "x".repeat(256))}`);
  assert.deepEqual([await closed, /HTTP\/1\.1 400 .*\r\n/.test(received), /\r\nx-subswitch-synthesized: 1\r\n/i.test(received),
    rig.origin.connectionCount, rig.fallback.connectionCount, rig.log.find(entry => entry.event === "request_complete")?.fields?.route],
  [true, true, true, 0, 0, "redirect_refused"]);
});

it("warns and forwards an unsniffed body unchanged when the only named rule is disabled", async t => {
  const rig = await fixture(t, { [short]: { ...rule(), enabled: false } }, { window: 128 });
  const input = `{"pad":"${"x".repeat(256)}","model":"${short}"}`;
  const reply = await rig.post(input);
  assert.deepEqual([reply.status, wireBody(rig.origin.requests[0]), rig.log.filter(entry => entry.event === "model_redirect_unsniffed")],
    [200, expectedBody(input), [{ event: "model_redirect_unsniffed", fields: { path: "/v1/messages" } }]]);
});

it("forwards an unsniffed body unchanged without a warning for a reserved primary rule", async t => {
  const rig = await fixture(t, { [claude]: { primary: "anthropic", fallbacks: [{ target: `codex:${sol}` }] } }, { window: 8 * 1024 });
  const input = `${" ".repeat(9 * 1024)}${turn(claude)}`;
  const reply = await rig.post(input);
  const warnings = rig.log.filter(entry => entry.event === "model_redirect_unsniffed");
  assert.deepEqual([reply.status, rig.origin.requests[0]?.body, warnings], [200, Buffer.from(input), []]);
});

it("rewrites count_tokens for Anthropic without a hop after a rejected 429", async t => {
  const path = "/v1/messages/count_tokens";
  const input = (model: string) => `{"messages":[{"role":"user","content":"é"}],"model":"${model}"}`;
  const rig = await fixture(t, { [short]: rule() }, { origin: limited });
  const reply = await rig.post(input(short), path);
  assert.deepEqual([reply.status, rig.origin.requests[0]?.url, wireBody(rig.origin.requests[0]), rig.fallback.connectionCount],
    [429, path, expectedBody(input(claude)), 0]);
});

for (const [label, input] of [
  ["two named values", `{"model":"${short}","mo\\u0064el":"${short}"}`],
  ["a named value before a different model", `{"tools":[],"mo\\u0064el":"re\\u0076iew","model":"${claude}"}`],
] as const) {
  it(`refuses duplicate top-level model keys with ${label} before contact with any upstream`, async t => {
    const rig = await fixture(t, { [short]: rule() });
    const reply = await rig.post(input);
    const body: unknown = reply.status === 400 ? JSON.parse(reply.body.toString()) : reply.body.toString();
    assert.deepEqual([reply.status, wireHeaders(reply.rawHeaders, name => name === "x-subswitch-synthesized").at(-1),
      body, rig.origin.connectionCount, rig.fallback.connectionCount,
      rig.log.find(entry => entry.event === "request_complete")?.fields?.route],
    [400, "1", refused, 0, 0, "redirect_refused"]);
  });
}
