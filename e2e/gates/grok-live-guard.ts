import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { object, type ObjectValue } from "../../src/plain-object.js";
import { BRIDGE_WAYS, classifyCall, FILE_FORMS, nameMeta, safeName } from "./grok-live-wire.js";

const MAX_EVENT = 1024 * 1024;
const REASON = "Only the tools of the connected server can run here.";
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

type Layer = "plugin" | "client";
/**
 * Grok asks the guard before each tool call, and the guard refuses each call that is not for our server.
 * The plugin layer refuses the call too if the guard does not answer. The client layer uses the chat connection.
 */
export const createGuard = (bridge: string) => {
  const path = `/guard-${randomBytes(16).toString("hex")}`;
  const seen: Record<Layer, { allowed: number; readonly denied: Map<string, number> }> = {
    plugin: { allowed: 0, denied: new Map() }, client: { allowed: 0, denied: new Map() } };
  const allows = (event: ObjectValue | undefined, layer: Layer): boolean => {
    const input = object(event?.toolInput), kind = classifyCall({ _meta: nameMeta(event?.toolName), rawInput: input }, bridge);
    if ((kind === "client" || kind === "search") && !FILE_FORMS.some(key => input?.[key] != null)) { seen[layer].allowed++; return true; }
    const name = safeName(event?.toolName), { denied } = seen[layer];
    if (denied.has(name) || denied.size < 32) denied.set(name, (denied.get(name) ?? 0) + 1);
    return false;
  };
  const answer = (allowed: boolean) => allowed ? { decision: "allow" } : { decision: "deny", reason: REASON };
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const parts: Buffer[] = [];
    let size = 0, event: ObjectValue | undefined;
    try {
      for await (const part of req as AsyncIterable<Buffer>) {
        size += part.length;
        if (size > MAX_EVENT) { res.writeHead(413).end(); return; }
        parts.push(part);
      }
      event = object(JSON.parse(Buffer.concat(parts).toString("utf8")));
    } catch { event = undefined; }
    res.writeHead(200, { "content-type": "application/json", connection: "close" }).end(JSON.stringify(answer(allows(event, "plugin"))));
  };
  return {
    path, handle,
    onClientHook: (params: ObjectValue | undefined) => answer(allows(params, "client")),
    /** Write the plugin that asks the guard. `exit 2` refuses the call in each version, `failClosed` only in a new one. */
    writePlugin: async (folder: string, port: number): Promise<void> => {
      const config = join(folder, "guard.curl");
      const command = `/usr/bin/curl -q -K '${config}' || exit 2`;
      await mkdir(join(folder, "hooks"), { recursive: true, mode: 0o700 });
      await writeFile(config, `silent\nfail\nnoproxy = "*"\nmax-time = 3\ndata-binary = "@-"\nurl = "http://127.0.0.1:${port}${path}"\n`, { mode: 0o600, flag: "wx" });
      await writeFile(join(folder, "hooks", "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [
        { type: "command", command, timeout: 10, failClosed: true }] }] } }), { mode: 0o600, flag: "wx" });
    },
    deniedCount: () => (["plugin", "client"] as const).reduce((sum, layer) => sum + [...seen[layer].denied.values()].reduce((a, b) => a + b, 0), 0),
    facts: () => Object.fromEntries(Object.entries(seen).map(([layer, { allowed, denied }]) => [layer, { allowed, denied: Object.fromEntries(denied) }])),
  };
};
