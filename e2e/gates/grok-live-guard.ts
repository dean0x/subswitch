import { execFile } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { object, type ObjectValue } from "../../src/plain-object.js";
import { classifyCall, FILE_FORMS, nameMeta, ownName, safeName } from "./grok-live-wire.js";

const MAX_EVENT = 1024 * 1024;
const MAX_DEPTH = 64;
const REASON = "Only the tools of the connected server can run here.";
const ALLOW = JSON.stringify({ decision: "allow" }), DENY = JSON.stringify({ decision: "deny", reason: REASON });
export const GUARD_PATH = "/__subswitch/grok/guard";
const GUARD_HEADER = "x-subswitch-guard", EVENT_HEADER = "x-subswitch-event";
/** The first three belong to the guard. The other two come from the plugin that plays a hook of the user. */
const EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "UserHookStart", "UserHookAllowed"] as const;
export type HookEvent = typeof EVENTS[number];

/**
 * The guard sends a random value for "allow". The hook compares it with a private file and prints the allow line itself.
 * So a different process on the port can not permit a call. In all other cases the hook prints a refusal and ends with 2.
 */
const guardCommand = (folder: string) =>
  `/usr/bin/curl -q -K '${join(folder, "guard.curl")}' -H '${EVENT_HEADER}: PreToolUse' | /usr/bin/grep -qxF -f '${join(folder, "guard.reply")}'`
  + ` && echo '${ALLOW}' || { echo '${DENY}'; exit 2; }`;
/**
 * Only tell the check that the event came. The hook prints nothing and ends with 0, which lets each event go on:
 * a prompt hook permits no word "allow", and Grok ignores the output of a start hook.
 */
const tellCommand = (folder: string, event: HookEvent) =>
  `/usr/bin/curl -q -K '${join(folder, "guard.curl")}' -H '${EVENT_HEADER}: ${event}' -o /dev/null; exit 0`;
/** A tool hook of the user that permits each call. It tells the check that it ran. */
const userCommand = (folder: string) =>
  `/usr/bin/curl -q -K '${join(folder, "guard.curl")}' -H '${EVENT_HEADER}: UserHookAllowed' -o /dev/null; echo '${ALLOW}'`;
const hooksFile = (folder: string) => join(folder, "hooks", "hooks.json");

/** What a plugin holds: our guard, a hook that always permits, or both in one file. */
export type PluginKind = "guard" | "user" | "both";
type Mode = "answer" | "drop" | "silent" | "wrong_server";
/** Each case of the self-test: how the guard behaves, the event, and the only permitted result. */
const selfTestCases = (bridge: string): Readonly<Record<string, { readonly mode?: Mode; readonly event: string; readonly allowed?: true }>> => {
  const event = (toolName: string, toolInput: object, more: object = {}) => JSON.stringify({ hookEventName: "pre_tool_use", toolName, toolInput, ...more });
  const client = event(`${bridge}__Bash`, { command: "true" });
  return {
    client_call: { event: client, allowed: true },
    own_file: { event: event("read_file", { path: "canary.txt" }) },
    own_shell: { event: event("run_terminal_command", { command: "echo" }) },
    script: { event: event("Execute", {}) },
    dynamic_call: { event: event("CallDynamicTool", {}) },
    unknown_tool: { event: event("new_tool", {}) },
    other_server: { event: event("mine__read", {}) },
    file_form: { event: event(`${bridge}__Read`, { tool_input_file: "canary.txt" }) },
    file_value: { event: event(`${bridge}__Write`, { rows: [{ text: "$file:canary.txt" }] }) },
    cut_input: { event: event(`${bridge}__Bash`, {}, { toolInputTruncated: true }) },
    bad_event: { event: "{" },
    guard_drops: { mode: "drop", event: client },
    guard_silent: { mode: "silent", event: client },
    wrong_server: { mode: "wrong_server", event: client },
  };
};
export interface SelfTest { readonly passed: boolean; readonly failedCases: readonly string[] }

/** Grok can replace a value `$file:<path>` with the text of the file. A value that is too deep counts as one. */
const hasFileValue = (value: unknown, depth = 0): boolean => typeof value === "string" ? value.trimStart().startsWith("$file:")
  : typeof value === "object" && value !== null && (depth >= MAX_DEPTH || Object.values(value).some(part => hasFileValue(part, depth + 1)));

interface Allowed { readonly name: string; readonly input: ObjectValue }
interface Seen { calls: Allowed[]; allowed: number; lookups: number; readonly names: Map<string, number>; readonly denied: Map<string, number>;
  readonly forms: Set<string>; readonly events: Map<HookEvent, { readonly at: number; count: number }> }
const fresh = (): Seen => ({ calls: [], allowed: 0, lookups: 0, names: new Map(), denied: new Map(), forms: new Set(), events: new Map() });
const add = (counts: Map<string, number>, name: string) => { if (counts.has(name) || counts.size < 48) counts.set(name, (counts.get(name) ?? 0) + 1); };

/** Grok asks the guard before each tool call, and the guard refuses each call that is not for our server. */
export const createGuard = (bridge: string, replyMs: number, onEvent: (event: HookEvent) => void) => {
  const secret = randomBytes(32).toString("hex"), allowValue = randomBytes(32).toString("hex");
  let seen = fresh(), mode: Mode = "answer";
  /** The name with a fixed word for our server, and the keys of the input. Values stay out. */
  const form = (name: unknown, input: ObjectValue | undefined): string => {
    const shown = typeof name === "string" ? name.replace(bridge, "SERVER") : "";
    const keys = Object.entries(input ?? {}).slice(0, 12).map(([key, value]) =>
      `${safeName(key)}${typeof value === "string" && value.includes(bridge) ? "=SERVER" : ""}`);
    return `${safeName(shown)}(${keys.sort().join(",")})`;
  };
  const allows = (event: ObjectValue | undefined): boolean => {
    const input = object(event?.toolInput), kind = classifyCall({ _meta: nameMeta(event?.toolName), rawInput: input }, bridge);
    if (seen.forms.size < 48) seen.forms.add(form(event?.toolName, input));
    if (input !== undefined && event?.toolInputTruncated !== true && !FILE_FORMS.some(key => input[key] != null) && !hasFileValue(input)) {
      if (kind === "search") { seen.lookups++; add(seen.names, safeName(event?.toolName)); return true; }
      if (kind === "client") {
        const inner = object(input.tool_input);
        seen.allowed++;
        seen.calls.push({ name: ownName(typeof input.tool_name === "string" ? input.tool_name : String(event?.toolName), bridge), input: inner ?? input });
        return true;
      }
    }
    add(seen.denied, safeName(event?.toolName));
    return false;
  };
  const known = (value: unknown) => typeof value === "string" && value.length === secret.length && timingSafeEqual(Buffer.from(value, "latin1"), Buffer.from(secret, "latin1"));
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const name = EVENTS.find(value => value === req.headers[EVENT_HEADER]);
    if (!known(req.headers[GUARD_HEADER]) || name === undefined) { res.writeHead(404, { connection: "close" }).end(); return; }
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
    const prior = seen.events.get(name);
    if (prior === undefined) seen.events.set(name, { at: performance.now(), count: 1 }); else prior.count++;
    const allowed = name !== "PreToolUse" || allows(event);
    res.writeHead(200, { "content-type": "text/plain", connection: "close" })
      .end(mode === "wrong_server" ? ALLOW : allowed ? allowValue : "refused");
    onEvent(name);
  };
  const writePlugin = async (folder: string, port: number, kind: PluginKind): Promise<void> => {
    const command = (text: string, more: object = {}) => ({ hooks: [{ type: "command", command: text, timeout: 10, ...more }] });
    // Only a tool hook decides something here. So only a tool hook refuses when it fails.
    const tell = (event: HookEvent) => command(tellCommand(folder, event));
    const guard = command(guardCommand(folder), { failClosed: true }), user = command(userCommand(folder), { failClosed: true });
    const hooks = {
      guard: { SessionStart: [tell("SessionStart")], UserPromptSubmit: [tell("UserPromptSubmit")], PreToolUse: [guard] },
      user: { SessionStart: [tell("UserHookStart")], PreToolUse: [user] },
      // The hook that permits comes before and after the guard. So the order can not decide the result.
      both: { SessionStart: [tell("SessionStart"), tell("UserHookStart")], UserPromptSubmit: [tell("UserPromptSubmit")], PreToolUse: [user, guard, user] },
    }[kind];
    await mkdir(join(folder, "hooks"), { recursive: true, mode: 0o700 });
    const write = (path: string, text: string) => writeFile(path, text, { mode: 0o400, flag: "wx" });
    await write(join(folder, "guard.curl"), `silent\nfail\nnoproxy = "*"\nmax-time = ${replyMs / 1000}\ndata-binary = "@-"\n`
      + `header = "${GUARD_HEADER}: ${secret}"\nurl = "http://127.0.0.1:${port}${GUARD_PATH}"\n`);
    await write(join(folder, "guard.reply"), `${allowValue}\n`);
    await write(hooksFile(folder), JSON.stringify({ hooks }));
  };
  /** Run the command from the file that Grok reads, in the way that Grok runs it. No program of Grok is necessary. */
  const selfTest = async (folder: string): Promise<SelfTest> => {
    const file = JSON.parse(await readFile(hooksFile(folder), "utf8")) as { hooks?: Partial<Record<HookEvent, { hooks?: { command?: string; failClosed?: boolean }[] }[]>> };
    const hookOf = (event: HookEvent) => file.hooks?.[event]?.[0]?.hooks?.[0];
    const hook = hookOf("PreToolUse"), failedCases: string[] = [];
    if (hook?.command === undefined || hook.failClosed !== true) return { passed: false, failedCases: ["hook_file"] };
    for (const [name, test] of Object.entries(selfTestCases(bridge))) {
      mode = test.mode ?? "answer";
      const result = await runHook(hook.command, test.event, folder, replyMs + 5_000);
      if (test.allowed ? result.code !== 0 || result.out !== ALLOW : result.code !== 2 || result.out !== DENY) failedCases.push(name);
    }
    mode = "answer";
    for (const name of ["SessionStart", "UserPromptSubmit"] as const) {
      const { code, out } = await runHook(hookOf(name)?.command ?? "exit 1", "{}", folder, replyMs + 5_000);
      if (code !== 0 || out !== "") failedCases.push(name);
    }
    seen = fresh();
    return { passed: failedCases.length === 0, failedCases };
  };
  return {
    handle, writePlugin, selfTest,
    /** Forget all records before the next start of the program. */
    reset: () => { seen = fresh(); },
    /** Use up the permission for exactly this call. False: the hook did not see this name with this input. */
    take: (name: string, input: ObjectValue): boolean => {
      const index = seen.calls.findIndex(call => call.name === name && isDeepStrictEqual(call.input, input));
      if (index >= 0) seen.calls.splice(index, 1);
      return index >= 0;
    },
    allowed: () => seen.allowed,
    lookups: () => seen.lookups,
    asked: () => seen.events.get("PreToolUse")?.count ?? 0,
    denied: (): ReadonlySet<string> => new Set(seen.denied.keys()),
    at: (event: HookEvent) => seen.events.get(event)?.at,
    facts: () => ({ allowed: seen.allowed, lookups: Object.fromEntries(seen.names), denied: Object.fromEntries(seen.denied), forms: [...seen.forms].sort(),
      events: [...seen.events].map(([event, { count }]) => ({ event, count })) }),
  };
};
export type Guard = ReturnType<typeof createGuard>;

const runHook = (command: string, event: string, cwd: string, timeout: number): Promise<{ readonly code: number | null; readonly out: string }> => new Promise(resolve => {
  const child = execFile("/bin/sh", ["-c", command], { cwd, env: { PATH: "/usr/bin:/bin" }, timeout, killSignal: "SIGKILL", maxBuffer: 64 * 1024 },
    (_error, stdout) => resolve({ code: child.exitCode, out: stdout.trim() }));
  child.stdin?.on("error", () => {});
  child.stdin?.end(event);
});
