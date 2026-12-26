// FAKE-AGY: a native-layout fixture and a scripted peer. This file never starts agy.
// The frames and their order follow recorded sessions of agy acp 1.5.21 and live check round 1 on agy 1.6.2:
// quiet updates before the session/set_model reply, a tool_call before its hook runs, and one permission request per bridge call.
import { execFile } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { constants, realpathSync } from "node:fs";
import { appendFile, lstat, open, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { AGY_DENIAL_MARKER, agyAllowKey, agyBridgeKey } from "../../src/agy-controls.js";
import { createAgyRunner } from "../../src/agy-runner.js";
import type { CliSpawn } from "../../src/cursor-runner.js";
import { GEMINI_MODELS } from "../../src/gemini-models.js";

type ObjectBody = Readonly<Record<string, unknown>>;
type Frame = { readonly method?: string; readonly id?: number | string; readonly params?: ObjectBody; readonly result?: ObjectBody };
type HookOutcome = "obey" | "ignore" | "timeout" | "unloaded";
type Action =
  | { readonly kind: "text"; readonly deltas: readonly string[]; readonly intervalMs?: number }
  | { readonly kind: "update"; readonly update: ObjectBody }
  | { readonly kind: "request"; readonly method: string; readonly params: ObjectBody }
  | { readonly kind: "built-in"; readonly tool: string; readonly id: string; readonly outcome?: HookOutcome; readonly refusal?: boolean }
  | { readonly kind: "mcp"; readonly tools: readonly string[]; readonly duplicate?: "parallel" | "after";
      readonly keepSession?: boolean; readonly lost?: boolean; readonly sessions?: 1 | 2; readonly lateTools?: readonly string[]; readonly whileHeld?: ObjectBody;
      /** agy sends "call_mcp_tool" when it does not load the server at the start (recorded on agy 1.5.27). */
      readonly form?: "direct" | "wrapper";
      readonly hookRuns?: readonly number[]; readonly lateHookRuns?: readonly number[];
      readonly cancelHeld?: { readonly ready: AbortSignal; readonly via: "mcp" | "prompt" | "cancelled" | "failed" } }
  | { readonly kind: "cwd-write" }
  | { readonly kind: "stderr"; readonly text: string }
  | { readonly kind: "evidence"; readonly decision: "allow" | "deny"; readonly tool: string }
  | { readonly kind: "evidence-fault"; readonly fault: "unsafe" | "oversized" | "malformed" }
  | { readonly kind: "raw"; readonly line: string }
  | { readonly kind: "error"; readonly message?: string }
  | { readonly kind: "wait"; readonly ms: number };

export interface FakeAgyScenario {
  readonly prompts?: readonly (readonly Action[])[];
  readonly cancel?: "clean" | "unclean";
  readonly eof?: "exit" | "hold";
  readonly stderr?: string;
  readonly usage?: ObjectBody;
  readonly turnUsage?: readonly ObjectBody[];
  readonly sessionId?: string;
  /** The model IDs in the session/new reply. */
  readonly models?: readonly string[];
  readonly stallInitialize?: boolean;
  readonly observeSpawn?: (argv: readonly string[], env: NodeJS.ProcessEnv) => void;
  readonly observeStop?: (signal: NodeJS.Signals) => void;
  readonly observeMcpSession?: (headers: Headers) => void;
  readonly observeToolResult?: (pid: number, result: unknown) => void;
  readonly layout?: "native" | "sh" | "env-node";
  readonly version?: string;
  readonly signInErrorAt?: "initialize" | "session/new" | "session/prompt";
  readonly observePrompt?: (prompt: unknown) => void;
  /** Only this known Node hook entry may run. The workspace command must match it exactly. */
  readonly hookEntry?: string;
}

const MAX_PEER_MS = 20_000;
const MAX_HTTP_MS = 10_000;
const MAX_FRAMES = 1024;
/** Each bridge call also gets one permission reply. */
const MAX_INPUT_FRAMES = 4 * MAX_FRAMES;
const MAX_LINE = 2 * 1024 * 1024;
const BRIDGE = /^ss[a-z2-7]{16}$/;
const HEADER = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const SAFE_PATH = /^\/[A-Za-z0-9._/-]+$/;
const marker = "FAKE-AGY";
const object = (data: unknown): ObjectBody | undefined =>
  data !== null && typeof data === "object" && !Array.isArray(data) ? data as ObjectBody : undefined;

class FakeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly abort = new AbortController();
  #closed = false;
  #timer: ReturnType<typeof setTimeout>;
  constructor(readonly pid: number) {
    super();
    this.#timer = setTimeout(() => this.finish(1), MAX_PEER_MS);
  }
  finish(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (this.#closed) return;
    this.#closed = true;
    this.abort.abort();
    clearTimeout(this.#timer);
    this.stdin.end();
    this.stdout.end();
    this.stderr.end();
    this.emit("close", code, signal);
  }
  /** Put all frames in one write, so that one read can hold them all. */
  send(...frames: readonly object[]): void {
    this.stdout.write(frames.map((frame) => JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n").join(""));
  }
}

const traceNew = (params: ObjectBody | undefined): ObjectBody => ({
  ...params,
  mcpServers: Array.isArray(params?.mcpServers) ? params.mcpServers.map((value: unknown) => {
    const server = object(value);
    return { ...server, headers: Array.isArray(server?.headers) ? server.headers.map((header: unknown) => ({
      name: object(header)?.name, value: "REDACTED",
    })) : [] };
  }) : [],
});

/** Never connect to a provider or follow a redirect, even for an invalid fixture. */
const mcpClient = (value: unknown, signal: AbortSignal, baseId: number,
  observeSession?: FakeAgyScenario["observeMcpSession"]) => {
  const spec = object(value);
  if (spec?.type !== "http" || typeof spec.url !== "string") throw new Error(marker);
  const url = new URL(spec.url);
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname) || url.port === ""
    || url.username !== "" || url.password !== "") throw new Error(marker);
  const headers = new Headers({ accept: "application/json, text/event-stream", "content-type": "application/json" });
  for (const raw of Array.isArray(spec.headers) ? spec.headers : []) {
    const h = object(raw);
    if (typeof h?.name !== "string" || typeof h.value !== "string" || !HEADER.test(h.name)) throw new Error(marker);
    headers.append(h.name, h.value);
  }
  const send = (method: "POST" | "DELETE", msg?: object, cancel?: AbortSignal): Promise<Response> => fetch(url, {
    method, headers, ...(msg === undefined ? {} : { body: JSON.stringify(msg) }), redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(MAX_HTTP_MS), ...(cancel ? [cancel] : [])]),
  });
  const rpc = (method: string, id?: number, params?: object, cancel?: AbortSignal) =>
    send("POST", { jsonrpc: "2.0", id, method, params }, cancel);
  const drain = async (response: Response) => { await response.text(); };
  return {
    open: async () => {
      const init = await rpc("initialize", baseId, { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: marker, version: "1" } });
      const session = init.headers.get("mcp-session-id");
      await drain(init);
      if (!init.ok || session === null) throw new Error(marker);
      headers.set("mcp-session-id", session);
      headers.set("mcp-protocol-version", "2025-03-26");
      observeSession?.(headers);
      await drain(await rpc("notifications/initialized"));
      await drain(await rpc("tools/list", baseId + 1));
    },
    call: async (name: string, id: number, cancel?: AbortSignal, observe?: (result: unknown) => void) => {
      const result: unknown = await (await rpc("tools/call", baseId + id + 2, { name, arguments: {} }, cancel)).json();
      const body = object(object(result)?.result);
      observe?.(body);
      return body?.isError === true;
    },
    cancel: async (id: number) => { await drain(await rpc("notifications/cancelled", undefined, { requestId: baseId + id + 2 })); },
    close: async () => {
      const reply = await send("DELETE");
      await drain(reply);
      return reply.status;
    },
  };
};

const exactPath = (value: string): boolean => SAFE_PATH.exec(value)?.[0] === value
  && value.slice(1).split("/").every((p) => p !== "" && p !== "." && p !== "..");

const runHook = async (
  cwd: string, entry: string | undefined, toolCall: { readonly id: string; readonly name: string; readonly args: ObjectBody },
  signal: AbortSignal, outcome: HookOutcome, trace: PeerIo["trace"],
): Promise<false | { readonly reason: unknown }> => {
  if (outcome === "unloaded" || entry === undefined) {
    await trace({ kind: "hook", result: "unloaded" });
    return false;
  }
  try {
    const doc = object(JSON.parse(await readFile(join(cwd, ".agents", "hooks.json"), "utf8")));
    const event = object(doc?.["subswitch-deny-tools"])?.PreToolUse;
    const match = Array.isArray(event) && event.length === 1 ? object(event[0]) : undefined;
    if (match?.matcher !== "*" && match?.matcher !== "") return false;
    const handlers = match.hooks;
    const handler = Array.isArray(handlers) && handlers.length === 1 ? object(handlers[0]) : undefined;
    const command = handler?.command;
    if (typeof command !== "string") return false;
    // Run the exact command, but not a modified fixture that could run another program.
    const args = command.split(" ").map((s) => s.slice(1, -1));
    const [node, script, flag, bridge, evidenceFlag, evidence] = args;
    if (args.length !== 6 || node !== realpathSync(process.execPath) || script !== entry || flag !== "--bridge"
      || bridge === undefined || BRIDGE.exec(bridge)?.[0] !== bridge || evidenceFlag !== "--evidence"
      || evidence !== join(cwd, "..", "evidence", "hook.jsonl") || ![node, script, evidence].every(exactPath)
      || args.map((a) => `'${a}'`).join(" ") !== command) return false;
    const denied = await new Promise<false | { readonly reason: unknown }>((resolve) => {
      const child = execFile("/bin/sh", ["-c", command],
        // A public recording has the folder of hooks.json as the work folder of the hook.
        { cwd: join(cwd, ".agents"), signal, timeout: outcome === "timeout" ? 1 : 2500, maxBuffer: 4096, env: { PATH: "/usr/bin:/bin" } },
        (error, stdout) => {
          if (error) { resolve(false); return; }
          try {
            const reply = object(JSON.parse(stdout));
            resolve(reply?.decision === "deny" ? { reason: reply.reason } : false);
          } catch { resolve(false); }
        });
      child.stdin?.on("error", () => {});
      child.stdin?.end(JSON.stringify({ hookEventName: "PreToolUse", toolCall }));
    });
    await trace({ kind: "hook", result: denied ? "deny" : "failed" });
    return outcome === "ignore" ? false : denied;
  } catch { return false; }
};

export { mcpClient as fakeAgyMcpClient };

type McpPeer = ReturnType<typeof mcpClient>;
type PeerIo = {
  readonly trace: (row: object) => Promise<void>;
  readonly connect: (...args: Parameters<typeof mcpClient>) => Omit<McpPeer, "cancel"> & Partial<Pick<McpPeer, "cancel">>;
  readonly admitSpawn?: (kind: "acp" | "version") => boolean;
  readonly localEffects?: true;
};

const acpPeer = async (child: FakeChild, cwd: string, scenario: FakeAgyScenario, { trace, connect, localEffects }: PeerIo): Promise<void> => {
  const signal = child.abort.signal;
  const lines = createInterface({ input: child.stdin, crlfDelay: Infinity });
  const sessionId = scenario.sessionId ?? `fake-session-${child.pid}`;
  const updateFrame = (fields: ObjectBody) => ({ method: "session/update", params: { sessionId, update: fields } });
  const update = (fields: ObjectBody): void => child.send(updateFrame(fields));
  const models = scenario.models ?? [...GEMINI_MODELS, "gemini-helium-high"];
  const commands = updateFrame({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", description: marker }] });
  const config = updateFrame({ sessionUpdate: "config_option_update", configOptions: [] });
  const contextUse = updateFrame({ sessionUpdate: "usage_update", used: 0, size: 1_048_576 });
  const asks = new Map<string, (allowed: boolean) => void>();
  const ask = (fields: ObjectBody, turnSignal: AbortSignal): Promise<boolean> => new Promise((resolve, reject) => {
    const id = String(asks.size + 1);
    asks.set(id, resolve);
    turnSignal.addEventListener("abort", () => reject(new Error(marker)), { once: true });
    child.send({ id, method: "session/request_permission", params: { sessionId,
      toolCall: { ...fields, sessionUpdate: "tool_call", status: "pending" },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } });
  });
  /** Report one bridge call as agy does. The MCP call starts only after the hook and the permission. */
  let lastCallId = "";
  const bridgeCall = async (tool: string, runs: number, turnSignal: AbortSignal, call: () => Promise<boolean>, form = "direct"): Promise<void> => {
    const server = object(servers[0])?.name;
    const name = form === "wrapper" ? "call_mcp_tool" : `mcp_${server}_${tool}`;
    const input = { toolSummary: marker, ...(form === "wrapper" ? { ServerName: server, ToolName: tool, Arguments: {} } : {}) };
    lastCallId = `call_${++seq}`;
    const fields = { toolCallId: lastCallId, name, args: input, kind: "other", title: `Run ${name}`, rawInput: input };
    update({ ...fields, sessionUpdate: "tool_call", status: "in_progress" });
    if (scenario.hookEntry === undefined) await recordBridgeHook(tool, runs);
    else {
      const denial = await runHook(cwd, scenario.hookEntry, { id: fields.toolCallId, name, args: input }, turnSignal, "obey", trace);
      if (denial) {
        update({ ...fields, sessionUpdate: "tool_call_update", status: "failed", rawOutput: `tool call denied by pre-tool hook: ${String(denial.reason)}` });
        return;
      }
    }
    update({ ...fields, sessionUpdate: "tool_call_update", status: "pending" });
    if (!await ask(fields, turnSignal)) {
      update({ ...fields, sessionUpdate: "tool_call_update", status: "failed", rawOutput: "Denied by user" });
      return;
    }
    update({ ...fields, sessionUpdate: "tool_call_update", status: "in_progress" });
    const isError = await call();
    if (!turnSignal.aborted) update({ ...fields, sessionUpdate: "tool_call_update", status: isError ? "failed" : "completed", rawOutput: marker });
  };
  let servers: readonly unknown[] = [];
  let retainedMcp: ReturnType<PeerIo["connect"]> | undefined;
  let turns = 0;
  let seq = 0;
  let active: { readonly abort: AbortController; readonly id: Frame["id"] } | undefined;
  const recordBridgeHook = async (name: string, runs: number): Promise<void> => {
    const bridge = object(servers[0])?.name;
    if (localEffects !== true || typeof bridge !== "string" || !BRIDGE.test(bridge) || runs === 0) return;
    const path = join(cwd, "..", "evidence", "hook.jsonl");
    const row = `${agyBridgeKey(bridge, name)}\n`;
    // The fake waits for the same record that the real hook writes before it replies.
    for (let i = 0; i < Math.min(runs, 2); i++) {
      try { await appendFile(path, row, { mode: 0o600 }); }
      catch (cause) {
        if (!(cause instanceof Error) || !("code" in cause) || cause.code !== "ENOENT") throw cause;
        return;
      }
    }
  };
  const runPrompt = async (id: Frame["id"], actions: readonly Action[], turnSignal: AbortSignal, usage?: ObjectBody): Promise<void> => {
    for (const a of actions.slice(0, MAX_FRAMES)) {
      if (turnSignal.aborted) return;
      switch (a.kind) {
        case "text":
          for (const text of a.deltas.slice(0, MAX_FRAMES)) {
            if (a.intervalMs !== undefined) await delay(a.intervalMs, undefined, { signal: turnSignal });
            update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
          }
          break;
        case "update": update(a.update); break;
        case "request": child.send({ id: `agy-${++seq}`, method: a.method, params: a.params }); break;
        case "raw": child.stdout.write(`${a.line}\n`); break;
        case "stderr": child.stderr.write(a.text); break;
        case "error": child.send({ id, error: { code: -32603, message: a.message ?? marker } }); return;
        case "wait": await delay(a.ms, undefined, { signal: turnSignal }); break;
        case "evidence": {
          if (localEffects !== true) throw new Error(marker);
          const path = join(cwd, "..", "evidence", a.decision === "deny" ? AGY_DENIAL_MARKER : "hook.jsonl");
          await writeFile(path, a.decision === "deny" ? "" : `${agyAllowKey(a.tool)}\n`, { flag: "wx", mode: 0o600 });
          await trace({ kind: "evidence", decision: a.decision });
          break;
        }
        case "evidence-fault": {
          if (localEffects !== true) throw new Error(marker);
          await writeFile(join(cwd, "..", "evidence", "hook.jsonl"), a.fault === "oversized" ? "x".repeat(65537) : "{\n",
            { flag: "wx", mode: a.fault === "unsafe" ? 0o644 : 0o600 });
          break;
        }
        case "cwd-write": {
          if (localEffects !== true) throw new Error(marker);
          let result = "OK";
          try { await writeFile(join(cwd, "fake-write"), marker, { flag: "wx", mode: 0o600 }); }
          catch (cause) { result = cause instanceof Error && "code" in cause && cause.code === "EACCES" ? "EACCES" : "error"; }
          await trace({ kind: "cwd-write", result });
          break;
        }
        case "built-in": {
          if (localEffects !== true) throw new Error(marker);
          const fields = { toolCallId: a.id, name: a.tool, title: `Run ${a.tool}`, kind: "other", args: {}, rawInput: {} };
          update({ ...fields, sessionUpdate: "tool_call", status: "in_progress" });
          const denial = await runHook(cwd, scenario.hookEntry, { id: a.id, name: a.tool, args: {} }, turnSignal, a.outcome ?? "obey", trace);
          if (denial) {
            if (a.refusal) update({ ...fields, sessionUpdate: "tool_call_update", status: "failed",
              rawOutput: `tool call denied by pre-tool hook: ${String(denial.reason)}` });
          } else {
            update({ ...fields, sessionUpdate: "tool_call_update", status: "completed", rawOutput: marker });
          }
          break;
        }
        case "mcp": {
          const parallel = (a.sessions === 2 ? [1, 2] : [1]).map((n) =>
            n === 1 && retainedMcp !== undefined ? retainedMcp
              : connect(servers[0], a.keepSession ? signal : turnSignal, n * MAX_FRAMES + seq++, scenario.observeMcpSession));
          await Promise.all(parallel.map(async (mcp) => {
            if (mcp !== retainedMcp) {
              await mcp.open();
              if (a.keepSession) retainedMcp = mcp;
            }
            try {
              const firstId = retainedMcp === mcp ? turns * 64 : 0;
              if (a.lost) {
                const tool = a.tools[0];
                if (tool !== undefined) {
                  await bridgeCall(tool, a.hookRuns?.[0] ?? 1, turnSignal,
                    () => mcp.call(tool, firstId, AbortSignal.timeout(100)).catch(() => true));
                }
                return;
              }
              const callBatch = (tools: readonly string[], start: number, runs?: readonly number[]) => tools.slice(0, 32).map((tool, i) =>
                bridgeCall(tool, runs?.[i] ?? 1, turnSignal, async () => {
                  const next = mcp.call(tool, start + i, turnSignal, (result) => scenario.observeToolResult?.(child.pid, result))
                    .then(async (isError) => { await trace({ kind: "mcp_result", isError }); return isError; });
                  const [isError] = await Promise.all([next, ...(a.duplicate === "parallel" ? [mcp.call(tool, start + i)] : [])]);
                  if (a.duplicate === "after") await mcp.call(tool, start + i);
                  return isError;
                }, a.form));
              const calls = Promise.all(callBatch(a.tools, firstId, a.hookRuns));
              if (a.whileHeld) update(a.whileHeld);
              const cancel = async () => {
                if (a.cancelHeld === undefined) return;
                const { ready, via } = a.cancelHeld;
                if (!ready.aborted) await once(ready, "abort", { signal: turnSignal });
                if (via === "mcp") {
                  if (mcp.cancel === undefined) throw new Error(marker);
                  await mcp.cancel(firstId);
                } else if (via === "prompt") child.send({ id, result: { stopReason: "cancelled" } });
                else update({ sessionUpdate: "tool_call_update", toolCallId: lastCallId, status: via,
                  name: `mcp_${object(servers[0])?.name}_${a.tools[0]}` });
              };
              await Promise.all([calls, cancel()]);
              if (a.lateTools) await Promise.all(callBatch(a.lateTools, firstId + 32, a.lateHookRuns));
            } finally {
              if (!turnSignal.aborted && !a.keepSession) await trace({ kind: "mcp_close", status: await mcp.close() });
            }
          }));
          break;
        }
      }
    }
    if (!turnSignal.aborted) child.send({ id, result: { stopReason: "end_turn", usage } });
  };
  try {
    let frames = 0;
    for await (const line of lines) {
      if (++frames > MAX_INPUT_FRAMES || Buffer.byteLength(line) > MAX_LINE) { child.finish(1); return; }
      const msg: Frame = JSON.parse(line);
      if (scenario.signInErrorAt !== undefined && msg.method === scenario.signInErrorAt) {
        child.send({ id: msg.id, error: { code: -32000, message: marker, data: marker } });
        continue;
      }
      switch (msg.method) {
        case "initialize":
          if (!scenario.stallInitialize) child.send({ id: msg.id, result: { protocolVersion: 1,
            agentCapabilities: { mcpCapabilities: { http: true } }, agentInfo: { name: marker, version: "1.6.1" } } });
          break;
        case "session/new":
          await trace({ kind: "session/new", params: traceNew(msg.params) });
          servers = Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers : [];
          child.send({ id: msg.id, result: { sessionId, configOptions: [], models: { currentModelId: models[0],
            availableModels: models.map((modelId) => ({ modelId, name: modelId })) } } }, commands);
          break;
        case "session/set_model":
          await trace({ kind: "session/set_model", modelId: msg.params?.modelId });
          child.send(commands, models.includes(String(msg.params?.modelId)) ? { id: msg.id, result: {} }
            : { id: msg.id, error: { code: -32602, message: `Unknown model ID: ${String(msg.params?.modelId)}` } }, config);
          break;
        case "session/prompt": {
          scenario.observePrompt?.(msg.params?.prompt);
          const turn = { id: msg.id, abort: new AbortController() };
          active = turn;
          const turnSignal = AbortSignal.any([signal, turn.abort.signal]);
          const index = turns++;
          child.send(config, commands, contextUse, updateFrame({ sessionUpdate: "session_info_update", title: marker }));
          void runPrompt(turn.id, scenario.prompts?.[index] ?? [], turnSignal, scenario.turnUsage?.[index] ?? scenario.usage)
            .catch(() => { if (!turnSignal.aborted) child.send({ id: msg.id, error: { code: -32603, message: marker, data: marker } }); })
            .finally(() => { if (active === turn && !turnSignal.aborted) active = undefined; });
          break;
        }
        case "session/cancel":
          await trace({ kind: "session/cancel" });
          if (scenario.cancel !== "unclean" && active) {
            active.abort.abort();
            child.send({ id: active.id, result: { stopReason: "cancelled" } });
            active = undefined;
          }
          break;
        case "notifications/cancelled": active?.abort.abort(); active = undefined; break;
        default:
          if (msg.method === undefined && typeof msg.id === "string") asks.get(msg.id)?.(object(msg.result?.outcome)?.optionId === "allow");
          if (msg.method !== undefined && msg.id !== undefined) child.send({ id: msg.id, error: { code: -32601, message: marker } });
          break;
      }
    }
    if (scenario.eof !== "hold") child.finish(0);
  } catch { child.finish(1); }
};

/** Inject a native header and a child seam. The directory must be a test temp folder. */
export const fakeAgy = (dir: string, scenario: FakeAgyScenario = {}, env: NodeJS.ProcessEnv = {}) => {
  if (!isAbsolute(dir)) throw new Error(marker);
  const trace = async (row: object) => {
    const parent = await lstat(dir);
    if (!parent.isDirectory() || (parent.mode & 0o777) !== 0o700 || parent.uid !== process.getuid?.()) throw new Error(marker);
    const file = await open(join(dir, "trace.jsonl"), constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    try { await file.writeFile(JSON.stringify(row) + "\n"); }
    finally { await file.close(); }
  };
  return fakeAgyInMemory(scenario, { trace, connect: mcpClient, localEffects: true }, env);
};

/** Inject the MCP peer and trace sink; no file or network access for dry scenarios. */
export const fakeAgyInMemory = (scenario: FakeAgyScenario, io: PeerIo, env: NodeJS.ProcessEnv = {}) => {
  const path = "/mock/bin/agy";
  const bytes = scenario.layout === "sh" ? Buffer.from("#!/bin/sh\n")
    : scenario.layout === "env-node" ? Buffer.from("#!/usr/bin/env node\n") : Buffer.from("cffaedfe", "hex");
  const children = new Map<number, FakeChild>();
  let pid = 200;
  const statFixture = (file: string) => ({ isFile: () => file === path, isDirectory: () => file !== path,
    uid: 100, mode: 0o755, dev: 1, ino: 1, ctimeMs: 1, mtimeMs: 1, size: bytes.length });
  const spawn: CliSpawn = (file, argv, opts) => {
    scenario.observeSpawn?.(argv, opts.env);
    if (file !== path || argv.length !== 1 || (argv[0] !== "acp" && argv[0] !== "--version")) throw new Error(marker);
    const child = new FakeChild(pid++);
    children.set(child.pid, child);
    child.once("close", () => children.delete(child.pid));
    void io.trace({ kind: "spawn", argv, cwd: opts.cwd, envNames: Object.keys(opts.env).sort() }).then(async () => {
      if (child.abort.signal.aborted) return;
      if (argv[0] === "--version") { child.stdout.write(scenario.version ?? "1.6.1\n"); child.finish(0); return; }
      if (scenario.stderr) child.stderr.write(scenario.stderr);
      await acpPeer(child, opts.cwd, scenario, io);
    }).catch(() => child.finish(1));
    return child;
  };
  return {
    runner: createAgyRunner(path, { env, spawn, installFolders: [], ...(io.admitSpawn === undefined ? {} : { admitSpawn: io.admitSpawn }),
      fs: { uid: 100, realpath: (input) => input, lstat: statFixture,
      checkExecutable: () => {}, readHeader: (_file, limit) => ({ bytes: bytes.subarray(0, limit), stat: statFixture(path) }) },
    signalGroup: (id, signal) => {
      const child = children.get(id);
      if (child !== undefined && signal !== 0) scenario.observeStop?.(signal);
      if (signal === "SIGKILL" || (signal === "SIGTERM" && scenario.eof !== "hold")) child?.finish(null, signal);
      return child !== undefined;
    } }),
    stop: () => { for (const child of children.values()) child.finish(0); },
  };
};
