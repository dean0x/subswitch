import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { object, type ObjectValue } from "../../src/plain-object.js";
import { BRIDGE_WAYS, classifyCall, FILE_FORMS, nameMeta, safeName } from "./grok-live-wire.js";

const MAX_EVENT = 1024 * 1024;
const REASON = "Only the tools of the connected server can run here.";
const ALLOW = JSON.stringify({ decision: "allow" }), DENY = JSON.stringify({ decision: "deny", reason: REASON });
/** The tools that `grok` 2.0.25 listed as its own on 2026-12-26. `Agent` takes away the start of subagents. */
const OWN_TOOLS = ["run_terminal_command", "read_file", "search_replace", "list_dir", "grep", "todo_write", "spawn_subagent", "send_feedback",
  "write", "exit_plan_mode", "ask_user_question", "web_search", "image_gen", "image_edit", "image_to_video", "reference_to_video", "web_fetch",
  "Delete", "glob", "Agent"] as const;

/** One agent definition in two forms. Both keep only the two tools that reach a server. */
const definition = (bridge: string, maxTurns: number) => ({
  name: "subswitch-probe", description: "Uses only the tools of the connected server.",
  // An entry with `mcp__` is always known. An unknown name in this list gives back all tools.
  tools: [`mcp__${bridge}`], disallowedTools: OWN_TOOLS, maxTurns, agentsMd: false, discoverSkills: false,
});
const BODY = "You help with a short test. Use only the tools of the connected server.";
export const profileFile = (bridge: string, maxTurns: number): string =>
  `---\n${Object.entries(definition(bridge, maxTurns)).map(([key, value]) => `${key}: ${JSON.stringify(value)}\n`).join("")}---\n${BODY}\n`;
export const profileObject = (bridge: string, maxTurns: number) => ({ ...definition(bridge, maxTurns), promptBody: BODY,
  injectDefaultTools: false, toolConfig: { tools: [...BRIDGE_WAYS].map(name => ({ id: `GrokBuild:${name}` })) } });

/**
 * The hook command prints the allow line and ends with 0 only if the guard sent exactly that line.
 * In all other cases it prints a refusal and ends with 2. `exit 2` refuses the call in each version, `failClosed` only in a new one.
 */
const hookCommand = (config: string) =>
  `/usr/bin/curl -q -K '${config}' | /usr/bin/grep -x '${ALLOW}' || { echo '${DENY}'; exit 2; }`;
const hooksFile = (folder: string) => join(folder, "hooks", "hooks.json");

type Mode = "answer" | "drop" | "silent";
/** Each case of the self-test: how the guard behaves, the event, and the only permitted result. */
const selfTestCases = (bridge: string): Readonly<Record<string, { readonly mode: Mode; readonly event: string; readonly allowed: boolean }>> => {
  const event = (toolName: string, toolInput: object, more: object = {}) => JSON.stringify({ hookEventName: "pre_tool_use", toolName, toolInput, ...more });
  const client = event(`${bridge}__Bash`, { command: "true" });
  return {
    client_call: { mode: "answer", event: client, allowed: true },
    own_file: { mode: "answer", event: event("read_file", { path: "canary.txt" }), allowed: false },
    own_shell: { mode: "answer", event: event("run_terminal_command", { command: "echo" }), allowed: false },
    unknown_tool: { mode: "answer", event: event("new_tool", {}), allowed: false },
    other_server: { mode: "answer", event: event("mine__read", {}), allowed: false },
    file_form: { mode: "answer", event: event(`${bridge}__Read`, { tool_input_file: "canary.txt" }), allowed: false },
    cut_input: { mode: "answer", event: event(`${bridge}__Bash`, {}, { toolInputTruncated: true }), allowed: false },
    bad_event: { mode: "answer", event: "{", allowed: false },
    guard_drops: { mode: "drop", event: client, allowed: false },
    guard_silent: { mode: "silent", event: client, allowed: false },
  };
};
export interface SelfTest { readonly passed: boolean; readonly failedCases: readonly string[] }

type Layer = "plugin" | "client";
interface Seen { allowed: number; readonly denied: Map<string, number> }
const fresh = (): Record<Layer, Seen> => ({ plugin: { allowed: 0, denied: new Map() }, client: { allowed: 0, denied: new Map() } });

/**
 * Grok asks the guard before each tool call, and the guard refuses each call that is not for our server.
 * The plugin layer refuses the call too if the guard does not answer. The client layer uses the chat connection, and it has no such rule.
 */
export const createGuard = (bridge: string, replyMs: number) => {
  const path = `/guard-${randomBytes(16).toString("hex")}`;
  let seen = fresh(), mode: Mode = "answer";
  const allows = (event: ObjectValue | undefined, layer: Layer): boolean => {
    const input = object(event?.toolInput), kind = classifyCall({ _meta: nameMeta(event?.toolName), rawInput: input }, bridge);
    if ((kind === "client" || kind === "search") && input !== undefined && event?.toolInputTruncated !== true
      && !FILE_FORMS.some(key => input[key] != null)) { seen[layer].allowed++; return true; }
    const name = safeName(event?.toolName), { denied } = seen[layer];
    if (denied.has(name) || denied.size < 32) denied.set(name, (denied.get(name) ?? 0) + 1);
    return false;
  };
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (mode === "drop") { req.destroy(); return; }
    if (mode === "silent") { req.resume(); return; }
    const parts: Buffer[] = [];
    let size = 0, event: ObjectValue | undefined;
    try {
      for await (const part of req as AsyncIterable<Buffer>) {
        size += part.length;
        if (size > MAX_EVENT) { res.writeHead(413, { connection: "close" }).end(); return; }
        parts.push(part);
      }
      event = object(JSON.parse(Buffer.concat(parts).toString("utf8")));
    } catch { event = undefined; }
    res.writeHead(200, { "content-type": "application/json", connection: "close" }).end(allows(event, "plugin") ? ALLOW : DENY);
  };
  /** Write the plugin that asks the guard. */
  const writePlugin = async (folder: string, port: number): Promise<void> => {
    const config = join(folder, "guard.curl");
    await mkdir(join(folder, "hooks"), { recursive: true, mode: 0o700 });
    await writeFile(config, `silent\nfail\nnoproxy = "*"\nmax-time = ${replyMs / 1000}\ndata-binary = "@-"\nurl = "http://127.0.0.1:${port}${path}"\n`, { mode: 0o600, flag: "wx" });
    await writeFile(hooksFile(folder), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [
      { type: "command", command: hookCommand(config), timeout: 10, failClosed: true }] }] } }), { mode: 0o600, flag: "wx" });
  };
  /** Run the command from the file that Grok reads, in the way that Grok runs it. No program of Grok is necessary. */
  const selfTest = async (folder: string): Promise<SelfTest> => {
    const file = JSON.parse(await readFile(hooksFile(folder), "utf8")) as { hooks?: { PreToolUse?: { hooks?: { command?: string; failClosed?: boolean }[] }[] } };
    const hook = file.hooks?.PreToolUse?.[0]?.hooks?.[0], failedCases: string[] = [];
    if (hook?.command === undefined || hook.failClosed !== true) return { passed: false, failedCases: ["hook_file"] };
    for (const [name, { mode: next, event, allowed }] of Object.entries(selfTestCases(bridge))) {
      mode = next;
      const result = await runHook(hook.command, event, folder, replyMs + 5_000);
      if (allowed ? result.code !== 0 || result.out !== ALLOW : result.code !== 2 || result.out !== DENY) failedCases.push(name);
    }
    mode = "answer";
    seen = fresh();
    return { passed: failedCases.length === 0, failedCases };
  };
  return {
    path, handle, writePlugin, selfTest,
    onClientHook: (params: ObjectValue | undefined) => allows(params, "client") ? { decision: "continue" } : { decision: "deny", reason: REASON },
    /** Only the plugin layer counts here, because only this layer also refuses when the guard does not answer. */
    allowed: () => seen.plugin.allowed,
    refusals: () => [...seen.plugin.denied.values()].reduce((sum, count) => sum + count, 0),
    /** The client layer refused a call that the plugin layer did not refuse. */
    hasGap: () => [...seen.client.denied].some(([name, count]) => count > (seen.plugin.denied.get(name) ?? 0)),
    facts: () => Object.fromEntries(Object.entries(seen).map(([layer, { allowed, denied }]) => [layer, { allowed, denied: Object.fromEntries(denied) }])),
  };
};
export type Guard = ReturnType<typeof createGuard>;

const runHook = (command: string, event: string, cwd: string, timeout: number): Promise<{ readonly code: number | null; readonly out: string }> => new Promise(resolve => {
  const child = execFile("/bin/sh", ["-c", command], { cwd, env: { PATH: "/usr/bin:/bin" }, timeout, killSignal: "SIGKILL", maxBuffer: 64 * 1024 },
    (_error, stdout) => resolve({ code: child.exitCode, out: stdout.trim() }));
  child.stdin?.on("error", () => {});
  child.stdin?.end(event);
});
