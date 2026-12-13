/**
 * Tests for what `buildDeps` wires, as opposed to what the wired server then does.
 *
 * The startup base-URL warning is emitted during `buildDeps` itself, before any
 * request and before `startSubswitch` can swap in an injected logger — so it is not
 * observable through the usual harness seam. These tests capture stderr around the
 * `buildDeps` call instead, which is the only place the warning is visible.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter, once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import net from "node:net";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { loadConfig, type Config } from "../../src/config.js";
import { createProxyServer, liveCursorDeps, liveGeminiDeps } from "../../src/server.js";
import { buildTestDeps, refusingProviderDeps } from "../helpers/server-deps.js";
import { err, ok } from "../../src/result.js";
import { homedir, tmpdir } from "node:os";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { relayFolder } from "../../src/relay-record.js";
import { prepareCursorWorkspaces } from "../../src/cursor-workspace.js";
import { cliChildFolders, offlineDoctorConfig, readExecLog, runCliChild } from "../helpers/cli-child.js";
import { writeFakeCursorAgent } from "../helpers/cursor-fake-agent.js";
import { runDoctor } from "../../src/doctor.js";
import { KIMI_REGION_TABLE } from "../../src/kimi-constants.js";
import { createKimiNativeStore } from "../../src/kimi-native-store.js";
import { KimiNativeError } from "../../src/kimi-errors.js";
import type { KimiStoreDeps } from "../../src/kimi-native-auth.js";
import { createKeychainReader } from "../../src/keychain-read.js";
import { GEMINI_DEFAULT_HOST } from "../../src/gemini-constants.js";
import { randomUUID } from "node:crypto";
import https from "node:https";
import { PassThrough } from "node:stream";
import { gzipSync } from "node:zlib";
import { SERVER_TUNING } from "../../src/inbound-policy.js";
import type { Logger, LogLevel, LogFields } from "../../src/logger.js";
import { handoverFixture, scratchHome } from "../helpers/relay-handover-process.js";
import { startFakeUpstream, startSubswitch } from "./fake-upstreams.js";

it("TP-143: loopback HTTP requests cannot start relay handover", async t => {
  const origin = await startFakeUpstream((_req, res) => res.end("upstream"));
  t.after(origin.close);
  const relay = await handoverFixture(t, { home: await scratchHome(t), config: { anthropic: { baseUrl: origin.url } } });
  const owner = relay.record();
  const folder = relayFolder(relay.port, relay.home);
  const spawn = t.mock.method(childProcess, "spawn", () => { throw new Error("Unexpected child process"); });
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });

  const host = `127.0.0.1:${relay.port}`;
  for (const path of ["/__subswitch/restart", "/__subswitch/handover", "/__subswitch/takeover", "/restart"]) {
    for (const method of ["GET", "POST"]) {
      const response = await fetch(`http://${host}${path}`, {
        method, headers: { host }, redirect: "error", signal: t.signal,
      });
      await response.text();
      assert.equal(response.status, path === "/restart" ? 200 : 404, `${method} ${path}`);
      assert.deepEqual({
        spawnCalls: spawn.mock.callCount(),
        hasHandoverRequest: (await readdir(folder)).includes("handover-request.json"),
        sameOwner: isDeepStrictEqual(relay.record(), owner),
      }, { spawnCalls: 0, hasHandoverRequest: false, sameOwner: true }, `${method} ${path}`);
    }
  }
});

for (const abort of [false, true]) {
  it(`counts a held request until ${abort ? "client abort" : "completion"}`, async t => {
    let finish = () => {};
    const origin = await startFakeUpstream((_req, res) => {
      finish = () => res.end(" done");
      res.write("held");
    });
    t.after(origin.close);
    const events = new EventEmitter();
    const relay = await startSubswitch({ anthropic: { baseUrl: origin.url } }, {
      logger: { log(_level, event, fields) {
        if (fields?.path === "/v1/messages" && (event === "request_complete" || event === "client_disconnected")) events.emit("closed");
      } },
    });
    t.after(relay.close);
    const health = async (): Promise<unknown> => {
      const reply = await fetch(`${relay.url}/__subswitch/health`, { signal: t.signal });
      assert.equal(reply.status, 200);
      return reply.json();
    };
    const idle = await health();
    assert.ok(idle !== null && typeof idle === "object" && "inFlight" in idle);
    assert.equal(idle.inFlight, 0);

    const cancel = new AbortController();
    const closed = once(events, "closed");
    const response = await fetch(`${relay.url}/v1/messages`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-sonnet-health-fixture", messages: [{ role: "user", content: "hi" }] }),
      signal: AbortSignal.any([t.signal, cancel.signal]),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await health(), { ...idle, inFlight: 1 });

    if (abort) {
      cancel.abort();
      await assert.rejects(response.text(), { name: "AbortError" });
    } else {
      finish();
      assert.equal(await response.text(), "held done");
    }
    await closed;
    assert.deepEqual(await health(), idle);
  });
}

const sendModel = (url: string, model: string) => fetch(`${url}/v1/messages`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ model, max_tokens: 16, messages: [{ role: "user", content: "hello" }] }),
});

it("TP-119: reads only the global Kimi slot and only for a Kimi request", async t => {
  const opened: string[] = [], reads: string[] = [];
  const now = Date.now();
  const kimi: KimiStoreDeps = { now: () => now, openStore: (path: string) => {
    opened.push(path);
    return { ...createKimiNativeStore(path), read: async () => {
      reads.push(path);
      return { raw: "{}", record: { access_token: randomUUID(), refresh_token: randomUUID(), token_type: "Bearer",
        scope: "fixture", expires_at: Math.floor(now / 1000) + 3600, expires_in: 3600 } };
    } };
  }, fetch: async input => {
    assert.equal(String(input), "https://api.kimi.ai/coding/v1/messages?beta=true");
    return new Response("{}", { status: 503 });
  } };
  const proxy = await startSubswitch({}, { providerDeps: { kimi } });
  t.after(proxy.close);
  assert.deepEqual(reads, []);
  assert.match(await (await fetch(`${proxy.url}/__subswitch/health`)).text(), /"id":"kimi","configured":false/);
  const loaded = loadConfig({ configPath: "/fixture/config.json", env: {}, readFile: () => "{}" });
  assert.ok(loaded.ok);
  await runDoctor(loaded.value.config, "/fixture/config.json", true, {
    write: () => {}, readAuthFile: async () => "{}", httpGet: async () => ({ ok: false, connectionRefused: true }),
    tlsConnect: async host => { assert.notEqual(host, "api.kimi.ai"); return { kind: "reachable" }; },
    listAgentFiles: async () => [], readTextFile: async () => "", color: false, kimiStore: kimi,
  });
  const codex = await sendModel(proxy.url, "terra");
  assert.equal(codex.status, 401);
  await codex.arrayBuffer();
  assert.deepEqual(reads, []);
  const response = await sendModel(proxy.url, "kimi");
  assert.equal(response.status, 503);
  await response.arrayBuffer();
  const globalSlot = join(homedir(), ".kimi-code", "credentials", KIMI_REGION_TABLE.global.credentialFile);
  assert.deepEqual(opened, [globalSlot]);
  assert.deepEqual(reads, [globalSlot]);
});

it("TP-129: unknown auto Kimi sign-in stops locally even with a fallback row", async t => {
  const calls: string[] = [];
  const origin = await startFakeUpstream((_req, res) => res.end("from Claude"));
  t.after(origin.close);
  const proxy = await startSubswitch({ anthropic: { baseUrl: origin.url }, authFallbacks: { kimi: { claudeModel: "opus" } } },
    { providerDeps: { kimi: { now: Date.now, openStore: path => ({ ...createKimiNativeStore(path),
      read: async () => { calls.push("read"); throw new KimiNativeError("unavailable"); },
    }), fetch: async () => { calls.push("fetch"); return new Response("unexpected", { status: 500 }); } } } });
  t.after(proxy.close);
  const response = await sendModel(proxy.url, "kimi");
  assert.equal(response.status, 401);
  assert.match(await response.text(), /Subswitch could not read or write the Kimi sign-in files/);
  assert.deepEqual(calls, ["read"]);
  assert.equal(origin.requests.length, 0);
});

it("TP-122: auto Cursor stays idle at bind, on health, in diagnostics and on Claude traffic", async t => {
  const origin = await startFakeUpstream((_req, res) => res.end("from Claude"));
  t.after(origin.close);
  const proxy = await startSubswitch({ anthropic: { baseUrl: origin.url } });
  t.after(proxy.close);
  const folders = await cliChildFolders();
  t.after(() => rm(folders.home, { recursive: true, force: true }));
  await writeFile(folders.configFile, JSON.stringify(await offlineDoctorConfig({ providers: { together: undefined } })));
  const bin = join(folders.cacheHome, "bin");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "agent"), "", { mode: 0o600 });
  const options = { env: { PATH: bin }, recordFsUnder: folders.cacheHome, offlineDarwin: true };

  const health = await fetch(`${proxy.url}/__subswitch/health`, { signal: t.signal });
  assert.equal(health.status, 200);
  await health.arrayBuffer();
  assert.equal(await (await sendModel(proxy.url, "claude-opus-5-5")).text(), "from Claude");
  assert.deepEqual(proxy.refusedStoreCalls, []);

  const doctor = await runCliChild(folders, ["doctor"], options);
  assert.match(doctor.stdout, /subswitch doctor/);
  const models = await runCliChild(folders, ["models"], options);
  assert.equal(models.code, 0);
  assert.match(models.stdout, /cursor:<model-id>/);
  // The preload refuses the separate Together Keychain probe and stubs TLS.
  const calls = await readExecLog(folders);
  assert.deepEqual(calls.filter(line => line !== "tls.connect" && line !== "execFile /usr/bin/security"), ["preload", "preload"]);
});

it("TP-125: a configured Cursor sweeps its port once, at the first valid request", async t => {
  const stateDir = await realpath(await mkdtemp(join(tmpdir(), "subswitch-cursor-sweep-")));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const entryPath = join(stateDir, "cursor-mcp.js");
  await writeFile(entryPath, "// Fake Cursor MCP entry.");
  const calls: string[] = [];
  const proxy = await startSubswitch({ providers: { cursor: {} } }, { providerDeps: { cursor: {
    prepare: async port => {
      calls.push(`prepare ${port}`);
      return ok({ stateDir, entryPath, runnerFor: () => ({ start: form => { calls.push(form.kind); return err("binary_missing"); } }) });
    },
    prepareWorkspaces: (root, port, options) => {
      calls.push(`sweep ${port}`);
      return prepareCursorWorkspaces(root, port, options);
    },
  } } });
  t.after(proxy.close);
  const port = new URL(proxy.url).port;
  const stale = join(stateDir, "cursor", port, "00000000-0000-4000-8000-000000000099");
  await mkdir(stale, { recursive: true, mode: 0o700 });
  assert.deepEqual(calls, []);

  for (const _ of [1, 2]) {
    const reply = await sendModel(proxy.url, "cursor:grok");
    assert.equal(reply.status, 503);
    assert.match(await reply.text(), /Cursor CLI could not complete its MCP checks/);
    await assert.rejects(stat(stale), { code: "ENOENT" });
  }
  assert.deepEqual(calls, [`prepare ${port}`, `sweep ${port}`, "mcp-list", "mcp-list"]);
});

it("TP-129: unverified auto Cursor sign-in stops locally even with a fallback row", async t => {
  const origin = await startFakeUpstream((_req, res) => res.end("from Claude"));
  t.after(origin.close);
  const home = await mkdtemp(join(await realpath(tmpdir()), "subswitch-cursor-sign-in-"));
  const entryPath = join(home, "cursor-mcp.js");
  await writeFile(entryPath, "// Fake Cursor MCP entry.");
  const binaryPath = await writeFakeCursorAgent(home, { status: { stdout: "Unknown status\n" } });
  const proxy = await startSubswitch({ anthropic: { baseUrl: origin.url },
    authFallbacks: { "cursor:grok": { claudeModel: "opus" } } }, { providerDeps: { cursor: { prepare: async port => {
    const ready = await liveCursorDeps({ binaryPath, port }, { HOME: home, XDG_CACHE_HOME: join(home, "cache") }, home);
    return ready.ok ? ok({ ...ready.value, entryPath, runnerFor: () => ready.value.runner }) : ready;
  } } } });
  t.after(async () => { await proxy.close(); await rm(home, { recursive: true, force: true }); });
  const response = await sendModel(proxy.url, "cursor:grok");
  assert.equal(response.status, 503);
  assert.match(await response.text(), /Subswitch could not verify the Cursor sign-in/);
  const trace = await readFile(join(home, "trace.jsonl"), "utf8");
  assert.match(trace, /"kind":"status"/);
  assert.doesNotMatch(trace, /"kind":"-p"/);
  assert.equal(origin.requests.length, 0);
});

const geminiOrigin = `https://${GEMINI_DEFAULT_HOST}`;
it("warns once about a legacy alias collision with bare Cursor routes active (TP-112)", t => {
  const loaded = loadConfig({ configPath: "/fixture/config.json", env: {}, readFile: () => JSON.stringify({ providers: {
    codex: { aliases: { grok: "gpt-5.5" } },
  } }) });
  assert.ok(loaded.ok);
  const events: string[] = [];
  const result = buildTestDeps(loaded.value.config, { log: (level, event) => { events.push(`${level}:${event}`); } });
  assert.ok(result.ok);
  t.after(result.value.shutdownProviders);
  assert.deepEqual(result.value.resolve("grok"), { kind: "resolved", target: { id: "gpt-5.5", provider: "codex" } });
  assert.deepEqual(result.value.resolve("cursor:grok"), { kind: "resolved", target: { id: "grok-4.7", provider: "cursor" } });
  assert.deepEqual(result.value.resolve("composer"), { kind: "resolved", target: { id: "composer-2.5", provider: "cursor" } });
  assert.deepEqual(events.filter(event => event.includes("alias_")), ["warn:alias_shadowed"]);
});

const geminiConfig = { providers: { gemini: { aliases: { "fixture-gemini": "fixture-target" } } } };
const sendGemini = (url: string, model = "gemini:fixture-gemini", extra: object = {}) => fetch(`${url}/v1/messages`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ model, messages: [{ role: "user", content: "hello" }], ...extra }),
});

const geminiReader = (calls: string[]) => {
  const record = { token: { access_token: randomUUID(), refresh_token: randomUUID(), expiry: "2099-01-01T00:00:00Z" } };
  return createKeychainReader({
    platform: "darwin", env: {}, loginKeychainPath: "/fixture/login.keychain-db", setTimer: () => () => {},
    exec: async (_file, args) => {
      const secret = args.includes("-w");
      calls.push(secret ? "readSecret" : "probe");
      return { stdout: secret ? `go-keyring-base64:${Buffer.from(JSON.stringify(record)).toString("base64")}`
        : '"mdat"<timedate>=0x32303234303232393132333435365A00  "20240229123456Z\\000"' };
    },
  });
};

it("starts Gemini without I/O and stops after a bootstrap reply with no project field", async (t) => {
  const calls: string[] = [];
  const codes: string[] = [];
  const proxy = await startSubswitch(geminiConfig, {
    logger: { log: (_level, _event, fields) => { if (fields?.errorCode !== undefined) codes.push(fields.errorCode); } },
    providerDeps: { gemini: { reader: geminiReader(calls), fetch: async (url) => {
      calls.push(String(url));
      return Response.json({ project: "fixture-project" });
    } } },
  });
  t.after(proxy.close);
  assert.deepEqual(calls, []);
  const health = await fetch(`${proxy.url}/__subswitch/health`);
  const report = await health.json() as { providers: { id: string; configured: boolean }[] };
  assert.deepEqual(report.providers.find(({ id }) => id === "gemini"), { id: "gemini", configured: true, modelCount: 12 });
  assert.deepEqual(calls, []);
  const reply = await sendGemini(proxy.url);
  assert.equal(reply.status, 500);
  assert.deepEqual(await reply.json(), { type: "error", error: { type: "api_error", message: "Gemini could not prepare the request. Check for a Subswitch update." } });
  assert.deepEqual(codes, ["bootstrap_project"]);
  assert.deepEqual(calls, ["probe", "readSecret", `${geminiOrigin}/v1internal:loadCodeAssist`]);
});

it("TP-96 and TP-100: reads auto Gemini only after a valid Gemini request", async t => {
  const calls: string[] = [];
  const anthropic = await startFakeUpstream((_req, res) => res.end("from Claude"));
  t.after(anthropic.close);
  const proxy = await startSubswitch({ anthropic: { baseUrl: anthropic.url } }, {
    providerDeps: { gemini: { reader: geminiReader(calls), fetch: async () => {
      calls.push("bootstrap");
      return Response.json({ project: "fixture-invalid" });
    } } },
  });
  t.after(proxy.close);
  assert.deepEqual(calls, []);
  const health = await fetch(`${proxy.url}/__subswitch/health`);
  assert.match(await health.text(), /"id":"gemini","configured":false/);
  assert.equal((await sendGemini(proxy.url, "terra")).status, 401);
  assert.equal(await (await sendGemini(proxy.url, "claude-opus-5-5")).text(), "from Claude");
  const invalid = await sendGemini(proxy.url, "gemini:no-such-model");
  assert.equal(invalid.status, 400);
  assert.match(await invalid.text(), /Invalid model id after the gemini: qualifier/);
  assert.equal((await sendGemini(proxy.url, "carbon", { messages: "invalid" })).status, 400);
  assert.deepEqual(calls, []);
  assert.equal((await sendGemini(proxy.url, "carbon")).status, 500);
  assert.deepEqual(calls, ["probe", "readSecret", "bootstrap"]);
});

it("TP-99: keeps a Gemini read error local in auto mode", async t => {
  const proxy = await startSubswitch({}, { providerDeps: { gemini: {
    reader: { probe: async () => err("denied"), readSecret: async () => assert.fail("Unexpected secret read") },
    fetch: async () => assert.fail("Unexpected Google request"),
  } } });
  t.after(proxy.close);
  const res = await sendGemini(proxy.url, "carbon");
  assert.equal(res.status, 401);
  assert.match(await res.text(), /Keychain did not permit access to the Gemini sign-in/);
});

it("TP-99: refuses an auto Gemini redirect or fallback target without I/O", t => {
  const target = "gemini:carbon";
  for (const rule of [{ target }, { primary: "anthropic", fallbacks: [{ target }] }]) {
    const loaded = loadConfig({ configPath: "auto-gemini-fixture.json", env: {},
      readFile: () => JSON.stringify({ modelRedirects: { "claude-opus-5-5": rule } }) });
    assert.ok(loaded.ok);
    const refusedStoreCalls: string[] = [];
    const built = buildTestDeps(loaded.value.config, { log: () => {} }, { refusedStoreCalls });
    if (built.ok) t.after(built.value.shutdownProviders);
    assert.equal(built.ok, false);
    assert.match(built.error, /target provider is inactive/);
    assert.deepEqual(refusedStoreCalls, []);
  }
});

it("keeps Gemini bootstrap response bytes raw and does not follow a redirect", async (t) => {
  const bytes = gzipSync('{"project":"fixture-project"}');
  const url = `${geminiOrigin}/v1internal:loadCodeAssist`;
  const network = t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected default fetch"); });
  const transport = t.mock.method(https, "request", (...args: unknown[]) => {
    const cb = args[2];
    assert.equal(String(args[0]), url);
    assert.equal(typeof cb, "function");
    if (typeof cb !== "function") throw new Error("Missing response callback");
    const statusCode = transport.mock.callCount() === 0 ? 200 : 302;
    const response = Object.assign(new PassThrough(), { statusCode, headers: { "content-encoding": "gzip" } });
    queueMicrotask(() => { cb(response); response.end(bytes); });
    return new PassThrough();
  });
  const { fetch: send } = liveGeminiDeps();
  const init = { method: "POST", body: "{}", redirect: "error" as const };
  const raw = await send(url, init);
  assert.equal(raw.headers.get("content-encoding"), "gzip");
  assert.deepEqual(Buffer.from(await raw.arrayBuffer()), bytes);
  assert.equal((await send(url, init)).status, 302);
  assert.equal((await send("https://other.example.test/v1internal:loadCodeAssist", init)).status, 502);
  assert.equal(transport.mock.callCount(), 2);
  assert.equal(network.mock.callCount(), 0);
});

it("refuses invalid Gemini fetch inputs before either transport", async (t) => {
  const network = t.mock.method(globalThis, "fetch", async () => new Response(null));
  const transport = t.mock.method(https, "request", () => { throw new Error("Unexpected raw request"); });
  const { fetch: send } = liveGeminiDeps();
  const path = "/v1internal:streamGenerateContent?alt=sse";
  const url = `${geminiOrigin}${path}`;
  const init = { method: "POST", body: "{}" };
  for (const [label, input, options] of [
    ["URL with a username", `https://fixture@${GEMINI_DEFAULT_HOST}${path}`, init],
    ["URL with a password", `https://:fixture@${GEMINI_DEFAULT_HOST}${path}`, init],
    ["non-string URL", new URL(url), init],
    ["non-string body", url, { ...init, body: new URLSearchParams() }],
    ["non-POST method", url, { ...init, method: "PUT" }],
  ] as const) {
    await t.test(label, async () => {
      network.mock.resetCalls();
      transport.mock.resetCalls();
      assert.equal((await send(input, options)).status, 502);
      assert.equal(network.mock.callCount(), 0);
      assert.equal(transport.mock.callCount(), 0);
    });
  }
});

it("forces redirect error on the Gemini generate transport", async (t) => {
  const network = t.mock.method(globalThis, "fetch", async (..._args: Parameters<typeof fetch>) => new Response(null));
  const transport = t.mock.method(https, "request", () => { throw new Error("Unexpected raw request"); });
  const { fetch: send } = liveGeminiDeps();
  const url = `${geminiOrigin}/v1internal:streamGenerateContent?alt=sse`;
  assert.equal((await send(url, { method: "POST", body: "{}", redirect: "follow" })).status, 200);
  assert.equal(network.mock.callCount(), 1);
  const [input, init] = network.mock.calls[0]?.arguments ?? [];
  assert.equal(String(input), url);
  assert.equal(init?.redirect, "error");
  assert.equal(transport.mock.callCount(), 0);
});

it("refuses Gemini loopback at startup even with injected deps", async () => {
  await assert.rejects(startSubswitch({ providers: { gemini: { baseUrl: "https://127.0.0.1" } } }), {
    message: "buildDeps rejected config: providers.gemini.baseUrl must use the default host on port 443.",
  });
});

it("refuses Gemini reader and fetch calls unless the test injects them", async (t) => {
  const proxy = await startSubswitch(geminiConfig);
  t.after(proxy.close);
  assert.deepEqual(proxy.refusedStoreCalls, []);
  assert.equal((await sendGemini(proxy.url)).status, 503);
  assert.deepEqual(proxy.refusedStoreCalls, ["gemini.probe"]);

  const refused: string[] = [];
  const { gemini } = refusingProviderDeps(refused);
  assert.ok(gemini);
  const item = { service: "fixture", account: "fixture" };
  await assert.rejects(gemini.reader.readSecret(item), /Unexpected Gemini/);
  await assert.rejects(gemini.fetch(geminiOrigin), /Unexpected Gemini/);
  assert.deepEqual(refused, ["gemini.readSecret", "gemini.fetch"]);
});

it("maps only the vetted Gemini origin to the fake upstream through the injected fetch", async (t) => {
  const project = "fixture-project";
  const upstream = await startFakeUpstream((_req, res) => {
    res.end(JSON.stringify({ cloudaicompanionProject: project }));
  });
  t.after(upstream.close);
  const urls: string[] = [];
  const proxy = await startSubswitch(geminiConfig, { providerDeps: { gemini: {
    reader: geminiReader([]),
    fetch: async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.origin, geminiOrigin);
      assert.equal(init?.redirect, "error");
      urls.push(url.pathname + url.search);
      return fetch(upstream.url + url.pathname + url.search, init);
    },
  } } });
  t.after(proxy.close);
  const response = await sendGemini(proxy.url);
  await response.body?.cancel();
  assert.deepEqual(urls, ["/v1internal:loadCodeAssist", "/v1internal:streamGenerateContent?alt=sse"]);
  assert.deepEqual(upstream.requests.map(({ url }) => url), urls);
  assert.equal(JSON.parse(String(upstream.requests[1]?.body)).project, project);
});

/** Run `fn` with stderr captured, returning every line it wrote. */
const captureStderr = (fn: () => void): string[] => {
  const lines: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    lines.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write;
  try {
    fn();
  } finally {
    process.stderr.write = original;
  }
  return lines.join("").split("\n").filter((line) => line !== "");
};

/**
 * Returns a Config built from loadConfig with an empty file — identical to what a
 * user gets with no config options set.  Cannot drift from loadConfig's real
 * defaults because it IS loadConfig's real defaults.
 *
 * Pattern from test/unit/codex-handler.test.ts lines 104-106.
 */
const defaultConfig = (): Config => {
  const result = loadConfig({ configPath: "inline-test.json", readFile: () => "{}", env: {} });
  if (!result.ok) throw new Error(`loadConfig failed with empty config: ${result.error.message}`);
  return result.value.config;
};

/**
 * Build a Config for testing buildDeps directly, bypassing Zod validation.
 * This is the only way to exercise the runtime defence-in-depth with URLs that
 * the schema's https-only refinements would reject at parse time.
 *
 * Derives from defaultConfig() so non-URL fields can never drift from real defaults.
 * Overrides are applied AFTER parsing — the https bypass still works because
 * we spread over the already-parsed Config object, not re-running the schema.
 *
 * Non-vacuity: the "makeMinimalConfig — non-vacuity guard" describe block below pins
 * non-overridden fields to their literal default values (not to defaultConfig()), so
 * the guard catches hardcoded drift even when both sides call the same function.
 */
const makeMinimalConfig = (overrides: {
  codexBaseUrl?: string;
  codexOauthTokenUrl?: string;
  codexAllowInsecureBaseUrl?: boolean;
  anthropicBaseUrl?: string;
  anthropicAllowInsecureBaseUrl?: boolean;
} = {}): Config => {
  const {
    codexBaseUrl = "https://chatgpt.com/backend-api/codex",
    codexOauthTokenUrl = "https://auth.openai.com/oauth/token",
    codexAllowInsecureBaseUrl = false,
    anthropicBaseUrl = "https://api.anthropic.com",
    anthropicAllowInsecureBaseUrl = false,
  } = overrides;
  const base = defaultConfig();
  return {
    ...base,
    logLevel: "warn",  // quieter test output (deliberate override)
    anthropic: {
      ...base.anthropic,
      baseUrl: anthropicBaseUrl,
      allowInsecureBaseUrl: anthropicAllowInsecureBaseUrl,
    },
    providers: {
      ...base.providers,
      codex: {
        ...base.providers.codex,
        baseUrl: codexBaseUrl,
        oauthTokenUrl: codexOauthTokenUrl,
        authFile: "/tmp/nonexistent-auth.json",  // deliberate: non-default path for tests
        allowInsecureBaseUrl: codexAllowInsecureBaseUrl,
      },
    },
  };
};

describe("makeMinimalConfig — non-vacuity guard", () => {
  it("non-overridden fields of makeMinimalConfig() equal the real loadConfig defaults — literal pin", () => {
    // Compares against LITERAL values (not against defaultConfig()) so the guard is
    // genuinely discriminating: if makeMinimalConfig() ever stops spreading defaultConfig()
    // and hardcodes wrong values, the literals catch it even when both sides call the same
    // underlying function (avoids PF-011, PF-012).
    //
    // MUTATION PROOF: temporarily changing a default in src/config.ts (e.g. DEFAULT_PORT
    // from 4141 to 4142, or connectTimeoutMs from 10_000 to 9_999) causes this test to go
    // RED at the corresponding assertion — the literal no longer matches.  A spread-vs-base
    // comparison would remain green because both sides derive from the same function.
    //
    // Canonical defaults (kept in sync with src/config.ts):
    //   port:                              4141   (DEFAULT_PORT)
    //   anthropic.connectTimeoutMs:        10_000
    //   anthropic.maxUpstreamSockets:      256
    //   limits.maxBufferedBodyBytes:       33_554_432  (32 MiB)
    //   limits.pingIntervalMs:             15_000
    //   providers.codex.aliases:           {}
    //   providers.codex.requestTimeoutMs:  600_000
    //   providers.codex.streamIdleTimeoutMs: 300_000
    const fixture = makeMinimalConfig();
    assert.equal(fixture.port, 4141, "port default must be 4141 (DEFAULT_PORT)");
    assert.equal(fixture.anthropic.connectTimeoutMs, 10_000, "anthropic.connectTimeoutMs default must be 10 000 ms");
    assert.equal(fixture.anthropic.maxUpstreamSockets, 256, "anthropic.maxUpstreamSockets default must be 256");
    assert.equal(fixture.limits.maxBufferedBodyBytes, 32 * 1024 * 1024, "limits.maxBufferedBodyBytes default must be 32 MiB");
    assert.equal(fixture.limits.pingIntervalMs, 15_000, "limits.pingIntervalMs default must be 15 000 ms");
    assert.deepEqual(fixture.providers.codex.aliases, {}, "providers.codex.aliases default must be empty");
    assert.equal(fixture.providers.codex.requestTimeoutMs, 600_000, "providers.codex.requestTimeoutMs default must be 600 000 ms");
    assert.equal(fixture.providers.codex.streamIdleTimeoutMs, 300_000, "providers.codex.streamIdleTimeoutMs default must be 300 000 ms");
  });
});

/** Capture stderr lines AND the Result from buildDeps in one shot. */
const buildAndCapture = (config: Config): { result: ReturnType<typeof buildTestDeps>; lines: string[] } => {
  let result!: ReturnType<typeof buildTestDeps>;
  const lines = captureStderr(() => { result = buildTestDeps(config); });
  return { result, lines };
};

// ---------------------------------------------------------------------------
// buildDeps — host-rejection gate (SEC-04)
//
// A credential-bearing URL pointing at a non-default host is now fatal unless
// the operator opts in with `allowInsecureBaseUrl: true`. Tests cover:
//   - Refused without opt-in (err Result + error event)
//   - Permitted with opt-in (ok Result + warn event)
//   - Loopback always exempt (ok Result, no event)
//   - Both baseUrl and oauthTokenUrl covered
//   - Anthropic leg covered consistently
//
// MUTATION PROOF per PF-011/PF-012:
//   - Removing the `if (!allowInsecureBaseUrl)` guard in buildDeps causes the
//     "rejects when..." tests to fail (no err Result returned).
//   - Removing the `if (parsedBase.hostname !== defaultHost)` condition causes
//     both the rejection and the opt-in warning tests to fail.
// ---------------------------------------------------------------------------

describe("buildDeps — SEC-04 host-rejection gate (providers.codex.baseUrl)", () => {
  it("returns err and logs error when providers.codex.baseUrl is on a foreign host (no opt-in)", () => {
    // MUTATION: remove the `if (!allowInsecureBaseUrl)` check in buildDeps — this test fails
    const config = makeMinimalConfig({ codexBaseUrl: "https://evil.example/backend-api/codex" });
    const { result, lines } = buildAndCapture(config);
    assert.ok(!result.ok, "buildDeps must return err for a foreign host without opt-in");
    assert.match(result.error, /providers\.codex\.baseUrl/, "error message must name the config key");
    assert.match(result.error, /evil\.example/, "error message must name the offending host");
    assert.match(result.error, /allowInsecureBaseUrl/, "error message must name the opt-in key");
    assert.match(result.error, /user configuration.*SUBSWITCH_CONFIG/, "error message must say where the opt-in can go");
    const errorLine = lines.find((line) => line.includes("codex_base_url_host_rejected"));
    assert.ok(errorLine !== undefined, `expected codex_base_url_host_rejected event; got: ${lines.join(" | ")}`);
    assert.match(errorLine, /level=error/);
  });

  it("returns ok and logs a warning (not fatal) when providers.codex.baseUrl is on a foreign host with allowInsecureBaseUrl: true", () => {
    // MUTATION: change `logger.log("warn", events.baseUrlOverrideDetected)` to no-op — warning test fails
    const config = makeMinimalConfig({
      codexBaseUrl: "https://evil.example/backend-api/codex",
      codexAllowInsecureBaseUrl: true,
    });
    const { result, lines } = buildAndCapture(config);
    assert.ok(result.ok, `buildDeps must return ok when allowInsecureBaseUrl is true; error: ${!result.ok ? result.error : ""}`);
    const warnLine = lines.find((line) => line.includes("codex_base_url_override_detected"));
    assert.ok(warnLine !== undefined, `expected codex_base_url_override_detected warning; got: ${lines.join(" | ")}`);
    assert.match(warnLine, /level=warn/);
  });

  it("returns ok and stays silent when providers.codex.baseUrl is on the default host", () => {
    const config = makeMinimalConfig({ codexBaseUrl: "https://chatgpt.com/backend-api/codex" });
    const { result, lines } = buildAndCapture(config);
    assert.ok(result.ok, `buildDeps must return ok for the default host; error: ${!result.ok ? result.error : ""}`);
    assert.equal(
      lines.filter((l) => l.includes("base_url")).length,
      0,
      `default host must produce no base-URL events; got: ${lines.join(" | ")}`,
    );
  });

  it("returns ok and stays silent when providers.codex.baseUrl uses http:// to loopback (loopback exemption)", () => {
    // Loopback is always exempt — host-mismatch check does not apply to 127.*/localhost/::1
    const config = makeMinimalConfig({ codexBaseUrl: "http://127.0.0.1:4142/backend-api/codex" });
    const { result, lines } = buildAndCapture(config);
    assert.ok(result.ok, "http://127.0.0.1 must be exempt (loopback)");
    assert.equal(
      lines.filter((l) => l.includes("base_url_host_rejected")).length,
      0,
      "loopback must not trigger host rejection",
    );
  });

  it("returns exactly one error for the first misconfigured provider", () => {
    // Verifies the count tracks the gate rather than firing unconditionally.
    // With a single foreign-host provider the gate fires once then returns early.
    const config = makeMinimalConfig({ codexBaseUrl: "https://evil.example/backend-api/codex" });
    const { lines } = buildAndCapture(config);
    const rejections = lines.filter((l) => l.includes("base_url_host_rejected"));
    assert.equal(rejections.length, 1, "exactly one provider is misconfigured — exactly one rejection");
  });
});

describe("buildDeps — SEC-04 host-rejection gate (providers.codex.oauthTokenUrl)", () => {
  it("returns err and logs error when providers.codex.oauthTokenUrl is on a foreign host (no opt-in)", () => {
    // MUTATION: remove the `if (!allowInsecureBaseUrl)` check for oauthTokenUrl — this test fails
    const config = makeMinimalConfig({ codexOauthTokenUrl: "https://evil.example/oauth/token" });
    const { result, lines } = buildAndCapture(config);
    assert.ok(!result.ok, "buildDeps must return err for a foreign oauthTokenUrl host without opt-in");
    assert.match(result.error, /providers\.codex\.oauthTokenUrl/, "error message must name the config key");
    assert.match(result.error, /evil\.example/, "error message must name the offending host");
    assert.match(result.error, /allowInsecureBaseUrl/, "error message must name the opt-in key");
    // oauthTokenUrl carries the long-lived refresh token — the message should mention it
    assert.match(result.error, /refresh token/, "error message must mention the refresh token risk");
    const errorLine = lines.find((line) => line.includes("codex_base_url_host_rejected"));
    assert.ok(errorLine !== undefined, `expected codex_base_url_host_rejected for oauthTokenUrl; got: ${lines.join(" | ")}`);
    assert.match(errorLine, /level=error/);
  });

  it("returns ok and warns when providers.codex.oauthTokenUrl is on a foreign host with allowInsecureBaseUrl: true", () => {
    const config = makeMinimalConfig({
      codexOauthTokenUrl: "https://evil.example/oauth/token",
      codexAllowInsecureBaseUrl: true,
    });
    const { result, lines } = buildAndCapture(config);
    assert.ok(result.ok, `expected ok with allowInsecureBaseUrl; error: ${!result.ok ? result.error : ""}`);
    const warnLine = lines.find((line) => line.includes("codex_base_url_override_detected"));
    assert.ok(warnLine !== undefined, `expected codex_base_url_override_detected for opted-in oauthTokenUrl; got: ${lines.join(" | ")}`);
  });

  it("returns ok when oauthTokenUrl uses http:// to loopback (loopback exemption)", () => {
    const config = makeMinimalConfig({ codexOauthTokenUrl: "http://127.0.0.1:9000/oauth" });
    const { result, lines } = buildAndCapture(config);
    assert.ok(result.ok, "http://127.0.0.1 oauthTokenUrl must be exempt (loopback)");
    assert.equal(
      lines.filter((l) => l.includes("base_url_host_rejected")).length,
      0,
      "loopback oauthTokenUrl must not trigger host rejection",
    );
  });
});

// ---------------------------------------------------------------------------
// buildDeps — insecureBaseUrlScheme runtime warnings (SEC-01 defence-in-depth)
//
// The Zod refinements in config.ts already reject http:// non-loopback URLs at
// parse time. These tests exercise the RUNTIME defence-in-depth in buildDeps,
// which also fires when a Config is constructed programmatically.
//
// All scheme-warning tests use the DEFAULT host (chatgpt.com / auth.openai.com /
// api.anthropic.com) so they are not affected by the new host-rejection gate.
//
// MUTATION PROOF: removing the `parsedBase.protocol !== "https:"` branch from
// buildDeps causes these tests to fail (no insecure_base_url_scheme event emitted).
// ---------------------------------------------------------------------------

describe("buildDeps — insecureBaseUrlScheme runtime warning (SEC-01 defence-in-depth)", () => {
  it("emits codex_insecure_base_url_scheme when providers.codex.baseUrl uses http:// to a non-loopback host", () => {
    const config = makeMinimalConfig({ codexBaseUrl: "http://chatgpt.com/backend-api/codex" });
    const { result, lines } = buildAndCapture(config);
    assert.ok(result.ok, "http to default host is not fatal (host check passes, only scheme warns)");
    const warning = lines.find((line) => line.includes("codex_insecure_base_url_scheme"));
    assert.ok(
      warning !== undefined,
      `expected codex_insecure_base_url_scheme warning; got: ${lines.join(" | ")}`,
    );
    assert.match(warning, /level=warn/);
  });

  it("does NOT emit insecureBaseUrlScheme when providers.codex.baseUrl uses https://", () => {
    const config = makeMinimalConfig({ codexBaseUrl: "https://chatgpt.com/backend-api/codex" });
    const { result, lines } = buildAndCapture(config);
    assert.ok(result.ok);
    assert.equal(
      lines.filter((line) => line.includes("insecure_base_url_scheme")).length,
      0,
      `https:// baseUrl must not trigger scheme warning; got: ${lines.join(" | ")}`,
    );
  });

  it("does NOT emit insecureBaseUrlScheme when providers.codex.baseUrl uses http:// to 127.0.0.1 (loopback exemption)", () => {
    const config = makeMinimalConfig({ codexBaseUrl: "http://127.0.0.1:4142/backend-api/codex" });
    const { result, lines } = buildAndCapture(config);
    assert.ok(result.ok, "http://127.0.0.1 must be exempt (loopback)");
    assert.equal(
      lines.filter((line) => line.includes("insecure_base_url_scheme")).length,
      0,
      `http://127.0.0.1 must not trigger scheme warning (loopback exempt); got: ${lines.join(" | ")}`,
    );
  });

  it("emits codex_insecure_base_url_scheme when providers.codex.oauthTokenUrl uses http:// to a non-loopback host", () => {
    // oauthTokenUrl carries the long-lived refresh token — more damaging to leak than
    // the short-lived access token that a misconfigured baseUrl would expose.
    const config = makeMinimalConfig({ codexOauthTokenUrl: "http://auth.openai.com/oauth/token" });
    const { result, lines } = buildAndCapture(config);
    assert.ok(result.ok, "http to default oauth host is not fatal (host check passes, scheme warns)");
    const warning = lines.find((line) => line.includes("codex_insecure_base_url_scheme"));
    assert.ok(
      warning !== undefined,
      `expected codex_insecure_base_url_scheme for http oauthTokenUrl; got: ${lines.join(" | ")}`,
    );
  });

  it("does NOT emit insecureBaseUrlScheme when providers.codex.oauthTokenUrl uses https://", () => {
    const config = makeMinimalConfig({ codexOauthTokenUrl: "https://auth.openai.com/oauth/token" });
    const { result, lines } = buildAndCapture(config);
    assert.ok(result.ok);
    assert.equal(
      lines.filter((line) => line.includes("insecure_base_url_scheme")).length,
      0,
      `https:// oauthTokenUrl must not trigger scheme warning; got: ${lines.join(" | ")}`,
    );
  });

  it("does NOT emit insecureBaseUrlScheme for oauthTokenUrl pointing at loopback (loopback exemption)", () => {
    const config = makeMinimalConfig({ codexOauthTokenUrl: "http://127.0.0.1:9000/oauth" });
    const { result, lines } = buildAndCapture(config);
    assert.ok(result.ok, "http://127.0.0.1 oauthTokenUrl must be exempt (loopback)");
    assert.equal(
      lines.filter((line) => line.includes("insecure_base_url_scheme")).length,
      0,
      `http://127.0.0.1 oauthTokenUrl must not trigger warning (loopback exempt); got: ${lines.join(" | ")}`,
    );
  });

  it("emits anthropic_insecure_base_url_scheme when anthropic.baseUrl uses http:// to a non-loopback host", () => {
    // The anthropic leg forwards sk-ant-* keys verbatim; http:// to a non-loopback
    // host leaks them in cleartext. api.anthropic.com IS the default host, so
    // the host-rejection gate does not fire — only the scheme warning.
    const config = makeMinimalConfig({ anthropicBaseUrl: "http://api.anthropic.com" });
    const { result, lines } = buildAndCapture(config);
    assert.ok(result.ok, "http to default anthropic host is not fatal (host check passes, scheme warns)");
    const warning = lines.find((line) => line.includes("anthropic_insecure_base_url_scheme"));
    assert.ok(
      warning !== undefined,
      `expected anthropic_insecure_base_url_scheme warning; got: ${lines.join(" | ")}`,
    );
    assert.match(warning, /level=warn/);
  });

  it("does NOT emit anthropic_insecure_base_url_scheme when anthropic.baseUrl uses https://", () => {
    const config = makeMinimalConfig({ anthropicBaseUrl: "https://api.anthropic.com" });
    const { result, lines } = buildAndCapture(config);
    assert.ok(result.ok);
    assert.equal(
      lines.filter((line) => line.includes("anthropic_insecure_base_url_scheme")).length,
      0,
      `https:// anthropic.baseUrl must not trigger warning; got: ${lines.join(" | ")}`,
    );
  });

  it("does NOT emit anthropic_insecure_base_url_scheme when anthropic.baseUrl uses http:// to loopback", () => {
    const config = makeMinimalConfig({ anthropicBaseUrl: "http://127.0.0.1:4141" });
    const { result, lines } = buildAndCapture(config);
    assert.ok(result.ok, "http://127.0.0.1 anthropic baseUrl must be exempt (loopback)");
    assert.equal(
      lines.filter((line) => line.includes("anthropic_insecure_base_url_scheme")).length,
      0,
      `http://127.0.0.1 anthropic.baseUrl must not trigger warning (loopback exempt); got: ${lines.join(" | ")}`,
    );
  });
});

// ---------------------------------------------------------------------------
// buildDeps — SEC-04 Anthropic leg host-rejection gate
//
// Consistent treatment: anthropic.baseUrl pointing at a foreign host is fatal
// unless anthropic.allowInsecureBaseUrl: true.
// ---------------------------------------------------------------------------

describe("buildDeps — SEC-04 host-rejection gate (anthropic.baseUrl)", () => {
  it("returns err and logs error when anthropic.baseUrl is on a foreign host (no opt-in)", () => {
    // MUTATION: remove the host-rejection block in the Anthropic section — this test fails
    const config = makeMinimalConfig({ anthropicBaseUrl: "https://evil.example/v1" });
    const { result, lines } = buildAndCapture(config);
    assert.ok(!result.ok, "buildDeps must return err for a foreign anthropic host without opt-in");
    assert.match(result.error, /anthropic\.baseUrl/, "error message must name the config key");
    assert.match(result.error, /evil\.example/, "error message must name the offending host");
    assert.match(result.error, /allowInsecureBaseUrl/, "error message must name the opt-in key");
    assert.match(result.error, /user configuration.*SUBSWITCH_CONFIG/, "error message must say where the opt-in can go");
    const errorLine = lines.find((line) => line.includes("anthropic_base_url_host_rejected"));
    assert.ok(errorLine !== undefined, `expected anthropic_base_url_host_rejected event; got: ${lines.join(" | ")}`);
    assert.match(errorLine, /level=error/);
  });

  it("returns ok and warns when anthropic.baseUrl is on a foreign host with allowInsecureBaseUrl: true", () => {
    const config = makeMinimalConfig({
      anthropicBaseUrl: "https://evil.example/v1",
      anthropicAllowInsecureBaseUrl: true,
    });
    const { result, lines } = buildAndCapture(config);
    assert.ok(result.ok, `expected ok with allowInsecureBaseUrl; error: ${!result.ok ? result.error : ""}`);
    const warnLine = lines.find((line) => line.includes("anthropic_base_url_override_detected"));
    assert.ok(warnLine !== undefined, `expected anthropic_base_url_override_detected warning; got: ${lines.join(" | ")}`);
    assert.match(warnLine, /level=warn/);
  });

  it("returns ok when anthropic.baseUrl uses http:// to loopback (loopback exemption)", () => {
    // Integration tests point anthropic.baseUrl at http://127.0.0.1:PORT — must remain exempt.
    const config = makeMinimalConfig({ anthropicBaseUrl: "http://127.0.0.1:4141" });
    const { result, lines } = buildAndCapture(config);
    assert.ok(result.ok, "http://127.0.0.1 anthropic must be exempt (loopback)");
    assert.equal(
      lines.filter((l) => l.includes("anthropic_base_url_host_rejected")).length,
      0,
      "loopback anthropic.baseUrl must not trigger host rejection",
    );
  });

  it("returns ok when anthropic.baseUrl is on the default host", () => {
    const config = makeMinimalConfig({ anthropicBaseUrl: "https://api.anthropic.com" });
    const { result } = buildAndCapture(config);
    assert.ok(result.ok, "default anthropic host must not be rejected");
  });
});

// ---------------------------------------------------------------------------
// loadConfig — example config file schema sync (PF-010)
//
// z.strictObject rejects unknown keys. If `subswitch.config.example.json` has
// a key the schema does not know, this test fails — forcing the example and the
// schema to stay in sync after every schema change.
// ---------------------------------------------------------------------------

describe("loadConfig — example config schema sync (PF-010)", () => {
  it("subswitch.config.example.json parses cleanly against the current schema", () => {
    const result = loadConfig({ configPath: join(process.cwd(), "subswitch.config.example.json") });
    assert.ok(result.ok, `example config must parse: ${!result.ok ? result.error.message : ""}`);
    // Values spot-check: allowInsecureBaseUrl must be false in the example so
    // users don't accidentally opt in to credential forwarding.
    assert.strictEqual(result.value.config.anthropic.allowInsecureBaseUrl, false, "anthropic.allowInsecureBaseUrl must be false in example");
    assert.strictEqual(result.value.config.providers.codex.allowInsecureBaseUrl, false, "providers.codex.allowInsecureBaseUrl must be false in example");
    // maxUpstreamSockets in example must match the real default — catches the drift
    // that made makeMinimalConfig() wrong (maxUpstreamSockets: 32 vs real default 256).
    assert.strictEqual(
      result.value.config.anthropic.maxUpstreamSockets,
      defaultConfig().anthropic.maxUpstreamSockets,
      "anthropic.maxUpstreamSockets in example must match real default",
    );
    assert.deepStrictEqual(result.value.config.modelRedirects["review-with-fallback"], {
      primary: "anthropic",
      claudeModel: "claude-opus-5-5",
      enabled: false,
      fallbacks: [{ target: "codex:gpt-6.2-sol" }],
      triggers: ["limit"],
    });
  });
});

// ---------------------------------------------------------------------------
// B1: SERVER_TUNING is applied to the constructed server, AND the values are
//     the intended ones
//
// Two distinct claims, which need two distinct assertions:
//
//   (a) WIRING — every SERVER_TUNING field reaches the http.Server.  Comparing
//       server.X to SERVER_TUNING.X proves this and nothing else: it compares the
//       value to its own source of truth, so editing SERVER_TUNING moves both
//       sides together.  Verified: changing requestTimeout to 2 000 and
//       headersTimeout to 1 000 left the whole suite green.
//
//   (b) VALUES — the numbers themselves are what the design calls for.  This is
//       the claim a restated literal is REQUIRED for.  The usual rule against
//       duplicating a source of truth is inverted for a constant whose whole
//       purpose is to be a specific number: with no independent copy, nothing can
//       report that it changed.  A deliberate retune must edit both sides, which
//       is the point — it forces the changer past a comment explaining why the
//       value is what it is.
//
// These bounds are load-bearing under ADR-010: requestTimeout and headersTimeout
// govern inbound receipt and now produce a synthesized 408 on expiry, so shrinking
// them silently turns healthy slow clients into relay-invented errors.
//
// maxHeaderSize is constructor-only (not a public property) — it is verified
// behaviourally by the B4 header-overflow test.
// ---------------------------------------------------------------------------

describe("SERVER_TUNING — applied to constructed http.Server (B1)", () => {
  it("createProxyServer wires all SERVER_TUNING values onto the http.Server", async () => {
    // Build deps with a safe default config.  We do not make any requests so the
    // anthropic.baseUrl value is irrelevant; pick the real default.
    const configResult = loadConfig({
      configPath: "inline-b1.json",
      readFile: () => JSON.stringify({ logLevel: "error" }),
    });
    assert.ok(configResult.ok, `config must load: ${!configResult.ok ? configResult.error.message : ""}`);
    const depsResult = buildTestDeps(configResult.value.config);
    assert.ok(depsResult.ok, `buildDeps must succeed: ${!depsResult.ok ? depsResult.error : ""}`);

    const server = createProxyServer(depsResult.value);

    // (a) WIRING: each field reaches the server. Catches a deleted assignment.
    assert.equal(server.requestTimeout, SERVER_TUNING.requestTimeout, "requestTimeout must be wired from SERVER_TUNING");
    assert.equal(server.headersTimeout, SERVER_TUNING.headersTimeout, "headersTimeout must be wired from SERVER_TUNING");
    assert.equal(server.keepAliveTimeout, SERVER_TUNING.keepAliveTimeout, "keepAliveTimeout must be wired from SERVER_TUNING");
    assert.equal(server.maxRequestsPerSocket, SERVER_TUNING.maxRequestsPerSocket, "maxRequestsPerSocket must be wired from SERVER_TUNING");

    // (b) VALUES: independently restated, so a retune cannot pass unnoticed.
    // Changing one of these is a deliberate act — update the literal here and say why.
    assert.equal(
      server.requestTimeout,
      600_000,
      "requestTimeout must be 600 s — Anthropic's own ceiling for a long completion. " +
        "It bounds RECEIPT of the request only (never the response), so it cannot cut a slow stream; " +
        "shrinking it turns a slow uploader into a synthesized 408 (ADR-010).",
    );
    assert.equal(
      server.headersTimeout,
      120_000,
      "headersTimeout must be 120 s — a local client that has not finished its headers in 2 minutes is dead. " +
        "Node's 60 s default is too tight and now yields a synthesized 408 (ADR-010).",
    );
    assert.equal(
      server.keepAliveTimeout,
      300_000,
      "keepAliveTimeout must be 300 s. Node's 5 s default is the PF-018 regression: an idle-socket close " +
        "racing an outgoing POST gives an ECONNRESET undici will not retry for a non-idempotent request.",
    );
    assert.equal(server.maxRequestsPerSocket, 0, "maxRequestsPerSocket must be 0 (unlimited) — any cap cycles connections on long-lived agents");
    assert.equal(SERVER_TUNING.maxHeaderSize, 64 * 1024, "maxHeaderSize must be 64 KiB (behaviour pinned by B4)");

    // No listen call needed — we are only checking properties.
    server.close();
  });
});

// ---------------------------------------------------------------------------
// B2: Keep-Alive: timeout=300 on a response
//
// Node advertises keepAliveTimeout to the client via the Keep-Alive response
// header.  Assert the header is present and carries the right value.
//
// Non-vacuity: keepAliveTimeout is set to SERVER_TUNING.keepAliveTimeout (300 s).
// If it were left at Node's default (5 s) the header would say timeout=5.
// ---------------------------------------------------------------------------

describe("SERVER_TUNING — Keep-Alive header on response (B2)", () => {
  it("response carries Keep-Alive: timeout=300 derived from SERVER_TUNING.keepAliveTimeout", async () => {
    const upstream = await startFakeUpstream((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });

    const configResult = loadConfig({
      configPath: "inline-b2.json",
      readFile: () => JSON.stringify({ logLevel: "error", anthropic: { baseUrl: upstream.url } }),
    });
    assert.ok(configResult.ok, `config must load: ${!configResult.ok ? configResult.error.message : ""}`);
    const depsResult = buildTestDeps(configResult.value.config);
    assert.ok(depsResult.ok, `buildDeps must succeed: ${!depsResult.ok ? depsResult.error : ""}`);

    const server = createProxyServer(depsResult.value);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;

    try {
      const response = await fetch(`http://127.0.0.1:${port}/v1/models`);
      await response.body?.cancel();

      const keepAlive = response.headers.get("keep-alive");
      // Node emits "timeout=N" in Keep-Alive when keepAliveTimeout > 0.
      // Value is in seconds: 300_000 ms / 1000 = 300.
      const expectedSeconds = Math.floor(SERVER_TUNING.keepAliveTimeout / 1000);
      assert.ok(
        keepAlive !== null && keepAlive.includes(`timeout=${expectedSeconds}`),
        `Keep-Alive header must contain timeout=${expectedSeconds}; got: ${JSON.stringify(keepAlive)}`,
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      await upstream.close();
    }
  });
});

// ---------------------------------------------------------------------------
// B3: Socket idle for 6.5 s is still reusable
//
// At Node's default keepAliveTimeout (5 000 ms) the server closes the idle
// socket after 5 s.  An http.Agent that tries to reuse it at 6.5 s receives
// ECONNRESET and must open a new connection (connectionCount = 2).
//
// With SERVER_TUNING.keepAliveTimeout (300 000 ms) the socket stays alive,
// reuse succeeds, and connectionCount = 1.
//
// This directly pins PF-018: a 5 s default forces reconnects and exposes
// non-idempotent POSTs to ECONNRESET-then-retry, the exact defect PF-018
// documents.  Budget: 6.5 s sleep + ~0.5 s setup = ~7 s — well inside the
// 30 s per-test limit.
// ---------------------------------------------------------------------------

describe("SERVER_TUNING — idle socket reuse after 6.5 s (B3)", () => {
  it("socket idle for 6.5 s is still reusable because keepAliveTimeout=300_000 exceeds Node default (5 000)", async () => {
    const upstream = await startFakeUpstream((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });

    const configResult = loadConfig({
      configPath: "inline-b3.json",
      readFile: () => JSON.stringify({ logLevel: "error", anthropic: { baseUrl: upstream.url } }),
    });
    assert.ok(configResult.ok, `config must load: ${!configResult.ok ? configResult.error.message : ""}`);
    const depsResult = buildTestDeps(configResult.value.config);
    assert.ok(depsResult.ok, `buildDeps must succeed: ${!depsResult.ok ? depsResult.error : ""}`);

    let proxyConnections = 0;
    const server = createProxyServer(depsResult.value);
    server.on("connection", () => { proxyConnections++; });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;

    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });

    const doGet = () =>
      new Promise<number>((resolve, reject) => {
        http
          .get(`http://127.0.0.1:${port}/v1/models`, { agent }, (res) => {
            res.resume(); // drain so the socket can return to the pool
            res.on("end", () => resolve(res.statusCode ?? 0));
          })
          .on("error", reject);
      });

    try {
      // First request — establishes the connection.
      await doGet();

      // Wait 6.5 s — past Node's 5 s default keepAliveTimeout.
      await new Promise<void>((r) => setTimeout(r, 6500));

      // Second request — must reuse the socket (server keepAlive=300 s keeps it alive).
      await doGet();
    } finally {
      agent.destroy();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      await upstream.close();
    }

    assert.equal(
      proxyConnections,
      1,
      `keepAliveTimeout=300_000 must keep the socket alive for 6.5 s; ` +
        `got ${proxyConnections} connection(s) — 2 means the server closed at the Node default 5 s`,
    );
  });
});

// ---------------------------------------------------------------------------
// B4: Header overflow (>64 KiB) produces Anthropic-shaped 431 with synthesized
//     marker — not Node's canned bodyless 431 (PF-021)
//
// Node's http.Server handles HPE_HEADER_OVERFLOW in the HTTP parser before any
// request handler runs.  Its canned response is a BODYLESS 431 with Connection:
// close — no JSON body, no x-subswitch-synthesized, never logged.
//
// applyInboundPolicy replaces that with an Anthropic-shaped error body
// and the synthesized marker.  A raw TCP socket is needed because the Node http
// client enforces its own (16 KiB) header limit before sending.
//
// Non-vacuity: without applyInboundPolicy (or with the wrong maxHeaderSize),
// the response body would be empty, body-parse would fail, and the type assertion
// would not pass.  The presence of the JSON Anthropic body is the discriminant.
// ---------------------------------------------------------------------------

describe("applyInboundPolicy — Anthropic-shaped 431 on header overflow (B4)", () => {
  it("request with headers exceeding maxHeaderSize receives Anthropic-shaped 431 with synthesized marker", async () => {
    const configResult = loadConfig({
      configPath: "inline-b4.json",
      readFile: () => JSON.stringify({ logLevel: "error" }),
    });
    assert.ok(configResult.ok, `config must load: ${!configResult.ok ? configResult.error.message : ""}`);
    const depsResult = buildTestDeps(configResult.value.config);
    assert.ok(depsResult.ok, `buildDeps must succeed: ${!depsResult.ok ? depsResult.error : ""}`);

    const server = createProxyServer(depsResult.value);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;

    try {
      // Build a raw request with a single header value that pushes total headers
      // over 64 KiB.  A raw TCP socket is needed — http.request() applies its own
      // (16 KiB) limit and would reject the request before connecting.
      const bigHeaderValue = "A".repeat(65 * 1024);
      const rawRequest =
        `GET /v1/messages HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${port}\r\n` +
        `X-Overflow: ${bigHeaderValue}\r\n` +
        `\r\n`;

      const responseBytes = await new Promise<string>((resolve, reject) => {
        const socket = net.connect(port, "127.0.0.1", () => {
          socket.write(rawRequest);
        });
        let received = "";
        socket.on("data", (data: Buffer) => { received += data.toString(); });
        socket.on("end", () => resolve(received));
        socket.on("close", () => resolve(received));
        socket.on("error", reject);
        socket.setTimeout(5000, () => { socket.destroy(); reject(new Error("raw socket timeout waiting for 431")); });
      });

      assert.match(responseBytes, /^HTTP\/1\.1 431/, "response must be a 431");
      assert.ok(
        responseBytes.toLowerCase().includes("x-subswitch-synthesized: 1"),
        `431 must carry x-subswitch-synthesized: 1; got:\n${responseBytes.slice(0, 500)}`,
      );

      const bodyStart = responseBytes.indexOf("\r\n\r\n");
      assert.ok(bodyStart >= 0, "response must have a body (\\r\\n\\r\\n separator missing)");
      const body = JSON.parse(responseBytes.slice(bodyStart + 4)) as {
        type: string;
        error: { type: string; message: string };
      };
      assert.equal(body.type, "error", "431 body outer type must be 'error'");
      assert.equal(body.error.type, "request_too_large", "431 error.type must be 'request_too_large'");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

// ---------------------------------------------------------------------------
// B4b: An inbound timeout must keep Node's 408 — not become a 400 (ADR-010)
//
// PF-021 records the requestTimeout/headersTimeout 408 as written by the HTTP
// parser before any handler and therefore un-interceptable.  That is true of
// Node's DEFAULT reply only: measured on Node 22.22, attaching a `clientError`
// listener SUPPRESSES the canned 408 and delivers the expiry to the listener as
// err.code === "ERR_HTTP_REQUEST_TIMEOUT" for BOTH knobs.
//
// So applyInboundPolicy owns this status.  Folding the timeout into the
// generic 400 arm would emit a status neither Node nor the origin sends for a slow
// client, and would report a merely-slow request as a malformed one — a relay-
// invented status on a live connection, which is the defect class ADR-010 forbids.
//
// Non-vacuity: this test is RED on code that maps every non-HPE_HEADER_OVERFLOW
// clientError to 400 — it receives "HTTP/1.1 400 Bad Request" and the status
// assertion fails.  The B4 test above is the paired control proving the 400/431
// arm still works, so a mutation that returns 408 unconditionally is also caught.
//
// headersTimeout and connectionsCheckingInterval are overridden AFTER
// createProxyServer so the expiry is reachable in test time; the production
// values themselves are pinned separately by B1.
// ---------------------------------------------------------------------------

describe("applyInboundPolicy — inbound timeout keeps 408, never 400 (B4b)", () => {
  it("a client that stalls mid-headers receives an Anthropic-shaped 408, not a 400", async () => {
    const configResult = loadConfig({
      configPath: "inline-b4b.json",
      readFile: () => JSON.stringify({ logLevel: "error" }),
    });
    assert.ok(configResult.ok, `config must load: ${!configResult.ok ? configResult.error.message : ""}`);
    const depsResult = buildTestDeps(configResult.value.config);
    assert.ok(depsResult.ok, `buildDeps must succeed: ${!depsResult.ok ? depsResult.error : ""}`);

    const server = createProxyServer(depsResult.value);
    // Node only samples the timeout on connectionsCheckingInterval ticks, so both
    // knobs must shrink together or the expiry never fires inside the test budget.
    server.headersTimeout = 300;
    server.requestTimeout = 0;
    (server as unknown as { connectionsCheckingInterval: number }).connectionsCheckingInterval = 50;
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;

    try {
      const responseBytes = await new Promise<string>((resolve, reject) => {
        const socket = net.connect(port, "127.0.0.1", () => {
          // Partial headers: no terminating blank line, so headersTimeout expires.
          socket.write(`GET /v1/messages HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n`);
        });
        let received = "";
        socket.on("data", (data: Buffer) => { received += data.toString(); });
        socket.on("end", () => resolve(received));
        socket.on("close", () => resolve(received));
        socket.on("error", reject);
        socket.setTimeout(5000, () => { socket.destroy(); reject(new Error("raw socket timeout waiting for 408")); });
      });

      assert.match(
        responseBytes,
        /^HTTP\/1\.1 408 Request Timeout/,
        `an inbound header timeout must keep Node's own 408 — a 400 would report a slow ` +
          `client as a malformed one and invent a status the origin never sends (ADR-010). Got:\n` +
          `${responseBytes.slice(0, 200)}`,
      );
      assert.ok(
        responseBytes.toLowerCase().includes("x-subswitch-synthesized: 1"),
        `408 must carry x-subswitch-synthesized: 1; got:\n${responseBytes.slice(0, 500)}`,
      );

      const bodyStart = responseBytes.indexOf("\r\n\r\n");
      assert.ok(bodyStart >= 0, "response must have a body (\\r\\n\\r\\n separator missing)");
      const body = JSON.parse(responseBytes.slice(bodyStart + 4)) as {
        type: string;
        error: { type: string; message: string };
      };
      assert.equal(body.type, "error", "408 body outer type must be 'error'");
      assert.match(
        body.error.message,
        /timed out/,
        `408 message must describe a timeout, not a malformed request; got: ${JSON.stringify(body.error.message)}`,
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

// ---------------------------------------------------------------------------
// B4c: a genuinely malformed request still gets the Anthropic-shaped 400
//
// MUTATION PROOF for the 400 arm of applyInboundPolicy: without this test its
// status, error type, message and the `client_error` warn can all be mutated to
// garbage with the suite fully green.  It is also the fallback arm — any clientError code the
// response table does not name lands here — so it is what a future Node adding a
// new code will produce, and it is the control that stops the B4b 408 fix from
// being over-applied to every code.
//
// Non-vacuity: RED if the fallback status/type/message change, and RED if the 408
// entry is widened to catch every code (the response would become a 408).
// ---------------------------------------------------------------------------

describe("applyInboundPolicy — Anthropic-shaped 400 on a malformed request (B4c)", () => {
  it("an invalid request line receives an Anthropic-shaped 400 with the synthesized marker", async () => {
    const configResult = loadConfig({
      configPath: "inline-b4c.json",
      readFile: () => JSON.stringify({ logLevel: "error" }),
    });
    assert.ok(configResult.ok, `config must load: ${!configResult.ok ? configResult.error.message : ""}`);
    const depsResult = buildTestDeps(configResult.value.config);
    assert.ok(depsResult.ok, `buildDeps must succeed: ${!depsResult.ok ? depsResult.error : ""}`);

    const server = createProxyServer(depsResult.value);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;

    try {
      const responseBytes = await new Promise<string>((resolve, reject) => {
        const socket = net.connect(port, "127.0.0.1", () => {
          // Not a valid HTTP method — the parser rejects it with HPE_INVALID_METHOD.
          socket.write("BAD METHOD / HTTP/1.1\r\nHost: x\r\n\r\n");
        });
        let received = "";
        socket.on("data", (data: Buffer) => { received += data.toString(); });
        socket.on("end", () => resolve(received));
        socket.on("close", () => resolve(received));
        socket.on("error", reject);
        socket.setTimeout(5000, () => { socket.destroy(); reject(new Error("raw socket timeout waiting for 400")); });
      });

      assert.match(
        responseBytes,
        /^HTTP\/1\.1 400 Bad Request/,
        `a malformed request line must yield 400; got:\n${responseBytes.slice(0, 200)}`,
      );
      assert.ok(
        responseBytes.toLowerCase().includes("x-subswitch-synthesized: 1"),
        `400 must carry x-subswitch-synthesized: 1; got:\n${responseBytes.slice(0, 500)}`,
      );

      const bodyStart = responseBytes.indexOf("\r\n\r\n");
      assert.ok(bodyStart >= 0, "response must have a body (CRLF CRLF separator missing)");
      const body = JSON.parse(responseBytes.slice(bodyStart + 4)) as {
        type: string;
        error: { type: string; message: string };
      };
      assert.equal(body.type, "error", "400 body outer type must be 'error'");
      assert.equal(body.error.type, "invalid_request_error", "400 error.type must be 'invalid_request_error'");
      assert.equal(body.error.message, "malformed request", "400 message must be the fixed malformed-request text");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

// ---------------------------------------------------------------------------
// B4r / B4br: the shaped clientError reply must survive on a REUSED connection
//
// Taking ownership of Node's clientError response is per-CONNECTION, so every
// guard on the shaped reply has to be per-REQUEST (PF-021).  `socket.bytesWritten`
// is cumulative over the SOCKET's lifetime, not the request's: after the first
// response on a keep-alive connection it is permanently non-zero, so a
// `bytesWritten === 0` guard is permanently false and every later shaped reply is
// silently discarded by socket.destroy() — no status line, no Anthropic body, no
// synthesized marker, not even the `client_error` warn.  Since merely registering
// the listener has already suppressed Node's canned reply, that converts a reply
// into NO reply, which is strictly worse than the bare status line it replaced.
//
// This is the steady state, not an edge case: SERVER_TUNING sets keepAliveTimeout to
// 300 s and maxRequestsPerSocket to 0, so a Claude Code agent's second and every
// subsequent request rides a reused socket.
//
// B4 and B4b above cannot see any of this — both open a fresh socket, the one
// state in which `bytesWritten === 0` holds.  These two controls repeat them on a
// socket that has ALREADY completed one successful request/response.
//
// Non-vacuity (PF-011): proven RED by running against the per-socket predicate.
// Both controls failed with "connection closed before a second, shaped response on
// the reused connection; received 0 byte(s)", and the `client_error` assertions
// had no record to match.
// ---------------------------------------------------------------------------

/** A raw TCP client that accumulates received bytes and lets a test await a byte-level condition. */
interface RawClient {
  readonly socket: net.Socket;
  /** Resolve with everything received once `predicate` holds; reject on close-without-match or timeout. */
  readonly waitFor: (predicate: (received: string) => boolean, what: string, timeoutMs?: number) => Promise<string>;
  readonly close: () => void;
}

const openRawClient = async (port: number): Promise<RawClient> => {
  const socket = net.connect(port, "127.0.0.1");
  let received = "";
  let closed = false;
  const checks = new Set<() => void>();
  const runChecks = (): void => { for (const check of [...checks]) check(); };
  socket.on("data", (chunk: Buffer) => { received += chunk.toString("utf8"); runChecks(); });
  socket.on("close", () => { closed = true; runChecks(); });
  socket.on("error", () => { closed = true; runChecks(); });
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  return {
    socket,
    // Event-driven with a single bounded timer — no polling loop, and every wait
    // has all three exits covered (match, peer close, timeout).
    waitFor: (predicate, what, timeoutMs = 5_000) =>
      new Promise<string>((resolve, reject) => {
        const check = (): void => {
          if (predicate(received)) { cleanup(); resolve(received); return; }
          if (closed) {
            cleanup();
            reject(new Error(
              `connection closed before ${what}; received ${received.length} byte(s): ${JSON.stringify(received.slice(0, 400))}`,
            ));
          }
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error(
            `timed out after ${timeoutMs} ms waiting for ${what}; received ${received.length} byte(s): ${JSON.stringify(received.slice(0, 400))}`,
          ));
        }, timeoutMs);
        const cleanup = (): void => { clearTimeout(timer); checks.delete(check); };
        checks.add(check);
        check();
      }),
    close: () => { socket.destroy(); },
  };
};

/**
 * True once `text` holds exactly one complete HTTP response.
 *
 * Both framings are handled deliberately: the health response is chunked (no
 * content-length, terminated by the zero-length chunk), while the shaped
 * clientError replies carry content-length.  Recognising only one of them would
 * make the reused-connection controls fail on the FIXTURE rather than on the
 * behaviour under test — a red for the wrong reason proves nothing (PF-011).
 */
const isOneCompleteResponse = (text: string): boolean => {
  const separator = text.indexOf("\r\n\r\n");
  if (separator < 0) return false;
  const head = text.slice(0, separator);
  const body = text.slice(separator + 4);
  const contentLength = /\r\ncontent-length:\s*(\d+)/i.exec(head);
  if (contentLength !== null) return Buffer.byteLength(body, "utf8") >= Number(contentLength[1]);
  if (/\r\ntransfer-encoding:\s*chunked/i.test(head)) return body.endsWith("0\r\n\r\n");
  return false;
};

interface ReusedConnectionFixture {
  /** Every record the injected logger saw, so `client_error` can be asserted on the reused connection. */
  readonly records: ReadonlyArray<{ level: LogLevel; event: string; status: LogFields["status"] }>;
  readonly client: RawClient;
  /** Length of the first (successful) response — everything after it is the second reply. */
  readonly firstResponseLength: number;
  readonly close: () => Promise<void>;
}

/**
 * Start a proxy server with a capturing logger, then complete ONE successful
 * request/response on a raw keep-alive socket so the connection under test is
 * genuinely reused (`socket.bytesWritten` is now non-zero) before the caller
 * writes the request that triggers the clientError.
 *
 * `/__subswitch/health` is used for the first request because it is answered
 * locally — no upstream fixture is needed — and its chunked body ends with the
 * zero-length chunk, so completion is detectable byte-exactly.
 */
const startWithCompletedRequest = async (
  configName: string,
  tune?: (server: http.Server) => void,
): Promise<ReusedConnectionFixture> => {
  const configResult = loadConfig({ configPath: configName, readFile: () => JSON.stringify({ logLevel: "error" }) });
  assert.ok(configResult.ok, `config must load: ${!configResult.ok ? configResult.error.message : ""}`);

  const records: Array<ReusedConnectionFixture["records"][number]> = [];
  const capturingLogger: Logger = {
    log(level, event, fields) { records.push({ level, event, status: fields?.status }); },
  };

  const depsResult = buildTestDeps(configResult.value.config, capturingLogger);
  assert.ok(depsResult.ok, `buildDeps must succeed: ${!depsResult.ok ? depsResult.error : ""}`);

  const server = createProxyServer(depsResult.value);
  // Applied before listen(): Node starts connection tracking inside listen(), so a
  // connectionsCheckingInterval set afterwards would never take effect.
  tune?.(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;

  const client = await openRawClient(port);
  client.socket.write(`GET /__subswitch/health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
  const first = await client.waitFor(isOneCompleteResponse, "the first (successful) response");
  assert.match(
    first,
    /^HTTP\/1\.1 200 OK/,
    `the first request must SUCCEED, otherwise the connection is not genuinely reused and the control is vacuous; got:\n${first.slice(0, 200)}`,
  );

  return {
    records,
    client,
    firstResponseLength: first.length,
    close: async () => {
      client.close();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
};

describe("inbound policy — Anthropic-shaped 431 on a REUSED keep-alive connection (B4r)", () => {
  it("a header overflow on the SECOND request of a connection still gets the shaped 431 and a client_error warn", async () => {
    const fixture = await startWithCompletedRequest("inline-b4r.json");

    try {
      const bigHeaderValue = "A".repeat(65 * 1024);
      fixture.client.socket.write(
        `GET /v1/messages HTTP/1.1\r\n` +
        `Host: 127.0.0.1\r\n` +
        `X-Overflow: ${bigHeaderValue}\r\n` +
        `\r\n`,
      );

      const all = await fixture.client.waitFor(
        (text) => text.length > fixture.firstResponseLength && text.slice(fixture.firstResponseLength).includes("\r\n\r\n"),
        "a second, shaped response on the reused connection",
      );
      const second = all.slice(fixture.firstResponseLength);

      assert.match(
        second,
        /^HTTP\/1\.1 431/,
        `a header overflow must produce the same shaped 431 on request 2 as on request 1 — a guard read ` +
          `per-socket instead of per-request silently discards it (PF-021). Got:\n${second.slice(0, 200)}`,
      );
      assert.ok(
        second.toLowerCase().includes("x-subswitch-synthesized: 1"),
        `431 on a reused connection must carry x-subswitch-synthesized: 1; got:\n${second.slice(0, 500)}`,
      );

      const bodyStart = second.indexOf("\r\n\r\n");
      const body = JSON.parse(second.slice(bodyStart + 4)) as { type: string; error: { type: string; message: string } };
      assert.equal(body.type, "error", "431 body outer type must be 'error'");
      assert.equal(body.error.type, "request_too_large", "431 error.type must be 'request_too_large'");

      assert.ok(
        fixture.records.some((r) => r.event === "client_error" && r.level === "warn" && r.status === 431),
        `the client_error warn must fire on a reused connection too — a silently destroyed socket leaves the ` +
          `operator with no record at all. Got: ${JSON.stringify(fixture.records)}`,
      );
    } finally {
      await fixture.close();
    }
  });
});

describe("inbound policy — Anthropic-shaped 408 on a REUSED keep-alive connection (B4br)", () => {
  it("a mid-header stall on the SECOND request of a connection still gets the shaped 408 and a client_error warn", async () => {
    const fixture = await startWithCompletedRequest("inline-b4br.json", (server) => {
      // Node samples the timeout on connectionsCheckingInterval ticks, so both knobs
      // must shrink together or the expiry never fires inside the test budget.
      server.headersTimeout = 300;
      server.requestTimeout = 0;
      (server as unknown as { connectionsCheckingInterval: number }).connectionsCheckingInterval = 50;
    });

    try {
      // Partial headers on the reused socket: no terminating blank line, so headersTimeout expires.
      fixture.client.socket.write(`GET /v1/messages HTTP/1.1\r\nHost: 127.0.0.1\r\n`);

      const all = await fixture.client.waitFor(
        (text) => text.length > fixture.firstResponseLength && text.slice(fixture.firstResponseLength).includes("\r\n\r\n"),
        "a second, shaped response on the reused connection",
      );
      const second = all.slice(fixture.firstResponseLength);

      assert.match(
        second,
        /^HTTP\/1\.1 408 Request Timeout/,
        `an inbound header timeout on request 2 must keep Node's own 408 — the per-socket guard swallowed it ` +
          `entirely, which is worse than the bare 408 the intercept replaced (PF-021, ADR-010). Got:\n${second.slice(0, 200)}`,
      );
      assert.ok(
        second.toLowerCase().includes("x-subswitch-synthesized: 1"),
        `408 on a reused connection must carry x-subswitch-synthesized: 1; got:\n${second.slice(0, 500)}`,
      );

      const bodyStart = second.indexOf("\r\n\r\n");
      const body = JSON.parse(second.slice(bodyStart + 4)) as { type: string; error: { type: string; message: string } };
      assert.equal(body.type, "error", "408 body outer type must be 'error'");
      assert.match(
        body.error.message,
        /timed out/,
        `408 message must describe a timeout, not a malformed request; got: ${JSON.stringify(body.error.message)}`,
      );

      assert.ok(
        fixture.records.some((r) => r.event === "client_error" && r.level === "warn" && r.status === 408),
        `the client_error warn must fire on a reused connection too. Got: ${JSON.stringify(fixture.records)}`,
      );
    } finally {
      await fixture.close();
    }
  });
});

it("checks Together URLs at startup before it constructs a handler", () => {
  const config = defaultConfig();
  const withUrl = (baseUrl: string, allowInsecureBaseUrl: boolean) => buildTestDeps({
    ...config, providers: { ...config.providers, together: { ...config.providers.together, baseUrl, allowInsecureBaseUrl } },
  }, { log() {} });
  for (const baseUrl of ["https://api.together.xyz/v1", "https://other.invalid/v1", "https://api.together.ai:8443/v1",
    "https://user@api.together.ai/v1", "https://api.together.ai/v1?", "https://api.together.ai/v1#", "not a URL"]) {
    const result = withUrl(baseUrl, true);
    assert.ok(!result.ok, baseUrl);
    assert.match(result.error, /providers\.together\.baseUrl.*user configuration or SUBSWITCH_CONFIG/);
  }
  for (const baseUrl of ["https://api-inference.together.ai/v1", "https://us-api.together.ai/v1"]) {
    assert.equal(withUrl(baseUrl, false).ok, false);
    assert.equal(withUrl(baseUrl, true).ok, true);
  }
  assert.equal(withUrl("https://api.together.ai/v1", false).ok, true);
  assert.equal(withUrl("http://127.0.0.1:4142/v1", false).ok, true);
});
