import assert from "node:assert/strict";
import { lstat, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { loadConfig } from "../../src/config.js";
import type { LogFields } from "../../src/logger.js";
import { createProxyServer, listenServer } from "../../src/server.js";
import { cliChildFolders, readExecLog, runCliChild } from "../helpers/cli-child.js";
import { buildTestDeps } from "../helpers/server-deps.js";
import { startFakeUpstream } from "./fake-upstreams.js";
import { startRelayChild } from "../helpers/relay-child.js";
import oldConfig from "../fixtures/config-0.15.1.json" with { type: "json" };
import { messageFrames, nativeEvents } from "../fixtures/native-messages.js";
import { nativeCredential } from "../fixtures/native-profile.js";

const removal = "subswitch: Subswitch no longer gives Claude models to the Codex CLI. Use --client claude-code, or omit --client.\n";

const fixture = async (t: TestContext) => {
  const folders = await cliChildFolders();
  t.after(() => rm(folders.home, { recursive: true, force: true }));
  const codex = join(folders.home, "codex");
  await mkdir(codex);
  await writeFile(join(codex, "config.toml"), 'model = "gpt-6-sol"\n');
  await writeFile(folders.configFile, JSON.stringify({ codexIngress: { enabled: true, claude: { enabled: true } } }));
  return { folders, env: { CODEX_HOME: codex, NO_COLOR: "1", SUBSWITCH_TEST_DOCTOR_JSON: "darwin" } };
};

async function snapshot(home: string, execLog: string) {
  const paths = (await readdir(home, { recursive: true })).sort();
  return Promise.all(paths.map(async path => {
    const full = join(home, path);
    if (full === execLog) return { path };
    const stat = await lstat(full);
    return { path, mode: stat.mode, mtime: stat.mtimeMs, contents: stat.isFile() ? await readFile(full) : undefined };
  }));
}

const commands = [
  ["init", "--yes"],
  ["doctor"],
  ["models", "--json"],
  ["run-action"],
] as const;
for (const [command, ...flags] of commands) {
  it(`refuses old client values on ${command} without changes, network calls or child starts`, async t => {
    const { folders, env } = await fixture(t);
    // The preload writes its own log. Skip its contents in the folder comparison and check them below.
    await writeFile(folders.execLog, "");
    const before = await snapshot(folders.home, folders.execLog);
    const native = command === "run-action" ? ["--", process.execPath, "--version"] : [];
    const cases = [["codex"], ["all"], ["both"], ["invalid-client"], ["codex", "--client=claude-code"]] as const;
    for (const [value, ...extra] of cases) {
      const args = [command, ...flags, "--client", value, ...extra, ...native];
      const result = await runCliChild(folders, args, { env: { ...env, SUBSWITCH_TEST_RECORD_NETWORK: "deny" } });
      const stderr = value === "invalid-client" ? "subswitch: client must be claude-code\n" : removal;
      assert.deepEqual(result, { code: 1, stdout: "", stderr }, `client ${value}`);
      assert.deepEqual(await snapshot(folders.home, folders.execLog), before, `client ${value} changed the home`);
    }
    assert.deepEqual(await readExecLog(folders), Array.from({ length: cases.length }, () => "preload"));
  });
}

it("runs only the Claude Code checks when doctor has no client flag", async t => {
  const { folders, env } = await fixture(t);
  const options = { env, offlineDarwin: true };
  const result = await runCliChild(folders, ["doctor"], options);
  assert.match(result.stdout, /^subswitch doctor\n/);
  assert.match(result.stdout, /^  anthropic TLS:/m);
  assert.doesNotMatch(result.stdout, /Codex → Claude|Codex setup:/);
  assert.equal(result.stderr, "");
  assert.deepEqual(result, await runCliChild(folders, ["doctor", "--client", "claude-code"], options));
});

const retiredLines = (text: string) => text.split("\n").map(line => line.trim()).filter(line => line.startsWith("codexIngress"));
const bannerFooter = "run `subswitch doctor` to verify setup";
const isolated = { NO_COLOR: "1", SUBSWITCH_LIMIT_RECORDING: "0" };

it("starts with a full 0.15.1 config and prints one notice in the banner and text doctor", async t => {
  const relay = await startRelayChild({ config: oldConfig, env: isolated });
  t.after(relay.cleanup);
  await relay.waitFor(bannerFooter);
  const expected = `codexIngress is not used any more. You can remove it from ${relay.folders.configFile}.`;
  assert.deepEqual(retiredLines(relay.stderr), [expected]);
  const doctor = await runCliChild(relay.folders, ["doctor"], { offlineDarwin: true });
  assert.deepEqual(retiredLines(doctor.stdout), [expected]);
});

it("accepts invalid dead keys and reports only the earlier address key on each start", async t => {
  const address = "https://example.invalid/private-old-address";
  const config = { codexIngress: { apiBaseUrl: address, enabled: null, subscriptionBaseUrl: [], extra: true,
    claude: { baseUrl: false, reasoningCache: 42 } } };
  const start = async () => {
    const relay = await startRelayChild({ config, env: isolated });
    t.after(relay.cleanup);
    await relay.waitFor(bannerFooter);
    const expected = `codexIngress is not used any more. It still has an earlier Codex address in codexIngress.apiBaseUrl. Remove it from ${relay.folders.configFile} only when you do not need that address.`;
    assert.deepEqual(retiredLines(relay.stderr), [expected]);
    assert.ok(!relay.stderr.includes(address));
    return relay.port;
  };
  assert.notEqual(await start(), await start());
});

it("does not use a Codex-only account and keeps the Claude Code side of a mixed route", async t => {
  const direct = await startFakeUpstream((_req, res) => res.end("direct"));
  t.after(direct.close);
  const profileTraffic = await startFakeUpstream((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(messageFrames(nativeEvents([{ type: "text", text: "explicit" }])).join(""));
  });
  t.after(profileTraffic.close);
  const accessProfiles = Object.fromEntries(["retired", "current"].map(account => [account, {
    provider: "claude", product: "claude-code", billing: "subscription", account,
    baseUrl: profileTraffic.url, credential: nativeCredential("claude", `fixture-${account}`),
  }]));
  const config = {
    configVersion: 2, anthropic: { baseUrl: direct.url }, accessProfiles,
    codexIngress: { claude: { aliases: { "fixture-model": "claude-sonnet-5" } } },
    routes: {
      retired: { clients: ["codex"], primary: { profile: "retired", model: "claude-sonnet-5", effort: "high" } },
      current: { clients: ["codex", "claude-code"], primary: { profile: "current", model: "fixture-model", effort: "high" } },
    },
  };
  const relay = await startRelayChild({ config, env: isolated });
  t.after(relay.cleanup);
  await relay.waitFor(bannerFooter);
  assert.ok(relay.stderr.includes("Route retired is not used: it lists only the codex client."));
  assert.equal(relay.stderr.split("Routes that list both clients apply only to claude-code.").length, 2);
  assert.deepEqual(retiredLines(relay.stderr), [
    "codexIngress.claude.aliases still applies to routes with a Claude target. Write the claude-* model ID in the route. A later version stops reading this key.",
  ]);
  const send = (model: string) => fetch(`http://127.0.0.1:${relay.port}/v1/messages`, {
    method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(5_000),
    body: JSON.stringify({ model, max_tokens: 16, messages: [{ role: "user", content: "fixture" }] }),
  });
  assert.equal(await (await send("retired")).text(), "direct");
  assert.equal(profileTraffic.requests.length, 0);
  const active = await send("current");
  assert.equal(active.status, 200);
  assert.match(await active.text(), /explicit/);
  assert.equal(profileTraffic.requests.length, 1);
  const models = await runCliChild(relay.folders, ["models", "--schema-version", "3", "--client", "claude-code", "--json"]);
  assert.equal(models.code, 0);
  assert.deepEqual(JSON.parse(models.stdout).routes.map((route: { id: string; clients: string[] }) => [route.id, route.clients]),
    [["current", ["claude-code"]]]);
});

const removalBody = JSON.stringify({ error: { type: "api_error", param: null, code: "subswitch_codex_client_removed",
  message: "Subswitch no longer gives Claude models to the Codex CLI. Restart Codex. If this message comes again, run: subswitch doctor.",
} });
const paths = ["/codex/backend-api/codex", "/codex/v1/responses", "/codex", "/codex/unknown", "/codex?probe=private-query"];
const unknownAction = "/__subswitch/action/00000000-0000-0000-0000-000000000000/ingress";

async function relayFixture(t: TestContext) {
  const upstream = await startFakeUpstream((_req, res) => res.end("upstream"));
  t.after(upstream.close);
  const folders = await cliChildFolders();
  const logs: { event: string; fields: LogFields | undefined }[] = [];
  const stores: string[] = [];
  const config = loadConfig({ configPath: "inline-test-config.json", globalConfigPath: false, env: {}, readFile: () => JSON.stringify({
    anthropic: { baseUrl: upstream.url },
    providers: { codex: { authFile: join(folders.home, "absent-codex.json") } },
    codexIngress: {
      enabled: true, subscriptionBaseUrl: `${upstream.url}/backend-api/codex`, apiBaseUrl: `${upstream.url}/v1`,
      claude: { enabled: true, baseUrl: upstream.url, authFile: join(folders.home, "absent-claude.json") },
    },
  }) });
  assert.ok(config.ok);
  const deps = buildTestDeps(config.value.config, { log: (_level, event, fields) => logs.push({ event, fields }) }, { refusedStoreCalls: stores });
  assert.ok(deps.ok);
  const routing = deps.value.sharedRouting;
  assert.ok(routing);
  const admission = t.mock.method(routing, "admitHttp");
  const scoped = routing.actions.create("claude-code", "removal-test").ingressPrefix;
  let snapshots = 0;
  const server = createProxyServer(deps.value, () => { snapshots++; return deps.value; });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await deps.value.shutdownProviders();
    await rm(folders.home, { recursive: true, force: true });
  });
  assert.ok((await listenServer(server, 0, "127.0.0.1")).ok);
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const { port } = address;
  const request = (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${port}${path}`, {
    ...init, signal: AbortSignal.timeout(5_000),
  });
  const control = async () => {
    assert.equal(upstream.connectionCount, 0, "No upstream connection");
    assert.equal(upstream.requests.length, 0, "No upstream request");
    assert.equal(snapshots, 0, "No provider snapshot");
    assert.equal(admission.mock.callCount(), 0, "No HTTP admission");
    assert.deepEqual(stores, [], "No sign-in store access");
    const reply = await request("/v1/models");
    assert.equal(reply.status, 200);
    assert.equal(await reply.text(), "upstream");
    assert.equal(upstream.requests.length, 1, "The same upstream receives an allowed request");
    assert.equal(snapshots, 1);
    assert.equal(admission.mock.callCount(), 1);
  };
  return { port, request, control, logs, paths: [...paths, `${scoped}/codex/v1/responses`, `${unknownAction}/codex/v1/responses`] };
}

it("refuses the removed HTTP namespace before dispatch, for known and unknown actions", async t => {
  const relay = await relayFixture(t);
  for (const path of relay.paths) {
    const reply = await relay.request(path, { method: "POST", body: "not JSON" });
    assert.equal(reply.status, 400, path);
    assert.equal(reply.headers.get("x-subswitch-synthesized"), "1");
    assert.equal(await reply.text(), removalBody, path);
  }
  const head = await relay.request("/codex/v1", { method: "HEAD" });
  assert.equal(head.status, 400);
  assert.equal(await head.text(), "");
  await relay.control();
});

function rawExchange(port: number, payload: string, onData?: (text: string) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const stop = AbortSignal.timeout(5_000);
    const socket = net.connect({ host: "127.0.0.1", port, signal: stop }, () => socket.write(payload));
    let text = "";
    socket.on("data", (chunk: Buffer) => {
      if (text.length + chunk.length > 8192) { socket.destroy(new Error("Reply exceeds 8192 bytes")); return; }
      text += chunk.toString("utf8");
      onData?.(text);
    });
    socket.once("error", reject);
    socket.once("close", () => resolve(text));
  });
}

function upgrade(port: number, path: string) {
  return [`GET ${path} HTTP/1.1`, `Host: 127.0.0.1:${port}`, "Connection: Upgrade", "Upgrade: websocket",
    "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==", "", ""].join("\r\n");
}

it("sends a complete 426 reply and closes each removed upgrade", async t => {
  const relay = await relayFixture(t);
  for (const path of relay.paths) {
    const reply = await rawExchange(relay.port, upgrade(relay.port, path));
    const [head, body] = reply.split("\r\n\r\n", 2);
    assert.match(head ?? "", /^HTTP\/1\.1 426 /, path);
    assert.match(head ?? "", /\r\nconnection: close\r\n/i);
    assert.match(head ?? "", /\r\nx-subswitch-synthesized: 1(?:\r\n|$)/i);
    assert.equal(body, removalBody, path);
  }
  await relay.control();
});

it("answers an open upload without its body and closes it at the drain limit", async t => {
  const relay = await relayFixture(t);
  const started = Date.now();
  let answeredAt: number | undefined;
  const reply = await rawExchange(relay.port, [
    "POST /codex/ignored-suffix?probe=private-query HTTP/1.1", `Host: 127.0.0.1:${relay.port}`,
    "Content-Length: 1000000000", "Content-Type: application/json", "", '{"input":"unfinished',
  ].join("\r\n"), text => { if (text.includes(removalBody)) answeredAt ??= Date.now(); });
  assert.match(reply, /^HTTP\/1\.1 400 /);
  assert.ok(answeredAt !== undefined && answeredAt - started < 1_500, "Reply arrives before the drain expires");
  assert.ok(Date.now() - answeredAt >= 1_500, "The open upload is drained before close");
  assert.deepEqual(relay.logs.map(({ event, fields }) => [event, fields?.path, fields?.route, fields?.status]),
    [["request_complete", "/codex", "codex_removed", 400]], "Only the short path enters the log");
  assert.doesNotMatch(JSON.stringify(relay.logs), /ignored-suffix|private-query|unfinished/);
  await relay.control();
});
