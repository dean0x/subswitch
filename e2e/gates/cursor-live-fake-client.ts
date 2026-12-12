import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import assert from "node:assert/strict";
import { z } from "zod";
import { aggregateFrames } from "../../src/codex-response.js";
import { toAnthropicErrorBody } from "../../src/errors.js";
import { claudeReadText } from "../../test/fixtures/cursor-events.js";
import { readCapped } from "./live-check-shared.js";

// FAKE-CURSOR: Stand in for the native process, not the relay or the Read tool result.
const base = process.env["ANTHROPIC_BASE_URL"];
const admission = process.env["ANTHROPIC_AUTH_TOKEN"];
const home = process.env["HOME"];
const config = process.env["CLAUDE_CONFIG_DIR"];
const args = process.argv.slice(2);
const model = args[args.indexOf("--model") + 1];
const read = args[args.indexOf("--tools") + 1] === "Read";
const grok = model === "cursor:grok-4.7-high";
const unknownModel = model === "cursor:subswitch-probe-unknown-model";
const prompt = args.at(-1);
const MAX_REPLY = 256 * 1024;
const PAID_TRIES = 3;
const scenarioPath = resolve("..", "cursor-test-scenario");
const scenarioType = z.enum(["paid-cap", "invalid-retry", "auth", "endpoint", "loopback_cap", "claude_cap", "after_stop", "body"]);
const reply = (text: string, failed = false): void => {
  process.stdout.write(JSON.stringify({ result: text, is_error: failed }));
  process.exitCode = failed ? 1 : 0;
};
/** Claude Code sends the tool call back unchanged, so keep every input key. */
const use = z.object({ type: z.literal("tool_use"), name: z.literal("Read"), id: z.string(), input: z.looseObject({ file_path: z.string() }) });
const text = z.object({ type: z.literal("text"), text: z.string() });

async function run(): Promise<void> {
  // Give each assert.ok a fixed message: without one, Node 22.15 parses this file and the client can hang (guard G12).
  assert.ok(base !== undefined && /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(base), "Expected a loopback base URL.");
  assert.ok(admission !== undefined && /^[a-f0-9-]{36}$/.test(admission), "Expected an admission value.");
  assert.ok(home && config && home !== config && home !== process.cwd() && config !== process.cwd(),
    "Expected separate home, config and work folders.");
  assert.deepEqual(await readdir(home), []);
  assert.deepEqual(await readdir(config), []);
  assert.deepEqual(await readdir(process.cwd()), ["package.json"]);
  assert.equal(process.env["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"], "1");
  assert.equal(process.env["CLAUDE_CODE_MAX_OUTPUT_TOKENS"], "256");
  assert.ok(grok || unknownModel || model === "cursor:composer", "Expected a Cursor gate model.");
  assert.deepEqual(args, ["--print", "--setting-sources", "", "--settings", '{"disableAllHooks":true}', "--disable-slash-commands",
    "--strict-mcp-config", "--no-session-persistence", "--tools", read ? "Read" : "", "--allowedTools", read ? "Read(./package.json)" : "",
    "--permission-mode", "dontAsk", "--model", model, "--effort", "low", "--output-format", "json", "--max-turns", read ? "2" : "1",
    read ? "Call the Read tool of the subswitch_cursor_bridge MCP server once. Set its file_path argument to the absolute path of package.json in Claude Code's working directory. Use no other argument. Use no built-in tool. Return only the name field." :
      "Reply with the single word ready."]);
  const post = (path: "/v1/messages" | "/v1/messages/count_tokens" | "/fixture", body: object,
    options: { readonly authorized?: boolean; readonly signal?: AbortSignal } = {}) => fetch(`${base}${path}?beta=true`, {
    method: "POST", redirect: "error", signal: options.signal === undefined ? AbortSignal.timeout(95_000) :
      AbortSignal.any([options.signal, AbortSignal.timeout(95_000)]),
    headers: { "content-type": "application/json", ...(options.authorized === false ? {} : { authorization: `Bearer ${admission}` }) },
    body: JSON.stringify(body),
  });
  const sideModel = "claude-haiku-5-5";
  const messages = [{ role: "user", content: prompt }];
  // Only integration tests put a scenario beside the client folder.
  const scenario = existsSync(scenarioPath) ? scenarioType.parse(await readFile(scenarioPath, "utf8")) : undefined;
  const checked = async (response: Response, status: number): Promise<void> => {
    assert.equal(response.status, status);
    await readCapped(response, MAX_REPLY);
  };
  if (!grok && !unknownModel && !read) {
    if (scenario === "auth" || scenario === "endpoint" || scenario === "body") {
      await checked(await post(scenario === "endpoint" ? "/fixture" : "/v1/messages",
        { model, messages, max_tokens: 256, stream: scenario !== "body" }, { authorized: scenario !== "auth" }), scenario === "auth" ? 403 : 400);
      reply("ready");
      return;
    }
    if (scenario === "claude_cap" || scenario === "loopback_cap") {
      const limit = scenario === "claude_cap" ? 8 : 24;
      const body = { model: scenario === "claude_cap" ? sideModel : model, messages };
      for (let count = 0; count < limit; count++) await checked(await post("/v1/messages/count_tokens", body), 200);
      await checked(await post("/v1/messages/count_tokens", body), 400);
      reply("ready");
      return;
    }
    const count = await post("/v1/messages/count_tokens", { model: sideModel, messages });
    assert.equal(count.status, 200);
    await readCapped(count, MAX_REPLY);
    const side = await post("/v1/messages", { model: sideModel, messages, max_tokens: 256 });
    assert.equal(side.status, 400);
    await readCapped(side, MAX_REPLY);
  }
  const body = { model, messages, max_tokens: 256, stream: true, ...(read ? { tools: [{ name: "Read", description: "Read one file.",
    input_schema: { type: "object", properties: { file_path: { type: "string" }, offset: { type: "integer" }, limit: { type: "integer" },
      pages: { type: "string" } }, required: ["file_path"] } }] } : {}) };
  if (read && scenario === "after_stop") {
    const pending = new AbortController();
    try {
      // The fake CLI sends text but holds the first reply open.
      const first = await post("/v1/messages", body, { signal: pending.signal });
      assert.equal(first.status, 200);
      await checked(await post("/v1/messages", body), 400);
    } finally {
      pending.abort();
    }
    reply("ready");
    return;
  }
  const first = await post("/v1/messages", body);
  if (unknownModel) {
    // Claude Code can retry a refusal. Require the same fixed reply for each request.
    const reason = "Subswitch has no verified billing for this Cursor model.";
    const refused = async (response: Response): Promise<void> => {
      assert.equal(response.status, 400);
      assert.equal(response.headers.get("x-should-retry"), "false");
      assert.equal(await readCapped(response, MAX_REPLY), toAnthropicErrorBody("invalid_request_error", reason));
    };
    await refused(first);
    if (scenario === "invalid-retry") {
      await checked(await post("/v1/messages", { ...body, max_tokens: 0 }), 400);
      reply(reason, true);
      return;
    }
    const tries = scenario === "paid-cap" ? 5 : PAID_TRIES;
    for (let retry = 1; retry < tries; retry++) {
      const response = await post("/v1/messages", body);
      if (scenario === "paid-cap" && retry === 4) await checked(response, 400);
      else await refused(response);
    }
    reply(reason, true);
    return;
  }
  const decode = async (response: Response) => {
    assert.ok(response.ok && response.headers.get("content-type")?.startsWith("text/event-stream"), "Expected a successful event stream.");
    const stream = await readCapped(response, MAX_REPLY);
    assert.ok(stream.includes("event: message_stop\n"), "Expected a message_stop event.");
    const folded = aggregateFrames(stream.split("\n\n"), "cursor");
    assert.ok(folded.ok && folded.value.kind === "message", "Expected one complete message.");
    assert.match(String(folded.value.message["id"]), /^msg_cursor_[a-f0-9]{32}$/);
    return folded.value.message;
  };
  const initial = await decode(first);
  if (!read) {
    assert.equal(initial["stop_reason"], "end_turn");
    reply(z.tuple([text]).parse(initial["content"])[0].text);
    return;
  }
  assert.equal(initial["stop_reason"], "tool_use");
  const [call] = z.tuple([use]).parse(initial["content"]);
  assert.ok(call.input.file_path === "./package.json" || call.input.file_path === resolve("package.json"),
    "Expected a Read call for package.json.");
  const result = claudeReadText(await readFile("./package.json", "utf8"));
  const resumed = await post("/v1/messages", { ...body, messages: [...messages, { role: "assistant", content: [call] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: result }] }] });
  const final = await decode(resumed);
  assert.equal(final["stop_reason"], "end_turn");
  reply(z.tuple([text]).parse(final["content"])[0].text);
}

try { await run(); } catch { reply("The fake client did not complete the step.", true); }
