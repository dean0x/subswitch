import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { ACP_FIXED_LIMITS } from "./acp-limits.js";
import { isBridgeName, isRpcId, isToolName, parseRpc, rpcError, rpcResult,
  type McpHttpServer, type McpTool, type McpToolResult, type RpcId } from "./acp-rpc.js";
import { object, type ObjectValue } from "./plain-object.js";
import { drainRejectedUpload } from "./provider-transport.js";
import { err, ok, type Result } from "./result.js";
import { SUBSWITCH_VERSION } from "./version.js";

const SESSION = "mcp-session-id";
const MCP_VERSIONS = ["2025-03-26", "2025-06-18", "2025-11-25"] as const;
const MAX_BINDINGS = 16;
const BODY_TIMEOUT_MS = 10_000;
const TOKEN = /^[a-zA-Z0-9_-]{43}$/u;

type AcpBridgeError = "late_tool_call" | "too_many_tool_calls" | "process_exited" | "result_not_used";

export interface AcpBridgeCall {
  readonly name: string;
  readonly input: ObjectValue;
  readonly session: object;
  readonly requestId: RpcId;
  readonly isOpen: () => boolean;
  readonly answer: (result: McpToolResult) => boolean;
}

/** The owner returns the same turn object from setup to the end of one ACP prompt. */
export interface AcpBridgeTurn<E extends string = never> {
  readonly callBudget?: { bridgeCalls: number };
  readonly tools: readonly McpTool[];
  readonly callWindow: () => "not_started" | "open" | "closed";
  readonly hold: (call: AcpBridgeCall) => Result<void, E | AcpBridgeError>;
  readonly lost: (call: AcpBridgeCall, expired: boolean) => void;
  readonly fail: (error: E | AcpBridgeError) => void;
}

export interface AcpBridgeOwner<E extends string> {
  readonly port: number;
  readonly bridgeName: string;
  readonly process: { readonly exited: Promise<unknown> };
  readonly conversationId: string;
  readonly maxHeldCalls: number;
  readonly maxTurnCalls: number;
  readonly holdTimeoutMs: number;
  readonly currentTurn: () => AcpBridgeTurn<E> | undefined;
}

interface AcpBridgeOptions {
  readonly path: string;
  readonly capabilityHeader: string;
  readonly requestRefused: string;
  readonly callRefused: string;
  readonly methodNotFound: string;
  /** A held call answers as an event stream and sends a sign of life at this interval. Without it, it sends nothing. */
  readonly keepAliveMs?: number;
}

interface HeldPost {
  readonly settleLost: () => boolean;
  readonly notifyLost: (expired: boolean) => void;
}

interface Binding<E extends string> {
  readonly owner: AcpBridgeOwner<E>;
  readonly capability: Buffer;
  readonly sessionOwner: object;
  readonly lifecycle: AbortController;
  readonly held: Map<RpcId, HeldPost>;
  readonly reserved: Set<RpcId>;
  open: number;
  session?: Buffer;
  turn?: AcpBridgeTurn<E>;
}

const token = (value: string | string[] | undefined): Buffer | undefined =>
  typeof value === "string" && TOKEN.exec(value)?.[0] === value ? Buffer.from(value, "ascii") : undefined;

const sseEvent = (message: object): string => `event: message\ndata: ${JSON.stringify(message)}\n\n`;

const answer = (res: ServerResponse, status: number, body?: object, headers: Record<string, string> = {}): void => {
  if (res.destroyed) return;
  // A held call can have an open event stream. Its answer is the last event.
  if (res.headersSent) { res.end(body === undefined ? undefined : sseEvent(body)); return; }
  // Keep the response headers visible to local observers through the finish event.
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
  if (body !== undefined) res.setHeader("content-type", "application/json");
  res.writeHead(status);
  res.end(body === undefined ? undefined : JSON.stringify(body));
};

type ReadFailure = "large" | "timeout" | "revoked" | "closed";
export const bodyBytes = (req: IncomingMessage, signal: AbortSignal): Promise<Result<Buffer, ReadFailure>> => {
  const cap = ACP_FIXED_LIMITS.maxMcpBodyBytes;
  if (signal.aborted) return Promise.resolve(err("revoked"));
  if (req.destroyed) return Promise.resolve(err("closed"));
  if (Number(req.headers["content-length"]) > cap) return Promise.resolve(err("large"));
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const finish = (result: Result<Buffer, ReadFailure>) => {
      clearTimeout(timer);
      req.off("data", onData).off("end", onEnd).off("close", onClose).off("error", onClose);
      signal.removeEventListener("abort", onAbort);
      if (!result.ok) req.pause();
      resolve(result);
    };
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > cap) { finish(err("large")); return; }
      if (chunk.length > 0) chunks.push(chunk);
    };
    const onEnd = () => finish(ok(Buffer.concat(chunks, size)));
    const onClose = () => finish(err("closed"));
    const onAbort = () => finish(err("revoked"));
    const timer = setTimeout(() => finish(err("timeout")), BODY_TIMEOUT_MS);
    signal.addEventListener("abort", onAbort, { once: true });
    req.once("end", onEnd).once("close", onClose).once("error", onClose).on("data", onData);
  });
};

const withinToolInputLimit = (input: ObjectValue): boolean => {
  try { return Buffer.byteLength(JSON.stringify(input)) <= ACP_FIXED_LIMITS.maxToolInputBytes; }
  catch { return false; }
};

/**
 * A client can give up a request that sends nothing for some minutes. Send progress if the call has a token, else a
 * comment. A call that ends before the first interval keeps the plain JSON form. Returns the stop of the signs.
 */
const keepOpen = (res: ServerResponse, intervalMs: number, params: unknown): (() => void) => {
  const token = object(object(params)?._meta)?.progressToken;
  let progress = 0;
  const timer = setInterval(() => {
    if (res.destroyed || res.writableEnded) return;
    if (!res.headersSent) res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.write(isRpcId(token) ? sseEvent({ jsonrpc: "2.0", method: "notifications/progress",
      params: { progressToken: token, progress: ++progress, message: "The tool is still running." } }) : ": wait\n\n");
  }, intervalMs).unref();
  return () => { clearInterval(timer); };
};

const hold = async <E extends string>(binding: Binding<E>, id: RpcId, params: unknown, res: ServerResponse,
  atHeaders: { readonly turn: AcpBridgeTurn<E> | undefined; readonly window: ReturnType<AcpBridgeTurn<E>["callWindow"]> | undefined },
  notice: McpToolResult, keepAliveMs: number | undefined,
): Promise<void> => {
  const turn = binding.owner.currentTurn();
  const data = object(params);
  const name = data?.name;
  const input = object(data?.arguments);
  const session = binding.session;
  const decline = () => answer(res, 200, rpcResult(id, notice));
  if (session === undefined || turn === undefined || turn !== atHeaders.turn || typeof name !== "string" || !isToolName(name)
    || !turn.tools.some((tool) => tool.name === name) || input === undefined || !withinToolInputLimit(input)) {
    decline();
    return;
  }
  if (binding.held.has(id) || (binding.turn === turn && binding.reserved.has(id))) { decline(); return; }
  const window = turn.callWindow();
  if (window !== "open" || atHeaders.window !== "open") {
    decline();
    if (window === "closed" || atHeaders.window === "closed") turn.fail("late_tool_call");
    return;
  }
  if (binding.turn !== turn) {
    binding.turn = turn;
    binding.reserved.clear();
  }
  const budget = turn.callBudget;
  if (binding.held.size >= binding.owner.maxHeldCalls || (budget?.bridgeCalls ?? binding.reserved.size) >= binding.owner.maxTurnCalls) {
    decline();
    turn.fail("too_many_tool_calls");
    return;
  }
  binding.reserved.add(id);
  if (budget !== undefined) budget.bridgeCalls++;
  const result = await new Promise<McpToolResult | undefined>((resolve) => {
    let stopSigns: (() => void) | undefined;
    const finish = (result?: McpToolResult): boolean => {
      if (binding.held.get(id) !== post) return false;
      binding.held.delete(id);
      clearTimeout(timer);
      stopSigns?.();
      res.off("close", reportLost);
      resolve(result);
      return true;
    };
    const isOpen = () => binding.held.get(id) === post && !res.destroyed && !res.writableEnded;
    const call: AcpBridgeCall = { name, input, session: binding.sessionOwner, requestId: id, isOpen,
      answer: (result) => isOpen() && finish(result) };
    const post: HeldPost = { settleLost: () => {
      if (!finish()) return false;
      // Send the error before the owner can cancel the prompt or stop the process.
      decline();
      return true;
    }, notifyLost: (expired) => turn.lost(call, expired) };
    const reportLost = (): void => { if (post.settleLost()) post.notifyLost(false); };
    const timer = setTimeout(() => { if (post.settleLost()) post.notifyLost(true); }, binding.owner.holdTimeoutMs);
    binding.held.set(id, post);
    res.once("close", reportLost);
    const accepted = turn.hold(call);
    if (!accepted.ok && post.settleLost()) turn.fail(accepted.error);
    if (keepAliveMs !== undefined && binding.held.get(id) === post) stopSigns = keepOpen(res, keepAliveMs, params);
  });
  if (result === undefined) return;
  if (res.destroyed) { turn.fail("process_exited"); return; }
  const failed = (): void => {
    res.off("error", failed).off("close", failed);
    if (!res.writableFinished) turn.fail("process_exited");
  };
  res.once("error", failed).once("close", failed);
  res.once("finish", () => { res.off("error", failed).off("close", failed); });
  try { answer(res, 200, rpcResult(id, result)); }
  catch { turn.fail("process_exited"); }
};

export const createAcpBridge = <E extends string = never>({ path, capabilityHeader, requestRefused, callRefused,
  methodNotFound, keepAliveMs }: AcpBridgeOptions) => {
  const bindings = new Set<Binding<E>>();
  const capabilityHeaderKey = capabilityHeader.toLowerCase();
  const notice = { isError: true, content: [{ type: "text", text: callRefused }] } as const;
  let closed = false;
  const refuse = (res: ServerResponse, status: number, id: RpcId | null = null): void =>
    answer(res, status, rpcError(id, -32600, requestRefused));
  const revoke = (binding: Binding<E>): void => {
    if (!bindings.delete(binding)) return;
    binding.lifecycle.abort();
    // Settle all POSTs before a loss callback can try to answer another one.
    const lost = [...binding.held.values()].filter((post) => post.settleLost());
    binding.reserved.clear();
    delete binding.turn;
    for (const post of lost) post.notifyLost(false);
  };
  return {
    bind: (owner: AcpBridgeOwner<E>): Result<{ readonly server: McpHttpServer; readonly revoke: () => void }, "process_cap" | "controls_unavailable" | "relay_shutting_down"> => {
      if (closed) return err("relay_shutting_down");
      if (bindings.size >= MAX_BINDINGS) return err("process_cap");
      if (!isBridgeName(owner.bridgeName) || !Number.isInteger(owner.port) || owner.port < 1 || owner.port > 65535
        || [...bindings].some((binding) => binding.owner.process.exited === owner.process.exited
          || binding.owner.conversationId === owner.conversationId)) {
        return err("controls_unavailable");
      }
      const value = randomBytes(32).toString("base64url");
      const binding: Binding<E> = { owner, capability: Buffer.from(value, "ascii"), sessionOwner: {}, lifecycle: new AbortController(),
        held: new Map(), reserved: new Set(), open: 0 };
      const release = () => revoke(binding);
      bindings.add(binding);
      void owner.process.exited.then(release);
      return ok({ server: { type: "http", name: owner.bridgeName, url: `http://127.0.0.1:${owner.port}${path}`,
        headers: [{ name: capabilityHeader, value }] }, revoke: release });
    },
    close: (): void => {
      closed = true;
      for (const binding of bindings) revoke(binding);
    },
    handle: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const rejectUpload = (status: number): void => { refuse(res, status); drainRejectedUpload(req); };
      if (req.url?.split("?", 1)[0] !== path) { rejectUpload(404); return; }
      if (req.method !== "POST" && req.method !== "DELETE") {
        answer(res, 405, undefined, { allow: "POST, DELETE" });
        drainRejectedUpload(req);
        return;
      }
      const capability = token(req.headers[capabilityHeaderKey]);
      const suppliedSession = token(req.headers[SESSION]);
      let binding: Binding<E> | undefined;
      if (capability !== undefined) {
        for (const candidate of bindings) {
          if (timingSafeEqual(capability, candidate.capability)) binding = candidate;
        }
      }
      if (binding === undefined) { rejectUpload(404); return; }
      const session = binding.session;
      if (session !== undefined) {
        if (suppliedSession === undefined || !timingSafeEqual(suppliedSession, session)) { rejectUpload(404); return; }
      } else if (req.headers[SESSION] !== undefined || req.method === "DELETE") { rejectUpload(404); return; }
      if (req.method === "DELETE") {
        const turn = binding.owner.currentTurn();
        revoke(binding);
        turn?.fail("result_not_used");
        answer(res, 204);
        drainRejectedUpload(req);
        return;
      }
      if (binding.open >= binding.owner.maxHeldCalls + ACP_FIXED_LIMITS.mcpOpenRequestReserve) { rejectUpload(429); return; }
      binding.open++;
      try {
        // A body can finish after the next prompt has reused a request ID.
        const turn = binding.owner.currentTurn();
        const atHeaders = { turn, window: turn?.callWindow() };
        const body = await bodyBytes(req, binding.lifecycle.signal);
        if (!body.ok) {
          if (body.error !== "closed") rejectUpload(body.error === "large" ? 413 : body.error === "timeout" ? 408 : 404);
          return;
        }
        if (res.destroyed) return;
        if (binding.lifecycle.signal.aborted) { refuse(res, 404); return; }
        const frame = parseRpc(body.value);
        const method = frame?.method;
        const id = frame?.id;
        if (typeof method !== "string" || (id !== undefined && !isRpcId(id))) { refuse(res, 400); return; }
        if (session === undefined) {
          if (method !== "initialize" || id === undefined || binding.session !== undefined) { refuse(res, 400, id); return; }
          const params = object(frame?.params);
          const requested = params?.protocolVersion;
          if (typeof requested !== "string" || requested.length === 0) { refuse(res, 400, id); return; }
          const version = MCP_VERSIONS.find((value) => value === requested) ?? MCP_VERSIONS[0];
          const value = randomBytes(32).toString("base64url");
          binding.session = Buffer.from(value, "ascii");
          answer(res, 200, rpcResult(id, { protocolVersion: version, capabilities: { tools: {} },
            serverInfo: { name: binding.owner.bridgeName, version: SUBSWITCH_VERSION } }), { [SESSION]: value });
          return;
        }
        if (method === "initialize") { refuse(res, 400, id); return; }
        if (id === undefined) {
          const cancelled = object(frame?.params)?.requestId;
          if (method === "notifications/cancelled" && turn === binding.turn && isRpcId(cancelled)) {
            const post = binding.held.get(cancelled);
            if (post?.settleLost()) post.notifyLost(false);
          }
          answer(res, 202);
          return;
        }
        if (method === "tools/call") {
          // The client must say that it reads an event stream.
          const signs = req.headers.accept?.includes("text/event-stream") === true ? keepAliveMs : undefined;
          await hold(binding, id, frame?.params, res, atHeaders, notice, signs);
          return;
        }
        if (method === "tools/list") {
          const tools = binding.owner.currentTurn()?.tools ?? [];
          if (tools.some(({ name }) => !isToolName(name))) { refuse(res, 400, id); return; }
          answer(res, 200, rpcResult(id, { tools }));
          return;
        }
        answer(res, 200, rpcError(id, -32601, methodNotFound));
      } finally {
        // end() can leave the response queued on a slow connection.
        if (res.destroyed || res.writableFinished) binding.open--;
        else {
          const current = binding;
          const timer = setTimeout(() => res.destroy(), BODY_TIMEOUT_MS).unref();
          res.once("close", () => { clearTimeout(timer); current.open--; });
        }
      }
    },
  };
};
