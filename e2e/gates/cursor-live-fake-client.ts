import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { aggregateFrames } from "../../src/codex-response.js";
import { clientTool, PLACEHOLDER, searchResult } from "../../test/fixtures/tool-search.js";
import { LIVE_MODEL, LOOKUP_TOOL } from "./cursor-live-scenarios.js";
import { readCapped } from "./live-check-shared.js";

// Stand in for Claude Code. The relay, the sample files and the sample MCP server are real.
const base = process.env["ANTHROPIC_BASE_URL"];
const admission = process.env["ANTHROPIC_AUTH_TOKEN"];
const args = process.argv.slice(2);
const stdin = createInterface({ input: process.stdin, crlfDelay: Infinity });
const input = stdin[Symbol.asyncIterator]();
const MAX_REPLY = 256 * 1024;
const text = z.object({ type: z.literal("text"), text: z.string() });
const tool = z.object({ type: z.literal("tool_use"), id: z.string(), name: z.string(), input: z.record(z.string(), z.unknown()) });
const content = z.array(z.discriminatedUnion("type", [text, tool]));
const textBlock = (value: string) => ({ type: "text" as const, text: value });
const valueOf = (flag: string): string | undefined => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;

const nextUser = async (): Promise<string> => {
  const line = await input.next();
  assert.ok(!line.done && Buffer.byteLength(line.value) <= 16 * 1024, "Expected one bounded user message.");
  return z.object({ type: z.literal("user"), message: z.object({ role: z.literal("user"), content: z.string() }) })
    .parse(JSON.parse(line.value)).message.content;
};

const request = async (body: object) => {
  const response = await fetch(`${base}/v1/messages?beta=true`, { method: "POST", redirect: "error", signal: AbortSignal.timeout(20_000),
    headers: { "content-type": "application/json", authorization: `Bearer ${admission}` }, body: JSON.stringify(body) });
  assert.ok(response.ok && response.headers.get("content-type")?.startsWith("text/event-stream"), "Expected an event stream.");
  const stream = await readCapped(response, MAX_REPLY);
  assert.ok(/(?:^|\n)event: message_stop\r?\n/.test(stream), "Expected a complete message.");
  const folded = aggregateFrames(stream.split("\n\n"), "cursor");
  assert.ok(folded.ok && folded.value.kind === "message", "Expected an assistant message.");
  return { stop: folded.value.message["stop_reason"], content: content.parse(folded.value.message["content"]) };
};

const sampleRead = async (input: Record<string, unknown>): Promise<string> => {
  const { file_path: path } = input;
  const file = ["alpha.txt", "beta.txt"].find((name) => path === resolve(name));
  assert.ok(file !== undefined, "Expected the path of a sample file.");
  return (await readFile(file, "utf8")).split("\n").map((line, index) => `${index + 1}\t${line}`).join("\n");
};

const sampleLookup = (plugin: string, input: Record<string, unknown>) => {
  assert.ok(isAbsolute(plugin) && plugin === resolve("../plugin") && input["number"] === 1, "Expected the sample MCP server and its input.");
  const call = (id: number, method: string, params: object = {}) => JSON.stringify({ jsonrpc: "2.0", id, method, params });
  const child = spawnSync(process.execPath, ["--import", import.meta.resolve("../../test/helpers/network-guard.mjs"), join(plugin, "server.mjs")], {
    shell: false, timeout: 3_000, maxBuffer: 16 * 1024, encoding: "utf8", env: {},
    input: [call(1, "initialize", { protocolVersion: "2024-11-05" }), call(2, "tools/list"),
      call(3, "tools/call", { name: "lookup", arguments: input }), ""].join("\n"),
  });
  assert.equal(child.status, 0, "Expected the sample MCP server to exit.");
  const [init, list, result] = child.stdout.trimEnd().split("\n").map((line): unknown => JSON.parse(line));
  z.object({ id: z.literal(1), result: z.object({ protocolVersion: z.literal("2024-11-05") }) }).parse(init);
  z.object({ id: z.literal(2), result: z.object({ tools: z.tuple([z.object({ name: z.literal("lookup") })]) }) }).parse(list);
  return z.object({ id: z.literal(3), result: z.object({ content: z.tuple([text]) }) }).parse(result).result.content;
};

const reply = (text: string, failed = false): void => {
  process.stdout.write(`${JSON.stringify({ type: "result", subtype: failed ? "error_during_execution" : "success", result: text, is_error: failed })}\n`);
  process.exitCode = failed ? 1 : 0;
};

async function run(): Promise<void> {
  assert.ok(base !== undefined && /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(base), "Expected a loopback base URL.");
  assert.ok(admission !== undefined && /^[a-f0-9-]{36}$/.test(admission), "Expected an admission value.");
  const { HOME: home, CLAUDE_CONFIG_DIR: config } = process.env;
  assert.ok(home && config && new Set([home, config, process.cwd()]).size === 3, "Expected isolated client folders.");
  assert.deepEqual(await readdir(home), []);
  assert.deepEqual(await readdir(config), []);
  assert.deepEqual(await readdir(process.cwd()), ["CLAUDE.md", "alpha.txt", "beta.txt"]);
  assert.equal(process.env["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"], "1");
  assert.equal(valueOf("--permission-mode"), "dontAsk");
  assert.equal(valueOf("--input-format"), "stream-json");
  assert.equal(valueOf("--output-format"), "stream-json");
  assert.equal(valueOf("--model"), LIVE_MODEL);
  const maxTokens = z.coerce.number().int().positive().parse(process.env["CLAUDE_CODE_MAX_OUTPUT_TOKENS"]);
  const read = { name: "Read", input_schema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] } };
  const search = { name: "ToolSearch", input_schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } };
  const lookup = { ...clientTool(LOOKUP_TOOL, true), input_schema: { type: "object", properties: { number: { type: "integer" } }, required: ["number"] } };
  const plugin = valueOf("--plugin-dir");
  const rules = valueOf("--append-system-prompt");
  const system = [textBlock(await readFile("CLAUDE.md", "utf8")), ...(rules === undefined ? [] : [textBlock(rules)])];
  const tools = [read, search, ...(plugin === undefined ? [] : [lookup]), PLACEHOLDER];
  const body = { model: LIVE_MODEL, system, tools, max_tokens: maxTokens, output_config: { effort: "low" }, stream: true };
  const messages: { role: string; content: unknown }[] = [{ role: "user", content: [textBlock(await nextUser())] }];
  let answer = await request({ ...body, messages });
  let later = `The user sent a new message while you were working: ${await nextUser()}`;
  if (plugin !== undefined) {
    const [found] = z.tuple([tool]).parse(answer.content);
    assert.equal(answer.stop, "tool_use");
    assert.equal(found.name, "ToolSearch");
    assert.equal(found.input["query"], `select:${LOOKUP_TOOL}`);
    messages.push({ role: "assistant", content: answer.content },
      { role: "user", content: [searchResult(found.id, LOOKUP_TOOL), textBlock(later)] });
    later = "";
    answer = await request({ ...body, messages });
  }
  assert.equal(answer.stop, "tool_use");
  const calls = z.tuple([tool, tool]).parse(answer.content);
  const results = await Promise.all(calls.map(async ({ id, name, input: args }) => {
    if (name === "Read") return { type: "tool_result", tool_use_id: id, content: await sampleRead(args) };
    assert.ok(plugin !== undefined && name === LOOKUP_TOOL, "Expected only sample tool calls.");
    return { type: "tool_result", tool_use_id: id, content: sampleLookup(plugin, args) };
  }));
  // The client can give the two results in either order.
  messages.push({ role: "assistant", content: answer.content },
    { role: "user", content: [...results.reverse(), ...(later === "" ? [] : [textBlock(later)])] });
  const final = await request({ ...body, messages });
  assert.equal(final.stop, "end_turn");
  reply(z.tuple([text]).parse(final.content)[0].text);
}

try { await run(); }
catch { reply("The fake client did not complete the scenario.", true); }
finally { stdin.close(); process.stdin.pause(); }
