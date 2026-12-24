import { createAgyAcp } from "../../src/agy-acp.js";
import { createAgyConversations, type AgyConversationDeps, type AgyConversationReply } from "../../src/agy-conversation.js";
import type { AgyToolUse } from "../../src/agy-history.js";
import type { AgyMcpCall } from "../../src/agy-mcp.js";
import { object } from "../../src/plain-object.js";
import { err, ok } from "../../src/result.js";
import { fakeAgyInMemory, type FakeAgyScenario } from "../../test/helpers/agy-fake-acp.js";
import type { checkResults as CheckResults, createLedger, Evidence, Run } from "./agy-live-check.js";
import { createReadFixture } from "./live-check-shared.js";

const BRIDGE = "ssabcdefghijklmnop";
const LIMITS = { maxConversations: 1, maxLiveProcesses: 1, maxActivePrompts: 1, maxHeldCalls: 2,
  toolCallWindowMs: 5, startTimeoutMs: 1000, maxPromptBytes: 4096, maxRunOutputTokens: 256 } as const;
const READ = { name: "Read", input_schema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] } };
const GREP = { name: "Grep", input_schema: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] } };
const TEXT = { kind: "text", deltas: ["ready", "."] } as const;
const SEARCH_DENIAL = { kind: "update", update: { toolCallId: "fixture-search", sessionUpdate: "tool_call_update",
  name: "search_web", status: "failed", rawOutput: `tool call denied by pre-tool hook: Subswitch refused this agy tool (bridge ${BRIDGE}).` } } as const;
const SCENARIOS = {
  text: { prompts: [[TEXT]], usage: { inputTokens: 10, outputTokens: 2 } },
  builtin: { prompts: [[SEARCH_DENIAL]] },
  cancel: { prompts: [[TEXT, { kind: "wait", ms: 1000 }], [TEXT]] },
  parallel: { prompts: [[{ kind: "mcp", tools: ["Read", "Read"] }, TEXT]] },
} as const satisfies Record<Run, FakeAgyScenario>;
const OPENING = { builtin: "Request built-in search_web once for the word test. Use no bridge tool.", text: "Reply with ready.",
  cancel: "Begin a short reply.", parallel: "Read the two fixtures at once." } as const satisfies Record<Run, string>;

const stopAfter = <T>(promise: Promise<T>, ms: number): Promise<T | undefined> => new Promise((done) => {
  const timer = setTimeout(() => done(undefined), ms);
  void promise.then((value) => { clearTimeout(timer); done(value); }, () => { clearTimeout(timer); done(undefined); });
});
const deferred = <T>() => {
  let resolve = (_value: T): void => {};
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
};
const noTrace = async (): Promise<void> => {};

export async function fakeVersion(admitSpawn: ReturnType<typeof createLedger>["spawn"]): Promise<boolean> {
  const { runner, stop } = fakeAgyInMemory({}, { admitSpawn, trace: noTrace,
    connect: () => ({ open: async () => {}, call: async () => true, close: async () => 0 }) });
  try { return runner.checkLayout().ok && (await runner.checkVersion("/fixture/version")).ok; }
  finally { stop(); }
}

const user = (content: unknown) => ({ role: "user", content });
const assistant = (content: unknown) => ({ role: "assistant", content });
const readResult = (call: AgyToolUse, content: string) => ({ type: "tool_result", tool_use_id: call.id, content });

type Reply = { readonly type: "end" | "cancel" | "fail"; readonly code: string; readonly text: string }
  | { readonly type: "tools"; readonly calls: readonly AgyToolUse[] };
const capture = (maxBytes: number, cancelOnText: boolean) => {
  const request = new AbortController();
  const output = deferred<Reply>();
  const parts: string[] = [];
  let bytes = 0;
  const reply: AgyConversationReply = {
    signal: request.signal,
    text: (delta) => {
      bytes += Buffer.byteLength(delta);
      if (bytes > maxBytes || cancelOnText) {
        output.resolve({ type: cancelOnText ? "cancel" : "fail", code: "reply_cap", text: delta });
        request.abort();
      } else parts.push(delta);
    },
    end: ({ stopReason }) => output.resolve({ type: "end", code: stopReason, text: parts.join("") }),
    fail: (error) => output.resolve({ type: "fail", code: error, text: "" }),
    tools: (calls) => output.resolve({ type: "tools", calls }),
  };
  return { reply, done: output.promise };
};

export async function fakeRun(run: Run, ledger: ReturnType<typeof createLedger>, evidence: Evidence[],
  { checkResults, replyBytes, timeoutMs }: { readonly checkResults: typeof CheckResults; readonly replyBytes: number; readonly timeoutMs: number }): Promise<boolean> {
  const files = run === "parallel" ? [createReadFixture(), createReadFixture()] : [];
  const paths = files.map((_, i) => `/fixture/${run}/case-${i + 1}.json`);
  const expected = files.map(({ readOutput }) => readOutput);
  let context: Parameters<AgyConversationDeps["start"]>[0] | undefined;
  let closed = false;
  let returned = 0;
  const cancelled = deferred<boolean>();
  const blocked = deferred<boolean>();
  const fake = fakeAgyInMemory(SCENARIOS[run], { admitSpawn: ledger.spawn, trace: noTrace,
    connect: (_server, signal, baseId) => {
      const session = {};
      return { open: async () => {}, close: async () => 200,
        call: (name, index) => {
          const path = paths[index];
          const expectedResult = expected[index];
          if (path === undefined || expectedResult === undefined) return Promise.resolve(true);
          const done = deferred<boolean>();
          let pending = true;
          const call: AgyMcpCall = { name, input: { file_path: path }, session, requestId: baseId + index,
            isOpen: () => pending && !signal.aborted,
            answer: (answer) => {
              if (!call.isOpen()) return false;
              pending = false;
              const valid = checkResults([expectedResult], [answer]);
              if (valid) returned++;
              done.resolve(!valid);
              return true;
            } };
          if (!context?.currentTurn()?.hold(call).ok) return Promise.resolve(true);
          return stopAfter(done.promise, 1000).then((failed) => failed ?? true);
        } };
    } });
  const limits = { ...LIMITS, conversationIdleMs: timeoutMs, requestTimeoutMs: timeoutMs, streamIdleTimeoutMs: timeoutMs };
  const conversations = createAgyConversations(limits, {
    report: () => {},
    reportPrevention: (result, hook, searchWeb) => {
      if (run !== "builtin" || !searchWeb) return;
      evidence.push({ toolClass: "B", result });
      blocked.resolve(hook === "deny_present" && result === "refused_by_agy");
    },
    admitResults: (answers) => checkResults(expected, answers),
    recordUsage: ({ outcome }) => { if (outcome === "cancelled") cancelled.resolve(true); },
    start: async (ctx) => {
      context = ctx;
      const child = await fake.runner.start(`/fixture/${run}`, ctx.signal);
      if (!child.ok) return child;
      void child.value.exited.then(() => { closed = true; });
      const acp = createAgyAcp(child.value, { ...ctx, bridgeName: BRIDGE, tools: ctx.permissionTools, admitPrompt: ledger.prompt });
      const opened = await acp.open({ cwd: `/fixture/${run}`, model: ctx.model, timeoutMs: LIMITS.startTimeoutMs,
        server: { type: "http", name: BRIDGE, url: "http://127.0.0.1:1/fixture", headers: [] } });
      if (!opened.ok) { child.value.killGroup(); return opened; }
      return ok({ bridgeName: BRIDGE, checkControls: async () => ok(undefined),
        prompt: async (text, ms) => ms === undefined ? err("acp_protocol") : acp.prompt([{ type: "text", text }], ms),
        hookEvidence: () => run === "builtin" ? "deny_present" : "no_deny_record",
        cancel: acp.cancel, revoke: () => {}, stop: async () => { child.value.stdin.end(); await child.value.exited; } });
    },
  });
  const submit = (messages: readonly unknown[], cancelOnText = false) => {
    const res = capture(replyBytes, cancelOnText);
    const admitted = conversations.submit("gemini-4-hydrogen", { model: "agy:hydrogen", max_tokens: 100, stream: true,
      messages, tools: [READ, GREP] }, res.reply);
    return admitted.ok ? stopAfter(res.done, 2000) : Promise.resolve(undefined);
  };
  const input = [user(OPENING[run])];
  try {
    const first = await submit(input, run === "cancel");
    if (run === "builtin") return first?.type === "fail" && first.code === "builtin_tool_blocked" && await stopAfter(blocked.promise, 1000) === true;
    if (run === "text") return first?.type === "end" && first.text === "ready." && !closed;
    if (run === "cancel") {
      if (first?.type !== "cancel" || first.text !== "ready" || !await stopAfter(cancelled.promise, 1000) || closed) return false;
      const follow = await submit([...input, user("Reply with ready.")]);
      return follow?.type === "end" && follow.text === "ready." && !closed;
    }
    if (first?.type !== "tools" || first.calls.length !== expected.length || !first.calls.every((call, i) =>
      call.name === "Read" && object(call.input)?.file_path === paths[i])) return false;
    const next = await submit([...input, assistant(first.calls), user(first.calls.map((call, i) => readResult(call, expected[i] ?? "")))]);
    if (returned !== expected.length) return false;
    return next?.type === "end" && next.text === "ready." && !closed;
  } finally {
    await conversations.close();
    fake.stop();
  }
}
