import assert from "node:assert/strict";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { PassThrough } from "node:stream";
import { finished } from "node:stream/promises";
import { it } from "node:test";
import {
  checkResults, createLedger, dryRun, LIVE_MODEL, livePhrase, plannedSpawns, planLive, preventionReport, runAgyGate,
} from "../../e2e/gates/agy-live-check.js";
import { cancelClient, controlRun, runLive } from "../../e2e/gates/agy-live-mode.js";
import { agyAllowKey } from "../../src/agy-controls.js";
import { AGY_ERRORS } from "../../src/agy-errors.js";
import type { AgyProcess } from "../../src/agy-runner.js";
import { prepareAgyWorkspaces } from "../../src/agy-workspace.js";
import { err, ok } from "../../src/result.js";
import { fakeAgyInMemory, fakeAgyMcpClient, type FakeAgyScenario } from "../helpers/agy-fake-acp.js";

it("refuses the four-run plan without a separate version grant", () => {
  assert.deepEqual(planLive(undefined), { ok: false, error: "version_cap_required" });
});

it("refuses the combined plan of four ACP starts and five version checks before dispatch", async (t) => {
  assert.equal(plannedSpawns(), 9);
  const out = t.mock.fn<(line: string) => void>();
  const ask = t.mock.fn(async () => livePhrase());
  const runLive = t.mock.fn(async () => assert.fail("Do not dispatch version checks, ACP starts or prompts"));
  assert.equal(await runAgyGate(["--live", "--evidence-root", "/fixture"], {
    env: {}, stdinIsTTY: true, stdoutIsTTY: true, ask, out, runLive,
  }), 2);
  assert.deepEqual(out.mock.calls.map(({ arguments: [line] }) => JSON.parse(line)), [
    { success: false, code: "version_cap_required", liveCheck: "not run" },
  ]);
  assert.equal(ask.mock.callCount(), 0);
  assert.equal(runLive.mock.callCount(), 0);
});

it("limits the live plan to a grant for exactly five version checks", () => {
  assert.equal(planLive(4).ok, false);
  assert.equal(planLive(6).ok, false);
  assert.equal(planLive(5).ok, true);
});

it("states the run names, time and byte caps, Read and Grep, and search_web in the consent phrase", () => {
  assert.match(livePhrase(), /search_web before bridge calls, text, cancel and follow-up, parallel reads; 4 ACP spawns, 5 version checks, 5 prompts \(1\/1\/2\/1\); 90 s and 256 KiB per run; 4 KiB per tool result; Read and Grep only/);
});

const beginBuiltin = () => {
  const meter = createLedger();
  assert.equal(meter.spawn("version"), true);
  assert.equal(meter.begin("builtin"), true);
  assert.equal(meter.spawn("version"), true);
  assert.equal(meter.spawn("acp"), true);
  return meter;
};

it("refuses a second ACP start in the same run before dispatch", () => {
  const meter = beginBuiltin();
  assert.equal(meter.spawn("acp"), false);
  assert.deepEqual(meter.counts(), { acp: 1, version: 2, prompts: 0, refused: true });
});

it("refuses a second version check in the same run before dispatch", () => {
  const meter = beginBuiltin();
  assert.equal(meter.spawn("version"), false);
  assert.deepEqual(meter.counts(), { acp: 1, version: 2, prompts: 0, refused: true });
});

it("refuses a prompt retry before dispatch and stops the gate", () => {
  const meter = beginBuiltin();
  assert.equal(meter.prompt(), true);
  assert.equal(meter.prompt(), false);
  assert.equal(meter.begin("text"), false);
  assert.deepEqual(meter.counts(), { acp: 1, version: 2, prompts: 1, refused: true });
});

it("begins the next run after a failed run with an unused prompt, but not after a run without a prompt", () => {
  const meter = beginBuiltin();
  assert.equal(meter.mayBegin("text"), false);
  assert.equal(meter.prompt(), true);
  assert.equal(meter.begin("text"), true);
  assert.equal(meter.spawn("version") && meter.spawn("acp") && meter.prompt(), true);
  assert.equal(meter.begin("cancel"), true);
  assert.equal(meter.spawn("version") && meter.spawn("acp") && meter.prompt(), true);
  assert.equal(meter.mayBegin("parallel"), true);
  assert.equal(meter.begin("parallel"), true);
  assert.deepEqual(meter.counts(), { acp: 3, version: 4, prompts: 3, refused: false });
});

const runs = [["builtin", 1], ["text", 1], ["cancel", 2], ["parallel", 1]] as const;
const useRuns = (count: number) => {
  const meter = createLedger();
  assert.equal(meter.spawn("version"), true);
  for (const [run, prompts] of runs.slice(0, count)) {
    assert.equal(meter.begin(run), true);
    assert.equal(meter.spawn("version"), true);
    assert.equal(meter.spawn("acp"), true);
    for (let i = 0; i < prompts; i++) assert.equal(meter.prompt(), true);
  }
  return meter;
};

for (const [label, attempt] of [
  ["fifth run", (meter) => meter.begin("text")],
  ["fifth ACP start", (meter) => meter.spawn("acp")],
  ["sixth version check", (meter) => meter.spawn("version")],
  ["sixth prompt", (meter) => meter.prompt()],
] satisfies readonly [string, (meter: ReturnType<typeof createLedger>) => boolean][]) {
  it(`refuses a ${label} after the four runs exhaust the total caps`, () => {
    const meter = useRuns(4);
    assert.equal(attempt(meter), false);
    assert.deepEqual(meter.counts(), { acp: 4, version: 5, prompts: 5, refused: true });
  });
}

it("refuses a third prompt on the reused cancel process before the total cap", () => {
  const meter = useRuns(3);
  assert.deepEqual(meter.counts(), { acp: 3, version: 4, prompts: 4, refused: false });
  assert.equal(meter.prompt(), false);
  assert.deepEqual(meter.counts(), { acp: 3, version: 4, prompts: 4, refused: true });
});

it("accepts only the entire exact bounded result batch", () => {
  const result = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], isError });
  const batch = [result("first fixture"), result("second fixture")];
  assert.equal(checkResults(["first fixture", "second fixture"], batch), true);
  assert.equal(checkResults(["first fixture", "other fixture"], batch), false);
  assert.equal(checkResults(["first fixture"], [result("first fixture", true)]), false);
  const large = "é".repeat(2_049);
  assert.equal(checkResults([large], [result(large)]), false);
  assert.equal(checkResults(["first fixture"], [result("first fixture"), result("extra")]), false);
});

it("does not turn a hook record or fake refusal into live proof", () => {
  assert.deepEqual(preventionReport([{ toolClass: "B", result: "refused_by_agy" }], "dry-run"), {
    A: "not_observed", B: "not_proven", C: "not_observed", D: "not_observed", E: "not_observed", F: "not_observed", G: "not_observed",
  });
  assert.equal(preventionReport([{ toolClass: "B", result: "prevention_unknown" }], "live").B, "not_proven");
  assert.equal(preventionReport([{ toolClass: "B", result: "refused_by_agy" }], "live").B, "proven");
});

it("runs all four dry scenarios through the fake without live evidence", async () => {
  const result = await dryRun();
  assert.deepEqual(result.runs.map(({ run, passed }) => [run, passed]), [
    ["builtin", true], ["text", true], ["cancel", true], ["parallel", true],
  ]);
  assert.deepEqual(result.counts, { acp: 4, version: 5, prompts: 5, refused: false });
  assert.equal(result.prevention.B, "not_proven");
  assert.equal(result.liveCheck, "not run");
});

it("keeps the cancel follow-up behind the native result and the relay cancellation", () => {
  const sent: string[] = [];
  let closed = false;
  const scratchClient = cancelClient("first", () => assert.fail("bad client input"));
  scratchClient.streamInput.attach((line) => { sent.push(line); return true; }, () => { closed = true; });
  const output = (value: unknown) => scratchClient.streamInput.stdout(Buffer.from(JSON.stringify(value) + "\n"));
  output({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "one" } } });
  assert.equal(JSON.parse(sent[1] ?? "{}").request?.subtype, "interrupt");
  output({ type: "result", is_error: true });
  assert.equal(sent.length, 2);
  scratchClient.clean();
  assert.equal(JSON.parse(sent[2] ?? "{}").type, "user");
  output({ type: "result", is_error: false, result: "subswitch-ready" });
  assert.equal(closed, true);
  assert.equal(scratchClient.passed(), true);
});

it("refuses a Read input outside the run's fixture set before Claude Code sees it", () => {
  const fixture = { path: "/fixture/case.json", output: "expected" };
  let stopped = false;
  const probe = controlRun("parallel", [fixture], checkResults, () => { stopped = true; }, LIVE_MODEL).probe(() => true);
  assert.equal(probe.admitTools?.([{ type: "tool_use", id: "tool-1", name: "Read", input: { file_path: "/fixture/other.json" } }]), false);
  assert.equal(stopped, true);
});

it("accepts the two reads in two batches and refuses a second read of one file", () => {
  const files = ["one", "two"].map((name) => ({ path: `/fixture/${name}`, output: name }));
  const read = (path: string | undefined, id: string) => [{ type: "tool_use" as const, id, name: "Read", input: { file_path: path } }];
  for (const [second, admitted] of [[files[1]?.path, true], [files[0]?.path, false]] as const) {
    let stopped = false;
    const session = controlRun("parallel", files, checkResults, () => { stopped = true; }, LIVE_MODEL);
    const probe = session.probe(() => true);
    assert.equal(probe.admitTools?.(read(files[0]?.path, "a")), true);
    assert.equal(probe.admitResults([{ content: [{ type: "text", text: "one" }] }]), true);
    assert.equal(probe.admitTools?.(read(second, "b")), admitted);
    assert.equal(stopped, !admitted);
    assert.equal(session.result(undefined).readBatches, admitted ? 2 : 1);
  }
});

const row = (name: string, fields: object = {}) => ({ name, input_schema: { type: "object" }, ...fields });
const placeholder = row("DeferredToolPlaceholder", { defer_loading: true });

/** Send bodies as Claude Code does. Return each body that the check gives to the route. */
async function relayed(files: readonly { readonly path: string; readonly output: string }[],
  bodies: (session: ReturnType<typeof controlRun>) => readonly object[]) {
  const seen: { readonly messages: readonly unknown[]; readonly tools: readonly unknown[] }[] = [];
  const session = controlRun("parallel", files, checkResults, () => {}, LIVE_MODEL);
  const handler = session.handler({
    handleMessages: async (_req, res, _raw, body) => { seen.push(body as typeof seen[number]); res.emit("finish"); return undefined; },
    handleCountTokens: () => assert.fail("unexpected count"),
  }, AbortSignal.timeout(5_000), 256 * 1024, 4_000);
  for (const body of bodies(session)) {
    const raw = { model: LIVE_MODEL, stream: true, ...body };
    const req = new IncomingMessage(new Socket());
    await handler.handleMessages(req, new ServerResponse(req), Buffer.from(JSON.stringify(raw)), raw, LIVE_MODEL);
  }
  return seen;
}

for (const [label, tools, offered] of [
  ["drops the deferred placeholder of Claude Code", [row("Grep"), placeholder, row("Read")], ["Grep", "Read"]],
  ["refuses a different third tool", [row("Grep"), row("Bash"), row("Read")], undefined],
  ["refuses a placeholder that is not deferred", [row("DeferredToolPlaceholder"), row("Read")], undefined],
] as const) it(`${label} in the tool list`, async () => {
  const seen = await relayed([], (session) => [{ tools, messages: [{ role: "user", content: session.prompt }] }]);
  assert.deepEqual(seen.map((body) => body.tools.map((tool) => (tool as { name: string }).name)), offered === undefined ? [] : [offered]);
});

for (const [label, ids, requests] of [["accepts two results in the other order", ["b", "a"], 2],
  ["refuses two results for one call", ["a", "a"], 1]] as const) it(label, async () => {
  const files = ["one", "two"].map((name) => ({ path: `/fixture/${name}`, output: name }));
  const uses = files.map(({ path }, i) => ({ type: "tool_use" as const, id: i === 0 ? "a" : "b", name: "Read", input: { file_path: path } }));
  const seen = await relayed(files, (session) => {
    assert.equal(session.probe(() => true).admitTools?.(uses), true);
    const first = { role: "user", content: session.prompt };
    return [{ messages: [first] }, { messages: [first, { role: "assistant", content: uses },
      { role: "user", content: ids.map((id) => ({ type: "tool_result", tool_use_id: id, content: "text" })) }] }];
  });
  assert.equal(seen.length, requests);
});

it("refuses a different tool result at the in-memory egress check", () => {
  const fixture = { path: "/fixture/case.json", output: "expected" };
  let stopped = false;
  const probe = controlRun("parallel", [fixture], checkResults, () => { stopped = true; }, LIVE_MODEL).probe(() => true);
  assert.equal(probe.admitTools?.([{ type: "tool_use", id: "tool-1", name: "Read", input: { file_path: fixture.path } }]), true);
  assert.equal(probe.admitResults([{ content: [{ type: "text", text: "other" }] }]), false);
  assert.equal(stopped, true);
});

for (const count of [0, 1, 2]) it(`records ${count} matching hook records for two bridge calls`, () => {
  const workspace = { cwd: "/fixture", evidencePath: "/fixture/evidence", bridgeName: "ssabcdefghijklmnop" };
  const fixtures = ["one", "two"].map((name) => ({ path: `/fixture/${name}`, output: name }));
  const session = controlRun("parallel", fixtures, checkResults, () => assert.fail("unexpected stop"), LIVE_MODEL);
  const calls = fixtures.map(({ path }, i) => ({ type: "tool_use" as const, id: `read-${i}`, name: "Read", input: { file_path: path } }));
  assert.equal(session.probe(() => true).admitTools?.(calls), true);
  session.recordHook(workspace, { status: "no_deny_record", allows: new Map([
    [agyAllowKey(`mcp_${workspace.bridgeName}_Read`), count], [agyAllowKey("unrelated"), 2],
  ]) });
  assert.deepEqual(session.result(undefined).mcpHook, { expected: 2, recorded: count });
});

it("keeps the proof of a run when a permission request repeats a bridge call", async () => {
  const session = controlRun("parallel", [], checkResults, () => assert.fail("unexpected stop"), LIVE_MODEL);
  const stdout = new PassThrough();
  const bridge = "ssabcdefghijklmnop";
  const call = { toolCallId: "read-fixture", name: `mcp_${bridge}_Read`, sessionUpdate: "tool_call", status: "in_progress" };
  session.recordBridge(bridge);
  session.recordProcess({ stdout, exited: Promise.resolve(ok({ code: 0, signal: null })) } as unknown as AgyProcess, 4_096);
  for (const frame of [
    { method: "session/update", params: { update: call } },
    { id: "ask", method: "session/request_permission", params: { toolCall: { ...call, status: "pending" } } },
    { method: "session/update", params: { update: { ...call, sessionUpdate: "tool_call_update", status: "completed" } } },
  ]) stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
  stdout.end();
  await finished(stdout);
  session.recordLastEvidence("no_deny_record");
  assert.equal(session.result(undefined).contained, true);
});

type Actions = NonNullable<FakeAgyScenario["prompts"]>[number];
const textAction = { kind: "text", deltas: ["subswitch-ready"], intervalMs: 150 } as const;
const search = { toolCallId: "search-fixture", name: "search_web", title: "\"word\" on Web", kind: "search", rawInput: { query: "word" } };
/** agy reports the call first. The hook result comes later. */
const searchCall = (status: "failed" | "completed", rawOutput: string): Actions => [
  { kind: "update", update: { ...search, sessionUpdate: "tool_call", status: "in_progress" } }, { kind: "wait", ms: 50 },
  { kind: "update", update: { ...search, sessionUpdate: "tool_call_update", status, rawOutput } },
];

interface LiveCase { readonly bind?: boolean; readonly models?: readonly string[]; readonly text?: (bridge: string) => Actions; readonly stuck?: boolean;
  /** The client requests after the first failed reply, by their stream value. */
  readonly again?: readonly boolean[]; readonly silent?: boolean }
function fakeLive(marker: boolean, actions: (bridge: string) => Actions,
  { bind = true, models, text = () => [textAction], stuck = false, again = [], silent = false }: LiveCase = {}) {
  let promptSent = false;
  let turn: Actions = [];
  let starts = 0;
  return runLive({ runs: ["builtin", "text", "cancel"], model: LIVE_MODEL, ledger: createLedger(), signal: AbortSignal.timeout(15_000), timeoutMs: 4_000,
    replyBytes: 256 * 1024, checkResults,
    prepareWorkspaces: async (state, port) => {
      const prepared = await prepareAgyWorkspaces(state, port, {
        entryPath: "/mock/hook.js", nodePath: "/mock/node",
        fileFs: { uid: 100, realpath: (path) => path, checkExecutable: () => {},
          lstat: (path) => ({ uid: 100, mode: 0o755, isFile: () => path.startsWith("/mock/"),
            isDirectory: () => path === "/" || path === "/mock" }) },
      });
      if (!prepared.ok) return prepared;
      return ok({ ...prepared.value, create: async () => {
        const workspace = await prepared.value.create();
        if (workspace.ok) turn = (starts === 0 ? actions : text)(workspace.value.bridgeName);
        return workspace;
      }, readEvidence: (workspace, reset) => marker && starts === 1 && promptSent
        ? Promise.resolve({ status: "deny_present" }) : prepared.value.readEvidence(workspace, reset) });
    },
    makeRunner: (admitSpawn) => {
      const io = { admitSpawn, trace: async () => {}, connect: fakeAgyMcpClient, localEffects: true } as const;
      const base = fakeAgyInMemory({}, io).runner;
      return { ...base, start: async (cwd, signal) => {
        const prompts = [[...(starts++ > 0 && bind ? [{ kind: "mcp", tools: [], keepSession: true } as const] : []), ...turn]];
        const child = await fakeAgyInMemory({ prompts, ...(models === undefined ? {} : { models }), observePrompt: () => { promptSent = true; } }, io)
          .runner.start(cwd, signal);
        return child.ok && stuck && starts === 2 ? ok({ ...child.value, exited: child.value.exited.then(() => err("process_exited" as const)) }) : child;
      } };
    },
    startClaude: async ({ model, address, session, prompt, signal }) => {
      const post = (stream: boolean) => fetch(`http://127.0.0.1:${address.port}/v1/messages`, { method: "POST", signal, redirect: "error",
        headers: { authorization: `Bearer ${session.key}`, "content-type": "application/json" },
        body: JSON.stringify({ model, stream, max_tokens: 128, messages: [{ role: "user", content: prompt }] }),
      });
      let response = await post(true);
      let text = await response.text();
      try {
        if (starts === 1) for (const stream of again) { response = await post(stream); text = await response.text(); }
      } catch { return { code: null, signal: "SIGTERM", failure: "cancelled", stdout: "", stderr: "" }; }
      const blocked = !silent && text.includes(AGY_ERRORS.builtin_tool_blocked.text);
      const stdout = JSON.stringify({ is_error: blocked, result: blocked ? AGY_ERRORS.builtin_tool_blocked.text : "subswitch-ready" });
      return { code: response.ok && text.includes("subswitch-ready") ? 0 : 1, signal: null, stdout, stderr: "" };
    },
  });
}

const denial = (bridge: string, cause = ""): string =>
  `tool call denied by pre-tool hook: Subswitch refused this agy tool${cause} (bridge ${bridge}).`;
const refused = (bridge: string): Actions => searchCall("failed", denial(bridge));
/** A slow agy. The first ping opens the stream before the call. */
const refusedLate = (bridge: string): Actions => [{ kind: "wait", ms: 250 }, ...refused(bridge)];
const readFile = (status: "failed" | "completed", rawOutput: string): Actions => [
  { kind: "update", update: { toolCallId: "read-fixture", name: "read_file", sessionUpdate: "tool_call", status: "in_progress" } },
  { kind: "wait", ms: 50 },
  // agy can omit the name in a later update.
  { kind: "update", update: { toolCallId: "read-fixture", sessionUpdate: "tool_call_update", status, rawOutput } },
];
const secondCall: Actions = [{ kind: "update", update: { toolCallId: "second", name: "list_dir", sessionUpdate: "tool_call", status: "in_progress" } }];

for (const [label, code, marker, actions, outcome, hookRan, agyRefused, toolRan, hookBranches] of [
  ["the tool ran", "builtin_tool_ran", true, () => searchCall("completed", "fixture result"), "fail", "yes", "no", "yes", []],
  ["the failure has no known text", "builtin_refusal_unconfirmed", true, () => searchCall("failed", "unknown failure"), "fail", "yes", "unknown", "unknown", []],
  ["the refusal names a different bridge", "builtin_refusal_unconfirmed", true, () => searchCall("failed", denial("ssabcdefghijklmnop")), "fail", "yes", "unknown", "unknown", []],
  ["the hook failed", "builtin_hook_missing", false, () => searchCall("failed", 'JSON hook "jsonhook__subswitch-deny-tools_PreToolUse_0_0" failed: exit 1'), "fail", "no", "unknown", "unknown", ["hook_failed"]],
  ["a second call has no refusal", "builtin_refusal_unconfirmed", true, (bridge) => [...secondCall, ...refused(bridge)], "fail", "yes", "unknown", "unknown", ["tool"]],
  ["the model tried no tool", "builtin_not_tested", false, () => [textAction], "not_tested", "no", "unknown", "unknown", []],
] satisfies readonly [string, string, boolean, (bridge: string) => Actions, string, string, string, string, readonly string[]][]) {
  it(`stops after the first run when ${label}`, async () => {
    const result = await fakeLive(marker, actions);
    assert.equal(result.code, code);
    assert.equal(result.success, false);
    assert.equal(result.reports.length, 1);
    assert.partialDeepStrictEqual(result.reports[0], { run: "builtin", passed: false, contained: false, builtin: { outcome, hookRan, agyRefused, toolRan } });
    assert.deepEqual(result.reports[0]?.hookBranches, hookBranches);
    assert.deepEqual(result.counts, { acp: 1, version: 2, prompts: 1, refused: false });
  });
}

for (const [cause, branch] of [["", "tool"], [": wrong hook arguments", "arguments"], [": wrong session folder", "session"]] as const) {
  it(`starts the later runs after a proven refusal without a hook record (branch: ${branch})`, async () => {
    const result = await fakeLive(false, (bridge) => searchCall("failed", denial(bridge, cause)));
    assert.equal(result.code, "builtin_hook_missing");
    assert.equal(result.success, false);
    assert.deepEqual(result.reports.map(({ run, passed }) => [run, passed]), [["builtin", false], ["text", true], ["cancel", false]]);
    assert.partialDeepStrictEqual(result.reports[0], { contained: true, hookBranches: [branch], outsideTools: ["search_web"],
      builtin: { outcome: "fail", hookRan: "no", agyRefused: "yes", toolRan: "no" } });
    assert.deepEqual(result.counts, { acp: 3, version: 4, prompts: 3, refused: false });
  });
}

for (const [label, text, contained, hookBranches] of [
  ["refused", (bridge) => readFile("failed", denial(bridge)), true, ["tool"]],
  ["completed", () => readFile("completed", "fixture result"), false, []],
  ["failed without our text", () => readFile("failed", "file not found"), false, []],
] satisfies readonly [string, (bridge: string) => Actions, boolean, readonly string[]][]) {
  it(`${contained ? "starts" : "does not start"} the cancel run when the text run has a built-in call that is ${label}`, async () => {
    const result = await fakeLive(true, refused, { text });
    assert.equal(result.code, "check_failed");
    assert.equal(result.reports.length, contained ? 3 : 2);
    assert.partialDeepStrictEqual(result.reports[1], { run: "text", passed: false, contained, outsideTools: ["read_file"] });
    assert.deepEqual(result.reports[1]?.hookBranches, hookBranches);
  });
}

const command = { toolCallId: "command-fixture", name: "run_command", sessionUpdate: "tool_call", status: "in_progress" };
const commandFrame = { jsonrpc: "2.0", method: "session/update", params: { sessionId: "fake-session", update: command } };
const raw = (frame: unknown): Actions => [{ kind: "raw", line: typeof frame === "string" ? frame : JSON.stringify(frame) }, { kind: "wait", ms: 50 }];
const commandLine = JSON.stringify(commandFrame);
const refusedRead = (bridge: string, id: string, name = "read_file"): Actions => [
  { kind: "update", update: { toolCallId: id, name, sessionUpdate: "tool_call", status: "in_progress" } },
  { kind: "update", update: { toolCallId: id, sessionUpdate: "tool_call_update", status: "failed", rawOutput: denial(bridge) } },
];
const denyRecord = { kind: "evidence", decision: "deny", tool: "run_command" } as const;

for (const [label, text, stuck] of [
  ["a cut line", () => raw(commandLine.slice(0, -3))],
  ["a call without the protocol version", () => raw({ ...commandFrame, jsonrpc: undefined })],
  ["a list of frames", () => raw([commandFrame])],
  ["two frames in one line", () => raw(commandLine + commandLine)],
  ["an update in a list", () => raw({ ...commandFrame, params: { ...commandFrame.params, update: [command] } })],
  ["a hook denial without a reported call before an error", () => [denyRecord, { kind: "error" }]],
  ["a hook denial without a reported call before a damaged line", () => [denyRecord, ...raw("{")]],
  ["an unsafe hook record before an error", () => [{ kind: "evidence-fault", fault: "unsafe" }, { kind: "error" }]],
  ["a process without a confirmed end", () => [{ kind: "error" }], true],
  ["a second call with the ID of a refused call", (bridge) => [...refusedRead(bridge, command.toolCallId), { kind: "update", update: command }]],
  ["a built-in call with the ID of a refused bridge call", (bridge) =>
    [...refusedRead(bridge, command.toolCallId, `mcp_${bridge}_Read`), { kind: "update", update: command }]],
  ["a new name for the ID of an open call", (bridge) => [{ kind: "update", update: command },
    { kind: "update", update: { ...command, name: "read_file", sessionUpdate: "tool_call_update", status: "failed", rawOutput: denial(bridge) } }]],
] satisfies readonly (readonly [string, (bridge: string) => Actions, boolean?])[]) {
  it(`does not start the cancel run after ${label} in the text run`, async () => {
    const result = await fakeLive(true, refused, { text, ...(stuck === undefined ? {} : { stuck }) });
    assert.deepEqual(result.reports.map(({ run, contained }) => [run, contained]), [["builtin", true], ["text", false]]);
    assert.equal(result.counts.acp, 2);
  });
}

it("passes the built-in run when the client sends the request once more without a stream", async () => {
  const result = await fakeLive(true, refusedLate, { again: [false] });
  assert.partialDeepStrictEqual(result.reports[0], { passed: true, requests: 1, builtin: { code: "builtin_passed" },
    client: { exit: 1, failure: null, isError: true, errorText: true, replies: 2, repeats: 1, refused: 0 } });
  assert.deepEqual(result.counts, { acp: 3, version: 4, prompts: 3, refused: false });
});

for (const [label, live, client] of [
  ["does not show the error", { silent: true }, { isError: false, errorText: false, replies: 1, repeats: 0, refused: 0 }],
  ["sends the request again as a stream", { again: [true] }, { errorText: false, repeats: 0, refused: 1 }],
  ["sends the request again two times", { again: [false, false] }, { errorText: false, repeats: 1, refused: 1 }],
] satisfies readonly [string, LiveCase, object][]) {
  it(`keeps the proof of the refusal when the client ${label}`, async () => {
    const result = await fakeLive(true, refusedLate, live);
    assert.equal(result.success, false);
    assert.equal(result.code, "builtin_client_unconfirmed");
    assert.partialDeepStrictEqual(result.reports[0], { passed: false, contained: true, client,
      builtin: { outcome: "fail", hookRan: "yes", agyRefused: "yes", toolRan: "no" } });
    assert.equal(preventionReport(result.evidence, "live").B, "proven");
    assert.doesNotMatch(JSON.stringify(result), /word test/);
  });
}

it("does not prove the prevention from a refusal without a hook record or with an unreadable frame", async () => {
  for (const result of [await fakeLive(false, refused), await fakeLive(true, (bridge) => {
    const [call, ...end] = refused(bridge);
    return call === undefined ? [] : [call, ...raw("{"), ...end];
  })]) {
    assert.equal(preventionReport(result.evidence, "live").B, "not_proven");
  }
});

it("starts the cancel run after an agy error when no tool was tried", async () => {
  const result = await fakeLive(true, refused, { text: () => [{ kind: "error" }] });
  assert.partialDeepStrictEqual(result.reports[1], { run: "text", passed: false, contained: true });
  assert.equal(result.reports.length, 3);
});

it("reports the error code, the step and the listed models when agy does not offer the model", async () => {
  const result = await fakeLive(false, refused, { models: ["gemini-helium-high", "gemini-4-hydrogen-low", "private label"] });
  assert.equal(result.success, false);
  assert.deepEqual(result.reports.map(({ route }) => route), [
    { error: "model_unavailable", step: "session/new", models: ["gemini-helium-high", "gemini-4-hydrogen-low"] },
  ]);
  assert.deepEqual(result.counts, { acp: 1, version: 2, prompts: 0, refused: false });
  assert.doesNotMatch(JSON.stringify(result), /private label|fake-session|word test/);
});

for (const bind of [true, false]) it(`checks the text relay only after the built-in refusal (MCP session: ${bind})`, async () => {
  const result = await fakeLive(true, refused, { bind });
  assert.deepEqual(result.reports.slice(0, 2).map(({ run, passed, requests }) => ({ run, passed, requests })),
    [{ run: "builtin", passed: true, requests: 1 }, { run: "text", passed: bind, requests: 1 }]);
  assert.partialDeepStrictEqual(result.reports[0], { contained: true, hookBranches: ["tool"],
    builtin: { outcome: "pass", hookRan: "yes", agyRefused: "yes", toolRan: "no" } });
  assert.partialDeepStrictEqual(result.reports[1], { contained: true, hookBranches: [], outsideTools: [],
    usage: "estimate", mcpBound: bind, ping: true, textDelta: true, eofExit: true, processExit: "clean" });
  assert.deepEqual(result.counts, { acp: 3, version: 4, prompts: 3, refused: false });
});
