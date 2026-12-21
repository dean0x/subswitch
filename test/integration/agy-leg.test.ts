import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { createAgyAcp } from "../../src/agy-acp.js";
import type { AgyMcpTurn } from "../../src/agy-mcp.js";
import { loadConfig } from "../../src/config.js";
import { ok } from "../../src/result.js";
import { createProxyServer, listenServer } from "../../src/server.js";
import { fakeAgy } from "../helpers/agy-fake-acp.js";
import { buildTestDeps } from "../helpers/server-deps.js";
import { rawHttpRequest, startFakeUpstream, startSubswitch } from "./fake-upstreams.js";

it("PROVIDER-ISOLATION: the agy handler refuses a turn without provider activity", async (t) => {
  const loaded = loadConfig({ configPath: "/fixture/config.json", env: {},
    readFile: () => JSON.stringify({ providers: { agy: {} } }) });
  assert.ok(loaded.ok);
  const refused: string[] = [];
  const deps = buildTestDeps(loaded.value.config, { log: () => {} }, { refusedStoreCalls: refused });
  assert.ok(deps.ok);
  t.after(deps.value.shutdownProviders);
  const req = new IncomingMessage(new Socket());
  t.after(() => req.socket.destroy());
  const res = new ServerResponse(req);

  await deps.value.providers.agy.handleMessages(req, res, Buffer.alloc(0), { model: "agy:fixture", messages: [] }, "fixture");

  assert.equal(res.statusCode, 400);
  assert.deepEqual(refused, []);
});

it("reserves the MCP route behind the host gate and logs only its fixed path", async (t) => {
  const upstream = await startFakeUpstream((_req, res) => res.writeHead(200).end("fixture"));
  t.after(upstream.close);
  const paths: string[] = [];
  const proxy = await startSubswitch({ anthropic: { baseUrl: upstream.url } }, {
    logger: { log: (_level, event, fields) => { if (event === "request_complete" && fields?.path) paths.push(fields.path); } },
  });
  t.after(proxy.close);
  const path = "/__subswitch/agy/mcp";
  assert.equal((await rawHttpRequest(`${proxy.url}${path}`, {
    method: "POST", rawHeaders: ["Host", "fixture.test"],
  })).status, 403);
  const res = await fetch(`${proxy.url}${path}?ignored=fixture`, { method: "POST", body: "{}" });
  assert.equal(res.status, 404);
  const body: unknown = await res.json();
  assert.ok(body && typeof body === "object" && "jsonrpc" in body && body.jsonrpc === "2.0");
  assert.deepEqual(paths, [path, path]);
  assert.deepEqual(upstream.requests, []);
  assert.deepEqual(proxy.refusedStoreCalls, []);
});

it("does not forward the MCP capability header to Anthropic", async (t) => {
  const upstream = await startFakeUpstream((_req, res) => res.writeHead(200).end("fixture"));
  t.after(upstream.close);
  const proxy = await startSubswitch({ anthropic: { baseUrl: upstream.url } });
  t.after(proxy.close);
  const res = await fetch(`${proxy.url}/fixture`, { headers: { "x-subswitch-capability": "fixture" } });
  assert.equal(await res.text(), "fixture");
  assert.equal(upstream.requests.length, 1);
  assert.equal(upstream.requests[0]?.headers["x-subswitch-capability"], undefined);
});

it("exchanges a tool result over the relay bridge with the fake ACP peer", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "subswitch-agy-protocol-"));
  const fake = fakeAgy(dir, { prompts: [[{ kind: "mcp", tools: ["Read"], duplicate: "parallel" }]] });
  const loaded = loadConfig({ configPath: "/fixture/config.json", env: {}, readFile: () => "{}" });
  assert.ok(loaded.ok);
  const built = buildTestDeps(loaded.value.config, { log: () => {} });
  assert.ok(built.ok);
  const relay = createProxyServer(built.value);
  t.after(async () => {
    fake.stop();
    await built.value.shutdownProviders();
    relay.closeAllConnections();
    await new Promise<void>((resolve) => relay.close(() => resolve()));
    await rm(dir, { recursive: true });
  });
  assert.ok((await listenServer(relay, 0, "127.0.0.1")).ok);
  const { port } = relay.address() as AddressInfo;
  const child = await fake.runner.start(dir);
  assert.ok(child.ok);
  const bridgeName = "ssabcdefghijklmnop";
  const calls: string[] = [];
  const turn: AgyMcpTurn = {
    tools: [{ name: "Read", inputSchema: { type: "object" } }], callWindow: () => "open",
    hold: (call) => {
      calls.push(call.name);
      call.answer({ content: [] });
      return ok(undefined);
    },
    lost: () => assert.fail("The tool call must receive its result"),
    fail: () => assert.fail("The fake prompt must succeed"),
  };
  const binding = built.value.agyMcp?.bind({ port, bridgeName, process: child.value, conversationId: "fixture",
    maxHeldCalls: 2, holdTimeoutMs: 1_000, currentTurn: () => turn });
  assert.ok(binding?.ok);
  const acp = createAgyAcp(child.value, { bridgeName, tools: () => new Set(["Read"]),
    onUpdate: () => {}, onFailure: () => binding.value.revoke(), onPermissionRejected: () => {} });

  assert.deepEqual(await acp.open({ cwd: dir, model: "neon", server: binding.value.server, timeoutMs: 2_000 }), ok(undefined));
  assert.deepEqual(await acp.prompt([{ type: "text", text: "fixture" }], 3_000), ok({ stopReason: "end_turn" }));
  assert.deepEqual(calls, ["Read"]);
  const trace = await readFile(join(dir, "trace.jsonl"), "utf8");
  assert.ok(trace.includes('"value":"REDACTED"'));
  assert.ok(binding.value.server.headers.every(({ value }) => !trace.includes(value)));
});
