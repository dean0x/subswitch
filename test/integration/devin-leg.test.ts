import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { hostFs, loopback } from "../../e2e/gates/devin-live-check.js";
import type { AcpFact } from "../../src/acp-client.js";
import type { AcpUsageSample } from "../../src/acp-usage.js";
import { DEVIN_ERRORS } from "../../src/devin-errors.js";
import type { LogFields } from "../../src/logger.js";
import { object } from "../../src/plain-object.js";
import { err, ok } from "../../src/result.js";
import * as leg from "../../src/devin-leg.js";
import { createDevinRunner } from "../../src/devin-runner.js";
import { withChangedInput } from "../fixtures/changed-input.js";
import { CLIENT_TOOLS, FOUND_TOOLS, searchResult } from "../fixtures/tool-search.js";
import { prepareDevinFake } from "../helpers/devin-fake-acp.js";

const model = "swe-1-6-slow";
const startedAt = "Wed Dec 23 12:34:56 2026";
const user = (content: string | readonly object[]) => ({ role: "user", content });
const request = (text = "hello") => ({ messages: [user(text)], max_tokens: 100, tools: ["Read", "Write"].map(name => ({
  name, input_schema: { type: "object" },
})) });
const result = (tool_use_id: string, content = "answer") => ({ type: "tool_result", tool_use_id, content });
const limits = { maxHeldCalls: 4, maxConversations: 4, maxLiveProcesses: 4, maxActivePrompts: 4,
  conversationIdleMs: 3_000, toolCallWindowMs: 10, startTimeoutMs: 1_500, requestTimeoutMs: 3_000,
  streamIdleTimeoutMs: 2_500, maxPromptBytes: 1024, maxRunOutputTokens: 100, holdTimeoutMs: 750 };

const fixture = async (t: TestContext, scenario: string, options: {
  limits?: Partial<typeof limits>; repository?: boolean; ping?: number; probe?: Partial<leg.DevinLegProbe>;
  startTime?: leg.DevinLegRuntime["processIdentity"]["startTime"]; workspaceOptions?: leg.DevinLegRuntime["workspaceOptions"];
} = {}) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "subswitch-devin-leg-")));
  const http = await loopback();
  const fake = await prepareDevinFake(dir, `leg:${scenario}`);
  const stateDir = join(dir, "state"), env = { PATH: fake.path, XDG_DATA_HOME: join(dir, "data") };
  await mkdir(stateDir, { mode: 0o700 });
  if (options.repository) await mkdir(join(dir, ".git"));
  const facts: AcpFact[] = [], errors: string[] = [], usage: AcpUsageSample[] = [], events: string[] = [], fields: (LogFields | undefined)[] = [];
  const commands: { args: readonly string[]; cwd: string; pid: number | undefined }[] = [];
  let time = 0, cancelReplies = 0, output = "";
  const group = (pid: number, signal: NodeJS.Signals | 0): boolean => {
    try { return process.kill(-pid, signal); } catch { return false; }
  };
  const gone = (pid: number) => !group(pid, 0);
  const runner = createDevinRunner(undefined, { env, home: dir, installFolders: [], fs: hostFs(dir, env), signalGroup: group,
    spawn: (file, args, opts) => {
      const child = fake.spawn(file, args, opts);
      commands.push({ args, cwd: opts.cwd, pid: child.pid });
      child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); if (chunk.includes('"stopReason":"cancelled"')) cancelReplies++; });
      return child;
    } });
  const bridge = leg.createDevinBridge();
  const route = leg.createDevinLeg({ runner, bridge, stateDir, port: http.port,
    ...(options.workspaceOptions === undefined ? {} : { workspaceOptions: options.workspaceOptions }), limits: { ...limits, ...options.limits },
    pingIntervalMs: options.ping ?? 500, now: () => time, logger: { log: (_level, event, data) => { events.push(event); fields.push(data); } },
    processIdentity: { startTime: options.startTime ?? (async () => ok(startedAt)), gone },
    probe: { onError: error => errors.push(error), onFact: fact => facts.push(fact), onUsage: sample => usage.push(sample), ...options.probe },
  });
  t.after(async () => { await route.close(); bridge.close(); await http.close(); await rm(dir, { recursive: true }); });
  http.use((req, res) => {
    if (req.url !== "/messages") { void bridge.handle(req, res); return; }
    req.once("data", (raw: Buffer) => {
      void route.handleMessages(req, res, raw, JSON.parse(raw.toString()), String(req.headers["x-test-model"]));
    });
  });
  const writeWorkspace = async (kind: "mcp" | "permission") => {
    const cwd = commands.at(-1)?.cwd;
    assert.ok(cwd !== undefined && cwd.startsWith(`${stateDir}/devin/${http.port}/`) && cwd.endsWith("/cwd"));
    const file = kind === "mcp" ? "config/devin/mcp_config.json" : "home/permit";
    await writeFile(join(cwd, "..", file), kind === "mcp" ? '{"mcpServers":{"sample":{}}}' : "yes", { mode: 0o600 });
  };
  const records = async () => {
    await route.close();
    const folder = join(stateDir, "devin-usage", String(http.port));
    const [file] = await readdir(folder);
    assert.ok(file);
    return (await readFile(join(folder, file), "utf8")).trim().split("\n").map(line => object(JSON.parse(line)));
  };
  const workspaces = () => readdir(join(stateDir, "devin", String(http.port)));
  return { commands, errors, events, fields, usage, writeWorkspace, workspaces, gone, records, advance: (ms: number) => { time += ms; },
    cancelled: () => cancelReplies, output: () => output,
    starts: () => commands.filter(({ args }) => args.includes("acp")).length,
    prompts: () => facts.filter(f => f.kind === "step" && f.step === "session/prompt").length,
    post: (body: object = request(), wanted = model, signal = AbortSignal.timeout(5_000)) => fetch(`http://127.0.0.1:${http.port}/messages`,
      { method: "POST", body: JSON.stringify({ ...body, model: `devin:${wanted}` }), signal, headers: { "x-test-model": wanted } }),
  };
};
type Fixture = Awaited<ReturnType<typeof fixture>>;
const row = async (response: Response, code: keyof typeof DEVIN_ERRORS, detail = DEVIN_ERRORS[code].text) => {
  const error = object(await response.json())?.error;
  assert.equal(response.status, DEVIN_ERRORS[code].status, JSON.stringify(error));
  assert.equal(response.headers.get("x-should-retry"), "false");
  assert.deepEqual(error, { type: DEVIN_ERRORS[code].type, message: detail });
};
const readMessage = async (response: Response) => {
  const message = object(await response.json());
  assert.ok(typeof message?.id === "string" && Array.isArray(message.content));
  const blocks: readonly unknown[] = message.content;
  const content = blocks.map(block => { const parsed = object(block); assert.ok(parsed); return parsed; });
  return { id: message.id, stop_reason: message.stop_reason, content };
};
/** Two calls of the program must reach the relay in one window, also on a slow computer. */
const twoCalls = { limits: { toolCallWindowMs: 200 } };
const firstCall = async (f: Fixture, body = request()) => {
  const response = await f.post(body);
  assert.equal(response.status, 200, await response.clone().text());
  const { id, content, stop_reason } = await readMessage(response);
  assert.match(id, /^msg_devin_/u);
  assert.equal(stop_reason, "tool_use");
  const ids = content.map(call => {
    assert.equal(call.type, "tool_use");
    assert.ok(typeof call.id === "string");
    assert.match(call.id, /^toolu_devin_[0-9a-f]{32}$/u);
    return call.id;
  });
  return { ids, content, next: (answers: object[]) => ({ ...body, messages: [...body.messages,
    { role: "assistant", content }, user(answers)] }) };
};
const wait = async (predicate: () => boolean) => {
  for (let i = 0; i < 600 && !predicate(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(predicate());
};
const lastProcess = (f: Fixture) => {
  const pid = f.commands.at(-1)?.pid;
  assert.ok(pid !== undefined);
  return pid;
};

it("TP-145: forwards the selected model and preserves the names in a model error", async t => {
  const f = await fixture(t, "plain");
  await row(await f.post(request(), "opus"), "model_unavailable", "Devin did not list opus. Listed models: swe-2-flash-medium, swe-1-6-slow. The `subswitch models` command does not show account offers.");
  assert.equal(f.prompts(), 0);
  const reply = await f.post();
  assert.equal(reply.status, 200);
  assert.equal((await readMessage(reply)).content[0]?.text, model);
  assert.deepEqual(f.commands.map(({ args }) => args.at(-1)), ["--version", "opus", "--version", model]);
  assert.notEqual(f.commands[2]?.cwd, f.commands[3]?.cwd);
});

for (const [scenario, code] of [
  ["builtin", "builtin_tool_blocked"], ["quota", "quota"], ["empty-response", "empty_reply"], ["empty", "empty_reply"],
  ["unknown", "devin_error"], ["missing-session", "session_not_found"], ["exit", "process_exited"], ["crash", "process_exited"], ["stdout-end", "process_exited"],
  ["init-auth", "devin_not_signed_in"], ["new-auth", "devin_not_signed_in"], ["prompt-auth", "devin_not_signed_in"],
  ["counter", "too_many_tool_calls"], ["free-counter", "too_many_tool_calls"], ["old-version", "version_unsupported"],
] as const) {
  const rows = { builtin: 8, quota: 58, "empty-response": 60, empty: 60, unknown: 62, "missing-session": 62,
    exit: 112, crash: 112, "stdout-end": 112, "init-auth": 177, "new-auth": 177, "prompt-auth": 177,
    counter: 167, "free-counter": 167, "old-version": 64 };
  it(`TP-${rows[scenario]}: renders the fixed row for ${scenario}`, async t => {
    const f = await fixture(t, scenario);
    await row(await f.post({ ...request(), stream: true }, model), code);
    assert.equal(f.starts(), scenario === "old-version" ? 0 : 1);
    assert.equal(f.errors.at(-1), code);
    assert.ok(f.commands.every(({ args }) => !args.includes("auth")));
    assert.ok(f.events.every(event => !event.includes("fake-token")));
  });
}

for (const [scenario, expected] of [
  ["quota", [["quota", "reported", model]]], ["empty", [["quota", "empty_reply", model]]],
  ["empty-response", [["quota", "empty_reply", model]]], ["unknown", [["error", undefined, model]]], ["new-auth", []],
] as const) {
  it(`records the basis of a limit for ${scenario}`, async t => {
    const f = await fixture(t, scenario);
    await f.post();
    assert.deepEqual(f.usage.map(sample => [sample.outcome, sample.limitBasis, sample.resolvedModel]), expected);
  });
}

it("records a limit that stops the start before the first prompt", async t => {
  const f = await fixture(t, "new-quota");
  await row(await f.post(), "quota");
  assert.equal(f.prompts(), 0);
  assert.deepEqual(f.usage, [{ model, inputTokens: 0, outputTokens: 0, source: "estimate", outcome: "quota", limitBasis: "reported" }]);
});

it("records the requested model and the model that the session names", async t => {
  const f = await fixture(t, "plain");
  assert.equal((await f.post(request(), "swe-2")).status, 200);
  assert.deepEqual(f.usage.map(sample => [sample.model, sample.resolvedModel]), [["swe-2", "swe-2-flash-medium"]]);
});

it("accepts a process start check that needs 500 ms", async t => {
  const f = await fixture(t, "plain", { startTime: async (_pid, timeoutMs = 200) => timeoutMs >= 500 ? ok(startedAt) : err("timeout") });
  assert.equal((await f.post()).status, 200);
  assert.deepEqual(f.errors, []);
});

it("leaves no process and no folder after the process start check fails", async t => {
  const f = await fixture(t, "plain", { startTime: async () => { throw new Error("no process check"); } });
  await row(await f.post(), "controls_unavailable");
  const pid = f.commands.at(-1)?.pid;
  assert.ok(pid !== undefined && f.starts() === 1);
  assert.ok(f.gone(pid));
  assert.deepEqual(await f.workspaces(), []);
  assert.equal(f.prompts(), 0);
});

it("TP-178: reports a state folder in a repository before a command starts", async t => {
  const f = await fixture(t, "plain", { repository: true });
  await row(await f.post(), "state_in_repository");
  assert.equal(f.commands.length, 0);
});

it("TP-50 TP-53 TP-117 TP-118: streams text, keeps quota detail, and returns the repeat row", async t => {
  const f = await fixture(t, "stream-quota");
  const response = await f.post({ ...request(), stream: true }, model);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream/u);
  const wire = await response.text();
  assert.match(wire, /"text":"quota as text"/u);
  assert.doesNotMatch(wire, /thinking|private thought/u);
  const detail = `${DEVIN_ERRORS.quota.text} Devin suggests a wait of 12 seconds.`;
  assert.match(wire, /event: error/u);
  assert.ok(wire.includes(detail));
  for (const stream of [false, true]) {
    await row(await f.post({ ...request(), stream }, model), "request_already_failed", detail);
    assert.equal(f.errors.at(-1), "request_already_failed");
  }
  assert.equal(f.starts(), 1);
  f.advance(60_001);
  await row(await f.post(), "quota", detail);
  assert.equal(f.starts(), 2);
  assert.deepEqual(f.usage.map(({ outcome, retryAfterSeconds }) => [outcome, retryAfterSeconds]), [["quota", 12], ["quota", 12]]);
});

it("TP-51 TP-52 TP-54 TP-56: pings with no text, sends cancel, and uses a new ACP process", async t => {
  const f = await fixture(t, "wait", { ping: 15, limits: { streamIdleTimeoutMs: 200 } });
  const abort = new AbortController();
  await assert.rejects(f.post(request(), model, AbortSignal.abort()));
  assert.equal(f.commands.length, 0);
  const response = await f.post({ ...request(), stream: true }, model, abort.signal);
  const reader = response.body?.getReader();
  assert.ok(reader);
  const chunks = [await reader.read(), await reader.read()];
  assert.ok(chunks.every(({ value }) => Buffer.from(value ?? []).toString().includes("event: ping")));
  abort.abort();
  await wait(() => f.cancelled() === 1);
  await row(await f.post(request("next")), "stream_idle");
  assert.equal(f.starts(), 2);
});

it("TP-46 TP-47 TP-60 TP-94 TP-97 TP-98 TP-172 TP-173: batches two tools and answers the next cycle on the same prompt", async t => {
  const f = await fixture(t, "cycles", twoCalls);
  const round1 = await firstCall(f);
  assert.deepEqual(round1.content.map(call => call.name), ["Read", "Write"]);
  const [read, write] = round1.ids;
  assert.ok(read && write);
  const body = round1.next([result(write, "Write"), result(read, "Read")]);
  const round2 = await firstCall(f, body);
  const [again] = round2.ids;
  assert.ok(again);
  const response = await f.post(round2.next([result(again, "Read")]));
  assert.equal(response.status, 200);
  assert.deepEqual((await readMessage(response)).content, []);
  assert.equal(f.starts(), 1);
  assert.equal(f.prompts(), 1);
});

it("continues a waiting chat when the history has a changed tool input for the same call ID", async t => {
  const f = await fixture(t, "cycles", twoCalls);
  const round1 = await firstCall(f);
  const [read, write] = round1.ids;
  assert.ok(read && write);
  const body = round1.next([result(read, "Read"), result(write, "Write")]);
  const round2 = await firstCall(f, { ...body, messages: withChangedInput(body.messages) as typeof body.messages });
  const [again] = round2.ids;
  assert.ok(again);
  const last = round2.next([result(again, "Read")]);
  const response = await f.post({ ...last, messages: withChangedInput(last.messages) });
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(f.starts(), 1);
  assert.equal(f.prompts(), 1);
});

it("continues a chat when Devin writes a long log to its error output", async t => {
  const f = await fixture(t, "long-log", twoCalls);
  const { ids, next } = await firstCall(f);
  const [read, write] = ids;
  assert.ok(read && write);
  const again = await firstCall(f, next([result(read, "Read"), result(write, "Write")]));
  assert.ok(again.ids[0]);
  assert.equal((await f.post(again.next([result(again.ids[0], "Read")]))).status, 200);
  assert.deepEqual([f.starts(), f.errors], [1, []]);
});

it("logs the source of a stop and the size of the error output, but no text of Devin", async t => {
  const f = await fixture(t, "long-log-stop");
  await row(await f.post(), "builtin_tool_blocked");
  assert.deepEqual(f.events, ["devin_builtin_tool_blocked"]);
  const [data] = f.fields;
  assert.equal(data?.stopSource, "call_form");
  assert.ok(data.errorOutputBytes !== undefined && data.errorOutputBytes >= 300_000);
  assert.deepEqual(Object.keys(data).sort(), ["errorOutputBytes", "stopSource"]);
});

for (const [field, code] of [["tools", "tool_list_changed"], ["system", "system_text_changed"], ["result", "tool_results_mismatch"]] as const) {
  it(`TP-${field === "result" ? 116 : 48}: refuses a changed ${field} during a held call`, async t => {
    const f = await fixture(t, "one");
    const round = await firstCall(f);
    const [id] = round.ids;
    assert.ok(id);
    const pid = lastProcess(f);
    assert.equal(f.gone(pid), false);
    const next = round.next([result(field === "result" ? "wrong" : id)]);
    await row(await f.post(field === "result" ? next : { ...next, [field]: field === "system" ? "changed" : [] }), code);
    await wait(() => f.gone(pid));
    assert.equal(f.starts(), 1);
  });
}

for (const scenario of ["no-hook", "old-hook"]) {
  it(`sends no prompt when Devin does not confirm the hooks of this start: ${scenario}`, async t => {
    let time = 0;
    const f = await fixture(t, scenario, { workspaceOptions: { clock: { now: () => time, wait: async ms => { time += ms; } } } });
    await row(await f.post(), "hooks_unconfirmed");
    const pid = lastProcess(f);
    await wait(() => f.gone(pid));
    assert.deepEqual([f.starts(), f.prompts(), f.errors], [1, 0, ["hooks_unconfirmed"]]);
  });
}

for (const [phase, file] of [["prompt", "config.json"], ["answer", "mcp_config.json"]] as const) {
  it(`TP-140: rechecks ${file} before ${phase}`, async t => {
    const f = await fixture(t, phase === "prompt" ? "changed-config" : "one");
    if (phase === "prompt") await row(await f.post(), "controls_unavailable");
    else {
      const round = await firstCall(f);
      const [id] = round.ids;
      assert.ok(id);
      await f.writeWorkspace("mcp");
      await row(await f.post(round.next([result(id)])), "controls_unavailable");
    }
    assert.equal(f.prompts(), phase === "prompt" ? 0 : 1);
  });
}

it("TP-31 TP-137: stops on a report with no name, but goes on after an unlisted tool or a refused own tool", async t => {
  const f = await fixture(t, "unnamed");
  await row(await f.post(), "builtin_tool_blocked");
  for (const [scenario, skips] of [["unlisted", ["call_not_offered"]], ["refused", ["call_refused", "call_refused"]]] as const) {
    const other = await fixture(t, scenario);
    const round = await firstCall(other);
    assert.equal(round.ids.length, 1);
    assert.deepEqual([other.errors, other.events], [[], skips.map(() => "devin_report_skipped")]);
    assert.deepEqual(other.fields, skips.map(skipSource => ({ skipSource })));
  }
  const invalid = await fixture(t, "http-invalid");
  assert.deepEqual((await readMessage(await invalid.post())).content, [{ type: "text", text: "no tool" }]);
});

for (const limit of ["hold", "turn"] as const) {
  it(`TP-${limit === "hold" ? "130 TP-131 TP-162" : "166"}: ends a held call at the ${limit} limit`, async t => {
    const f = await fixture(t, "one", { limits: limit === "hold" ? { holdTimeoutMs: 260 } : { requestTimeoutMs: 1_500, holdTimeoutMs: 3_000 } });
    const round = await firstCall(f);
    const [id] = round.ids;
    assert.ok(id);
    const pid = lastProcess(f);
    assert.equal(f.gone(pid), false);
    await wait(() => f.errors.length > 0);
    const lateError = limit === "hold" ? "hold_timeout" : "result_not_used";
    assert.deepEqual(f.errors, [limit === "hold" ? lateError : "turn_timeout"]);
    await wait(() => f.gone(pid));
    for (const text of [undefined, "<system-reminder>notice</system-reminder>", "[Request interrupted by user for tool use]"]) {
      await row(await f.post(round.next([result(id), ...(text === undefined ? [] : [{ type: "text", text }])])), lateError);
      assert.equal(f.starts(), 1);
    }
    const reply = await f.post(round.next([result(id, "saved result"), { type: "text", text: "fresh user text" }]));
    assert.deepEqual((await readMessage(reply)).content, [{ type: "text", text: "full history" }]);
    assert.equal(f.starts(), 2);
  });
}

it("TP-163: a foreign result cannot affect the owner of the call", async t => {
  const f = await fixture(t, "one");
  const round = await firstCall(f);
  const [id] = round.ids;
  assert.ok(id);
  for (const tail of [[], [{ type: "text", text: "new text" }]]) {
    const other = { ...request(), messages: [user("another conversation"), { role: "assistant", content: round.content },
      user([result(id), ...tail])] };
    await row(await f.post(other), "result_not_used");
  }
  assert.equal((await f.post(round.next([result(id)]))).status, 200);
  assert.equal(f.starts(), 1);
});

it("TP-188: a found tool starts a new process with the history and the same call budget", async t => {
  const f = await fixture(t, "search");
  const round = await firstCall(f, { ...request(), tools: CLIENT_TOOLS });
  const [id] = round.ids;
  assert.ok(id);
  // The tool reports and the HTTP call use different pipes. All reports must arrive before the next request.
  await wait(() => ["prior-254", "search"].every(call => f.output().includes(`"toolCallId":"${call}"`)));
  const body = { ...round.next([searchResult(id, "WebFetch")]), tools: FOUND_TOOLS };
  await row(await f.post(body), "too_many_tool_calls");
  assert.equal(f.starts(), 2);
  assert.equal(f.prompts(), 2);
});

it("TP-171: permits a held call and refuses a new call after the window", async t => {
  const f = await fixture(t, "late-permission");
  const round = await firstCall(f), [id] = round.ids;
  assert.ok(id);
  await f.writeWorkspace("permission");
  await wait(() => f.events.length > 0);
  assert.deepEqual([f.errors, f.events, f.fields], [[], ["devin_report_skipped"], [{ skipSource: "call_late" }]]);
  assert.equal((await f.post(round.next([result(id)]))).status, 200);
  assert.equal(f.starts(), 1);
});

for (const [cap, code] of [["maxActivePrompts", "busy"], ["maxLiveProcesses", "process_cap"], ["maxConversations", "conversation_cap"]] as const) {
  it(`PROVIDER-ISOLATION TP-68 TP-115: ${cap} does not block another leg`, async t => {
    const a = await fixture(t, "wait", { ping: 20, limits: { [cap]: 1 } });
    const abort = new AbortController();
    const pending = await a.post({ ...request(), stream: true }, model, abort.signal);
    assert.equal(pending.status, 200);
    await row(await a.post(), "conversation_busy");
    await row(await a.post(request("independent")), code);
    const b = await fixture(t, "plain");
    assert.equal((await b.post()).status, 200);
    abort.abort();
    await wait(() => a.cancelled() === 1);
    assert.equal(a.starts(), 1);
    assert.equal(b.starts(), 1);
  });
}

it("TP-174 TP-177: records the last counters per prompt without cutting cumulative counts", async t => {
  const f = await fixture(t, "usage");
  const body = request();
  const first = await f.post(body);
  const message = await readMessage(first);
  const second = await f.post({ ...body, messages: [...body.messages, { role: "assistant", content: message.content }, user("next")] });
  assert.deepEqual((await readMessage(second)).content, [{ type: "text", text: "quota as text" }]);
  assert.equal(f.starts(), 1);
  const samples = await f.records();
  assert.deepEqual(samples.map(sample => [sample?.inputTokens, sample?.outputTokens, sample?.cacheReadTokens,
    sample?.cacheWriteTokens, sample?.thoughtTokens, sample?.source, sample?.countScope, sample?.outcome]),
  [[10, 200, 3, 4, 5, "acp", undefined, "end_turn"], [20, 400, 3, 4, 5, "acp", undefined, "end_turn"]]);
});
