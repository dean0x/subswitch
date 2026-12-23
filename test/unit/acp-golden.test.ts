import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { prepareAgyWorkspaces } from "../../src/agy-workspace.js";
import { loadConfig } from "../../src/config.js";
import { err, ok } from "../../src/result.js";
import { createProxyServer, listenServer } from "../../src/server.js";
import { acpGolden } from "../fixtures/acp-golden.js";
import { CLIENT_TOOLS, FOUND_TOOLS, searchResult } from "../fixtures/tool-search.js";
import { fakeAgy, type FakeAgyScenario } from "../helpers/agy-fake-acp.js";
import { agyRelayFixture, agyRequest } from "../helpers/agy-relay-fixture.js";
import { cleanUp } from "../helpers/clean-up.js";
import { mask, pin, wire } from "../helpers/golden.js";
import { until } from "../helpers/relay-handover-process.js";
import { buildTestDeps } from "../helpers/server-deps.js";

const text = (...deltas: string[]) => ({ kind: "text" as const, deltas });
const call = (tool: string) => ({ kind: "mcp" as const, tools: [tool], keepSession: true });
const readTool = { name: "Read", input_schema: { type: "object" } };
const pinAcp = (name: keyof typeof acpGolden, actual: string) => pin(name, actual, acpGolden[name]);
const messageId = /(?<="id":"msg_agy_)[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?=")/;
const toolId = /(?<="id":")toolu_agy_[0-9a-f]{32}(?=")/;
const messageWire = (value: string) => mask(value, messageId, "<id>", "message id");

const capture = async (t: TestContext, scenario: FakeAgyScenario) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "subswitch-wire-")));
  cleanUp(t, () => rm(dir, { recursive: true }));
  const fake = fakeAgy(dir, scenario);
  cleanUp(t, fake.stop);
  const input: string[][] = [];
  const events: string[] = [];
  const loaded = loadConfig({ configPath: "/fixture/config.json", env: {}, globalConfigPath: false,
    readFile: () => '{"providers":{"agy":{}}}' });
  assert.ok(loaded.ok);
  const built = buildTestDeps(loaded.value.config, { log: (_level, event) => events.push(event) }, {
    providerDeps: { agy: { now: () => 0, prepare: async (port) => {
      const entryPath = "/mock/hook.js";
      const nodePath = "/mock/node";
      const workspaces = await prepareAgyWorkspaces(dir, port, { entryPath, nodePath, fileFs: {
        uid: 100, realpath: (path) => path, checkExecutable: () => {}, lstat: (path) => ({ uid: 100, mode: 0o755,
          isFile: () => path === entryPath || path === nodePath, isDirectory: () => path !== entryPath && path !== nodePath }),
      } });
      if (!workspaces.ok) return err(workspaces.error.code);
      return ok({ stateDir: dir, workspaces: workspaces.value, runner: { start: async (...args: Parameters<typeof fake.runner.start>) => {
        const result = await fake.runner.start(...args);
        if (!result.ok) return result;
        const chunks: string[] = [];
        input.push(chunks);
        const { stdin } = result.value;
        // Keep the complete bytes passed to the simulated CLI, without the trace filter.
        t.mock.method(stdin, "write", new Proxy(stdin.write, { apply(write, receiver, args: unknown[]) {
          const [chunk] = args;
          assert.ok(typeof chunk === "string" || Buffer.isBuffer(chunk));
          chunks.push(chunk.toString());
          return Reflect.apply(write, receiver, args);
        } }));
        return result;
      } } });
    } } },
  });
  assert.ok(built.ok);
  const server = createProxyServer(built.value);
  cleanUp(t, async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  cleanUp(t, built.value.shutdownProviders);
  assert.ok((await listenServer(server, 0, "127.0.0.1")).ok);
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const { port } = address;
  return { post: (body: object) => fetch(`http://127.0.0.1:${port}/v1/messages`, { method: "POST",
    body: JSON.stringify(body), signal: AbortSignal.timeout(5000) }),
    frames: () => input.map((chunks) => maskFrames(chunks.join(""), dir, port)), events, shutdown: built.value.shutdownProviders };
};

const maskFrames = (frames: string, dir: string, port: number): string => {
  const secret = mask(frames, /(?<="name":"x-subswitch-capability","value":")[A-Za-z0-9_-]{43}(?=")/,
    "<secret>", "bridge capability");
  const version = mask(secret, /(?<="clientInfo":\{"name":"Subswitch","version":")\d+\.\d+\.\d+(?:[-+][\w.-]+)?(?=")/,
    "<version>", "client version");
  const suffix = /(?<="name":"ss)[a-z2-7]{16}(?=")/.exec(version)?.[0];
  assert.ok(suffix, "Missing bridge name");
  const bridge = mask(version, new RegExp(`(?<="ss)${suffix}(?=")`, "g"), "<bridge>", "bridge name");
  const dirId = mask(bridge, `"cwd":${JSON.stringify(dir).slice(0, -1)}`, '"cwd":"<tmp>/subswitch-wire-<id>', "fixture directory");
  const workspace = mask(dirId, /(?<=\/agy\/\d{1,5}\/)[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?=\/cwd")/,
    "<id>", "workspace id");
  const local = mask(workspace, `/agy/${port}/`, "/agy/<port>/", "workspace port");
  return mask(local, `127.0.0.1:${port}/`, "127.0.0.1:<port>/", "bridge port");
};

test("pins the agy text SSE bytes and complete ACP frames", async (t) => {
  const relay = await capture(t, { sessionId: "sample-session", prompts: [[text("sample", " reply")]] });
  pinAcp("textSse", messageWire(await wire(await relay.post(agyRequest("sample")))));
  await relay.shutdown();
  assert.equal(relay.frames().length, 1);
  pinAcp("textFrames", relay.frames().join(""));
  pinAcp("textLogs", relay.events.join("\n"));
});

test("pins the agy tool SSE bytes and permission reply at CLI stdin", async (t) => {
  const relay = await capture(t, { sessionId: "sample-session", prompts: [[call("Read"), text("resumed")]] });
  const first = { ...agyRequest("read"), tools: [readTool] };
  const output = await wire(await relay.post(first));
  const id = toolId.exec(output)?.[0];
  assert.ok(id, "Missing tool id in SSE");
  pinAcp("toolSse", mask(messageWire(output), id, "toolu_agy_<id>", "tool id"));
  const resumed = await relay.post({ ...first, messages: [...first.messages,
    { role: "assistant", content: [{ type: "tool_use", id, name: "Read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "sample result" }] }] });
  assert.equal(resumed.status, 200);
  pinAcp("toolResultSse", messageWire(await wire(resumed)));
  await relay.shutdown();
  assert.equal(relay.frames().length, 1);
  pinAcp("toolFrames", relay.frames().join(""));
  pinAcp("toolLogs", relay.events.join("\n"));
});

test("pins the agy error and both forms of a failed stream repeat", async (t) => {
  const scenario: FakeAgyScenario & { prompts: NonNullable<FakeAgyScenario["prompts"]> } = {
    prompts: [[text("visible"), { kind: "update", update: { sessionUpdate: "tool_call", title: "sample-marker",
      name: "search_web", toolCallId: "sample-call", rawInput: { marker: "sample-marker" } } }]],
  };
  const relay = await agyRelayFixture(t, scenario);
  pinAcp("failedSse", messageWire(await wire(await relay.post(agyRequest("repeat")))));
  await until(() => relay.events.length >= 3, "The first run did not finish its refusal log");
  pinAcp("repeatJson", await wire(await relay.post(agyRequest("repeat", false))));
  assert.equal(relay.starts, 1);
  scenario.prompts = [[text("new run")]];
  pinAcp("repeatSse", messageWire(await wire(await relay.post(agyRequest("repeat")))));
  assert.equal(relay.starts, 2);
  await relay.shutdown();
  pinAcp("repeatLogs", relay.events.join("\n"));
});

test("pins the full agy restart prompt after a tool search", async (t) => {
  const prompts: string[] = [];
  const scenario: FakeAgyScenario & { prompts: NonNullable<FakeAgyScenario["prompts"]> } = {
    prompts: [[call("ToolSearch")]], observePrompt: (prompt) => {
      prompts.push(JSON.stringify(prompt));
      if (prompts.length === 2) scenario.prompts = [[text("continued")]];
    },
  };
  const relay = await agyRelayFixture(t, scenario);
  const first = { ...agyRequest("find", false), tools: CLIENT_TOOLS };
  const reply = await relay.post(first);
  assert.equal(reply.status, 200);
  const body = await reply.text();
  const id = toolId.exec(body)?.[0];
  assert.ok(id, "Missing tool id in tool search");
  const assistant: unknown = JSON.parse(body);
  const resumed = await relay.post({ ...first, tools: FOUND_TOOLS, messages: [...first.messages, assistant,
    { role: "user", content: [searchResult(id, "WebFetch")] }] });
  assert.equal(resumed.status, 200);
  await resumed.text();
  assert.equal(relay.starts, 2);
  assert.equal(prompts.length, 2);
  pinAcp("restartPrompt", mask(prompts[1] ?? "", new RegExp(`(?<=toolu_agy_)${id.slice("toolu_agy_".length)}`, "g"), "<id>", "search tool id"));
});
