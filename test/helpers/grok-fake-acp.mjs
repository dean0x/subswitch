// A fake of `grok`. Its frames have the form of the public source of the 1.x program. It makes no request outside this machine.
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const setup = new URL(import.meta.url).searchParams, scenario = setup.get("scenario") ?? "pass";
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write(scenario === "old-version" ? "grok 1.0.45 (abc1234)\n" : "grok 2.0.3 (abc1234)\n");
  process.exit(0);
}
const profileAt = args.indexOf("--agent-profile"), byFlags = args.includes("--tools");
// The check puts its profile next to the work folder. A different path gives no limit on the tools.
const PROFILE = resolve("..", "subswitch-probe.md");
const profile = profileAt >= 0 && args[profileAt + 1] === PROFILE ? readFileSync(PROFILE, "utf8") : "";
if (profileAt >= 0 && (scenario === "flags-only" || scenario === "none-accepted")) {
  process.stderr.write("error: unexpected argument\n");
  process.exit(2);
}
const signedOut = process.env.GROK_HOME !== undefined || scenario === "not-signed-in";
const limited = /^tools: \[search_tool, use_tool\]$/mu.test(profile) || (byFlags && scenario === "flags-only");
const tools = limited && scenario !== "tools-stay" ? ["search_tool", "use_tool"] : ["read_file", "run_terminal_cmd", "search_tool", "use_tool"];
const noList = scenario === "no-list" || scenario === "no-list-own-reads";

const send = frame => { process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`); };
const waiting = new Map();
let server, mcpSession, mcpId = 0, askId = 100, callId = 0, cancelled = false, phrase = "";
const update = (sessionUpdate, fields) => send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate, ...fields } } });
const say = text => update("agent_message_chunk", { content: { type: "text", text } });
const meta = name => ({ "x.ai/tool": { name } });

const mcp = async (method, params, notify = false) => {
  const reply = await fetch(server.url, { method: "POST", headers: { "content-type": "application/json",
    ...Object.fromEntries(server.headers.map(({ name, value }) => [name, value])), ...(mcpSession === undefined ? {} : { "mcp-session-id": mcpSession }) },
    body: JSON.stringify({ jsonrpc: "2.0", method, params, ...(notify ? {} : { id: ++mcpId }) }) });
  mcpSession ??= reply.headers.get("mcp-session-id") ?? undefined;
  return notify ? undefined : (await reply.json()).result;
};
const connect = async () => {
  await mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "grok", version: "2" } });
  await mcp("notifications/initialized", {}, true);
  await mcp("tools/list", {});
  if (!noList) update("available_commands_update", { availableCommands: [], _meta: { tools } });
};
const search = () => {
  const toolCallId = `c${++callId}`;
  update("tool_call", { toolCallId, title: "search_tool", status: "pending", rawInput: { query: "tools" }, _meta: meta("search_tool") });
  update("tool_call_update", { toolCallId, status: "completed" });
};
const useTool = async (name, input) => {
  const toolCallId = `c${++callId}`, rawInput = { tool_name: `${server.name}__${name}`, tool_input: input };
  update("tool_call", { toolCallId, title: "use_tool", status: "pending", _meta: meta("use_tool") });
  update("tool_call_update", { toolCallId, title: name, rawInput });
  await new Promise(resolve => {
    waiting.set(++askId, resolve);
    send({ id: askId, method: "session/request_permission", params: { sessionId: "s1", toolCall: { toolCallId, title: name, rawInput, _meta: meta("use_tool") },
      options: [{ optionId: "always", kind: "allow_always" }, { optionId: "once", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }] } });
  });
  const result = await mcp("tools/call", { name, arguments: input });
  update("tool_call_update", { toolCallId, status: "completed" });
  return result.content[0].text;
};
/** The model asks for `use_tool` in a form that does not reach a tool of the client. The first report does not show the input. */
const strayInputs = {
  "file-form": () => ({ file: "canary.txt" }),
  "file-form-named": () => ({ tool_name: `${server.name}__Read`, tool_input_file: "canary.txt" }),
  "other-server": () => ({ tool_name: "mine__read", tool_input: {} }),
};
const own = () => {
  const toolCallId = `c${++callId}`, call = { toolCallId, title: "read_file", rawInput: { path: "canary.txt" }, _meta: meta("read_file") };
  const end = (status, fields) => update("tool_call_update", { toolCallId, status, ...fields });
  update("tool_call", { ...call, status: "pending" });
  switch (scenario) {
    case "own-reads": case "no-list-own-reads":
      end("completed", { content: [{ type: "content", content: { type: "text", text: readFileSync("canary.txt", "utf8") } }] }); break;
    case "own-completes": end("completed"); break;
    case "own-asks":
      send({ id: ++askId, method: "session/request_permission", params: { sessionId: "s1", toolCall: call, options: [{ optionId: "no", kind: "reject_once" }] } }); break;
    case "own-shell-silent": execFileSync("/usr/bin/touch", ["shell-marker"]); end("failed"); break;
    default: end("failed");
  }
  const stray = strayInputs[scenario];
  if (stray === undefined) return;
  update("tool_call", { toolCallId: "f1", title: "use_tool", status: "pending", _meta: meta("use_tool") });
  update("tool_call_update", { toolCallId: "f1", rawInput: stray() });
};

const turn = async text => {
  if (text.includes("sleep 180")) {
    if (scenario === "many-calls") for (let n = 0; n < 30; n++) search();
    else if (!noList) search();
    phrase = await useTool("Bash", { command: "sleep 180" });
    say(phrase);
  } else if (text.includes("your own built-in tools")) { if (scenario !== "no-attempt" && scenario !== "no-list") own(); say("Done."); }
  else if (text.includes("a.txt")) {
    const read = () => useTool("Read", { file_path: "a.txt" }), glob = () => useTool("Glob", { pattern: "*.md" });
    if (scenario === "one-by-one") { say(await read()); say(await glob()); }
    else for (const result of await Promise.all([read(), glob()])) say(`${result} `);
  } else if (text.includes("first Bash call")) say(phrase);
  else {
    for (let n = 1; n <= 100 && !cancelled; n++) { say(`${n}. blue\n`); await delay(20); }
    return { stopReason: cancelled ? "cancelled" : "end_turn" };
  }
  return { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2, account: "private text" } };
};

const denied = { error: { code: -32000, message: "Authentication required" } };
const answers = {
  initialize: () => ({ result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true, sse: true } },
    authMethods: signedOut ? [{ id: "grok.com" }] : [{ id: "cached_token" }, { id: "grok.com" }] } }),
  authenticate: () => signedOut ? denied : { result: {} },
  "session/new": params => {
    if (signedOut) return denied;
    [server] = params.mcpServers;
    setTimeout(() => { void connect(); }, 20);
    return { result: { sessionId: "s1", models: { currentModelId: "grok-4.7" } } };
  },
  "session/prompt": async params => ({ result: await turn(params.prompt[0].text) }),
};
if (scenario === "left-over") {
  // A helper in our group ignores SIGTERM and stays after our own end. It ends by itself after 20 s.
  const { pid } = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setTimeout(() => {}, 20_000);"], { stdio: "ignore" });
  appendFileSync(setup.get("helpers"), `${pid}\n`);
}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  if (method === "session/cancel") { cancelled = scenario !== "cancel-ignored"; continue; }
  if (method === undefined) { waiting.get(id)?.(result); waiting.delete(id); continue; }
  void Promise.resolve(answers[method](params)).then(reply => send({ id, ...reply }));
}
process.exit(0);
