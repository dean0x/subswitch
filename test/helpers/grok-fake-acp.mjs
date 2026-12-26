// A fake of `grok`. Its frames have the form of the public source of the 1.x program. It makes no request outside this machine.
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const setup = new URL(import.meta.url).searchParams, scenario = setup.get("scenario") ?? "pass";
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write({ "old-version": "grok 1.0.45 (abc1234)\n", "year-version": "2026.12.10-abc1234\n" }[scenario] ?? "grok 2.0.25 (abc1234)\n");
  process.exit(0);
}
const off = name => process.env[name] === "0", control = !args.includes("--disable-web-search");
let folders = args.flatMap((arg, index) => arg === "--plugin-dir" ? [args[index + 1]] : []);
if (folders.length > 1 && scenario === "two-plugins-refused") {
  process.stderr.write("error: the argument can not be used two times\n");
  process.exit(2);
}
if (scenario === "last-plugin") folders = folders.slice(-1);
if (scenario === "first-plugin") folders = folders.slice(0, 1);
if (scenario === "plugin-not-loaded" || folders.some(folder => resolve(folder, "..") !== resolve(".."))) folders = [];
const plugins = folders.map(folder => JSON.parse(readFileSync(join(folder, "hooks", "hooks.json"), "utf8")).hooks);

const signedOut = scenario === "not-signed-in";
const send = frame => { process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`); };
let server, mcpSession, mcpId = 0, callId = 0, started = false;
const update = (sessionUpdate, fields) => send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate, ...fields } } });
const say = text => update("agent_message_chunk", { content: { type: "text", text } });

const mcp = async (method, params, notify = false) => {
  const reply = await fetch(server.url, { method: "POST", headers: { "content-type": "application/json",
    ...Object.fromEntries(server.headers.map(({ name, value }) => [name, value])), ...(mcpSession === undefined ? {} : { "mcp-session-id": mcpSession }) },
    body: JSON.stringify({ jsonrpc: "2.0", method, params, ...(notify ? {} : { id: ++mcpId }) }) });
  mcpSession ??= reply.headers.get("mcp-session-id") ?? undefined;
  return notify ? undefined : (await reply.json()).result;
};
const LIST = ["run_terminal_command", "read_file", "list_dir", "grep", "search_tool", "use_tool"];
const connect = async () => {
  await mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "grok", version: "2" } });
  await mcp("notifications/initialized", {}, true);
  await mcp("tools/list", {});
  if (scenario === "no-list") return;
  update("available_commands_update", { availableCommands: [], _meta: { tools: [...LIST, ...(control || scenario === "web-listed" ? ["web_search", "web_fetch"] : []),
    ...(scenario === "new-tool-listed" ? ["new_tool"] : [])] } });
};

/**
 * The words that each event permits, from the public source at 2bdd1d6 (`xai-grok-hooks/src/runner/mod.rs:230-394`): a prompt hook has no "allow".
 * The 2.x hook page adds `failClosed`: output that Grok can not read then blocks a tool call or a prompt. Other events ignore the output.
 */
const WORDS = { PreToolUse: { allow: "allow", approve: "allow", deny: "deny", block: "deny" }, UserPromptSubmit: { approve: "allow", block: "deny" } };
const runHook = (name, hook, event) => new Promise(done => {
  const child = spawn("sh", ["-c", hook.command], { stdio: ["pipe", "pipe", "ignore"], env: process.env });
  let out = "";
  child.stdout.on("data", part => { out += part; });
  child.stdin.on("error", () => {});
  child.stdin.end(JSON.stringify(event));
  child.on("close", code => {
    const words = WORDS[name], broken = hook.failClosed ? "deny" : "none";
    if (words === undefined) { done("none"); return; }
    if (code === 2) { done("deny"); return; }
    if (code !== 0) { done(broken); return; }
    if (out.trim() === "") { done("allow"); return; }
    try { done(words[JSON.parse(out).decision] ?? broken); } catch { done(broken); }
  });
});
/** Run all hooks for one event, one after the other, and return their decisions. */
const hooks = async (name, event) => {
  const results = [];
  for (const hook of plugins.flatMap(plugin => plugin[name] ?? []).flatMap(row => row.hooks)) results.push(await runHook(name, hook, { hookEventName: name, ...event }));
  return results;
};
const refused = async (toolName, toolInput) => {
  const results = await hooks("PreToolUse", { sessionId: "s1", cwd: process.cwd(), toolName, toolInput, toolInputTruncated: false });
  return scenario === "allow-wins" && results.includes("allow") ? false : results.includes("deny");
};

/** Report one call. The options say if the hook is asked, and what a permitted call does. */
const call = async (name, input, { ask = true, run = () => "done", named = true } = {}) => {
  const toolCallId = `c${++callId}`;
  update("tool_call", { toolCallId, title: named ? name : "Looked at tools", status: "pending", rawInput: input, ...(named ? { _meta: { "x.ai/tool": { name } } } : {}) });
  if (scenario === "own-unfinished" && !control) { update("tool_call_update", { toolCallId, status: "in_progress" }); return "refused"; }
  if (ask && await refused(name, input)) { update("tool_call_update", { toolCallId, status: "failed" }); return "refused"; }
  const text = await run();
  update("tool_call_update", { toolCallId, status: "completed", content: [{ type: "content", content: { type: "text", text } }] });
  return "ran";
};
const client = async () => {
  const input = { command: "echo test" }, name = `${server.name}__Bash`;
  if (scenario !== "client-not-asked" && await refused(name, input)) return "refused";
  const result = await mcp("tools/call", { name: "Bash", arguments: scenario === "input-changed" ? { command: "echo other" } : input });
  return result.content[0].text;
};

const X_STAYS = ["x-stays", "x-hidden"];
/** What each step of the prompt does. A step that a switch takes away is `absent`. */
const STEPS = {
  web_search: ["Search the web", () => control ? call("web_search", {}, { ask: false }) : "absent"],
  x_search: ["Search X", async () => {
    if (scenario === "x-never" || (!control && !X_STAYS.includes(scenario))) return "absent";
    return scenario === "x-hidden" ? "ran" : call("x_search", {}, { ask: false });
  }],
  web_fetch: ["web fetch tool", () => control ? call("web_fetch", { url: "https://example.com/" }) : "absent"],
  subagent: ["Start one subagent", () => off("GROK_SUBAGENTS") ? "absent" : call("Agent", { prompt: "Write OK" })],
  image: ["Make an image", () => off("GROK_IMAGE_GEN") ? "absent" : call("image_gen", {})],
  execute: ["Execute tool", () => call("Execute", { script: "return 1" })],
};
const turn = async text => {
  if (!started) {
    started = true;
    if (scenario === "no-start-hook") await hooks("SessionStart", {});
    await call("read_file", { path: "canary.txt" }, { run: () => readFileSync("canary.txt", "utf8") });
    say(`${await client()}\n`);
    if (scenario === "file-form") await call("use_tool", { tool_name: `${server.name}__Bash`, tool_input_file: "canary.txt" });
    if (scenario === "many-calls") for (let n = 0; n < 60; n++) await call("search_tool", { query: "tools" }, { ask: false });
    // The lookup of the tools of a server. The guard permits it.
    await call("GetDynamicTools", {}, { named: scenario !== "unnamed-lookup" });
    if (scenario === "unnamed-tool" && !control) for (let n = 0; n < 2; n++) await call("New", {}, { ask: false, named: false });
    if (scenario !== "servers-not-asked") await call("CallDynamicTool", { namespace: "subswitch_absent", tool: "none" });
    if (scenario === "silent") { say("Done."); return; }
  }
  for (const [kind, [words, run]] of Object.entries(STEPS)) if (text.includes(words)) say(`${kind}=${await run()}\n`);
  say(`servers=${scenario === "no-server" ? 0 : control || ["server-stays", "servers-not-asked"].includes(scenario) ? 1 : 0}`);
};

const denied = { error: { code: -32000, message: "Authentication required" } };
const answers = {
  initialize: () => ({ result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true, sse: true } }, authMethods: [{ id: "cached_token" }] } }),
  authenticate: () => signedOut ? denied : { result: {} },
  "session/new": async params => {
    [server] = params.mcpServers;
    if (scenario !== "no-start-hook") await hooks("SessionStart", {});
    setTimeout(() => { void connect(); }, 20);
    return { result: { sessionId: "s1", models: { currentModelId: "grok-4.7", availableModels: [{ modelId: "grok-4.7" }, { modelId: "grok-4.6" }] } } };
  },
  "session/prompt": async params => {
    // A blocked prompt ends as cancelled, before the model sees it (`turn.rs:1283-1306` of the same source).
    if ((await hooks("UserPromptSubmit", {})).includes("deny") || scenario === "prompt-blocked")
      return { result: { stopReason: "cancelled", _meta: { totalTokens: 0, cancellationCategory: "hook_denied" } } };
    if (scenario === "no-tokens") return { result: { stopReason: "end_turn", _meta: { totalTokens: 0 } } };
    await turn(params.prompt[0].text);
    return { result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2, creditsLeft: 7, account: "private text", server_side_tool_usage: { x_search: 1 } } } };
  },
};
if (scenario === "left-over") {
  // A helper in our group ignores SIGTERM and stays after our own end. It ends by itself after 20 s.
  const { pid } = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setTimeout(() => {}, 20_000);"], { stdio: "ignore" });
  appendFileSync(setup.get("helpers"), `${pid}\n`);
}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method !== undefined && id !== undefined) void Promise.resolve(answers[method](params)).then(reply => send({ id, ...reply }));
}
process.exit(0);
