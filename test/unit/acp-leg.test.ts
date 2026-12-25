import assert from "node:assert/strict";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { PassThrough } from "node:stream";
import { it, type TestContext } from "node:test";
import { createAcpLeg, type AcpLegProfile, type AcpLegRuntime } from "../../src/acp-leg.js";
import type { AcpConversationDeps, AcpConversationReply, AcpSession, AcpSubmitResult } from "../../src/acp-conversation.js";
import { err, ok } from "../../src/result.js";

const workspace = { cwd: "/sample/work", bridgeName: "ssabcdefghijklmnop" };
const workspaceFault = err({ code: "controls_unavailable", cause: "workspace_unsafe" } as const);
type Extra = "sample_repeat" | "sample_failure";
type Deps = AcpConversationDeps<Extra | "process_check_timeout", string>;
type Runtime = AcpLegRuntime<typeof workspace, Extra, string>;
type Phase = Parameters<AcpSession["checkControls"]>[0];
type Fault = "create" | "check" | "bridge" | "port" | "bind" | "pending" | "runner" | "timeout" | "process_missing"
  | "query_failed" | "started" | "open";

const row = { status: 503, type: "api_error", text: "Sample failure.", event: "sample.failed",
  headers: { "x-should-retry": "false" } } as const;
const errors: AcpLegProfile<Extra, string>["errors"] = {
  acp_protocol: row, builtin_tool_blocked: row, busy: row, controls_unavailable: row, conversation_busy: row,
  conversation_cap: row, document_unsupported: row, eviction_pending: row, forced_tool_choice: row, image_unsupported: row,
  invalid_request: row, late_tool_call: row, model_unavailable: row, permission_unanswerable: row, process_cap: row,
  process_check_timeout: row, process_exited: row, prompt_too_large: row, relay_shutting_down: row, result_not_used: row,
  start_failed: row, start_timeout: row, stop_sequences_unsupported: row, stream_idle: row, system_text_changed: row,
  too_many_tool_calls: row, tool_id_collision: row, tool_list_changed: row, tool_result_too_large: row,
  tool_results_mismatch: row, turn_timeout: row, sample_failure: row,
  sample_repeat: { ...row, status: 409, type: "invalid_request_error", event: "sample.repeated" },
};

const tick = () => new Promise<void>((resolve) => { setImmediate(resolve); });
const latch = () => {
  let release = (): void => {};
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { release, promise };
};

const fixture = ({ fault, abortAt, refuse, submit, repeatFailure, prepare, liveGroup = false,
  afterPromptFault = false, removeFault = false, deferExit = false }: {
  readonly fault?: Fault;
  readonly abortAt?: "check" | "started";
  readonly refuse?: Phase;
  readonly submit?: (reply: AcpConversationReply<Extra>) => AcpSubmitResult<Extra>;
  readonly repeatFailure?: AcpLegProfile<Extra, string>["repeatFailure"];
  readonly prepare?: (attempt: number) => Promise<AcpSubmitResult<Extra>>;
  readonly liveGroup?: boolean;
  readonly afterPromptFault?: boolean;
  readonly removeFault?: boolean;
  readonly deferExit?: boolean;
} = {}) => {
  const trace: string[] = [];
  const phases: Phase[] = [];
  const abort = new AbortController();
  const exit = latch();
  const exited = exit.promise.then(() => { trace.push("exit"); return ok({ code: 0, signal: null }); });
  const checks = new Set<() => void>();
  const retained: Promise<void>[] = [];
  let attempts = 0;
  let gone = !liveGroup;
  let deps: Deps | undefined;
  let closeSession: (() => Promise<void>) | undefined;
  const workspaces: Runtime["workspaces"] = {
    create: async () => {
      trace.push("create");
      return fault === "create" ? workspaceFault : ok(fault === "bridge" ? { ...workspace, bridgeName: "invalid" } : workspace);
    },
    check: async () => { trace.push("check"); if (abortAt === "check") abort.abort(); return fault === "check" ? workspaceFault : ok(undefined); },
    markPending: async () => { trace.push("pending"); return fault === "pending" ? workspaceFault : ok(undefined); },
    markStarted: async () => {
      trace.push("started");
      if (abortAt === "started") abort.abort();
      return fault === "started" ? workspaceFault : ok(undefined);
    },
    remove: async () => { trace.push("remove"); return removeFault ? workspaceFault : ok(undefined); },
  };
  const controls: Runtime["controls"] = {
    initialStopEvidence: "not read",
    readStopEvidence: async () => { trace.push("evidence"); return "read"; },
    checkControls: async (folder, phase) => {
      assert.equal(folder, workspace);
      phases.push(phase);
      return phase === refuse ? err("sample_failure") : ok(undefined);
    },
    afterPrompt: async (folder) => {
      assert.equal(folder, workspace);
      trace.push("after prompt");
      return afterPromptFault ? err("sample_failure") : ok(undefined);
    },
  };
  const profile: AcpLegProfile<Extra, string> = {
    errors, events: { controlsUnavailable: "sample.controls" }, messageIdPrefix: "msg_sample_",
    limits: { maxHeldCalls: 8, holdTimeoutMs: 150, startTimeoutMs: 400 },
    ...(repeatFailure === undefined ? {} : { repeatFailure }),
    bind: (owner) => {
      trace.push("bind");
      void owner.process.exited.then(() => { trace.push("binding exit"); });
      return fault === "bind" ? err("sample_failure") : ok({ server: { name: workspace.bridgeName, type: "http",
        url: "http://127.0.0.1:3333/sample", headers: [] }, revoke: () => { trace.push("revoke"); } });
    },
    createClient: () => {
      trace.push("client");
      return { open: async () => { trace.push("open"); return fault === "open" ? err("sample_failure") : ok(undefined); },
        prompt: async () => { trace.push("prompt"); return ok({ stopReason: "end_turn" }); }, cancel: () => ok(undefined) };
    },
    createConversations: (value) => {
      deps = value;
      return { submit: (_model, _body, reply) => submit?.(reply) ?? ok(undefined), endHeldBy: () => {}, close: async () => {
        trace.push("close conversations");
        await closeSession?.();
      } };
    },
    createRecorder: () => ({ record: () => { trace.push("record"); }, flush: async () => { trace.push("flush"); } }),
  };
  const leg = createAcpLeg(profile, {
    prepare: async () => {
      trace.push("prepare");
      const ready = await prepare?.(++attempts);
      if (ready !== undefined && !ready.ok) return ready;
      return ok({ stateDir: "/sample", port: fault === "port" ? 0 : 3333, workspaces, controls, runner: {
        start: async () => {
          trace.push("runner");
          if (fault === "runner") return err("sample_failure");
          return ok({ stdin: new PassThrough(), stdout: new PassThrough(), stderr: Promise.resolve(ok(Buffer.alloc(0))), exited,
            killGroup: () => { trace.push("kill"); if (!deferExit) exit.release(); },
            get identity() {
              trace.push("identity");
              return { pid: 123, get startTime() {
                trace.push("start time");
                return Promise.resolve(fault === "timeout" || fault === "process_missing" || fault === "query_failed"
                  ? err(fault) : ok("sample start"));
              }, gone: () => { trace.push("gone"); return gone; } };
            } });
        },
      } });
    },
    pingIntervalMs: 10, logger: { log: (_level, event) => { trace.push(event); } },
    scheduleGroupCheck: (ms, check) => {
      trace.push(`schedule ${ms}`);
      checks.add(check);
      return () => { trace.push("cancel group check"); checks.delete(check); };
    },
  });
  assert.ok(deps);
  const { start: startSession } = deps;
  const start = () => startSession({ model: "sample", conversationId: "sample-1", maxTurnCalls: 12,
    currentTurn: () => undefined, signal: abort.signal, retainUntil: (released) => { retained.push(released); },
    admitPermission: () => false, permissionTools: () => undefined, onUpdate: () => {}, onFailure: () => {}, onPermissionRejected: () => {} });
  const session = async () => { const result = await start(); assert.ok(result.ok); return result.value; };
  const checkGroup = (hasGone: boolean) => { gone = hasGone; for (const check of [...checks]) check(); };
  return { leg, trace, phases, abort, exit, retained, start, session, checkGroup, onClose: (stop: () => Promise<void>) => { closeSession = stop; } };
};

const cleanChild = ["kill", "revoke", "exit", "gone", "remove", "binding exit"];
const beforeBind = ["prepare", "create", "check"];
const beforeIdentity = [...beforeBind, "bind", "pending", "runner", "identity", "start time"];
const beforeOpen = [...beforeIdentity, "started", "client", "open"];

for (const [fault, code, trace] of [
  ["create", "controls_unavailable", ["prepare", "create"]],
  ["check", "controls_unavailable", [...beforeBind, "remove"]],
  ["bridge", "controls_unavailable", [...beforeBind, "remove"]],
  ["port", "controls_unavailable", [...beforeBind, "remove"]],
  ["bind", "sample_failure", [...beforeBind, "bind", "remove"]],
  ["pending", "controls_unavailable", [...beforeBind, "bind", "pending", "revoke", "remove", "binding exit"]],
  ["runner", "sample_failure", [...beforeBind, "bind", "pending", "runner", "revoke", "remove", "binding exit"]],
  ["timeout", "process_check_timeout", [...beforeIdentity, ...cleanChild]],
  ["process_missing", "process_exited", [...beforeIdentity, ...cleanChild]],
  ["query_failed", "controls_unavailable", [...beforeIdentity, ...cleanChild]],
  ["started", "controls_unavailable", [...beforeIdentity, "started", ...cleanChild]],
  ["open", "sample_failure", [...beforeOpen, ...cleanChild]],
] as const) {
  it(`cleans up in order after ${fault} fails`, async () => {
    const f = fixture({ fault });
    assert.deepEqual(await f.start(), err(code));
    f.abort.abort();
    assert.deepEqual(f.trace, trace);
  });
}

it("does not create a workspace for a start that is already aborted", async () => {
  const f = fixture();
  f.abort.abort();
  assert.deepEqual(await f.start(), err("relay_shutting_down"));
  assert.deepEqual(f.trace, ["prepare"]);
});

it("removes the workspace without a binding if the start aborts after the check", async () => {
  const f = fixture({ abortAt: "check" });
  assert.deepEqual(await f.start(), err("relay_shutting_down"));
  assert.deepEqual(f.trace, [...beforeBind, "remove"]);
});

it("stops the child without an open if the start aborts after the owner mark", async () => {
  const f = fixture({ abortAt: "started" });
  assert.deepEqual(await f.start(), err("relay_shutting_down"));
  assert.deepEqual(f.trace, [...beforeIdentity, "started", "kill", "exit", "kill", "revoke", "gone", "remove", "binding exit"]);
});

it("opens in order and stops only once even when a second stop asks for evidence", async () => {
  const f = fixture({ deferExit: true });
  const session = await f.session();
  f.abort.abort();
  assert.deepEqual(f.trace, beforeOpen);
  const first = session.stop(true);
  const second = session.stop(true);
  assert.equal(session.hookEvidence?.(), "not read");
  assert.deepEqual(f.trace.slice(beforeOpen.length), ["kill", "revoke"]);
  f.exit.release();
  await Promise.all([first, second]);
  assert.equal(session.hookEvidence?.(), "read");
  assert.deepEqual(f.trace.slice(beforeOpen.length), ["kill", "revoke", "exit", "evidence", "binding exit", "gone", "remove"]);
});

it("retains the slot until the group exits and reports a late remove fault", async () => {
  const f = fixture({ liveGroup: true, removeFault: true });
  await (await f.session()).stop();
  assert.equal(f.retained.length, 1);
  f.checkGroup(false);
  assert.deepEqual(f.trace.slice(beforeOpen.length), ["kill", "revoke", "exit", "gone", "schedule 1000", "binding exit", "gone"]);
  f.checkGroup(true);
  await f.retained[0];
  assert.deepEqual(f.trace.slice(-4), ["gone", "cancel group check", "remove", "sample.controls"]);
});

it("cancels a pending check before close and does not start another check during close", async () => {
  const f = fixture({ liveGroup: true });
  await (await f.session()).stop();
  const second = await f.session();
  f.onClose(second.stop);
  const before = f.trace.length;
  await f.leg.close();
  f.checkGroup(true);
  assert.equal(f.retained.length, 1);
  assert.deepEqual(f.trace.slice(before), ["cancel group check", "close conversations", "kill", "revoke", "gone", "flush"]);
});

for (const kind of ["refusal", "throw"] as const) {
  it(`shares preparation among parallel starts and retries after a ${kind}`, async () => {
    const release = latch();
    const f = fixture({ prepare: async (attempt) => {
      if (attempt !== 1) return ok(undefined);
      await release.promise;
      if (kind === "throw") throw new Error("Sample preparation fault");
      return err("sample_failure");
    } });
    const first = f.start();
    const parallel = f.start();
    await tick();
    assert.deepEqual(f.trace, ["prepare"]);
    release.release();
    const error = err(kind === "throw" ? "start_failed" : "sample_failure");
    assert.deepEqual(await Promise.all([first, parallel]), [error, error]);
    await f.session();
    assert.deepEqual(f.trace, ["prepare", ...beforeOpen]);
  });
}

for (const phase of ["prompt", "answer", ["Read", "Read"]] as const) {
  it(`enforces the provider check for ${typeof phase === "string" ? phase : "tool names"}`, async () => {
    const f = fixture({ refuse: phase });
    const session = await f.session();
    assert.deepEqual(await session.checkControls(phase), err("sample_failure"));
    assert.deepEqual(f.phases, [phase]);
  });
}

it("refuses a successful prompt if the post-prompt check fails", async () => {
  const f = fixture({ afterPromptFault: true });
  assert.deepEqual(await (await f.session()).prompt("sample", 50), err("sample_failure"));
  assert.deepEqual(f.trace.slice(-2), ["prompt", "after prompt"]);
});

const exchange = (t: TestContext, onHead?: () => void) => {
  const req = new IncomingMessage(new Socket());
  const res = new ServerResponse(req);
  const writeHead = res.writeHead.bind(res);
  const head = t.mock.method(res, "writeHead", (...args: Parameters<ServerResponse["writeHead"]>) => {
    onHead?.();
    return writeHead(...args);
  });
  return { req, res, end: t.mock.method(res, "end"), write: t.mock.method(res, "write"), head };
};

it("uses an injected session start to render a reply and closes its conversation manager", async (t) => {
  const { createAcpReplyLeg } = await import("../../src/acp-leg.js");
  assert.equal(typeof createAcpReplyLeg, "function");
  const trace: string[] = [];
  const { req, res, head, end } = exchange(t);
  const leg = createAcpReplyLeg<Extra, string>({ errors, messageIdPrefix: "msg_sample_", createConversations: ({ start }) => ({
    submit: (model, _body, reply) => {
      void start({ model, conversationId: "sample-1", maxTurnCalls: 1, signal: reply.signal,
        retainUntil: () => {}, currentTurn: () => undefined, admitPermission: () => false, permissionTools: () => undefined,
        onUpdate: () => {}, onFailure: () => {}, onPermissionRejected: () => {} }).then((result) => {
        if (!result.ok) reply.fail(result.error, result.detail);
      });
      return ok(undefined);
    },
    endHeldBy: () => {}, close: async () => { trace.push("close"); },
  }) }, {
    pingIntervalMs: 10, logger: { log: () => {} },
    start: async ({ model }) => { trace.push(model); return { ...err("sample_failure"), detail: "Fixed start refusal." }; },
  });
  await leg.handleMessages(req, res, Buffer.alloc(0), {}, "sample");
  await leg.close();
  assert.equal(head.mock.calls[0]?.arguments[0], 503);
  assert.deepEqual(JSON.parse(String(end.mock.calls[0]?.arguments[0])),
    { type: "error", error: { type: "api_error", message: "Fixed start refusal." } });
  assert.deepEqual(trace, ["sample", "close"]);
});

for (const choice of ["first row", "repeat row", "direct detail"] as const) {
  it(`renders the ${choice} for a refused submission`, async (t) => {
    const f = fixture({ submit: () => ({ ok: false, error: "sample_failure", detail: "Sample detail.",
      ...(choice === "direct detail" ? {} : { repeat: true }) }),
    ...(choice !== "repeat row" ? {} : { repeatFailure: (_error, detail) => ({ error: "sample_repeat", ...(detail === undefined ? {} : { detail }) }) }) });
    const { req, res, end, head } = exchange(t, () => { f.trace.push("headers"); });
    await f.leg.handleMessages(req, res, Buffer.alloc(0), {}, "sample");
    const status = choice === "repeat row" ? 409 : 503;
    const type = choice === "repeat row" ? "invalid_request_error" : "api_error";
    const message = choice === "first row" ? "Sample failure." : "Sample detail.";
    assert.equal(head.mock.calls[0]?.arguments[0], status);
    assert.deepEqual(head.mock.calls[0]?.arguments[1], { "content-type": "application/json", "x-should-retry": "false",
      "x-subswitch-synthesized": "1" });
    assert.deepEqual(JSON.parse(String(end.mock.calls[0]?.arguments[0])), { type: "error", error: { type, message } });
    assert.deepEqual(f.trace, [choice === "repeat row" ? "sample.repeated" : "sample.failed", "headers"]);
  });
}

it("opens the stream at the first ping before any text or tool call", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { req, res, head, write } = exchange(t);
  const f = fixture({ submit: (reply) => {
    reply.begin?.({ inputTokens: 0, outputTokens: 0, source: "estimate" });
    t.mock.timers.tick(9);
    assert.equal(head.mock.callCount(), 0);
    t.mock.timers.tick(1);
    assert.equal(head.mock.calls[0]?.arguments[0], 200);
    assert.equal(write.mock.calls[0]?.arguments[0], 'event: ping\ndata: {"type":"ping"}\n\n');
    reply.end({ stopReason: "end_turn" });
    return ok(undefined);
  } });
  await f.leg.handleMessages(req, res, Buffer.alloc(0), { stream: true }, "sample");
  assert.equal(head.mock.callCount(), 1);
  assert.match(String(write.mock.calls[1]?.arguments[0]), /^event: message_start\n/u);
});

it("ends an open stream with an error and sends no text or end frame after it", async (t) => {
  const f = fixture({ submit: (reply) => {
    reply.text("first");
    reply.fail("sample_failure", "Sample detail.");
    reply.text("extra");
    reply.end({ stopReason: "end_turn" });
    return ok(undefined);
  } });
  const { req, res, head, write, end } = exchange(t);
  await f.leg.handleMessages(req, res, Buffer.alloc(0), { stream: true }, "sample");
  assert.equal(head.mock.callCount(), 1);
  assert.equal(head.mock.calls[0]?.arguments[0], 200);
  assert.match(String(write.mock.calls[0]?.arguments[0]), /"id":"msg_sample_[0-9a-f-]+"/u);
  assert.match(String(write.mock.calls[2]?.arguments[0]), /"text":"first"/u);
  assert.equal(write.mock.callCount(), 3);
  assert.deepEqual(end.mock.calls.map(({ arguments: args }) => args[0]), [
    'event: error\ndata: {"type":"error","error":{"type":"api_error","message":"Sample detail."}}\n\n',
  ]);
});
