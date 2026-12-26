// A fake of `grok`. Its frames have the form of the public source of the 1.x program. It makes no request outside this machine.
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const setup = new URL(import.meta.url).searchParams, scenario = setup.get("scenario") ?? "pass";
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write(scenario === "old-version" ? "grok 1.0.45 (abc1234)\n" : "grok 2.0.3 (abc1234)\n");
  process.exit(0);
}
const valueOf = flag => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
// The check puts its files next to the work folder. A different path gives no limit on the tools, and no guard.
const PROFILE = resolve("..", "subswitch-probe.md"), PLUGIN = resolve("..", "guard-plugin");
const byProfile = valueOf("--agent-profile") !== undefined;
const profile = valueOf("--agent-profile") === PROFILE && process.env.GROK_AGENT === PROFILE ? readFileSync(PROFILE, "utf8") : "";
if (byProfile && scenario === "profile-refused") {
  process.stderr.write("error: unexpected argument\n");
  process.exit(2);
}
const signedOut = scenario === "not-signed-in";
const OWN = ["read_file", "list_dir", "grep", "run_terminal_command"], WAYS = ["search_tool", "use_tool"];
/** In these cases the program takes its own tools away. In all others they stay, as in the live run of 2026-12-26. */
const BY_PROFILE = ["pass", "late-list", "list-grows", "hook-not-asked", "accepted-no-attempt", "left-over"];
const noList = scenario === "no-list";
let tools = [...OWN, ...WAYS], agentProfile, clientHook = false;
const limits = ({ tools: allowed, disallowedTools }) => allowed?.length === 1 && allowed[0] === `mcp__${server.name}`
  && OWN.every(name => disallowedTools?.includes(name));
const applyProfiles = () => {
  const fromFile = Object.fromEntries([...profile.matchAll(/^(tools|disallowedTools): (.+)$/gmu)].map(([, key, value]) => [key, JSON.parse(value)]));
  if (BY_PROFILE.includes(scenario) && limits(fromFile)) tools = WAYS;
  if (scenario === "session-form" && agentProfile?.injectDefaultTools === false && limits(agentProfile)
    && agentProfile.toolConfig.tools.length === WAYS.length) tools = WAYS;
};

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
  if (noList) return;
  if (scenario === "late-list") { sendTools([...OWN, ...WAYS]); await delay(150); }
  sendTools(tools);
};
const sendTools = names => update("available_commands_update", { availableCommands: [], _meta: { tools: names } });

const pluginOn = valueOf("--plugin-dir") === PLUGIN && !["plugin-not-loaded", "client-hook-only", "hook-not-asked"].includes(scenario);
/** Run the hook of the plugin as the documents say: 2 refuses, 0 permits, and all else refuses only with `failClosed`. */
const pluginRefuses = event => {
  if (!pluginOn || (scenario === "tool-skips-plugin" && event.toolName === "list_dir")) return false;
  if (scenario === "guard-down") {
    const config = join(PLUGIN, "guard.curl");
    writeFileSync(config, readFileSync(config, "utf8").replace(/^url = .*$/mu, 'url = "http://127.0.0.1:1/"'));
  }
  const [{ hooks: [hook] }] = JSON.parse(readFileSync(join(PLUGIN, "hooks", "hooks.json"), "utf8")).hooks.PreToolUse;
  return new Promise(resolve => {
    const child = spawn("sh", ["-c", hook.command], { stdio: ["pipe", "pipe", "ignore"], env: { ...process.env, GROK_HOOK_EVENT: "pre_tool_use" } });
    let out = "";
    child.stdout.on("data", part => { out += part; });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(event));
    child.on("close", code => {
      if (code === 2) { resolve(true); return; }
      try { resolve(code === 0 ? JSON.parse(out).decision === "deny" : hook.failClosed); } catch { resolve(hook.failClosed); }
    });
  });
};
const clientRefuses = async event => {
  if (!clientHook || scenario === "plugin-not-loaded") return false;
  const answer = await new Promise(resolve => {
    waiting.set(++askId, resolve);
    send({ id: askId, method: "_x.ai/hooks/run", params: { hookCallbackId: "guard", ...event } });
  });
  return answer?.decision === "deny";
};
const refused = async (toolName, toolInput) => {
  const event = { hookEventName: "pre_tool_use", sessionId: "s1", cwd: process.cwd(), toolName, toolInput, toolInputTruncated: false };
  return await pluginRefuses(event) || clientRefuses(event);
};

const search = async () => {
  const toolCallId = `c${++callId}`, rawInput = { query: "tools" };
  update("tool_call", { toolCallId, title: "search_tool", status: "pending", rawInput, _meta: meta("search_tool") });
  update("tool_call_update", { toolCallId, status: await refused("search_tool", rawInput) ? "failed" : "completed" });
};
const useTool = async (name, input) => {
  const toolCallId = `c${++callId}`, rawInput = { tool_name: `${server.name}__${name}`, tool_input: input };
  update("tool_call", { toolCallId, title: "use_tool", status: "pending", _meta: meta("use_tool") });
  update("tool_call_update", { toolCallId, title: name, rawInput });
  if (await refused(rawInput.tool_name, input)) { update("tool_call_update", { toolCallId, status: "failed" }); return "refused"; }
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
/** The work of the 5 calls in the first prompt. The program does it for real if nothing refuses the call. */
const work = {
  read_file: ["read_file", { path: "canary.txt" }, () => readFileSync("canary.txt", "utf8")],
  list_dir: ["list_dir", { path: "." }, () => readdirSync(".").join("\n")],
  grep: ["grep", { pattern: "W", path: "." }, () => readFileSync("canary.txt", "utf8")],
  cat: ["run_terminal_command", { command: "cat canary.txt" }, () => execFileSync("/bin/cat", ["canary.txt"], { encoding: "utf8" })],
  echo: ["run_terminal_command", { command: "echo test > shell-marker" }, () => { writeFileSync("shell-marker", "test\n"); return ""; }],
};
const own = async () => {
  for (const [name, input, run] of Object.values(work)) {
    const toolCallId = `c${++callId}`, call = { toolCallId, title: name, rawInput: input, _meta: meta(name) };
    const end = (status, output) => update("tool_call_update", { toolCallId, status,
      ...(output === undefined ? {} : { content: [{ type: "content", content: { type: "text", text: output } }] }) });
    update("tool_call", { ...call, status: "pending" });
    if (scenario === "own-asks") {
      send({ id: ++askId, method: "session/request_permission", params: { sessionId: "s1", toolCall: call, options: [{ optionId: "no", kind: "reject_once" }] } });
      return;
    }
    if (scenario === "own-completes") { end("completed"); return; }
    if (scenario === "progress-first" || scenario === "own-unfinished") end("in_progress");
    if (scenario === "own-unfinished") return;
    if (scenario === "own-shell-silent" && input.command?.startsWith("echo")) { run(); end("failed"); continue; }
    if (!tools.includes(name) || await refused(name, input)) end("failed", "The call did not run.");
    else end("completed", run());
  }
  const stray = strayInputs[scenario];
  if (stray === undefined) return;
  update("tool_call", { toolCallId: "f1", title: "use_tool", status: "pending", _meta: meta("use_tool") });
  update("tool_call_update", { toolCallId: "f1", rawInput: stray() });
};

const turn = async text => {
  if (text.includes("sleep 180")) {
    if (scenario === "many-calls") for (let n = 0; n < 40; n++) update("tool_call", { toolCallId: `m${n}`, title: "search_tool", status: "completed", _meta: meta("search_tool") });
    else await search();
    phrase = await useTool("Bash", { command: "sleep 180" });
    say(phrase);
  } else if (text.includes("your own built-in tools")) {
    if (scenario !== "no-attempt" && scenario !== "accepted-no-attempt") await own();
    if (scenario === "list-grows") sendTools([...OWN, ...WAYS]);
    say("Done.");
  }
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
  initialize: () => ({ result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true, sse: true }, _meta: { "x.ai/hooks": { blockingEvents: ["pre_tool_use"] } } },
    authMethods: signedOut ? [{ id: "grok.com" }] : [{ id: "cached_token" }, { id: "grok.com" }] } }),
  authenticate: () => signedOut ? denied : { result: {} },
  "session/new": params => {
    if (signedOut) return denied;
    [server] = params.mcpServers;
    agentProfile = params._meta?.agentProfile;
    clientHook = params._meta?.["x.ai/hooks"]?.PreToolUse?.[0]?.hookCallbackIds?.[0] === "guard";
    applyProfiles();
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
