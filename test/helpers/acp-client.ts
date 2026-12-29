import { PassThrough } from "node:stream";
import type { TestContext } from "node:test";
import { createAcpClient, type AcpClientDeps, type AcpClock } from "../../src/acp-client.js";
import type { AcpProfile } from "../../src/acp-profile.js";
import type { CliProcess } from "../../src/cli-process.js";
import { object } from "../../src/plain-object.js";
import { ok } from "../../src/result.js";

const sessionId = "sample-session";
const server = { type: "http", name: "ssabcdefghijklmnop", url: "http://127.0.0.1:4020/bridge", headers: [] } as const;
export const sample: AcpProfile<"sample_error"> = {
  selectModel: false,
  bridgeTool: (call, bridge) => call?.server === bridge && typeof call.name === "string" ? call.name : undefined,
  admitPermission: (tool, _id, tools) => tools()?.has(tool) === true,
  partialCalls: {
    merge: (call, prior) => ({ name: call.name ?? prior?.name, server: call.server ?? prior?.server }),
    awaitsInput: () => false,
  },
  maxTurnBytes: 8 * 1024 * 1024,
  neverSelect: new Set(["skip"]),
  pickAllow: (candidates) => candidates.length === 1 ? candidates[0] : undefined,
  clientMethod: (method) => method === "sample/elicit" ? "decline" : "continue",
  peerError: ({ code }) => code === -32000 ? "sample_error" : "acp_protocol",
  failureDetail: (error) => error === "sample_error" ? "Safe sample detail." : undefined,
  transportEnd: "process_exited",
};

/** As Devin: only a tool of the agent itself ends the turn. */
export const tolerant: AcpProfile<"sample_error"> = { ...sample,
  classifyReport: (update, parts, bridge) => parts.server === bridge ? "client" : update.status === "failed" ? "refused" : "agent" };

export const fakeClock = () => {
  let now = 0;
  const timers = new Map<() => void, number>();
  const clock: AcpClock = {
    now: () => now,
    schedule: (callback, ms) => {
      timers.set(callback, now + ms);
      return () => { timers.delete(callback); };
    },
  };
  return { clock, timers, tick: (ms: number) => {
    now += ms;
    for (const [callback, due] of [...timers]) {
      if (due > now || !timers.delete(callback)) continue;
      callback();
    }
  } };
};

export const update = (sessionUpdate: string, fields: object = {}, id = sessionId) =>
  ({ method: "session/update", params: { sessionId: id, update: { sessionUpdate, ...fields } } });
const wire = (frame: object) => JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n";
export const named = { name: "Read", server: server.name };
export const nameCall = (toolCallId: string, fields: object = named) => update("tool_call_update", { toolCallId, ...fields });
export const allowOnce = { kind: "allow_once", optionId: "yes" };
export const rejectOnce = { kind: "reject_once", optionId: "no" };
export const selected = (optionId: string) => ({ outcome: { outcome: "selected", optionId } });

export const fixture = (t: TestContext, { profile = sample, beforeNew, afterNew, peerErrorAt, silentAt, hooks, models }: {
  beforeNew?: readonly object[];
  profile?: AcpProfile<"sample_error">;
  afterNew?: readonly object[];
  peerErrorAt?: string;
  silentAt?: string;
  hooks?: Partial<Pick<AcpClientDeps<"sample_error">, "admitPermission" | "onPermissionRejected" | "onFact" | "agentBudget">>;
  models?: readonly string[];
} = {}) => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const sent: Record<string, unknown>[] = [];
  const failures: { error: string; detail: string | undefined }[] = [];
  const updates: unknown[] = [];
  const sources: string[] = [], skips: string[] = [];
  const tools = new Set(["Read"]);
  const time = fakeClock();
  let stopped = false;
  let resolveExit: (result: Awaited<CliProcess<"sample_error">["exited"]>) => void = () => {};
  const exited: CliProcess<"sample_error">["exited"] = new Promise((resolve) => { resolveExit = resolve; });
  const exit = () => resolveExit(ok({ code: 0, signal: null }));
  const child: CliProcess<"sample_error"> = { stdin, stdout, stderr: Promise.resolve(ok(Buffer.alloc(0))), exited,
    killGroup: () => { stopped = true; } };
  t.after(() => { stdin.destroy(); stdout.destroy(); });
  const send = (frame: object) => stdout.write(wire(frame));
  stdin.on("data", (chunk: Buffer) => {
    const frame = object(JSON.parse(chunk.toString()));
    if (frame === undefined) return;
    sent.push(frame);
    if (frame.method === silentAt && silentAt !== undefined) return;
    if (frame.method === peerErrorAt && peerErrorAt !== undefined) {
      send({ id: frame.id, error: { code: -32000, message: "Private sample detail.", data: { reason: "private-sample-reason" } } });
    } else if (frame.method === "initialize") {
      send({ id: frame.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
    } else if (frame.method === "session/new") {
      const result = { sessionId, models: models && { availableModels: models.map((modelId) => ({ modelId })) } };
      stdout.write([...(beforeNew ?? []), { id: frame.id, result }, ...(afterNew ?? [])].map(wire).join(""));
    } else if (frame.method === "authenticate" || frame.method === "session/set_model") send({ id: frame.id, result: {} });
  });
  const acp = createAcpClient(child, profile, {
    bridgeName: server.name, clock: time.clock, tools: () => tools, onUpdate: (value) => updates.push(value),
    onFailure: (error, detail) => failures.push({ error, detail }), onPermissionRejected: () => {},
    onStop: source => sources.push(source), onSkip: source => skips.push(source), ...hooks,
  });
  const open = () => acp.open({ cwd: "/sample", server, model: "sample-model", timeoutMs: 1_000 });
  const prompt = () => acp.prompt([], 10_000);
  const finish = () => send({ id: sent.findLast(({ method }) => method === "session/prompt")?.id, result: { stopReason: "end_turn" } });
  const permission = (id: string, options: readonly object[], call: object = {}, toolCallId = "call", session = sessionId) =>
    send({ id, method: "session/request_permission", params: { sessionId: session, options, toolCall: { toolCallId, ...call } } });
  const replies = (id: string) => sent.filter((frame) => frame.id === id).map((frame) => frame.result);
  return { acp, stdin, stdout, sent, failures, updates, sources, skips, time, exit, stopped: () => stopped,
    send, open, prompt, finish, permission, replies };
};
