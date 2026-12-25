import type { IncomingMessage } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { parseRpc, isRpcId, rpcError, rpcResult, type McpHttpServer } from "../../src/acp-rpc.js";
import type { CliProcess } from "../../src/cli-process.js";
import { object, type ObjectValue } from "../../src/plain-object.js";
import { SUBSWITCH_VERSION } from "../../src/version.js";

export const MAX_WIRE = 256 * 1024;
export const MAX_MODEL_LIST = 4 * 1024 * 1024;
const MAX_MODELS = 1_024;
const safeName = (value: unknown, pattern: RegExp): string =>
  typeof value === "string" && value.length <= 64 && pattern.exec(value)?.[0] === value ? value : "<other>";
export const safeId = (value: unknown) => safeName(value, /^[A-Za-z0-9_.-]+$/u);
const label = (value: unknown) => safeName(value, /^[A-Za-z_][A-Za-z0-9_-]*$/u);
const methodName = (value: unknown) => safeName(value, /^[A-Za-z_][A-Za-z0-9_.-]*(?:\/[A-Za-z_][A-Za-z0-9_.-]*)*$/u);
const metaKeys = (result: ObjectValue | undefined) => Object.keys(object(result?._meta) ?? {}).slice(0, 64).map(methodName);
const list = (value: unknown): readonly unknown[] => Array.isArray(value) ? value.slice(0, 64) : [];
const ids = (value: unknown, key: string) => list(value).map(row => safeId(object(row)?.[key]));
const keys = (value: unknown) => Object.keys(object(value) ?? {}).slice(0, 64).map(label);
const number = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) ? value : null;
const WORDS = new Set("logged in not as signed out status authenticated plan free credentials stored auth login run devin via to you are no".split(" "));
export const maskText = (text: string) => {
  const lines = text.replace(/\r?\n$/u, "").split(/\r?\n/u);
  return { lineCount: text === "" ? 0 : lines.length, lines: text === "" ? [] : lines.slice(0, 64).map(line =>
    line.trim().split(/\s+/u, 64).filter(Boolean).map(word => WORDS.has(word.toLowerCase()) ? word.toLowerCase() : "<word>").join(" ")) };
};
// The shape shows the length and the character class of each part, and no text of the CLI.
export const shapeText = (text: string): string => text.slice(0, 200)
  .replace(/[a-z]/gu, "a").replace(/[A-Z]/gu, "A").replace(/\d/gu, "9").replace(/[^aA9\s().+_-]/gu, "?");
const json = (text: string): unknown => { try { return JSON.parse(text); } catch { return undefined; } };
const type = (value: unknown) => value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
const fields = (value: unknown) => Object.entries(object(value) ?? {}).slice(0, 64)
  .map(([key, field]) => ({ name: label(key), type: type(field) }));
const ID_FIELDS = new Set(["id", "slug", "model_uid"]);
const rowFacts = (rows: readonly unknown[], depth: number): object => {
  const shapes = new Map(rows.flatMap(fields).map(field => [`${field.name}:${field.type}`, field]));
  const nested = [...shapes.values()].filter(field => field.type === "array" && field.name !== "<other>").slice(0, 8);
  return { count: rows.length, fields: [...shapes.values()].slice(0, 64),
    ids: rows.map(row => typeof row === "string" ? safeId(row)
      : Object.entries(object(row) ?? {}).filter(([key]) => ID_FIELDS.has(key)).map(([, value]) => safeId(value)).join(" ")),
    ...(depth >= 3 ? {} : { nested: nested.map(({ name }) => ({ name, rows: rowFacts(rows.flatMap(row => {
      const value = object(row)?.[name];
      return Array.isArray(value) ? value : [];
    }).slice(0, MAX_MODELS), depth + 1) })) }) };
};
export const modelFacts = (text: string) => {
  const body = json(text);
  const families = object(body)?.families;
  if (!Array.isArray(families)) return { valid: false, fields: fields(body), masked: maskText(text) };
  return { valid: families.length <= MAX_MODELS && families.every(row => object(row) !== undefined), fields: fields(body),
    families: rowFacts(families.slice(0, MAX_MODELS), 0) };
};
const flat = (value: unknown, path = "", depth = 0): readonly (readonly [string, unknown])[] => {
  const fieldsOf = object(value);
  return fieldsOf === undefined || depth >= 8 ? [[path, value]]
    : Object.entries(fieldsOf).slice(0, 128).flatMap(([key, field]) => flat(field, path === "" ? label(key) : `${path}.${label(key)}`, depth + 1));
};
// Name each key that the CLI changes in the private config. Keep no value.
export const configChanges = (before: string, after: string) => {
  const old = new Map(flat(json(before))), now = new Map(flat(json(after)));
  return { parsed: object(json(after)) !== undefined,
    added: [...now].filter(([key]) => !old.has(key)).map(([key, value]) => ({ key, type: type(value) })),
    removed: [...old.keys()].filter(key => !now.has(key)),
    changed: [...old].filter(([key, value]) => now.has(key) && JSON.stringify(now.get(key)) !== JSON.stringify(value)).map(([key]) => key) };
};

// This gate does not use the normal ACP sender, which can start a model turn.
export const sendStep1Request = (write: (frame: object) => void, id: number, method: string, params: object): void => {
  if (method !== "initialize" && method !== "session/new") throw new Error("forbidden_step1_method");
  write({ jsonrpc: "2.0", id, method, params });
};

const quietUpdates = new Set(["available_commands_update", "current_mode_update", "config_option_update", "session_info_update", "usage_update"]);
const replyFacts = (frame: ObjectValue) => {
  const error = object(frame.error);
  return error === undefined ? { keys: keys(frame.result) } : { errorCode: number(error.code), errorDataKeys: keys(error.data) };
};
const initFacts = (result: ObjectValue | undefined) => {
  const capability = object(object(result?.agentCapabilities)?.mcpCapabilities);
  const version = object(result?.agentInfo)?.version;
  return { metaKeys: metaKeys(result), protocolVersion: number(result?.protocolVersion), mcpCapabilities: { http: capability?.http === true,
    sse: capability?.sse === true, fields: fields(capability) }, authMethods: ids(result?.authMethods, "id"),
    agentVersion: typeof version === "string" && /^\d{1,9}(?:\.\d{1,9}){1,3}$/u.exec(version)?.[0] === version ? version : null };
};
const sessionFacts = (result: ObjectValue | undefined) => ({
  metaKeys: metaKeys(result),
  currentMode: safeId(object(result?.modes)?.currentModeId),
  modeIds: ids(object(result?.modes)?.availableModes, "id"),
  modelIds: ids(object(result?.models)?.availableModels, "modelId"),
  modelListPresent: Array.isArray(object(result?.models)?.availableModels),
  configOptionIds: ids(result?.configOptions, "id"),
  configOptions: list(result?.configOptions).map(option => {
    const row = object(option);
    const values = list(row?.options).flatMap(entry => Array.isArray(object(entry)?.options) ? list(object(entry)?.options) : [entry]);
    return { id: safeId(row?.id), current: safeId(row?.currentValue), values: values.map(value => safeId(object(value)?.value)) };
  }),
});

export interface WireFacts {
  readonly atMs: number;
  readonly event: string;
  readonly observed?: object;
}
export const createWire = (child: CliProcess<string>, started: number, stop: () => void, unsafe: () => void) => {
  const elapsed = () => Math.round(performance.now() - started);
  const order: WireFacts[] = [];
  let fault: string | undefined;
  const fail = (code: string) => { fault ??= code; stop(); };
  const record = (event: string, observed?: object) => {
    if (order.length >= 256) { fail("acp_protocol"); return; }
    order.push({ atMs: elapsed(), event, ...(observed === undefined ? {} : { observed }) });
  };
  const write = (frame: object) => { if (child.stdin.writable && fault === undefined) child.stdin.write(`${JSON.stringify(frame)}\n`); };
  let pending: { id: number; method: string; done: (frame?: ObjectValue) => void } | undefined;
  let nextId = 0;
  const request = (method: string, params: object) => new Promise<ObjectValue | undefined>((done) => {
    if (fault !== undefined || !child.stdin.writable) { done(undefined); return; }
    const id = ++nextId;
    // The checked sender must run before this request takes a pending slot.
    sendStep1Request(write, id, method, params);
    pending = { id, method, done };
    record(`${method}:sent`);
  });
  const reject = (method: string, id: unknown) => {
    if (!isRpcId(id)) { fail("acp_protocol"); return; }
    if (method === "session/request_permission") {
      write(rpcResult(id, { outcome: { outcome: "cancelled" } }));
      fail("permission_refused");
    } else if (method === "elicitation/create") {
      write(rpcResult(id, { action: "decline" }));
      fail("elicitation_declined");
    } else {
      write(rpcError(id, -32601, "Method not found"));
      fail("client_method_refused");
      if (method.startsWith("fs/") || method.startsWith("terminal/")) unsafe();
    }
  };
  const receive = (bytes: Buffer) => {
    const frame = parseRpc(bytes);
    if (frame === undefined) { record("non_json_stdout", maskText(bytes.toString("utf8"))); fail("acp_protocol"); return; }
    if (typeof frame.method === "string") {
      if (frame.method === "session/update" && frame.id === undefined) {
        const update = object(object(frame.params)?.update)?.sessionUpdate;
        record("update", { kind: label(update), ...(update !== "current_mode_update" ? {}
          : { mode: safeId(object(object(frame.params)?.update)?.currentModeId) }) });
        if (typeof update !== "string" || !quietUpdates.has(update)) { fail("unexpected_activity"); unsafe(); }
      } else if (frame.id === undefined && frame.method.startsWith("_")) {
        // ACP permits extension notifications, and a client can ignore them.
        record("extension", { method: methodName(frame.method), keys: keys(frame.params),
          ...(object(frame.params)?.channel === undefined ? {} : { channel: safeId(object(frame.params)?.channel), level: safeId(object(frame.params)?.level) }) });
      } else {
        record("agent_request", { method: methodName(frame.method) });
        reject(frame.method, frame.id);
      }
      return;
    }
    if (pending === undefined || frame.id !== pending.id || (object(frame.result) === undefined) === (object(frame.error) === undefined)) {
      fail("acp_protocol"); return;
    }
    const { method, done } = pending;
    pending = undefined;
    record(`${method}:reply`, replyFacts(frame));
    done(frame);
  };
  let rest: Buffer = Buffer.alloc(0), total = 0;
  child.stdout.on("data", (chunk: Buffer) => {
    if (fault !== undefined) return;
    total += chunk.length;
    if (total > MAX_WIRE) { fail("acp_protocol"); return; }
    const bytes = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    let start = 0;
    for (let index = 0; index < bytes.length && fault === undefined; index++) {
      if (bytes[index] !== 10) continue;
      receive(bytes.subarray(start, index));
      start = index + 1;
    }
    rest = bytes.subarray(start);
  });
  child.stdout.once("end", () => {
    if (rest.length > 0 && fault === undefined) { record("partial_stdout", maskText(rest.toString("utf8"))); fail("acp_protocol"); }
  });
  child.stdout.once("error", () => fail("acp_protocol"));
  void child.exited.then(() => { pending?.done(); pending = undefined; });
  return { request, order, elapsed, fault: () => fault };
};

export async function inspectSession(wire: ReturnType<typeof createWire>, child: CliProcess<string>, options: {
  readonly sample: () => Promise<number | null>; readonly cwd: string; readonly server?: McpHttpServer;
  readonly quietMs: number; readonly signal: AbortSignal; readonly beforeSession: () => void;
}) {
  const init = await wire.request("initialize", { protocolVersion: 1, clientCapabilities: {},
    clientInfo: { name: "Subswitch", version: SUBSWITCH_VERSION } });
  const spawnToInitializeMs = init === undefined ? null : wire.elapsed();
  const rssAtInitializeKiB = init === undefined ? null : await options.sample();
  const initialize = initFacts(object(init?.result));
  const initAccepted = initialize.protocolVersion === 1;
  options.beforeSession();
  const session = initAccepted && initialize.mcpCapabilities.http && wire.fault() === undefined && !options.signal.aborted && options.server !== undefined
    ? await wire.request("session/new", { cwd: options.cwd, mcpServers: [options.server] }) : undefined;
  const spawnToSessionMs = session === undefined ? null : wire.elapsed();
  const rssKiB = session === undefined ? rssAtInitializeKiB : await options.sample();
  const sessionAccepted = typeof object(session?.result)?.sessionId === "string" && object(session?.result)?.sessionId !== "";
  const signInError = object(init?.error)?.code === -32000 || object(session?.error)?.code === -32000;
  const quiet = sessionAccepted && options.quietMs > 0 && wire.fault() === undefined
    ? await Promise.race([delay(options.quietMs, true, { signal: options.signal }).catch(() => false), child.exited.then(() => false)])
    : false;
  return { initialize, initAccepted, sessionAccepted, signInError, quiet, spawnToInitializeMs, spawnToSessionMs,
    rssAtInitializeKiB, rssKiB, session: sessionFacts(object(session?.result)) };
}

// The observer sees only requests with the probe capability; the bridge still owns the HTTP replies.
export function observeMcp(req: IncomingMessage, server: McpHttpServer, record: (frame: object) => void, unsafe: () => void) {
  if (!server.headers.every(({ name, value }) => req.headers[name] === value) || req.method !== "POST") return;
  const chunks: Buffer[] = [];
  let total = 0;
  req.on("data", (chunk: Buffer) => { total += chunk.length; if (total <= MAX_WIRE) chunks.push(chunk); });
  req.once("end", () => {
    if (total > MAX_WIRE) return;
    const frame = parseRpc(Buffer.concat(chunks));
    if (frame === undefined) return;
    const params = object(frame.params);
    record({ method: methodName(frame.method), ...(frame.method !== "initialize" ? {} : {
      clientName: safeId(object(params?.clientInfo)?.name), protocolVersion: safeId(params?.protocolVersion),
    }) });
    if (frame.method === "tools/call") unsafe();
  });
}
