/**
 * A fake of `grok`, written to a real program file. By default it sends the sparsest forms that the protocol allows.
 * It runs the tool hooks of the plugin folder and calls the MCP server of the session. It makes no request outside this
 * machine, and it ends itself after a time limit.
 *
 * The module runs in the fake program after type removal, so it imports only Node modules.
 */
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createConnection } from "node:net";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

type Fields = Readonly<Record<string, unknown>>;

/** A call of a tool of the client. `sends` changes the input of the MCP call, `hook: false` asks no hook. */
export interface GrokFakeCall {
  readonly tool: string;
  readonly input?: Fields;
  readonly sends?: Fields;
  readonly hook?: false;
  /** Wait for a signal after the hook, but before the MCP call. */
  readonly waitToCall?: true;
  /** Close the MCP call after this time, report it as failed and go on. */
  readonly givesUpMs?: number;
  /** A named fault: send the MCP call, and go on after this time without its answer. */
  readonly leavesAfterMs?: number;
}

export type GrokFakeGate = "start" | "call";

/** One thing that a prompt does. */
export type GrokFakeStep =
  | { readonly do: "say"; readonly text: string }
  | { readonly do: "think"; readonly text: string }
  | ({ readonly do: "call" } & GrokFakeCall)
  /** Ask the hook for permission but make no tool call. */
  | ({ readonly do: "permit" } & Pick<GrokFakeCall, "tool" | "input">)
  /** Calls of one tool window. */
  | { readonly do: "calls"; readonly calls: readonly GrokFakeCall[] }
  | { readonly do: "lookup"; readonly end?: "failed"; readonly endTitle?: string }
  /** A tool of Grok. With no `end`, the hooks decide. `title` is the report name, if it is not the hook name. */
  | { readonly do: "own"; readonly name: string; readonly title?: string; readonly input?: Fields;
      readonly end?: "completed" | "failed" | "unfinished"; readonly waitToReportFailure?: true;
      readonly before?: Fields;
      /** The text of the last report. */
      readonly text?: string }
  | { readonly do: "list"; readonly tools: readonly string[] }
  /** Start a process in the group of the program. It survives SIGTERM, and writes its pid and then `term` to this port. */
  | { readonly do: "descendant"; readonly port: number }
  /** A request to the client, such as a permission or file request. */
  | { readonly do: "request"; readonly method: string; readonly params?: Fields }
  /** End the prompt at once with this stop reason. */
  | { readonly do: "stop"; readonly reason: string }
  | { readonly do: "fail"; readonly code: number; readonly message?: string }
  /** Give no reply. A cancel of the client ends the prompt. */
  | { readonly do: "wait" }
  | { readonly do: "exit"; readonly code: number };

export interface GrokFakeOptions {
  /** All of the output of `--version`. */
  readonly version?: string;
  readonly versionExit?: number;
  readonly versionHangs?: boolean;
  /** Send the full form of each report. */
  readonly full?: boolean;
  readonly signedOut?: boolean;
  readonly noStartHook?: boolean;
  /** Wait for a signal after the session reply, then run the start hook. */
  readonly lateStartHook?: true;
  /** The names in the tool list. `null` sends no list. */
  readonly tools?: readonly string[] | null;
  readonly listBeforeSession?: boolean;
  /** The names of the commands of Grok itself. */
  readonly commands?: readonly string[];
  /** The current model of a new session. */
  readonly model?: string;
  /** Options of successive chat starts. Version checks do not advance the index. */
  readonly chats?: readonly GrokFakeOptions[];
  /** Forward tool results on the bridge but do not echo them in the user reply. */
  readonly quietResults?: boolean;
  /** Confirm the selected model in the reply metadata. */
  readonly confirmModel?: boolean;
  /** Answer the model request with an error of this code. */
  readonly modelError?: number;
  /** The steps of each prompt. The last entry serves all later prompts. */
  readonly turns?: readonly (readonly GrokFakeStep[])[];
  /** Ignore the end of the input and SIGTERM. */
  readonly stays?: boolean;
  /** The program ends itself after this time. */
  readonly lifetimeMs?: number;
  /** Drop a tool call if no byte of its answer arrives for this long. The prompt then does not end. */
  readonly callIdleLimitMs?: number;
  /** Drop a tool call at this total time, also while bytes arrive. The prompt then does not end. */
  readonly callLimitMs?: number;
}

export interface GrokFakeRecord {
  readonly kind: "start" | "request" | "hook" | "report" | "result" | "reply" | "cancel" | "progress" | "dropped";
  readonly [field: string]: unknown;
}

/** The own tools that the program lists with the start arguments and variables of the route. */
export const GROK_FAKE_TOOLS = ["run_terminal_command", "read_file", "search_replace", "list_dir", "grep", "todo_write",
  "send_feedback", "exit_plan_mode", "ask_user_question", "Delete", "glob"] as const;
const LIFETIME_MS = 20_000;
const HOOK_LIMIT_S = 10;
const SESSION = "fake-grok-session";
const DESCENDANT = "fake-descendant";

export interface FakeGrok {
  readonly path: string;
  readonly networkRefusals: string;
  /** Each record of each run of this program, in order. */
  readonly records: () => Promise<readonly GrokFakeRecord[]>;
}

let strippedModule: Promise<string> | undefined;

/**
 * The text of each fake program. It reads its values from the file next to it, also when a link starts it, and it loads
 * the network guard before the fake. It has no static import, so it runs as CommonJS and as an ES module.
 */
const PROGRAM = `const start = async () => {
  const { readFileSync, realpathSync } = await import("node:fs");
  const { dirname, join } = await import("node:path");
  const values = join(dirname(realpathSync(process.argv[1])), "grok-fake.json");
  const { networkRefusals, guard, log, options } = JSON.parse(readFileSync(values, "utf8"));
  globalThis[Symbol.for("subswitch.test.networkRecord")] = networkRefusals;
  await import(guard);
  const { runFakeGrok } = await import("./grok-fake-acp.mjs");
  await runFakeGrok(options, log, process.argv.slice(2));
};
start();
`;

/** Write a program with the name `grok` in `folder`, with its module and its values next to it. */
export const writeFakeGrok = async (folder: string, options: GrokFakeOptions = {}): Promise<FakeGrok> => {
  strippedModule ??= readFile(new URL("./grok-fake-acp.ts", import.meta.url), "utf8").then(code => stripTypeScriptTypes(code));
  const log = join(folder, "grok-fake.log"), path = join(folder, "grok");
  const networkRefusals = join(folder, "grok-network-refusals.log");
  const guard = new URL("./network-guard.mjs", import.meta.url).href;
  await writeFile(join(folder, "grok-fake-acp.mjs"), await strippedModule, { mode: 0o600 });
  await writeFile(join(folder, "grok-fake.json"), JSON.stringify({ networkRefusals, guard, log, options }), { mode: 0o600 });
  await writeFile(path, `#!${process.execPath}\n${PROGRAM}`, { mode: 0o700 });
  return {
    path, networkRefusals,
    records: async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean)
      .map(line => JSON.parse(line) as GrokFakeRecord),
  };
};

interface Hook { readonly command: string; readonly timeout?: number; readonly failClosed?: boolean }
type Plugin = Readonly<Record<string, readonly { readonly hooks: readonly Hook[] }[] | undefined>>;
interface Server { readonly name: string; readonly url: string; readonly headers: readonly { name: string; value: string }[] }

const WORDS: Readonly<Record<string, "allow" | "deny">> = { allow: "allow", approve: "allow", deny: "deny", block: "deny" };

/** The decision of one tool hook. With `failClosed`, output that can not be read blocks the call. */
const decide = (hook: Hook, code: number | null, out: string): "allow" | "deny" => {
  const broken = hook.failClosed === true ? "deny" : "allow";
  if (code === 2) return "deny";
  if (code !== 0) return broken;
  if (out.trim() === "") return "allow";
  try { return WORDS[(JSON.parse(out) as { decision: string }).decision] ?? broken; }
  catch { return broken; }
};

const runHook = (hook: Hook, event: object): Promise<{ code: number | null; out: string }> => new Promise(done => {
  const child = spawn("/bin/sh", ["-c", hook.command], { stdio: ["pipe", "pipe", "ignore"],
    timeout: (hook.timeout ?? HOOK_LIMIT_S) * 1_000, killSignal: "SIGKILL" });
  let out = "";
  child.stdout.on("data", part => { if (out.length < 65_536) out += String(part); });
  child.stdin.on("error", () => {});
  child.stdin.end(JSON.stringify(event));
  child.on("error", () => done({ code: null, out }));
  child.on("close", code => done({ code, out }));
});

/**
 * Send one POST. `fetch` ends a request with no reply headers after five minutes, and a tool call can wait longer.
 * `received` runs for each part of the reply.
 */
const post = (url: string, headers: Readonly<Record<string, string>>, body: string, signal?: AbortSignal,
  received = (): void => {}): Promise<{ session: string | undefined; stream: boolean; text: string }> =>
  new Promise((resolve, reject) => {
    const sent = httpRequest(url, { method: "POST", headers, ...(signal === undefined ? {} : { signal }) }, reply => {
      let text = "";
      reply.setEncoding("utf8").on("data", part => { received(); text += String(part); }).on("error", reject).on("end", () => {
        const session = reply.headers["mcp-session-id"];
        resolve({ session: typeof session === "string" ? session : undefined,
          stream: reply.headers["content-type"]?.startsWith("text/event-stream") === true, text });
      });
    });
    sent.on("error", reject);
    sent.end(body);
  });

/** It ends with its connection, or at the time limit. */
const runDescendant = (port: number): void => {
  setTimeout(() => process.exit(0), LIFETIME_MS);
  const socket = createConnection(port, "127.0.0.1", () => { socket.write(`${process.pid}\n`); });
  process.on("SIGTERM", () => { socket.write("term\n"); });
  socket.on("error", () => process.exit(1));
  socket.on("close", () => process.exit(0));
};

export const runFakeGrok = async (initial: GrokFakeOptions, log: string, args: readonly string[]): Promise<void> => {
  const sequence = `${log}.index`;
  let options = initial;
  if (initial.chats !== undefined && args.at(-1) === "stdio") {
    const index = existsSync(sequence) ? Number(readFileSync(sequence, "utf8")) : 0;
    writeFileSync(sequence, String(index + 1), { mode: 0o600 });
    options = { ...initial, ...initial.chats[index] };
  }
  if (args[0] === DESCENDANT) { runDescendant(Number(args[1])); return; }
  const record = (entry: GrokFakeRecord): void => { appendFileSync(log, `${JSON.stringify(entry)}\n`, { mode: 0o600 }); };
  record({ kind: "start", args, env: process.env, cwd: process.cwd(), pid: process.pid });
  const lifetime = setTimeout(() => process.kill(process.pid, "SIGKILL"), options.lifetimeMs ?? LIFETIME_MS);
  if (args[0] === "--version") {
    if (options.versionHangs === true) {
      process.stderr.write("waiting for version\n");
      return;
    }
    lifetime.unref();
    process.stdout.write(options.version ?? "grok 2.0.25 (d45bc0d81417)\n");
    process.exitCode = options.versionExit ?? 0;
    return;
  }
  const plugin = args[args.indexOf("--plugin-dir") + 1];
  if (args[0] !== "--disable-web-search" || args.at(-1) !== "stdio" || plugin === undefined) {
    process.exit(2);
  }
  const hooks = (JSON.parse(readFileSync(join(plugin, "hooks", "hooks.json"), "utf8")) as { hooks: Plugin }).hooks;
  const awaitGate = async (gate: GrokFakeGate): Promise<void> => {
    const signal = join(plugin, "..", "tmp", gate);
    for (let i = 0; i < 200; i++) {
      if (existsSync(signal)) return;
      await wait(25);
    }
    process.exit(2);
  };
  if (options.stays === true) process.on("SIGTERM", () => {});
  else lifetime.unref();

  const send = (frame: object): void => { process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`); };
  const update = (sessionUpdate: string, fields: Fields): void => {
    send({ method: "session/update", params: { sessionId: SESSION, update: { sessionUpdate, ...fields } } });
    if (options.full === true && (sessionUpdate === "tool_call" || sessionUpdate === "tool_call_update")) {
      record({ kind: "report", status: fields["status"] });
    }
  };
  const say = (text: string): void => { update("agent_message_chunk", { content: { type: "text", text } }); };
  const list = (tools: readonly string[]): void => { update("available_commands_update", { availableCommands: [], _meta: { tools } }); };

  let server: Server | undefined, connected: Promise<void> = Promise.resolve();
  let mcpSession: string | undefined, mcpId = 0, calls = 0, prompts = 0, requests = 0;
  let pending: unknown;
  let model = options.model ?? "grok-4.7";
  const answers = new Map<unknown, () => void>();

  /** An answer is one JSON object, or an event stream that ends with it. */
  const answerOf = (stream: boolean, text: string): { result?: unknown } => {
    if (!stream) return JSON.parse(text) as { result?: unknown };
    const frames = text.split("\n").filter(line => line.startsWith("data: "))
      .map(line => JSON.parse(line.slice(6)) as { id?: unknown; method?: string; params?: Fields; result?: unknown });
    for (const frame of frames) if (frame.method === "notifications/progress") record({ kind: "progress", ...frame.params });
    return frames.find(frame => frame.id !== undefined) ?? {};
  };
  const mcp = async (method: string, params: object, notify = false, signal?: AbortSignal,
    received = (): void => {}): Promise<unknown> => {
    if (server === undefined) return undefined;
    const { session, stream, text } = await post(server.url, { "content-type": "application/json", accept: "application/json, text/event-stream",
      ...Object.fromEntries(server.headers.map(({ name, value }) => [name, value])),
      ...(mcpSession === undefined ? {} : { "mcp-session-id": mcpSession }) },
    JSON.stringify({ jsonrpc: "2.0", method, params, ...(notify ? {} : { id: ++mcpId }) }), signal, received);
    mcpSession ??= session;
    return notify ? undefined : answerOf(stream, text).result;
  };
  /**
   * A call of a tool of the client, under the limits of this program. `gave_up`: the call passed its own time, and the
   * prompt goes on. `dropped`: the call passed a limit of the program, and the prompt does not end.
   */
  const toolCall = async (params: object, givesUpMs: number | undefined): Promise<{ readonly result: unknown } | "gave_up" | "dropped"> => {
    const abort = new AbortController();
    let cause: "gave_up" | "dropped" = "dropped";
    const drop = (): void => { abort.abort(); };
    const own = givesUpMs === undefined ? undefined : setTimeout(() => { cause = "gave_up"; drop(); }, givesUpMs);
    const total = options.callLimitMs === undefined ? undefined : setTimeout(drop, options.callLimitMs);
    let idle: NodeJS.Timeout | undefined;
    const received = (): void => {
      if (options.callIdleLimitMs === undefined) return;
      clearTimeout(idle);
      idle = setTimeout(drop, options.callIdleLimitMs);
    };
    received();
    try {
      // The sparsest form asks for no progress. A program with an idle limit asks for it.
      const asked = options.callIdleLimitMs === undefined ? params : { ...params, _meta: { progressToken: `fake-progress-${mcpId}` } };
      return { result: await mcp("tools/call", asked, false, abort.signal, received) };
    } catch (error) {
      if (abort.signal.aborted) return cause;
      throw error;
    } finally { clearTimeout(own); clearTimeout(total); clearTimeout(idle); }
  };
  const connect = async (): Promise<void> => {
    await mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "grok", version: "2" } });
    await mcp("notifications/initialized", {}, true);
    await mcp("tools/list", {});
  };
  const sendList = (): void => { if (options.tools !== null) list(options.tools ?? GROK_FAKE_TOOLS); };

  /** Run all tool hooks of the plugin. One refusal refuses the call. */
  const refused = async (toolName: string, toolInput: Fields): Promise<boolean> => {
    const event = { hookEventName: "pre_tool_use", toolName, toolInput };
    const decisions: ("allow" | "deny")[] = [];
    for (const hook of (hooks.PreToolUse ?? []).flatMap(row => row.hooks)) {
      const { code, out } = await runHook(hook, event);
      decisions.push(decide(hook, code, out));
    }
    const denied = decisions.includes("deny");
    record({ kind: "hook", event: "PreToolUse", toolName, toolInput, denied });
    return denied;
  };

  /** Report a call. The full form repeats the name and the input in each report. */
  const report = (name: string, rawInput: Fields, endTitle?: string) => {
    const toolCallId = `call-${++calls}`;
    const full = options.full === true
      ? { _meta: { "x.ai/tool": { name } }, title: name, rawInput } : {};
    update("tool_call", { toolCallId, title: name, rawInput, ...full, ...(options.full === true ? { status: "pending" } : {}) });
    const status = (value: string, text?: string, more?: Fields): void => update("tool_call_update", { ...full, toolCallId, status: value,
      ...(endTitle === undefined || value === "in_progress" ? {} : { title: endTitle }),
      ...(text !== undefined ? { content: [{ type: "content", content: { type: "text", text } }] } : {}), ...more });
    // The program can report this before it asks the hook.
    if (options.full === true) status("in_progress");
    return status;
  };

  const wrap = (tool: string, input: Fields) => ({ tool_name: `${server?.name}__${tool}`, tool_input: input });
  /** The returned run is false if the program dropped the call. */
  const clientCall = async ({ tool, input = {}, sends, hook, waitToCall, givesUpMs, leavesAfterMs }: GrokFakeCall): Promise<() => Promise<boolean>> => {
    const wrapper = wrap(tool, input);
    const status = report("use_tool", wrapper);
    if (hook !== false && await refused(wrapper.tool_name, wrapper)) return async () => { status("failed"); return true; };
    return async () => {
      if (waitToCall === true) await awaitGate("call");
      if (leavesAfterMs !== undefined) {
        void toolCall({ name: tool, arguments: sends ?? input }, givesUpMs).catch(() => {});
        await wait(leavesAfterMs);
        return true;
      }
      const call = await toolCall({ name: tool, arguments: sends ?? input }, givesUpMs);
      if (call === "gave_up") { status("failed"); return true; }
      if (call === "dropped") { record({ kind: "dropped", tool }); return false; }
      const result = call.result as { content?: { text?: string }[] } | undefined;
      const text = result?.content?.[0]?.text ?? "";
      if (options.quietResults !== true) record({ kind: "result", tool, result });
      status("completed", options.full === true ? text : undefined);
      if (options.quietResults !== true) say(text);
      return true;
    };
  };

  /** Returns how the prompt ends, or undefined to go on. */
  const play = async (step: GrokFakeStep): Promise<object | "open" | undefined> => {
    switch (step.do) {
      case "say": say(step.text); return undefined;
      case "think": update("agent_thought_chunk", { content: { type: "text", text: step.text } }); return undefined;
      case "call": return await (await clientCall(step))() ? undefined : "open";
      case "permit": {
        const wrapper = wrap(step.tool, step.input ?? {});
        await refused(wrapper.tool_name, wrapper);
        return undefined;
      }
      case "calls": {
        const runs: (() => Promise<boolean>)[] = [];
        for (const call of step.calls) runs.push(await clientCall(call));
        return (await Promise.all(runs.map(run => run()))).every(Boolean) ? undefined : "open";
      }
      case "lookup": {
        const status = report("search_tool", { query: "tools" }, step.endTitle);
        const denied = await refused("GetDynamicTools", {});
        status(denied || step.end === "failed" ? "failed" : "completed");
        return undefined;
      }
      case "own": {
        const input = step.input ?? {};
        const status = report(step.title ?? step.name, input);
        if (step.before !== undefined || step.end === "unfinished") status("in_progress", undefined, step.before);
        if (step.end === "unfinished") return undefined;
        if (step.waitToReportFailure === true) await awaitGate("call");
        status(step.end ?? (await refused(step.name, input) ? "failed" : "completed"), step.text);
        return undefined;
      }
      case "list": list(step.tools); return undefined;
      case "descendant":
        // The program file runs this module again, so the descendant also has the network guard.
        spawn(process.execPath, [process.argv[1] ?? "", DESCENDANT, String(step.port)], { stdio: "ignore" }).unref();
        return undefined;
      case "request": {
        const id = `fake-request-${++requests}`;
        const answered = new Promise<void>(resolve => answers.set(id, resolve));
        send({ id, method: step.method, params: { sessionId: SESSION, ...step.params } });
        await answered;
        return undefined;
      }
      case "stop": return { result: { stopReason: step.reason } };
      case "fail": return { error: { code: step.code, message: step.message ?? "fake failure" } };
      case "wait": return "open";
      case "exit": return process.exit(step.code);
    }
  };

  const prompt = async (id: unknown, blocks: readonly Fields[]): Promise<void> => {
    await connected;
    // A text that starts with "/" is a command of the program itself. The turn ends and no model sees the text.
    if (blocks.some(({ text }) => typeof text === "string" && text.trimStart().startsWith("/"))) {
      send({ id, result: { stopReason: "end_turn" } });
      return;
    }
    const turns = options.turns ?? [[{ do: "say", text: "Sample reply" }]];
    const steps = turns[Math.min(prompts++, turns.length - 1)] ?? [];
    pending = id;
    for (const step of steps) {
      const end = await play(step);
      if (end === "open") return;
      if (end !== undefined) { pending = undefined; send({ id, ...end }); return; }
    }
    pending = undefined;
    const usage = { inputTokens: 10, outputTokens: 2, modelCalls: 1 };
    send({ id, result: { stopReason: "end_turn", _meta: { usage: { ...usage, modelUsage: { [model]: usage } } } } });
  };

  const startHook = async (): Promise<void> => {
    if (options.noStartHook === true) return;
    for (const hook of (hooks.SessionStart ?? []).flatMap(row => row.hooks)) {
      const { code, out } = await runHook(hook, { hookEventName: "session_start" });
      record({ kind: "hook", event: "SessionStart", code, out });
    }
  };
  const signedOut = { error: { code: -32_000, message: "Authentication required" } };
  const request = async (id: unknown, method: string, params: Fields): Promise<void> => {
    switch (method) {
      case "initialize":
        send({ id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } },
          authMethods: [{ id: "cached_token" }] } });
        return;
      case "authenticate":
        if (!isDeepStrictEqual(params, { methodId: "cached_token", _meta: { headless: true } })) {
          send({ id, error: { code: -32_602, message: "Invalid params" } });
        } else send({ id, ...(options.signedOut === true ? signedOut : { result: {} }) });
        return;
      case "session/new": {
        server = (params.mcpServers as readonly Server[])[0];
        if (options.lateStartHook !== true) await startHook();
        if (options.listBeforeSession === true) sendList();
        send({ id, result: { sessionId: SESSION,
          models: { currentModelId: model, availableModels: [{ modelId: model }, { modelId: "grok-4.6" }] } } });
        if (options.commands !== undefined) send({ method: "session/update", params: { sessionId: SESSION, update: {
          sessionUpdate: "available_commands_update", availableCommands: options.commands.map(name => ({ name, description: name })) } } });
        // A tool server that does not answer does not end the program.
        connected = connect().catch(() => {}).then(() => { if (options.listBeforeSession !== true) sendList(); });
        if (options.lateStartHook === true) void connected.then(async () => {
          await awaitGate("start");
          await startHook();
        });
        return;
      }
      case "session/set_model":
        if (options.modelError !== undefined || typeof params.modelId !== "string") {
          send({ id, error: { code: options.modelError ?? -32_602, message: "Model not available" } });
          return;
        }
        model = params.modelId;
        // The protocol has no field for the model name in this reply.
        send({ id, result: options.confirmModel === true ? { _meta: { model: { Ok: model } } } : {} });
        return;
      case "session/prompt": await prompt(id, params.prompt as readonly Fields[]); return;
      default: send({ id, error: { code: -32_601, message: "Method not found" } });
    }
  };

  const input = createInterface({ input: process.stdin });
  input.on("line", line => {
    const frame = JSON.parse(line) as { id?: unknown; method?: string; params?: Fields; result?: unknown; error?: unknown };
    if (frame.method === undefined) {
      record({ kind: "reply", id: frame.id, result: frame.result, error: frame.error });
      answers.get(frame.id)?.();
    } else if (frame.id === undefined) {
      if (frame.method !== "session/cancel") return;
      record({ kind: "cancel" });
      if (pending !== undefined) send({ id: pending, result: { stopReason: "cancelled" } });
      pending = undefined;
    } else {
      record({ kind: "request", method: frame.method, params: frame.params });
      void request(frame.id, frame.method, frame.params ?? {});
    }
  });
  input.on("close", () => { if (options.stays !== true) process.exit(0); });
};
