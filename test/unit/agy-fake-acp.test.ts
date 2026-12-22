import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { it, type TestContext } from "node:test";
import { prepareAgyWorkspaces } from "../../src/agy-workspace.js";
import { fakeAgy } from "../helpers/agy-fake-acp.js";
import { hookFileFs } from "../helpers/agy-hook-files.js";
import { startFakeUpstream } from "../integration/fake-upstreams.js";

const setup = async (t: TestContext, scenario: Parameters<typeof fakeAgy>[1], paths?: { dir: string; cwd: string }) => {
  const dir = paths?.dir ?? await mkdtemp(join(tmpdir(), "agy-fake-"));
  const fake = fakeAgy(dir, scenario);
  t.after(async () => { fake.stop(); if (paths === undefined) await rm(dir, { recursive: true, force: true }); });
  const started = await fake.runner.start(paths?.cwd ?? dir);
  assert.ok(started.ok, "The fake native version probe must admit ACP");
  const child = started.value;
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const QUIET = ["available_commands_update", "config_option_update", "session_info_update", "usage_update"];
  /** Skip the quiet updates and the bridge call reports. Allow each permission request. */
  const next = async () => {
    for (let i = 0; i < 64; i++) {
      const frame = JSON.parse((await lines.next()).value ?? "null");
      if (frame?.method === "session/request_permission") {
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { outcome: { outcome: "selected", optionId: "allow" } } }) + "\n");
      } else if (!QUIET.includes(frame?.params?.update?.sessionUpdate) && !frame?.params?.update?.name?.startsWith("mcp_")) return frame;
    }
    return assert.fail("The fake sent too many quiet updates");
  };
  const send = (method: string, id?: number, params: unknown = {}) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, id, params }) + "\n");
  };
  return { next, send, dir, child };
};

it("uses the native seam, speaks NDJSON, and redacts every MCP header in its trace", async (t) => {
  const { next, send, dir, child } = await setup(t, { prompts: [[{ kind: "text", deltas: ["one", "two"] }]] });
  send("initialize", 1);
  assert.equal((await next()).result.protocolVersion, 1);
  send("session/new", 2, { cwd: dir, mcpServers: [{ name: "bridge", type: "http", url: "http://127.0.0.1:1/mcp",
    headers: [{ name: "Authorization", value: "FAKE-AGY-HEADER" }, { name: "Other", value: "FAKE-AGY-OTHER" }] }] });
  const session = (await next()).result.sessionId;
  send("session/prompt", 3, { sessionId: session });
  assert.equal((await next()).params.update.content.text, "one");
  assert.equal((await next()).params.update.content.text, "two");
  assert.equal((await next()).result.stopReason, "end_turn");
  child.stdin.end();
  assert.equal((await child.exited).ok, true);
  const trace = await readFile(join(dir, "trace.jsonl"), "utf8");
  assert.doesNotMatch(trace, /FAKE-AGY-(?:HEADER|OTHER)/);
  const records = trace.trimEnd().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(records[1].argv, ["acp"]);
  assert.equal(records[1].cwd, dir);
  assert.deepEqual(records[2].params.mcpServers[0].headers, [{ name: "Authorization", value: "REDACTED" }, { name: "Other", value: "REDACTED" }]);
});

for (const duplicate of ["parallel", "after"] as const) {
  it(`holds a tool call, accepts a ${duplicate} duplicate scenario, and sends DELETE`, async (t) => {
    const methods: string[] = [];
    const ids: number[] = [];
    const held: (() => void)[] = [];
    let signalPosted = () => {};
    const posted = new Promise<void>((resolve) => { signalPosted = resolve; });
    const server = await startFakeUpstream((req, res, body) => {
      if (req.method === "DELETE") { methods.push("DELETE"); res.writeHead(204).end(); return; }
      const msg = JSON.parse(body.toString("utf8"));
      methods.push(msg.method);
      if (msg.method === "notifications/initialized") { res.writeHead(202).end(); return; }
      const answer = () => {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "fake-session" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: msg.method === "initialize" ? { protocolVersion: "2025-03-26" } : {} }));
      };
      if (msg.method !== "tools/call") { answer(); return; }
      ids.push(msg.id);
      if (duplicate === "after" && ids.length === 2) { answer(); return; }
      held.push(answer);
      if (held.length === (duplicate === "after" ? 1 : 2)) signalPosted();
    });
    t.after(server.close);
    const { next, send, dir } = await setup(t, { prompts: [[{ kind: "mcp", tools: ["run"], duplicate }, { kind: "text", deltas: ["continued"] }]] });
    send("session/new", 1, { cwd: dir, mcpServers: [{ name: "bridge", type: "http", url: `${server.url}/mcp` }] });
    const sessionId = (await next()).result.sessionId;
    send("session/prompt", 2, { sessionId });
    // The peer calls the bridge only after the permission reply.
    const continued = next();
    await posted;
    assert.equal(methods.includes("DELETE"), false);
    for (const answer of held) answer();
    assert.equal((await continued).params.update.content.text, "continued");
    assert.equal((await next()).result.stopReason, "end_turn");
    assert.deepEqual(methods, ["initialize", "notifications/initialized", "tools/list", "tools/call", "tools/call", "DELETE"]);
    assert.equal(ids.length, 2);
    assert.equal(ids[0], ids[1]);
  });
}

it("runs the named shell hook with the documented stdin before a built-in update", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "agy-fake-hook-")));
  let removeWorkspace = async () => {};
  t.after(async () => { await removeWorkspace(); await rm(dir, { recursive: true, force: true }); });
  const hookEntry = join(dir, "hook.cjs");
  const entryText = `const fs = require('node:fs'); const args = process.argv.slice(2);
    const input = JSON.parse(fs.readFileSync(0, 'utf8'));
    if (input.hookEventName !== 'PreToolUse' || !input.toolCall.args || input.toolCall.name === 'schedule') process.exit(2);
    fs.appendFileSync(args[3], JSON.stringify({ bridge: args[1], tool: input.toolCall.name, id: input.toolCall.id }) + '\\n');
    process.stdout.write('{"decision":"deny"}');`;
  await writeFile(hookEntry, entryText, { mode: 0o600 });
  const manager = await prepareAgyWorkspaces(dir, 42501, {
    entryPath: hookEntry,
    fileFs: hookFileFs,
  });
  assert.ok(manager.ok, JSON.stringify(manager));
  const ws = await manager.value.create();
  assert.ok(ws.ok);
  removeWorkspace = async () => { await manager.value.remove(ws.value); };
  const { send, next, child } = await setup(t, { hookEntry, prompts: [[
    { kind: "built-in", id: "denied", tool: "search_web", refusal: true },
    { kind: "built-in", id: "ignored", tool: "read_file", outcome: "ignore" },
    { kind: "built-in", id: "hook-error", tool: "schedule" },
  ]] }, { dir, cwd: ws.value.cwd });
  send("session/prompt", 1);
  assert.equal((await next()).params.update.status, "in_progress");
  const denied = (await next()).params.update;
  assert.deepEqual([denied.toolCallId, denied.name, denied.status], ["denied", "search_web", "failed"]);
  const attempted = (await next()).params.update;
  assert.deepEqual([attempted.toolCallId, attempted.status], ["ignored", "in_progress"]);
  assert.equal((await next()).params.update.status, "completed");
  const failure = (await next()).params.update;
  assert.deepEqual([failure.toolCallId, failure.status], ["hook-error", "in_progress"]);
  assert.equal((await next()).params.update.status, "completed");
  assert.equal((await next()).result.stopReason, "end_turn");
  child.stdin.end();
  await child.exited;
  const evidence = (await readFile(ws.value.evidencePath, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(evidence, [
    { bridge: ws.value.bridgeName, tool: "search_web", id: "denied" },
    { bridge: ws.value.bridgeName, tool: "read_file", id: "ignored" },
  ]);
});
