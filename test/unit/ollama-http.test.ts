import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { RequestListener } from "node:http";
import { createConnection, createServer as createTcpServer, Socket } from "node:net";
import type { Server } from "node:net";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { probeOllama, withOllamaConnection } from "../../src/ollama-http.js";
import type { OllamaHttpDeps } from "../../src/ollama-http.js";
import { createOllamaNdjsonTranslator } from "../../src/ollama-stream.js";
import { err, ok } from "../../src/result.js";
import { ollamaChatChunk } from "../fixtures/ollama-replies.js";

const version = "0.40.25";
const body = JSON.stringify({ model: "llama3:latest", messages: [{ role: "user", content: "local prompt" }] });
const post = { method: "POST", body, redirect: "error" } as const;
const line = (data: object) => `${JSON.stringify(data)}\n`;
const first = line({ ...ollamaChatChunk, message: { role: "assistant", content: "first" } });
const last = line({ ...ollamaChatChunk, done: true, done_reason: "stop" });
const allow: OllamaHttpDeps = { proveOwner: async () => ok({ pid: 123 }) };
const budget = (ms = 2_000, signal = new AbortController().signal) => ({ deadline: Date.now() + ms, signal });
const options = () => ({ ...budget(), connectTimeoutMs: 500 });

function deferred<T>() {
  let release: (value: T) => void = () => assert.fail("No resolver");
  const promise = new Promise<T>((resolve) => { release = resolve; });
  return { promise, release };
}

function loopback(t: TestContext, handle: RequestListener) {
  return listenLoopback(t, createServer(handle));
}

async function listenLoopback(t: TestContext, server: Server) {
  const sockets: Socket[] = [];
  const disconnected = deferred<void>();
  let bytes = 0;
  server.on("connection", (socket) => {
    sockets.push(socket);
    socket.on("data", (part: Buffer) => { bytes += part.length; });
    socket.once("close", () => disconnected.release());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve) => {
    for (const socket of sockets) socket.destroy();
    server.close(() => resolve());
  }));
  const endpoint = server.address();
  assert(endpoint !== null && typeof endpoint !== "string");
  return { address: `127.0.0.1:${endpoint.port}`, disconnected: disconnected.promise, sockets, bytes: () => bytes };
}

const failure = (code: string) => err({ code });

async function chat(t: TestContext, reply: RequestListener, action: (response: Response) => Promise<void>) {
  const server = await loopback(t, reply);
  return withOllamaConnection(server.address, options(), async (connection) => {
    const adapter = connection.chat(version);
    const result = await adapter.fetchImpl(connection.chatUrl, post).catch(() => undefined);
    if (result === undefined) return err(adapter.failure());
    await action(result);
    return ok(undefined);
  }, allow);
}

test("proves the actual endpoints before it writes any HTTP bytes", async (t) => {
  const server = await loopback(t, (_req, res) => res.end("unexpected"));
  const { signal, deadline } = options();
  const result = await withOllamaConnection(server.address, { signal, deadline }, (c) => c.readVersion(), {
    proveOwner: async (tuple, ownerBudget) => {
      await setImmediate();
      const [peer] = server.sockets;
      assert(peer);
      assert.deepEqual(tuple, {
        client: { host: peer.remoteAddress, port: peer.remotePort, family: 4 },
        server: { host: peer.localAddress, port: peer.localPort, family: 4 },
      });
      assert.equal(ownerBudget.signal.aborted, false);
      assert.equal(ownerBudget.deadline, deadline);
      return err("listener_exposed");
    },
  });
  assert.deepEqual(result, failure("listener_exposed"));
  await server.disconnected;
  assert.equal(server.bytes(), 0);
});

test("refuses a reply before owner proof and never sends a request", { timeout: 5_000 }, async (t) => {
  const server = await listenLoopback(t, createTcpServer((socket) => {
    socket.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}');
  }));
  const proof = deferred<void>();
  let proofStarted = false;
  let clientSocket: Socket | undefined;
  const result = await withOllamaConnection(server.address, budget(), async (c) => {
    assert.deepEqual(await c.readVersion(), failure("bad_reply"));
    assert(proofStarted);
    assert.equal(clientSocket?.destroyed, true);
    await server.disconnected;
    assert.equal(server.bytes(), 0);

    proof.release();
    await setImmediate();
    assert.equal(server.bytes(), 0);
    return ok(undefined);
  }, {
    connect: (port, host) => clientSocket = createConnection(port, host),
    proveOwner: async () => { proofStarted = true; await proof.promise; return ok({ pid: 123 }); },
  });
  assert(result.ok);
});

test("doctor reads only version and tags on one proved socket", async (t) => {
  const paths: string[] = [];
  const server = await loopback(t, (req, res) => {
    paths.push(`${req.method} ${req.url}`);
    res.end(req.url === "/api/version" ? `{"version":"${version}"}` : '{"models":[]}');
  });
  let proofs = 0;
  const result = await probeOllama(server.address, options(), {
    proveOwner: async () => { proofs++; return ok({ pid: 123 }); },
  });
  assert.equal(result.ok, true);
  await server.disconnected;
  assert.deepEqual(paths, ["GET /api/version", "GET /api/tags"]);
  assert.equal(proofs, 1);
  assert.equal(server.sockets.length, 1);
});

test("uses fixed paths and headers and sends just one chat body on the proved socket", async (t) => {
  t.mock.method(globalThis, "fetch", () => assert.fail("Do not use fetch for loopback"));
  const paths: string[] = [];
  const posted: { data: string; contentType: string | undefined; headers: string[] }[] = [];
  const server = await loopback(t, async (req, res) => {
    paths.push(`${req.method} ${req.url}`);
    if (req.method === "POST") {
      let data = "";
      for await (const chunk of req.setEncoding("utf8")) data += String(chunk);
      posted.push({ data, contentType: req.headers["content-type"], headers: Object.keys(req.headers).sort() });
    }
    res.end(req.url === "/api/chat" ? first + last : "{}");
  });
  const result = await withOllamaConnection(server.address, options(), async (connection) => {
    assert((await connection.readVersion()).ok);
    assert((await connection.readTags()).ok);
    assert((await connection.readShow("llama3:latest", "llamacpp")).ok);
    const { fetchImpl } = connection.chat(version);
    const reply = await fetchImpl(connection.chatUrl, { ...post, headers: {
      authorization: "not-forwarded", cookie: "not-forwarded", "x-client-id": "not-forwarded",
    } });
    assert.equal(await reply.text(), first + last);
    await assert.rejects(fetchImpl(connection.chatUrl, post));
    return ok(undefined);
  }, allow);
  assert.equal(result.ok, true);
  await server.disconnected;
  assert.deepEqual(paths, ["GET /api/version", "GET /api/tags", "POST /api/show", "POST /api/chat"]);
  assert.deepEqual(posted, ['{"model":"llama3:latest","runner":"llamacpp"}', body].map((data) => ({
    data, contentType: "application/json", headers: ["connection", "content-length", "content-type", "host"],
  })));
  assert.equal(server.sockets.length, 1);
});

test("sends each explicit discovery runner and keeps a show refusal local to one row", async (t) => {
  const bodies: string[] = [];
  const server = await loopback(t, async (req, res) => {
    let data = "";
    for await (const chunk of req.setEncoding("utf8")) data += String(chunk);
    bodies.push(data);
    if (bodies.length === 1) res.writeHead(403).end("private");
    else res.end("{}");
  });
  const result = await withOllamaConnection(server.address, options(), async (c) => {
    assert.deepEqual(await c.readShow("llama3:latest", "ggml"), ok({ status: 403, text: "" }));
    assert.deepEqual(await c.readShow("another:latest", "mlx"), ok({ status: 200, text: "{}" }));
    return ok(undefined);
  }, allow);
  assert(result.ok);
  assert.deepEqual(bodies, ['{"model":"llama3:latest","runner":"ggml"}', '{"model":"another:latest","runner":"mlx"}']);
  assert.equal(server.sockets.length, 1);
});

test("refuses noncanonical and cloud show names before connection", async (t) => {
  const server = await loopback(t, (_req, res) => res.end("unexpected"));
  await withOllamaConnection(server.address, options(), async (c) => {
    assert.deepEqual(await c.readShow("llama3", "ggml"), failure("request_invalid"));
    assert.deepEqual(await c.readShow("llama3:Cloudy", "llamacpp"), failure("cloud_refused"));
    assert.deepEqual(await c.readShow("llama3:LOCAL", "mlx"), failure("cloud_refused"));
    return ok(undefined);
  }, allow);
  assert.equal(server.sockets.length, 0);
});

test("does not send chat on a new connection after the proved socket closes", async (t) => {
  const paths: (string | undefined)[] = [];
  const server = await loopback(t, (req, res) => {
    paths.push(req.url);
    res.setHeader("connection", "close");
    res.end("{}");
  });
  const result = await withOllamaConnection(server.address, options(), async (connection) => {
    assert((await connection.readShow("llama3:latest", "llamacpp")).ok);
    await server.disconnected;
    const adapter = connection.chat(version);
    await assert.rejects(adapter.fetchImpl(connection.chatUrl, post));
    return err(adapter.failure());
  }, allow);
  assert.deepEqual(result, failure("unreachable"));
  assert.deepEqual(paths, ["/api/show"]);
  assert.equal(server.sockets.length, 1);
});

const invalidTargets = [
  ["foreign host", (url: string) => url.replace("127.0.0.1", "127.0.0.1.invalid"), post],
  ["foreign port", (url: string) => url.replace(/:(\d+)\//, (_, port: string) => `:${Number(port) === 9 ? 8 : 9}/`), post],
  ["credentials", (url: string) => url.replace("http://", "http://user@"), post],
  ["different scheme", (url: string) => url.replace("http:", "https:"), post],
  ["wrong path", (url: string) => url.replace("/api/chat", "/api/pull"), post],
  ["query", (url: string) => `${url}?api=chat`, post],
  ["wrong method", (url: string) => url, { ...post, method: "GET" }],
  ["follow policy", (url: string) => url, { ...post, redirect: "follow" as const }],
] as const;

for (const [name, url, init] of invalidTargets) {
  test(`rejects chat with ${name} before connect`, async (t) => {
    const server = await loopback(t, (_req, res) => res.end(first));
    const result = await withOllamaConnection(server.address, options(), async (connection) => {
      const adapter = connection.chat(version);
      await assert.rejects(adapter.fetchImpl(url(connection.chatUrl), init));
      return err(adapter.failure());
    }, allow);
    assert.deepEqual(result, failure("request_invalid"));
    assert.equal(server.sockets.length, 0);
  });
}

test("refuses a redirect without sending to its target", async (t) => {
  let requests = 0;
  const result = await chat(t, (_req, res) => {
    requests++;
    res.writeHead(302, { location: "/api/tags" }).end();
  }, async () => assert.fail("Unexpected redirect response"));
  assert.deepEqual(result, failure("bad_reply"));
  assert.equal(requests, 1);
});

function pendingSocket(t: TestContext): Socket {
  const socket = new Socket();
  Object.defineProperty(socket, "connecting", { value: true, writable: true });
  t.after(() => { socket.destroy(); });
  return socket;
}

test("refuses invalid address and timer bounds without a connection", async () => {
  const noConnect = { connect: () => assert.fail("An invalid input must not open a socket") };
  assert.deepEqual(await probeOllama("127.1:20850", options(), noConnect), failure("invalid_address"));
  const address = "127.0.0.1:20850";
  for (const invalid of [{ ...options(), deadline: Infinity }, { ...options(), connectTimeoutMs: 0 },
    { ...options(), connectTimeoutMs: 2_147_483_648 }]) {
    assert.deepEqual(await probeOllama(address, invalid, noConnect), failure("request_invalid"));
  }
  assert.deepEqual(await probeOllama(address, { ...options(), deadline: Date.now() - 1 }, noConnect), failure("timeout"));
});

test("refuses an upgrade instead of passing an upgraded socket to the caller", async t => {
  const server = await loopback(t, (_req, res) => res.writeHead(101, { Connection: "Upgrade", Upgrade: "fixture" }).end());
  assert.deepEqual(await probeOllama(server.address, options(), allow), failure("bad_reply"));
  await server.disconnected;
});

test("keeps definite connection refusal distinct from other connect failures", async (t) => {
  const socket = pendingSocket(t);
  const result = await withOllamaConnection("127.0.0.1:1", options(), (c) => c.readVersion(), {
    connect: () => {
      queueMicrotask(() => socket.destroy(Object.assign(new Error("internal"), { code: "ECONNREFUSED" })));
      return socket;
    },
    proveOwner: async () => assert.fail("Socket did not connect"),
  });
  assert.deepEqual(result, err({ code: "unreachable", connectCause: "refused" }));
});

for (const [code, connectCause] of [["ETIMEDOUT", "timeout"], ["EHOSTUNREACH", "other"]] as const) {
  test(`reports ${code} from a socket on a fetch-blocked port as ${connectCause}`, async (t) => {
    const socket = pendingSocket(t);
    const result = await probeOllama("127.0.0.1:6000", options(), {
      connect(port, host) {
        assert.deepEqual([host, port], ["127.0.0.1", 6000]);
        queueMicrotask(() => socket.destroy(Object.assign(new Error("internal"), { code })));
        return socket;
      },
    });
    assert.deepEqual(result, err({ code: "unreachable", connectCause }));
    assert(socket.destroyed);
  });
}

test("stops a stalled connect at the TCP phase limit", async (t) => {
  const server = await loopback(t, (_req, res) => res.end("unexpected"));
  const socket = pendingSocket(t);
  const result = await withOllamaConnection(server.address, { ...budget(5_000), connectTimeoutMs: 30 },
    (c) => c.readVersion(), { connect: () => socket });
  assert.deepEqual(result, err({ code: "unreachable", connectCause: "timeout" }));
  assert(socket.destroyed);
  assert.equal(server.sockets.length, 0);
});

test("cancels owner proof if the server closes the connection before any HTTP bytes", async (t) => {
  const listener = createServer((_req, res) => res.end("unexpected"));
  const accepted = once(listener, "connection");
  const server = await listenLoopback(t, listener);
  const started = deferred<AbortSignal>();
  const pending = probeOllama(server.address, budget(5_000), {
    async proveOwner(_peer, { signal }) {
      started.release(signal);
      if (!signal.aborted) await once(signal, "abort");
      return err("owner_unverified");
    },
  });
  const [signal] = await Promise.all([started.promise, accepted]);
  const [socket] = server.sockets;
  assert.ok(socket);
  socket.destroy();
  assert.deepEqual(await pending, failure("unreachable"));
  assert.equal(signal.aborted, true);
  assert.equal(server.bytes(), 0);
});

test("ends a stalled owner check within the caller deadline", async (t) => {
  const server = await loopback(t, (_req, res) => res.end("unexpected"));
  const result = await probeOllama(server.address, budget(250), {
    proveOwner: () => new Promise(() => {}),
  });
  assert.deepEqual(result, failure("timeout"));
  await server.disconnected;
  assert.equal(server.bytes(), 0);
});

for (const path of ["/api/version", "/api/tags", "/api/show", "/api/chat"]) {
  test(`ends a stalled ${path} read at the absolute deadline`, async (t) => {
    const paths: (string | undefined)[] = [];
    const server = await loopback(t, (req, res) => {
      paths.push(req.url);
      if (req.url === path) res.writeHead(200).write('{"partial"');
      else res.end("{}");
    });
    const result = await withOllamaConnection(server.address, budget(1_500), async (c) => {
      for (const result of [() => c.readVersion(), () => c.readTags(), () => c.readShow("llama3:latest", "llamacpp")]) {
        const read = await result();
        if (!read.ok) return read;
      }
      const adapter = c.chat(version);
      await assert.rejects(adapter.fetchImpl(c.chatUrl, post));
      return err(adapter.failure());
    }, allow);
    assert.deepEqual(result, failure("timeout"));
    assert.equal(paths.at(-1), path);
    await server.disconnected;
  });
}

test("closes the proved socket if the caller refuses a model after show", async (t) => {
  const paths: (string | undefined)[] = [];
  const server = await loopback(t, (req, res) => { paths.push(req.url); res.end("{}"); });
  let clientSocket: Socket | undefined;
  const result = await withOllamaConnection(server.address, options(), async (c) => {
    assert((await c.readShow("llama3:latest", "llamacpp")).ok);
    return err("model_changed");
  }, { ...allow, connect: (port, host) => clientSocket = createConnection(port, host) });
  assert.deepEqual(result, err("model_changed"));
  assert(clientSocket?.destroyed);
  await server.disconnected;
  assert.deepEqual(paths, ["/api/show"]);
});

for (const stage of ["before connect", "proof", "show", "first line"]) {
  test(`cancel ${stage} closes the socket without another send`, async (t) => {
    const controller = new AbortController();
    const reached = deferred<void>();
    const paths: (string | undefined)[] = [];
    const server = await loopback(t, (req, res) => {
      paths.push(req.url);
      res.writeHead(200).write("{");
      reached.release();
    });
    if (stage === "before connect") controller.abort("private reason");
    const result = withOllamaConnection(server.address, budget(1_000, controller.signal), async (c) => {
      if (stage !== "first line") return c.readShow("llama3:latest", "llamacpp");
      const adapter = c.chat(version);
      await assert.rejects(adapter.fetchImpl(c.chatUrl, post));
      return err(adapter.failure());
    }, { proveOwner: async (_tuple, { signal }) => {
      if (stage !== "proof") return ok({ pid: 123 });
      reached.release();
      await once(signal, "abort");
      return err("owner_unverified");
    } });
    if (stage !== "before connect") {
      assert.equal(await Promise.race([reached.promise.then(() => "reached"), result.then(() => "returned")]), "reached");
      controller.abort("private reason");
    }
    assert.deepEqual(await result, failure("cancelled"));
    if (stage !== "before connect") await server.disconnected;
    assert.deepEqual(paths, stage === "first line" ? ["/api/chat"] : stage === "show" ? ["/api/show"] : []);
    assert.equal(server.sockets.length, stage === "before connect" ? 0 : 1);
  });
}

test("a pre-cancelled runner never opens a chat socket", async (t) => {
  const server = await loopback(t, (_req, res) => res.end("unexpected"));
  const result = await withOllamaConnection(server.address, options(), async (c) => {
    const adapter = c.chat(version);
    await assert.rejects(adapter.fetchImpl(c.chatUrl, { ...post, signal: AbortSignal.abort() }));
    return err(adapter.failure());
  }, allow);
  assert.deepEqual(result, failure("cancelled"));
  assert.equal(server.sockets.length, 0);
});

test("a runner abort also ends an in-flight owner check before chat", async (t) => {
  const server = await loopback(t, (_req, res) => res.end("unexpected"));
  const runner = new AbortController();
  let helperSignal: AbortSignal | undefined;
  const result = await withOllamaConnection(server.address, options(), async (c) => {
    const adapter = c.chat(version);
    await assert.rejects(adapter.fetchImpl(c.chatUrl, { ...post, signal: runner.signal }));
    return err(adapter.failure());
  }, { proveOwner: async (_tuple, { signal }) => {
    helperSignal = signal;
    runner.abort();
    return err("owner_unverified");
  } });
  assert.deepEqual(result, failure("cancelled"));
  assert.equal(helperSignal?.aborted, true);
  await server.disconnected;
  assert.equal(server.bytes(), 0);
});

test("does not inspect a JSON 200 reply before the runner reads it", async (t) => {
  const releaseBody = deferred<void>();
  const result = await chat(t, async (_req, res) => {
    res.writeHead(200, { "Content-Type": "Application/JSON; charset=utf-8" }).flushHeaders();
    await releaseBody.promise;
    res.end('{"error":"private"}');
  }, async (res) => {
    releaseBody.release();
    assert.equal(res.headers.get("content-type"), "Application/JSON; charset=utf-8");
    assert.equal(await res.text(), '{"error":"private"}');
  });
  assert.equal(result.ok, true);
});

test("does not inspect a non-200 chat reply and retains only classifier headers", async (t) => {
  const result = await chat(t, (_req, res) => {
    res.writeHead(503, { "retry-after": "12", "set-cookie": "private=value" }).end('{"error":"private"}');
  }, async (res) => {
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("retry-after"), "12");
    assert.equal(res.headers.get("set-cookie"), null);
    assert.equal(await res.text(), '{"error":"private"}');
  });
  assert.equal(result.ok, true);
});

test("returns the first complete NDJSON line and the tail exactly once", async (t) => {
  const result = await chat(t, async (_req, res) => {
    res.write(first.slice(0, 10));
    await setImmediate();
    res.end(first.slice(10) + last);
  }, async (res) => {
    assert.equal(await res.text(), first + last);
  });
  assert.equal(result.ok, true);
});

for (const [row, expected] of [
  [{ remote_host: "" }, { code: "cloud_refused" }],
  [{ remote_model: null }, { code: "cloud_refused" }],
  [{ ...ollamaChatChunk, future_key: true }, { code: "bad_reply", unknownKey: true }],
  [{ error: "private" }, { code: "stream_error" }],
] as const) {
  test(`refuses the first line with ${Object.keys(row).at(-1)} before handing off a body`, async (t) => {
    const result = await chat(t, (_req, res) => { res.write(line(row)); }, async () => assert.fail("Unexpected body"));
    assert.deepEqual(result, err(expected));
  });
}

test("checks a final first line without LF for remote markers before handoff", async (t) => {
  const result = await chat(t, (_req, res) => res.end('{"remote_host":null}'),
    async () => assert.fail("Unexpected body"));
  assert.deepEqual(result, failure("cloud_refused"));
});

test("refuses an oversized first line before EOF", async (t) => {
  const result = await chat(t, (_req, res) => { res.write(Buffer.alloc(4 * 1024 * 1024 + 1, 0x61)); },
    async () => assert.fail("Unexpected body"));
  assert.deepEqual(result, failure("bad_reply"));
});

test("refuses a version body above its byte cap", async (t) => {
  const server = await loopback(t, (_req, res) => { res.write(Buffer.alloc(1025, 0x61)); });
  assert.deepEqual(await withOllamaConnection(server.address, options(), (c) => c.readVersion(), allow), failure("bad_reply"));
  await server.disconnected;
});

test("a body cancel after the first line closes the upstream before the callback exits", async (t) => {
  const server = await loopback(t, (_req, res) => { res.write(first); });
  let clientSocket: Socket | undefined;
  const result = await withOllamaConnection(server.address, options(), async (c) => {
    const response = await c.chat(version).fetchImpl(c.chatUrl, post);
    assert(response.body);
    const reader = response.body.getReader();
    assert.equal((await reader.read()).done, false);
    assert.equal(clientSocket?.destroyed, false);
    await reader.cancel();
    assert.equal(clientSocket?.destroyed, true);
    await server.disconnected;
    return ok(undefined);
  }, { ...allow, connect: (port, host) => clientSocket = createConnection(port, host) });
  assert(result.ok);
});

for (const cause of ["reset", "deadline"] as const) {
  test(`rejects the chat body after the first line on ${cause}`, { timeout: 5_000 }, async (t) => {
    const server = await loopback(t, (_req, res) => { res.write(first); });
    const limit = budget(2_500);
    let clientSocket: Socket | undefined;
    const result = await withOllamaConnection(server.address, limit, async (c) => {
      const adapter = c.chat(version);
      const response = await adapter.fetchImpl(c.chatUrl, post);
      assert(response.body);
      const reader = response.body.getReader();
      assert.equal(new TextDecoder().decode((await reader.read()).value), first);
      assert(Date.now() <= limit.deadline - 500, "The first line arrived too close to the deadline");
      assert.equal(clientSocket?.destroyed, false);

      if (cause === "reset") {
        const [peer] = server.sockets;
        assert(peer);
        peer.resetAndDestroy();
      }
      await assert.rejects(reader.read());
      assert.equal(adapter.failure(), undefined);
      assert.equal(clientSocket?.destroyed, true);
      await server.disconnected;
      if (cause === "deadline") {
        const lateness = Date.now() - limit.deadline;
        assert(lateness >= -10 && lateness <= 1_000, "The socket did not close at the deadline");
      }
      return ok(undefined);
    }, { ...allow, connect: (port, host) => clientSocket = createConnection(port, host) });
    assert(result.ok);
  });
}

test("ends a stalled upstream cleanly when the stream validator refuses a later line", async (t) => {
  const server = await loopback(t, (_req, res) => { res.write(first + line({ remote_host: "" })); });
  const result = await withOllamaConnection(server.address, options(), async (c) => {
    const adapter = c.chat(version);
    const response = await adapter.fetchImpl(c.chatUrl, post);
    assert(response.body);
    const { parser, translator } = createOllamaNdjsonTranslator({
      model: "ollama:llama3:latest", seed: "unit", serverVersion: version, priorToolIds: new Set(), onFailure: adapter.onFailure,
    });
    const frames: string[] = [];
    await pipeline(Readable.from(response.body), parser, translator, async (chunks) => {
      for await (const frame of chunks) frames.push(String(frame));
    });
    assert.equal(frames.filter((frame) => frame.startsWith("event: error\n")).length, 1);
    assert(!frames.some((frame) => frame.startsWith("event: message_stop\n")));
    return err(adapter.failure());
  }, allow);
  assert.deepEqual(result, failure("cloud_refused"));
  await server.disconnected;
});
