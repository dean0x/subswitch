import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { ok } from "../../src/result.js";
import { liveCursorDeps } from "../../src/server.js";
import { assistant, init, mcp, result, tool } from "../fixtures/cursor-events.js";
import { writeFakeCursorAgent, type FakeCursorScenario } from "../helpers/cursor-fake-agent.js";
import { cliChildFoldersAt } from "../helpers/cli-child.js";
import { bounded, handoverFixture, scratchHome, until, WAIT_MS } from "../helpers/relay-handover-process.js";
import { startFakeUpstream } from "./fake-upstreams.js";

const tools = [{ name: "alpha", input_schema: { type: "object" } }];
const user = (content: unknown) => ({ role: "user", content });
const prompt = (text: string) => ({ model: "cursor:composer-2.5", max_tokens: 1024, tools, messages: [user(text)] });
const text = (value: string) => ({ type: "text", text: value });

async function fixture(t: TestContext, scenario: FakeCursorScenario) {
  const home = await scratchHome(t);
  const binary = await writeFakeCursorAgent(home, scenario);
  const entryPath = join(home, "fixture-mcp.js");
  await writeFile(entryPath, "// Fake MCP entry\n", { mode: 0o600 });
  const upstream = await startFakeUpstream((_req, res) => { res.writeHead(500).end(); });
  t.after(() => upstream.close());
  const relay = await handoverFixture(t, { home,
    config: { anthropic: { baseUrl: upstream.url }, providers: { cursor: { enabled: true, binaryPath: binary } } },
    cursor: { async prepare(port) {
      const ready = await liveCursorDeps({ binaryPath: binary, port }, { HOME: home, XDG_CACHE_HOME: cliChildFoldersAt(home).cacheHome }, home);
      return ready.ok ? ok({ stateDir: ready.value.stateDir, entryPath, runnerFor: () => ready.value.runner }) : ready;
    } },
  });
  return { ...relay,
    async commit() {
      const next = await relay.start();
      await until(() => relay.record().pid === next.child.pid, "Cursor takeover did not commit");
    },
    post: (body: unknown) => fetch(`http://127.0.0.1:${relay.port}/v1/messages`, {
      method: "POST", headers: { "content-type": "application/json", connection: "close" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(WAIT_MS),
    }),
    async trace() {
      return z.array(z.object({ kind: z.string(), pid: z.int().optional(), stdin: z.string().optional() })).parse(
        (await readFile(join(home, "trace.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line)));
    },
  };
}

test("TP-135: a Cursor tool result on the child has no conversation lease", async (t) => {
  const relay = await fixture(t, { runs: { call: { events: [init, tool("mcpToolCall", "alpha", mcp("alpha", {}))], hold: true } } });
  const first = prompt("call");
  const answer = await relay.post(first);
  assert.equal(answer.status, 200);
  const reply = z.object({ stop_reason: z.literal("tool_use"),
    content: z.array(z.looseObject({ type: z.literal("tool_use"), id: z.string() })).length(1) }).parse(await answer.json());
  const call = reply.content[0];
  assert.ok(call !== undefined);
  await relay.commit();
  const resumed = await relay.post({ ...first, messages: [...first.messages, { role: "assistant", content: reply.content },
    user([{ type: "tool_result", tool_use_id: call.id, content: "done" }, text("next")])] });
  assert.equal(resumed.status, 400);
  assert.equal(resumed.headers.get("x-should-retry"), "false");
  assert.deepEqual(await resumed.json(), { type: "error", error: { type: "invalid_request_error",
    message: "The conversation history does not match an active Cursor session. Start a new session, or use /compact." } });
  assert.equal((await relay.trace()).filter(({ kind }) => kind === "-p").length, 1);
});

test("TP-135: a Cursor stream open on the old relay ends complete after commit", async (t) => {
  const relay = await fixture(t, { runs: { held: { events: [init, assistant("before")],
    onTerm: [assistant("after"), result], hold: true } } });
  const reply = await relay.post({ ...prompt("held"), stream: true });
  assert.equal(reply.status, 200);
  const body = reply.text();
  void body.catch(() => {});
  const run = (await relay.trace()).find(({ kind }) => kind === "-p");
  assert.ok(run?.pid !== undefined);
  await relay.commit();
  assert.equal(process.kill(run.pid, "SIGTERM"), true);
  const completed = await bounded(body, "old Cursor stream did not end");
  assert.match(completed, /"text":"before"/);
  assert.match(completed, /"text":"after"/);
  assert.match(completed, /event: message_stop/);
  assert.doesNotMatch(completed, /event: error/);
  assert.equal(await bounded(relay.exited, "old Cursor relay did not drain"), 0);
});
