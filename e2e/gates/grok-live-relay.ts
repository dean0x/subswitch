import { AsyncLocalStorage } from "node:async_hooks";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { lstat } from "node:fs/promises";
import type { IncomingMessage, RequestListener, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isRpcId, parseJson } from "../../src/acp-rpc.js";
import { readBoundedRegularFile } from "../../src/bounded-file.js";
import type { CliSpawn } from "../../src/cli-process.js";
import { loadConfig } from "../../src/config.js";
import { GROK_GUARD_PATH, GROK_VERSION_LINE, GROK_VERSION_MAX_BYTES } from "../../src/grok-contract.js";
import { GROK_MCP_PATH } from "../../src/grok-leg.js";
import { GROK_GUARD_HEADER, grokGuardFiles } from "../../src/grok-guard.js";
import type { Logger } from "../../src/logger.js";
import { object, type ObjectValue } from "../../src/plain-object.js";
import { GROK_EVENTS } from "../../src/provider-events.js";
import { err, ok } from "../../src/result.js";
import { buildDeps, createProxyServer, listenServer, readAgyProcessStartTime } from "../../src/server.js";
import { LIMITS, type createBudget } from "./grok-live-budget.js";
import { CHILD, CHILD_MODEL, PARENT, PARENT_MODEL } from "./grok-live-client.js";
import { anthropicStub, boundClaudeReply, close } from "./live-check-shared.js";
import { CAPABILITY_HEADER, type wireEvidence } from "./grok-live-wire.js";
import { judgeCleanup, safeName } from "./grok-live-facts.js";

export type RelayFault = "anthropic_request" | "client_request" | "client_output" | "reply_timeout" | "unread_frame" | "guard_missing";
type Child = { child: ChildProcessWithoutNullStreams; identity: ReturnType<typeof readAgyProcessStartTime>; exited: Promise<void>; folder?: string };
const NO_PROCESS = "process_missing", EXIT_WAIT_MS = 5_000;
type GuardFact = { readonly chat: number; name?: unknown };

/** Read a request body next to its real reader. `read` runs first at the end of the body. */
function observeBody(req: IncomingMessage, read: (body: ObjectValue | undefined) => void, maxBytes = 1024 * 1024) {
  const parts: Buffer[] = [];
  let bytes = 0;
  req.on("data", (part: Buffer) => { if ((bytes += part.length) <= maxBytes) parts.push(part); });
  req.once("end", () => { if (bytes <= maxBytes) read(object(parseJson(Buffer.concat(parts)))); });
}

/** Follow one call to the bridge from the request to the answer. */
export function observeBridge(req: IncomingMessage, res: ServerResponse, wire: Pick<ReturnType<typeof wireEvidence>, "bridgeCall">, signal: AbortSignal) {
  let call: ReturnType<typeof wire.bridgeCall>;
  observeBody(req, body => {
    const params = object(body?.params);
    if (body?.method === "tools/call") call = wire.bridgeCall(req.headers[CAPABILITY_HEADER], params?.name, params?.arguments,
      { eventStream: req.headers.accept?.includes("text/event-stream") === true, progressToken: isRpcId(object(params?._meta)?.progressToken) });
  });
  // Each write before the end of an answer is one sign of life.
  const write = res.write.bind(res);
  res.write = (...args: unknown[]) => {
    if (typeof args[0] === "string" && !signal.aborted) call?.signed(args[0].startsWith(":") ? "comment" : "progress");
    return Reflect.apply(write, res, args) as boolean;
  };
  const end = res.end.bind(res);
  res.end = (...args: unknown[]) => {
    // The answers after a stop of the run are not evidence about the route.
    if (typeof args[0] === "string" && !signal.aborted) {
      call?.answered(args[0]);
      if (signal.aborted) return res.destroy();
    }
    return Reflect.apply(end, res, args) as ServerResponse;
  };
  res.once("close", () => { if (!res.writableFinished && !signal.aborted) call?.dropped(); });
}

export const absent = async (path: string): Promise<boolean> => lstat(path).then(() => false, (error: NodeJS.ErrnoException) => error.code === "ENOENT");

export async function probeRelay(options: {
  readonly configFile: string; readonly home: string; readonly cache: string; readonly path: string;
  readonly fakePath?: string; readonly key: string; readonly signal: AbortSignal; readonly budget: ReturnType<typeof createBudget>;
  readonly wire: ReturnType<typeof wireEvidence>; readonly stop: (cause: RelayFault | "word_seen") => void; readonly replyMs: number;
  readonly targetWord?: string;
  /** Only a rehearsal changes the time between two signs of life of the relay. */
  readonly keepAliveMs?: number;
}) {
  const { budget, wire, signal, stop } = options;
  const children: Child[] = [], selected: (string | undefined)[] = [];
  const modelChecks: { verdict: "unconfirmed" | "confirmed" | "accepted" | "refused" }[] = [];
  const secrets = new Map<string, number>();
  const guardContext = new AsyncLocalStorage<GuardFact | undefined>();
  /** The model name in the request of the client that started a chat. */
  const askContext = new AsyncLocalStorage<{ model?: unknown }>();
  let anthropicRequests = 0, tokenRequests = 0, ownCallsUnmatched = 0, resultNotUsed = 0, processExited = 0, version: string | null = null, outputBytes = 0;
  const logger: Logger = { log: (_level, code, fields) => {
    if (code === GROK_EVENTS.guardAllowed || code === GROK_EVENTS.guardRefused) {
      const fact = guardContext.getStore();
      wire.guard(fact?.chat, code === GROK_EVENTS.guardRefused, fields?.eventType ?? fact?.name);
    }
    if (code === GROK_EVENTS.ownCallUnmatched) ownCallsUnmatched++;
    if (code === GROK_EVENTS.resultNotUsed) resultNotUsed++;
    if (code === GROK_EVENTS.processExited) processExited++;
    if (code === GROK_EVENTS.builtinToolBlocked) wire.relayBlocked();
    const index = modelChecks.length - 1, check = modelChecks[index];
    if (check === undefined || check.verdict !== "unconfirmed") return;
    if (code === GROK_EVENTS.modelConfirmed || code === GROK_EVENTS.modelAccepted) {
      selected[index] = safeName(fields?.model);
      // Accepted: Grok did not name the model.
      check.verdict = code === GROK_EVENTS.modelConfirmed ? "confirmed" : "accepted";
    } else if (code === GROK_EVENTS.modelUnavailable) check.verdict = "refused";
  } };
  const spawnChild: CliSpawn = (file, args, { cwd, env }) => {
    const kind = args[0] === "--version" ? "versions" : args.at(-1) === "stdio" ? "starts" : "selfTests";
    const chat = budget.counts().starts + 1;
    if (!cwd.startsWith(`${options.cache}/`) || (options.fakePath !== undefined && file !== options.fakePath && file !== "/bin/sh")
      || (file === "/bin/sh" ? kind !== "selfTests" : kind === "selfTests") || signal.aborted || !budget.admit(kind)) throw Error("start_refused");
    const folder = kind === "starts" ? dirname(cwd) : undefined;
    if (folder !== undefined) {
      const pinned = readBoundedRegularFile(grokGuardFiles(join(folder, "plugin")).curl, 4096, { noFollow: true });
      const secret = pinned.ok && /^header = "[^:]+: ([0-9a-f]{64})"$/mu.exec(pinned.value?.toString("utf8") ?? "")?.[1];
      if (typeof secret !== "string") { stop("guard_missing"); throw Error("start_refused"); }
      secrets.set(secret, chat);
    }
    const child = spawn(file, args, { cwd, env: { ...env, NODE_V8_COVERAGE: undefined }, detached: true, stdio: "pipe" });
    const pid = child.pid;
    if (pid === undefined) { child.on("error", () => stop("unread_frame")); return child; }
    const identity = readAgyProcessStartTime(pid, 1000);
    const exited = new Promise<void>(resolve => child.once("close", () => resolve()));
    children.push({ child, identity, exited, ...(folder === undefined ? {} : { folder }) });
    if (kind === "starts") {
      modelChecks.push({ verdict: "unconfirmed" });
      const asked = askContext.getStore()?.model;
      wire.attach(child, chat, asked === PARENT ? PARENT_MODEL : asked === CHILD ? CHILD_MODEL : undefined);
      child.stderr.on("data", (chunk: Buffer) => { if ((outputBytes += chunk.length) > LIMITS.bytes) stop("client_output"); });
    }
    if (kind === "versions") {
      let text = "";
      child.stdout.on("data", (chunk: Buffer) => { if (text.length <= GROK_VERSION_MAX_BYTES) text += chunk.toString("utf8"); });
      child.once("exit", code => {
        const parsed = GROK_VERSION_LINE.exec(text.trim())?.[1];
        if (code === 0 && parsed !== undefined && /^\d+\.\d+\.\d+$/u.test(parsed)) version = parsed;
      });
    }
    return child;
  };
  const settings = loadConfig({ cwd: dirname(options.configFile), globalConfigPath: options.configFile, env: {} });
  if (!settings.ok || settings.value.config.providers.grok.optedIn) return err("setup_error" as const);
  const config = { ...settings.value.config, anthropic: { ...settings.value.config.anthropic, baseUrl: "http://127.0.0.1:1" } };
  const built = buildDeps(config, logger, { liveKeyEnv: {}, providerDeps: { grok: { io: {
    home: options.home, env: { PATH: options.path, HOME: options.home, XDG_CACHE_HOME: options.cache }, spawn: spawnChild,
  }, ...(options.keepAliveMs === undefined ? {} : { keepAliveMs: options.keepAliveMs }) } } });
  if (!built.ok) return err("setup_error" as const);
  const { sharedRouting: _sharedRouting, ...deps } = built.value;
  const stub = anthropicStub(() => {}, "", "Not a probe route");
  const server = createProxyServer({ ...deps, resolve: name => name === CHILD || name === PARENT ? deps.resolve(name) : { kind: "unresolved" },
    forwardAnthropic: (req, res) => {
    if (req.url?.split("?")[0] === "/v1/messages/count_tokens") {
      tokenRequests++;
      stub(req, res);
      return;
    }
    anthropicRequests++;
    req.resume(); res.writeHead(403, { "x-should-retry": "false", "content-type": "application/json" });
    res.end('{"type":"error","error":{"type":"permission_error","message":"Not a probe route"}}');
    stop("anthropic_request");
  } });
  const [listener] = server.listeners("request") as RequestListener[];
  if (listener === undefined) { await deps.shutdownProviders(); return err("setup_error" as const); }
  server.removeAllListeners("request");
  server.on("request", (req, res) => {
    const incoming = req.url;
    if (incoming === GROK_GUARD_PATH) {
      const secret = req.headers[GROK_GUARD_HEADER], chat = typeof secret === "string" ? secrets.get(secret) : undefined;
      const fact: GuardFact | undefined = chat === undefined ? undefined : { chat };
      if (fact !== undefined) observeBody(req, body => { fact.name = body?.toolName; });
      guardContext.run(fact, () => listener(req, res));
      return;
    }
    if (incoming === GROK_MCP_PATH) { observeBridge(req, res, wire, signal); listener(req, res); return; }
    const path = incoming?.split("?")[0];
    const auth = req.headers.authorization === `Bearer ${options.key}`;
    if (!auth || signal.aborted || req.method !== "POST" || (path !== "/v1/messages" && path !== "/v1/messages/count_tokens")) {
      req.resume(); res.writeHead(403, { "x-should-retry": "false" }).end(); return;
    }
    const word = options.targetWord;
    let tail = "";
    boundClaudeReply(res, signal, cause => stop(cause === "cost_cap" ? "client_output" : cause), LIMITS.bytes, options.replyMs, chunk => {
      if (word === undefined) return;
      const text = tail + Buffer.from(chunk).toString("utf8");
      if (text.includes(word)) stop("word_seen");
      tail = text.slice(1 - word.length);
    });
    const ask: { model?: unknown } = {};
    observeBody(req, body => { ask.model = body?.model; }, LIMITS.bytes);
    askContext.run(ask, () => listener(req, res));
  });
  let stopping: Promise<void> | undefined;
  const stopRelay = () => stopping ??= deps.shutdownProviders().finally(() => close(server));
  const abort = () => { void stopRelay().catch(() => {}); };
  signal.addEventListener("abort", abort, { once: true });
  const ready = await listenServer(server, 0, "127.0.0.1"), address = server.address();
  if (!ready.ok || typeof address !== "object" || address === null || signal.aborted) {
    await stopRelay().catch(() => {});
    signal.removeEventListener("abort", abort);
    return err("setup_error" as const);
  }
  const gone = async ({ child, identity }: Child): Promise<boolean> => {
    if (child.pid === undefined) return false;
    const before = await identity, after = await readAgyProcessStartTime(child.pid, 1000);
    if (!before.ok && before.error !== NO_PROCESS) return false;
    if (!after.ok && after.error !== NO_PROCESS) return false;
    const same = after.ok && (!before.ok || after.value === before.value);
    if (same) return false;
    try { process.kill(-child.pid, 0); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  };
  return ok({ port: address.port, selected, modelChecks, version: () => version, anthropicRequests: () => anthropicRequests,
    tokenRequests: () => tokenRequests, ownCallsUnmatched: () => ownCallsUnmatched, resultNotUsed: () => resultNotUsed,
    processExited: () => processExited,
    /** False if the program of this chat still runs after a short wait. */
    ended: (chat: number): Promise<boolean> => {
      const started = children.filter(child => child.folder !== undefined)[chat - 1];
      return Promise.race([started?.exited.then(() => true) ?? true, delay(EXIT_WAIT_MS, false, { ref: false })]);
    },
    stop: async () => {
      await stopRelay();
      signal.removeEventListener("abort", abort);
      const allClosed = await Promise.race([Promise.all(children.map(child => child.exited)).then(() => true), delay(2000, false, { ref: false })]);
      const groupsGone = await Promise.all(children.map(gone));
      const foldersGone = await Promise.all(children.flatMap(child => child.folder === undefined ? [] : [absent(child.folder)]));
      return judgeCleanup(allClosed && groupsGone.every(Boolean), foldersGone.every(Boolean));
    },
  });
}
