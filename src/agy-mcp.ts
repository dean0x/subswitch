import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AgyMcpServer } from "./agy-acp.js";
import type { AgyErrorCode } from "./agy-errors.js";
import { AGY_FIXED_LIMITS } from "./agy-limits.js";
import { isAgyBridgeName, isAgyRpcId, isAgyToolName, parseAgyRpc, rpcError, rpcResult, type AgyRpcId } from "./agy-rpc.js";
import type { AgyProcess } from "./agy-runner.js";
import { object, type ObjectValue } from "./plain-object.js";
import { drainRejectedUpload } from "./provider-transport.js";
import { err, ok, type Result } from "./result.js";
import { SUBSWITCH_VERSION } from "./version.js";

export const AGY_MCP_PATH = "/__subswitch/agy/mcp";
const CAPABILITY = "x-subswitch-capability";
const SESSION = "mcp-session-id";
const MCP_VERSIONS = ["2025-03-26", "2025-06-18", "2025-11-25"] as const;
const MAX_BINDINGS = 16;
const BODY_TIMEOUT_MS = 10_000;
const RESERVED_IDS_PER_HELD_CALL = 4;
const TOKEN = /^[a-zA-Z0-9_-]{43}$/u;

export interface AgyMcpTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: ObjectValue;
}

export interface AgyMcpToolResult {
  readonly content: readonly { readonly type: "text"; readonly text: string }[];
  readonly isError?: boolean;
}

export interface AgyMcpCall {
  readonly name: string;
  readonly input: ObjectValue;
  readonly session: object;
  readonly requestId: AgyRpcId;
  readonly isOpen: () => boolean;
  readonly answer: (result: AgyMcpToolResult) => boolean;
}

/** The owner returns the same turn object from setup to the end of one ACP prompt. */
export interface AgyMcpTurn {
  readonly tools: readonly AgyMcpTool[];
  readonly callWindow: () => "not_started" | "open" | "closed";
  readonly hold: (call: AgyMcpCall) => Result<void, AgyErrorCode>;
  readonly lost: (call: AgyMcpCall) => void;
  readonly fail: (error: AgyErrorCode) => void;
}

interface Owner {
  readonly port: number;
  readonly bridgeName: string;
  readonly process: Pick<AgyProcess, "exited">;
  readonly conversationId: string;
  readonly maxHeldCalls: number;
  readonly holdTimeoutMs: number;
  readonly currentTurn: () => AgyMcpTurn | undefined;
}

interface HeldPost {
  readonly settleLost: () => boolean;
  readonly notifyLost: () => void;
}

interface Binding {
  readonly owner: Owner;
  readonly capability: Buffer;
  readonly sessionOwner: object;
  readonly lifecycle: AbortController;
  readonly held: Map<AgyRpcId, HeldPost>;
  readonly reserved: Set<AgyRpcId>;
  open: number;
  session?: Buffer;
  turn?: AgyMcpTurn;
}

const token = (value: string | string[] | undefined): Buffer | undefined =>
  typeof value === "string" && TOKEN.exec(value)?.[0] === value ? Buffer.from(value, "ascii") : undefined;

const notice = { isError: true, content: [{ type: "text", text: "Subswitch refused this agy tool call." }] } as const;
const answer = (res: ServerResponse, status: number, body?: object, headers: Record<string, string> = {}): void => {
  if (res.destroyed) return;
  // Keep the response headers visible to local observers through the finish event.
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
  if (body !== undefined) res.setHeader("content-type", "application/json");
  res.writeHead(status);
  res.end(body === undefined ? undefined : JSON.stringify(body));
};
const refuse = (res: ServerResponse, status: number, id: AgyRpcId | null = null): void =>
  answer(res, status, rpcError(id, -32600, "Subswitch refused this agy MCP request."));

type ReadFailure = "large" | "timeout" | "revoked" | "closed";
const bodyBytes = (req: IncomingMessage, signal: AbortSignal): Promise<Result<Buffer, ReadFailure>> => {
  const cap = AGY_FIXED_LIMITS.maxMcpBodyBytes;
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
  try { return Buffer.byteLength(JSON.stringify(input)) <= AGY_FIXED_LIMITS.maxToolInputBytes; }
  catch { return false; }
};

const hold = async (binding: Binding, id: AgyRpcId, params: unknown, res: ServerResponse,
  atHeaders: { readonly turn: AgyMcpTurn | undefined; readonly window: ReturnType<AgyMcpTurn["callWindow"]> | undefined },
): Promise<void> => {
  const turn = binding.owner.currentTurn();
  const data = object(params);
  const name = data?.name;
  const input = object(data?.arguments);
  const session = binding.session;
  const decline = () => answer(res, 200, rpcResult(id, notice));
  if (session === undefined || turn === undefined || turn !== atHeaders.turn || typeof name !== "string" || !isAgyToolName(name)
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
  if (binding.held.size >= binding.owner.maxHeldCalls || binding.reserved.size >= RESERVED_IDS_PER_HELD_CALL * binding.owner.maxHeldCalls) {
    decline();
    turn.fail("too_many_tool_calls");
    return;
  }
  binding.reserved.add(id);
  const result = await new Promise<AgyMcpToolResult | undefined>((resolve) => {
    const finish = (result?: AgyMcpToolResult): boolean => {
      if (binding.held.get(id) !== post) return false;
      binding.held.delete(id);
      clearTimeout(timer);
      res.off("close", reportLost);
      resolve(result);
      return true;
    };
    const isOpen = () => binding.held.get(id) === post && !res.destroyed && !res.writableEnded;
    const call: AgyMcpCall = { name, input, session: binding.sessionOwner, requestId: id, isOpen,
      answer: (result) => isOpen() && finish(result) };
    const post: HeldPost = { settleLost: () => {
      if (!finish()) return false;
      // Send the error before the owner can cancel the prompt or stop the process.
      decline();
      return true;
    }, notifyLost: () => turn.lost(call) };
    const reportLost = (): void => { if (post.settleLost()) post.notifyLost(); };
    const timer = setTimeout(reportLost, binding.owner.holdTimeoutMs);
    binding.held.set(id, post);
    res.once("close", reportLost);
    const accepted = turn.hold(call);
    if (!accepted.ok && post.settleLost()) turn.fail(accepted.error);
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

export const createAgyMcp = () => {
  const bindings = new Set<Binding>();
  let closed = false;
  const revoke = (binding: Binding): void => {
    if (!bindings.delete(binding)) return;
    binding.lifecycle.abort();
    // Settle all POSTs before a loss callback can try to answer another one.
    const lost = [...binding.held.values()].filter((post) => post.settleLost());
    binding.reserved.clear();
    delete binding.turn;
    for (const post of lost) post.notifyLost();
  };
  return {
    bind: (owner: Owner): Result<{ readonly server: AgyMcpServer; readonly revoke: () => void }, "process_cap" | "controls_unavailable" | "relay_shutting_down"> => {
      if (closed) return err("relay_shutting_down");
      if (bindings.size >= MAX_BINDINGS) return err("process_cap");
      if (!isAgyBridgeName(owner.bridgeName) || !Number.isInteger(owner.port) || owner.port < 1 || owner.port > 65535
        || [...bindings].some((binding) => binding.owner.process.exited === owner.process.exited
          || binding.owner.conversationId === owner.conversationId)) {
        return err("controls_unavailable");
      }
      const value = randomBytes(32).toString("base64url");
      const binding: Binding = { owner, capability: Buffer.from(value, "ascii"), sessionOwner: {}, lifecycle: new AbortController(),
        held: new Map(), reserved: new Set(), open: 0 };
      const release = () => revoke(binding);
      bindings.add(binding);
      void owner.process.exited.then(release);
      return ok({ server: { type: "http", name: owner.bridgeName, url: `http://127.0.0.1:${owner.port}${AGY_MCP_PATH}`,
        headers: [{ name: CAPABILITY, value }] }, revoke: release });
    },
    close: (): void => {
      closed = true;
      for (const binding of bindings) revoke(binding);
    },
    handle: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const rejectUpload = (status: number): void => { refuse(res, status); drainRejectedUpload(req); };
      if (req.method !== "POST" && req.method !== "DELETE") {
        answer(res, 405, undefined, { allow: "POST, DELETE" });
        drainRejectedUpload(req);
        return;
      }
      const capability = token(req.headers[CAPABILITY]);
      const suppliedSession = token(req.headers[SESSION]);
      let binding: Binding | undefined;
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
      if (binding.open >= binding.owner.maxHeldCalls + AGY_FIXED_LIMITS.mcpOpenRequestReserve) { rejectUpload(429); return; }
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
        const frame = parseAgyRpc(body.value);
        const method = frame?.method;
        const id = frame?.id;
        if (typeof method !== "string" || (id !== undefined && !isAgyRpcId(id))) { refuse(res, 400); return; }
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
          if (method === "notifications/cancelled" && turn === binding.turn && isAgyRpcId(cancelled)) {
            const post = binding.held.get(cancelled);
            if (post?.settleLost()) post.notifyLost();
          }
          answer(res, 202);
          return;
        }
        if (method === "tools/call") { await hold(binding, id, frame?.params, res, atHeaders); return; }
        if (method === "tools/list") {
          const tools = binding.owner.currentTurn()?.tools ?? [];
          if (tools.some(({ name }) => !isAgyToolName(name))) { refuse(res, 400, id); return; }
          answer(res, 200, rpcResult(id, { tools }));
          return;
        }
        answer(res, 200, rpcError(id, -32601, "Method not found"));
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

export type AgyMcp = ReturnType<typeof createAgyMcp>;
