import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { it } from "node:test";
import type { GeminiProviderConfig } from "../../src/config.js";
import { createGeminiAuth, createGeminiProcessState } from "../../src/gemini-auth.js";
import { createGeminiHandler, type GeminiHandlerDeps } from "../../src/gemini-handler.js";
import { MODEL_REGISTRY, buildRoutingTable, resolveModel } from "../../src/models.js";
import { emptyAliases } from "../helpers/provider-aliases.js";
import { ReasoningCache } from "../../src/reasoning-cache.js";
import { ok } from "../../src/result.js";

const host = "https://daily-cloudcode-pa.googleapis.com";
const bootstrapUrl = `${host}/v1internal:loadCodeAssist`;
const generateUrl = `${host}/v1internal:streamGenerateContent?alt=sse`;
const clientBearer = "Bearer PRIVATE-CLAUDE-FIXTURE";
const access = `fixture-${randomUUID()}`;
const refresh = `fixture-${randomUUID()}`;
const project = "private-fixture-project";
const provider: GeminiProviderConfig = {
  optedIn: true, baseUrl: `${host}/`, aliases: {}, requestTimeoutMs: 5000, streamIdleTimeoutMs: 5000,
  signatureCache: { maxEntries: 8, maxBytes: 4096 },
};
const request = { model: "gemini-fixture", messages: [{ role: "user", content: "hello" }] };
const client = { headers: { authorization: clientBearer, cookie: "PRIVATE-CLIENT-COOKIE" } } as unknown as IncomingMessage;
const sse = (...frames: readonly object[]) => new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(""), {
  headers: { "content-type": "text/event-stream" },
});
const candidate = (parts: readonly object[]) => ({ response: { candidates: [{ content: { parts }, finishReason: "STOP" }],
  usageMetadata: { promptTokenCount: 21, candidatesTokenCount: 1, thoughtsTokenCount: 2, totalTokenCount: 24 } } });
const reply = () => sse(candidate([{ text: "hello" }]));
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
};

class ClientResponse extends EventEmitter {
  status = 0;
  headers: Record<string, string> = {};
  body = "";
  get headersSent() { return this.status !== 0; }
  get writableEnded() { return this.writableFinished; }
  writableFinished = false;
  destroyed = false;
  writeHead(status: number, headers: Record<string, string>) { this.status = status; this.headers = headers; }
  write(chunk: string) { this.body += chunk; return true; }
  end(chunk = "") { this.write(chunk); this.writableFinished = true; }
}

const rig = (generate: typeof fetch, overrides: Partial<GeminiHandlerDeps> = {}, projectId = project) => {
  const processState = createGeminiProcessState();
  const { accountBlock } = processState;
  const logs: unknown[] = [];
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const reads: string[] = [];
  const signIn = { access };
  const logger: GeminiHandlerDeps["logger"] = { log: (_level, event, fields) => logs.push({ event, fields }) };
  const auth = createGeminiAuth({ now: () => Date.parse("2026-01-01"), processState, logger, register: () => true,
    reader: {
      probe: async () => { reads.push("probe"); return ok({ modifiedAtMs: 1 }); },
      readSecret: async () => {
        reads.push("read");
        const record = { token: { access_token: signIn.access, refresh_token: refresh, expiry: "2027-01-01T00:00:00Z" } };
        return ok(`go-keyring-base64:${Buffer.from(JSON.stringify(record)).toString("base64")}`);
      },
    },
  });
  const handler = createGeminiHandler({ provider, auth, accountBlock, logger, signatures: new ReasoningCache(8, 4096, true),
    fetchRaw: async (url, init) => {
      calls.push({ url: String(url), init });
      return Response.json({ cloudaicompanionProject: projectId });
    },
    fetchImpl: async (url, init) => { calls.push({ url: String(url), init }); return generate(url, init); },
    clock: { schedule: () => () => undefined }, ...overrides,
  });
  const send = async (body: Record<string, unknown> = request, model = request.model) => {
    const res = new ClientResponse();
    await handler.handleMessages(client, res as unknown as ServerResponse, Buffer.from(JSON.stringify(body)), body, model);
    return res;
  };
  return { handler, send, calls, reads, accountBlock, logs, signIn };
};

it("posts the prepared frame with only the Gemini headers and aggregates the reply", async () => {
  const { send, calls } = rig(async () => reply());
  const res = await send();
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body).content, [{ type: "text", text: "hello" }]);
  assert.deepEqual(calls.map(call => call.url), [bootstrapUrl, generateUrl]);
  const init = calls[1]?.init;
  assert.equal(init?.method, "POST");
  const headers = new Headers(init?.headers);
  assert.deepEqual([...headers.keys()], ["accept", "authorization", "content-type", "user-agent"]);
  assert.equal(headers.get("authorization"), `Bearer ${access}`);
  assert.equal(headers.get("accept"), "text/event-stream");
  assert.equal(headers.get("content-type"), "application/json");
  assert.equal(headers.get("user-agent"),
    "antigravity/cli/1.5.20 (aidev_client; os_type=darwin; arch=arm64; cl=1031873201; auth_method=consumer)");
  assert.deepEqual(JSON.parse(String(init?.body)), { project, model: request.model, requestType: "agent", request: {
    contents: [{ role: "user", parts: [{ text: "hello" }] }],
    generationConfig: { thinkingConfig: { includeThoughts: true } },
  } });
});

it("sends only declared Gemini wire IDs and keeps model names out of effort logs (TP-33, TP-34)", async () => {
  const { table } = buildRoutingTable(MODEL_REGISTRY, emptyAliases(), { cursorFamilies: true });
  assert.deepEqual(resolveModel(table, "argon"), { kind: "unresolved" });
  assert.deepEqual(resolveModel(table, "gemini:gemini-4-argon"), { kind: "invalid_qualified", provider: "gemini" });
  const { send, calls, logs } = rig(async () => reply());
  const cases = [
    ["carbon", undefined, "gemini-4-carbon-high"],
    ["neon", undefined, "gemini-4-neon-high"],
    ["hydrogen", undefined, "gemini-4-hydrogen-high"],
    ["gemini-4-hydrogen", "medium", "gemini-4-hydrogen-medium"],
    ["gemini:neon", "xhigh", "gemini-4-neon-xhigh"],
    ["gemini:neon", "low", "gemini-4-neon-high"],
    ["neon", "medium", "gemini-4-neon-high"],
  ] as const;
  for (const [name, effort] of cases) {
    const resolution = resolveModel(table, name);
    assert.ok(resolution.kind === "resolved" && resolution.target.provider === "gemini");
    const body = { ...request, model: name, ...(effort === undefined ? {} : { output_config: { effort } }) };
    assert.equal((await send(body, resolution.target.id)).status, 200, name);
  }
  assert.deepEqual(calls.filter(call => call.url === generateUrl).map(call => JSON.parse(String(call.init?.body)).model),
    cases.map(([, , wireId]) => wireId));
  assert.deepEqual(logs, [
    { event: "unsupported_effort_dropped", fields: { provider: "gemini", effort: "low" } },
    { event: "unsupported_effort_dropped", fields: { provider: "gemini", effort: "medium" } },
  ]);
});

it("sends the same Gemini body for an old effort pin with or without request effort (TP-55)", async () => {
  const { send, calls, logs } = rig(async () => reply());
  const model = "gemini-4-carbon-medium";
  assert.equal((await send({ ...request, model }, model)).status, 200);
  assert.equal((await send({ ...request, model, output_config: { effort: "low" } }, model)).status, 200);
  const frames = calls.filter(call => call.url === generateUrl).map(call => call.init?.body);
  assert.deepEqual(frames, Array<string>(2).fill(JSON.stringify({ project, model, requestType: "agent", request: {
    contents: [{ role: "user", parts: [{ text: "hello" }] }],
    generationConfig: { thinkingConfig: { includeThoughts: true } },
  } })));
  assert.deepEqual(logs, []);
});

it("rejects an image or a missing signature before any Keychain read or HTTP call", async () => {
  const { send, calls, reads } = rig(async () => reply());
  const image = await send({ ...request, messages: [{ role: "user", content: [{ type: "image" }] }] });
  assert.equal(image.status, 400);
  const missing = await send({ ...request, messages: [...request.messages, { role: "assistant", content: [
    { type: "tool_use", id: "toolu_subswitch_gemini_s_YQ", name: "Read", input: {} },
  ] }] });
  assert.equal(missing.status, 409);
  assert.deepEqual(reads, []);
  assert.deepEqual(calls, []);
});

it("does not send generate or expose the project if bootstrap returns an invalid ID", async () => {
  const { send, calls, logs } = rig(async () => reply(), {}, "PRIVATE-INVALID-PROJECT");
  const res = await send();
  assert.equal(res.status, 500);
  assert.deepEqual(calls.map(call => call.url), [bootstrapUrl]);
  assert.deepEqual(logs, [{ event: "gemini_credential_load_failed", fields: { errorCode: "bootstrap_project" } }]);
  assert.doesNotMatch(res.body, /PRIVATE-INVALID-PROJECT/);
});

it("TP-18: forbids redirects and returns a fixed reply without a redirect header", async () => {
  const { send, calls, logs } = rig(async () => Response.redirect("https://example.invalid/private-redirect", 302));
  const res = await send();
  assert.equal(res.status, 502);
  assert.equal(res.headers.location, undefined);
  assert.equal(JSON.parse(res.body).error.message, "Gemini did not complete the request. Retry later.");
  assert.deepEqual(calls.map(call => call.init?.redirect), ["error", "error"]);
  assert.deepEqual(logs, [{ event: "gemini_upstream_error", fields: { errorCode: "upstream_error" } }]);
});

it("TP-35: latches both a TOS 403 and an unknown 403 in HTTP or SSE", async () => {
  for (const mode of ["http", "stream"] as const) {
    for (const reason of ["TOS_VIOLATION", "UNSUPPORTED_CLIENT", "PRIVATE-UNKNOWN-403", undefined]) {
      const frame = { error: { code: 403, details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason }],
        message: "PRIVATE-ERROR-FIXTURE" } };
      const { send, calls, reads, accountBlock, logs } = rig(async () => mode === "http"
        ? new Response(reason === undefined ? "PRIVATE-NON-JSON" : JSON.stringify(frame), { status: 403 })
        : sse(frame));
      const res = await send({ ...request, stream: mode === "stream" });
      let expected = /Gemini account access is blocked/;
      if (mode === "http" && reason === "TOS_VIOLATION") expected = /Gemini blocked access to the account/;
      if (mode === "http" && reason === "UNSUPPORTED_CLIENT") expected = /Gemini refused this client/;
      assert.match(res.body, expected);
      assert.equal(accountBlock.isBlocked(), true);
      assert.equal((await send()).status, 403);
      assert.deepEqual(calls.map(call => call.url), [bootstrapUrl, generateUrl]);
      assert.deepEqual(reads, ["probe", "read"]);
      assert.doesNotMatch(`${res.body}${JSON.stringify(logs)}`, /PRIVATE-|NaN/);
    }
  }
});

it("keeps only a valid retry-after and returns a fixed error for an empty success reply", async () => {
  const { send } = rig(async () => new Response(null, { status: 429, headers: {
    "retry-after": "120", "x-upstream-detail": "PRIVATE-HEADER", location: "https://example.invalid/private",
  } }));
  const limited = await send();
  assert.equal(limited.status, 429);
  assert.equal(limited.headers["retry-after"], "120");
  assert.equal(limited.headers["x-upstream-detail"], undefined);
  assert.equal(limited.headers.location, undefined);

  const empty = await rig(async () => new Response(null)).send();
  assert.equal(empty.status, 502);
  assert.equal(JSON.parse(empty.body).error.message, "Gemini did not complete the request. Retry later.");
});

it("replays a signed tool call for the same conversation without another bootstrap", async () => {
  const signature = "PRIVATE-TOOL-SIGNATURE";
  let attempts = 0;
  const { send, calls } = rig(async () => ++attempts === 1 ? sse(candidate([
    { functionCall: { id: "a", name: "Read", args: { path: "a" } }, thoughtSignature: signature },
  ])) : reply());
  const first = await send();
  assert.equal(first.status, 200);
  assert.doesNotMatch(first.body, /PRIVATE-TOOL-SIGNATURE/);
  const content = JSON.parse(first.body).content;
  const result = { type: "tool_result", tool_use_id: content[0].id, content: "file data" };
  const next = await send({ ...request, messages: [...request.messages,
    { role: "assistant", content }, { role: "user", content: [result] }] });
  assert.equal(next.status, 200);
  assert.deepEqual(calls.map(call => call.url), [bootstrapUrl, generateUrl, generateUrl]);
  assert.deepEqual(JSON.parse(String(calls[2]?.init?.body)).request.contents.slice(1), [
    { role: "model", parts: [{ functionCall: { id: "a", name: "Read", args: { path: "a" } }, thoughtSignature: signature }] },
    { role: "model", parts: [{ functionResponse: { id: "a", name: "Read", response: { output: "file data" } } }] },
  ]);
});

it("reuses the project after a generate 400", async () => {
  let attempts = 0;
  const { send, calls } = rig(async () => ++attempts === 1 ? new Response(null, { status: 400 }) : reply());
  assert.equal((await send()).status, 502);
  assert.equal((await send()).status, 200);
  assert.deepEqual(calls.map(call => call.url), [bootstrapUrl, generateUrl, generateUrl]);
});

it("shares one bootstrap across overlapping rate limits and the next request", async () => {
  const bothGenerating = deferred<void>();
  const release = deferred<void>();
  let attempts = 0;
  const { send, calls } = rig(async () => {
    const attempt = ++attempts;
    if (attempt > 2) return reply();
    if (attempt === 2) bothGenerating.resolve();
    await release.promise;
    return new Response(null, { status: 429 });
  });
  const first = send();
  const second = send();
  await bothGenerating.promise;
  release.resolve();
  assert.deepEqual((await Promise.all([first, second])).map(res => res.status), [429, 429]);
  assert.equal((await send()).status, 200);
  assert.deepEqual(calls.map(call => call.url), [bootstrapUrl, generateUrl, generateUrl, generateUrl]);
});

for (const { lateStatus, duringBootstrap } of [
  { lateStatus: 429, duringBootstrap: true },
  { lateStatus: 404, duringBootstrap: true },
  { lateStatus: 404, duringBootstrap: false },
]) {
  it(`keeps the replacement ${duringBootstrap ? "flight" : "project"} after a late ${lateStatus}`, async () => {
    const oldGenerating = deferred<void>();
    const lateReply = deferred<Response>();
    const replacementStarted = deferred<void>();
    const replacementReply = deferred<Response>();
    const projectResponse = () => Response.json({ cloudaicompanionProject: project });
    let bootstraps = 0;
    let attempts = 0;
    const { send } = rig(async () => {
      const attempt = ++attempts;
      if (attempt === 1) { oldGenerating.resolve(); return lateReply.promise; }
      if (attempt === 2) return new Response(null, { status: 404 });
      return reply();
    }, { fetchRaw: async () => {
      if (++bootstraps !== 2) return projectResponse();
      replacementStarted.resolve();
      return replacementReply.promise;
    } });

    const oldRequest = send();
    await oldGenerating.promise;
    assert.equal((await send()).status, 502);
    const replacement = send();
    await replacementStarted.promise;
    if (!duringBootstrap) {
      replacementReply.resolve(projectResponse());
      await replacement;
    }
    lateReply.resolve(new Response(null, { status: lateStatus }));
    assert.equal((await oldRequest).status, lateStatus === 429 ? 429 : 502);
    if (duringBootstrap) replacementReply.resolve(projectResponse());
    assert.equal((await replacement).status, 200);
    assert.equal((await send()).status, 200);
    assert.equal(bootstraps, 2);
  });
}

it("does not resend generate after a 401 if the reread has the same bearer", async () => {
  const { send, calls, reads, logs } = rig(async () => new Response(null, { status: 401 }));
  const res = await send();
  assert.equal(res.status, 401);
  assert.match(res.body, /The Gemini sign-in is not usable/);
  assert.deepEqual(reads, ["probe", "read", "probe", "read"]);
  assert.deepEqual(calls.map(call => call.url), [bootstrapUrl, generateUrl]);
  assert.deepEqual(logs[0], { event: "gemini_upstream_401_refreshing", fields: { errorCode: "sign_in_again" } });
});

it("prepares and retries once with the rotated bearer after a generate 401", async () => {
  const rotated = `fixture-${randomUUID()}`;
  let attempts = 0;
  const { send, calls, reads, signIn } = rig(async () => {
    if (++attempts !== 1) return reply();
    signIn.access = rotated;
    return new Response(null, { status: 401 });
  });
  assert.equal((await send()).status, 200);
  assert.deepEqual(reads, ["probe", "read", "probe", "read"]);
  assert.deepEqual(calls.map(({ url, init }) => [url, new Headers(init?.headers).get("authorization")]), [
    [bootstrapUrl, `Bearer ${access}`], [generateUrl, `Bearer ${access}`],
    [bootstrapUrl, `Bearer ${rotated}`], [generateUrl, `Bearer ${rotated}`],
  ]);
  assert.equal(JSON.parse(String(calls[3]?.init?.body)).project, project);
});

it("clears the project used by a generate 401 even if the next request has the same bearer", async () => {
  const getCredentials = async () => ok({ provider: "gemini" as const, authHeaders: { authorization: `Bearer ${access}` } });
  let attempts = 0;
  const { send, calls } = rig(async () => ++attempts === 1 ? new Response(null, { status: 401 }) : reply(), {
    auth: { refreshable: false, getCredentials, forceRefresh: getCredentials },
  });
  assert.equal((await send()).status, 401);
  assert.equal((await send()).status, 200);
  assert.deepEqual(calls.map(call => call.url), [bootstrapUrl, generateUrl, bootstrapUrl, generateUrl]);
});

it("does not send generate if the account blocks after prepare", async () => {
  const getCredentials = async () => ok({ provider: "gemini" as const, authHeaders: {
    get authorization() {
      // The runner builds headers after prepare completes.
      if (calls.some(call => call.url === bootstrapUrl)) accountBlock.block();
      return `Bearer ${access}`;
    },
  } });
  const { send, calls, accountBlock } = rig(async () => reply(), {
    auth: { refreshable: false, getCredentials, forceRefresh: getCredentials },
  });
  const res = await send();
  assert.equal(res.status, 403);
  assert.match(res.body, /Gemini account access is blocked/);
  assert.deepEqual(calls.map(call => call.url), [bootstrapUrl]);
});

it("keeps a rejected credential load at 500 without its cause text", async () => {
  const rejected = async () => { throw new Error("fixture private error"); };
  const { send, logs } = rig(async () => reply(), { auth: {
    refreshable: true, getCredentials: rejected, forceRefresh: rejected,
  } });
  const res = await send();
  assert.equal(res.status, 500);
  assert.match(res.body, /Gemini could not load the sign-in/);
  assert.doesNotMatch(JSON.stringify(logs) + res.body, /fixture private error/);
});

it("renders a transport interruption through the fixed Gemini error table in both reply modes", async () => {
  for (const stream of [false, true]) {
    const { send } = rig(async () => new Response(new ReadableStream({
      start(controller) { controller.error(new Error("private transport detail")); },
    })));
    const res = await send({ ...request, stream });
    assert.equal(res.status, stream ? 200 : 502);
    assert.match(res.body, /Gemini did not complete the request\. Retry later\./);
    assert.doesNotMatch(res.body, /private transport detail/);
  }
});

it("keeps auto count_tokens local and refuses explicitly off requests", async () => {
  const active = rig(async () => reply(), { provider: { ...provider, optedIn: false } });
  const count = new ClientResponse();
  active.handler.handleCountTokens(client, count as unknown as ServerResponse, Buffer.from("a local request"));
  assert.equal(count.status, 200);
  assert.ok(JSON.parse(count.body).input_tokens > 0);
  assert.deepEqual(active.reads, []);
  assert.deepEqual(active.calls, []);
  const disabled = rig(async () => reply(), { provider: { ...provider, optedIn: false, enabled: false } });
  assert.equal((await disabled.send()).status, 400);
  const offCount = new ClientResponse();
  disabled.handler.handleCountTokens(client, offCount as unknown as ServerResponse, Buffer.from("local"));
  assert.equal(offCount.status, 400);
  assert.deepEqual(disabled.reads, []);
  assert.deepEqual(disabled.calls, []);
});
