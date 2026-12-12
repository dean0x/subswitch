import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { lstat, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Transform } from "node:stream";
import { test, type TestContext } from "node:test";
import { DEFAULT_CODEX_USER_AGENT } from "../../src/config.js";
import { createLedger, type StageVariant, type TurnObservation } from "../../e2e/gates/codex-model-ledger.js";
import type { DryOptions } from "../../e2e/gates/codex-model-check.js";
import { recordFsPaths } from "../helpers/fs-path-recorder.js";

const entry = new URL("../../e2e/gates/codex-model-check.ts", import.meta.url);
const gate = async () => {
  assert.ok(existsSync(entry), "The Codex model check must provide a dry run.");
  return import("../../e2e/gates/codex-model-check.js");
};
const TERRA = "gpt-6.1-terra";
const SOL = "gpt-6.2-sol";
const ASTRA = "gpt-6.3-astra";
const OLD_TERRA = "gpt-5.6-terra";
const DEFAULT = DEFAULT_CODEX_USER_AGENT.slice("codex_cli_rs/".length);
const DEFAULT_PHRASE = "start the Codex model check: at most 4 Codex requests, 0 refreshes, 256 KiB and 60 s per reply, 5 min run, default user agent";
const FIXTURE_PATH = "package.json";
const askNever = async () => assert.fail("This run must not ask for approval.");
const io = { env: { CI: "" }, stdinIsTTY: false, stdoutIsTTY: false, ask: askNever, out: () => {} };
const temp = async (t: TestContext) => {
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, "codex-model-evidence-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { base, root };
};
const run = async (t: TestContext, dry?: DryOptions) => {
  const { base, root } = await temp(t);
  const { main, reportSchema } = await gate();
  const network = t.mock.method(globalThis, "fetch", async () => assert.fail("No external fetch in a dry run."));
  const paths: string[] = [];
  const stop = recordFsPaths(base, (call, path) => {
    if (call.endsWith("readFile") || call === "fs.readFileSync" || call === "fs.readSync") paths.push(path);
  }, { syncReads: true });
  t.after(stop);
  const checks = () => main(["--dry-run", "--evidence-root", root], io, dry);
  const evidence = async () => Promise.all((await readdir(root)).sort().map(async folder => {
    const path = join(root, folder);
    assert.equal((await lstat(path)).mode & 0o777, 0o700);
    assert.deepEqual(await readdir(path), ["report.json"]);
    const report = join(path, "report.json");
    assert.equal((await lstat(report)).mode & 0o777, 0o600);
    const checked = reportSchema.safeParse(JSON.parse(await readFile(report, "utf8")));
    assert.ok(checked.success, "The check must save a schema-valid report.");
    return { folder, ...checked.data };
  }));
  const code = await checks();
  assert.equal(network.mock.callCount(), 0);
  const reports = await evidence();
  const [first, second] = reports;
  assert.ok(first);
  return { code, first, second, checks, evidence,
    reads: paths.filter(path => basename(path) === "fabricated.json").length,
    configs: paths.filter(path => basename(path) === "relay.json") };
};

const modelRefusal = (model: string) => Response.json({
  detail: `The '${model}' model is not supported when using Codex with a ChatGPT account.`,
}, { status: 400 });
const versionRefusal = (model: string, floor = "0.178.1") => Response.json({
  error: { type: "invalid_request_error", message: `The '${model}' model requires Codex CLI version ${floor} or later.` },
}, { status: 400 });
const raised: DryOptions = { reply: ({ slot, variant, reply }) =>
  slot.model === TERRA && variant.variant === "default" ? versionRefusal(slot.model) : reply() };

test("sends a completed Read and linked continuation, then two status checks, without external fetch", async t => {
  const { code, first, second, reads, configs } = await run(t);
  assert.equal(code, 0);
  assert.equal(second, undefined);
  assert.equal(first.codexRequests, 4);
  assert.equal(first.codexAttempts, 4);
  assert.equal(first.anthropicCalls, 0);
  assert.equal(first.uaVersion, DEFAULT);
  assert.equal(first.next, "row_a");
  assert.ok(first.results.every(row => row.contentType === "text/event-stream" && row.contentTypeRaw === "text/event-stream"));
  assert.deepEqual(first.results.map(r => [r.model, r.sent, r.terminal, r.toolCall, r.answer, r.outcome]), [
    [TERRA, 2, "completed", true, "exact", "pass"], [ASTRA, 1, "completed", null, null, "pass"],
    [OLD_TERRA, 1, "completed", null, null, "pass"],
  ]);
  assert.equal(reads, 1);
  assert.equal(configs.length, 1);
  await assert.rejects(lstat(configs[0] ?? assert.fail("Scratch config was not read.")), { code: "ENOENT" });
});

test("binds the raised version to stage 1 and makes fresh private folders for both stages on each run", async t => {
  const { first, second, checks, evidence, code, reads } = await run(t, raised);
  assert.equal(code, 0);
  assert.equal(first.codexRequests, 3);
  assert.equal(first.variant, "default");
  assert.equal(first.next, "raised_run");
  const terra = first.results.find(row => row.model === TERRA);
  assert.equal(terra?.outcome, "confirmed_refusal");
  assert.equal(terra?.floorVersion, "0.178.1");
  assert.ok(second);
  assert.equal(second.variant, "raised");
  assert.equal(second.uaVersion, "0.178.1");
  assert.equal(second.predecessor, first.folder);
  assert.equal(second.next, "row_b");
  assert.equal(second.codexRequests, 4);
  assert.equal(second.checkRequests, 7);
  assert.equal(reads, 2);
  assert.deepEqual(second.results.map(r => [r.model, r.sent, r.outcome]), [[TERRA, 2, "pass"], [SOL, 2, "pass"]]);
  assert.equal(await checks(), 0);
  const reports = await evidence();
  assert.equal(reports.length, 4);
  assert.deepEqual(reports.filter(r => r.folder === first.folder || r.folder === second.folder), [first, second]);
  for (const report of reports.filter(r => r.variant === "raised")) {
    assert.ok(reports.some(r => r.variant === "default" && r.folder === report.predecessor));
  }
});

test("keeps the default report and request count when a refusal names a four-digit version part", async t => {
  const { code, first, second } = await run(t, { reply: ({ slot, reply }) =>
    slot.model === TERRA ? versionRefusal(slot.model, "0.1000.0") : reply() });

  assert.equal(code, 1);
  assert.equal(first.stage, 1);
  assert.equal(first.next, "stop");
  assert.equal(first.codexRequests, 3);
  assert.equal(first.checkRequests, 3);
  assert.deepEqual(first.results.map(row => [row.model, row.sent, row.outcome, row.code, row.floorVersion]), [
    [TERRA, 1, "inconclusive", "other_4xx", null],
    [ASTRA, 1, "pass", null, null],
    [OLD_TERRA, 1, "pass", null, null],
  ]);
  assert.equal(second, undefined);
});

for (const [label, response, sent, next] of [
  ["refuses raised Terra", () => modelRefusal(TERRA), 1, "row_c"],
  ["cannot continue raised Terra", () => new Response(null, { status: 500 }), 2, "stop"],
] as const) {
  test(`does not send Sol when the reply ${label}`, async t => {
    const { code, second } = await run(t, { reply: info => {
      if (info.variant.variant === "raised" && info.slot.model === TERRA && info.slot.turn === sent) return response();
      return raised.reply?.(info) ?? info.reply();
    } });
    assert.ok(second);
    assert.equal(code, next === "stop" ? 1 : 0);
    assert.equal(second.codexRequests, sent);
    assert.equal(second.checkRequests, sent + 3);
    assert.equal(second.next, next);
    const sol = second.results.find(r => r.model === SOL);
    assert.equal(sol?.outcome, "not_sent");
    assert.equal(sol?.contentType, null);
    assert.equal(sol?.contentTypeRaw, null);
  });
}

for (const [status, code] of [[401, "other_4xx"], [429, "other_4xx"], [500, "http_status"]] as const) {
  test(`records upstream ${status} without refresh or stage 2`, async t => {
    const { first, second, reads, code: exit } = await run(t, { reply: ({ slot, reply }) =>
      slot.model === TERRA ? new Response(null, { status }) : reply() });
    assert.equal(exit, 1);
    assert.equal(second, undefined);
    assert.equal(first.codexAttempts, 3);
    assert.equal(first.codexRequests, 3);
    assert.equal(first.results[0]?.status, status);
    assert.equal(first.results[0]?.contentType, "missing");
    assert.equal(first.results[0]?.contentTypeRaw, "missing");
    assert.equal(first.results[0]?.code, code);
    assert.equal(first.results[0]?.outcome, "inconclusive");
    assert.equal(reads, 1);
  });
}

const sseHeaders = { "content-type": "text/event-stream" };
const withContentType = (response: Response, value: string | null): Response => {
  if (value === null) response.headers.delete("content-type");
  else response.headers.set("content-type", value);
  return response;
};

const longList = `application/json; note=${"a".repeat(100)}, text/event-stream`;
for (const [label, value, normalized, raw] of [
  ["no header", null, "missing", "missing"],
  ["mixed case and a parameter", "TEXT/Event-Stream; charset=utf-8", "text/event-stream", "TEXT/Event-Stream; charset=utf-8"],
  ["a list with an event stream", "application/json, text/event-stream", "text/event-stream", "application/json, text/event-stream"],
  ["an event stream past the raw cap", longList, "text/event-stream", "over_limit"],
  ["an event stream with an unlisted parameter", "text/event-stream; note=fixture-note", "text/event-stream", "other"],
] as const) {
  test(`passes a complete round trip with ${label}`, async t => {
    const { code, first } = await run(t, { reply: ({ reply }) => withContentType(reply(), value) });
    assert.equal(code, 0);
    assert.equal(first.next, "row_a");
    assert.equal(first.codexRequests, 4);
    assert.deepEqual(first.results.map(row => [row.sent, row.terminal, row.toolCall, row.answer, row.outcome]), [
      [2, "completed", true, "exact", "pass"], [1, "completed", null, null, "pass"], [1, "completed", null, null, "pass"],
    ]);
    for (const row of first.results) {
      assert.equal(row.contentType, normalized);
      assert.equal(row.contentTypeRaw, raw);
    }
  });
}

const longValue = "a".repeat(150);
const quotedParameter = 'application/json; note="a, text/event-stream, b"';
for (const [label, value, normalized, raw] of [
  ["JSON", "application/json", "application/json", "application/json"],
  ["a list without an event stream", "Application/JSON; charset=utf-8, text/plain", "application/json", "Application/JSON; charset=utf-8, text/plain"],
  ["an event stream only in a quoted parameter", quotedParameter, "application/json", "other"],
  ["an unlisted media type", "application/fixture-type", "other", "other"],
  ["an invalid media type", "text /event-stream; charset=utf-8", "invalid", "other"],
  ["an empty header", "", "invalid", ""],
  ["a 150 character header", longValue, "invalid", "over_limit"],
  ["an unprintable character past the raw cap", `application/json; note=${longValue}é`, "application/json", "unprintable"],
] as const) {
  test(`rejects ${label} before it reads the stream`, async t => {
    const { code, first, second } = await run(t, { reply: ({ reply }) => withContentType(reply(), value) });
    assert.equal(code, 1);
    assert.equal(second, undefined);
    assert.equal(first.codexRequests, 3);
    assert.deepEqual(first.refusals, []);
    for (const row of first.results) {
      assert.equal(row.code, "not_event_stream");
      assert.equal(row.status, 200);
      assert.equal(row.contentType, normalized);
      assert.equal(row.contentTypeRaw, raw);
      assert.equal(row.streamed, false);
      assert.equal(row.outcome, "inconclusive");
    }
  });
}

const brokenParser = () => new Transform({ transform(_chunk, _encoding, callback) {
  callback(new Error("Fixture parser error."));
} });
const failureCases = [
  { code: "no_body", contentType: "text/event-stream", status: 200,
    dry: { reply: () => new Response(null, { headers: sseHeaders }) } },
  { code: "empty_chunk", contentType: "text/event-stream", status: 200, dry: { reply: () => new Response(
    new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(0)); controller.close(); } }),
    { headers: sseHeaders },
  ) } },
  { code: "read_error", contentType: "text/event-stream", status: 200, dry: { reply: () => new Response(
    new ReadableStream({ start(controller) { controller.error(new Error("Fixture read error.")); } }),
    { headers: sseHeaders },
  ) } },
  { code: "decode_error", contentType: "text/event-stream", status: 200,
    dry: { reply: () => new Response(Uint8Array.of(0xff), { headers: sseHeaders }) } },
  { code: "sse_parse_error", contentType: "text/event-stream", status: 200, dry: { createParser: brokenParser } },
  { code: "sse_parse_error", contentType: "missing", status: 200, dry: {
    reply: ({ reply }) => withContentType(reply(), null), createParser: brokenParser,
  } satisfies DryOptions },
  { code: "transport_failure", contentType: null, status: null,
    dry: { reply: () => Promise.reject(new Error("Fixture send error.")) } },
] as const;

for (const { code, contentType, status, dry } of failureCases) {
  test(`records ${code} with content type ${contentType} and no refusal`, async t => {
    const { code: exit, first, second } = await run(t, dry);
    assert.equal(exit, 1);
    assert.equal(second, undefined);
    assert.equal(first.codexRequests, 3);
    assert.deepEqual(first.refusals, []);
    for (const row of first.results) {
      assert.equal(row.code, code);
      assert.equal(row.status, status);
      assert.equal(row.contentType, contentType);
      assert.equal(row.contentTypeRaw, contentType);
      assert.equal(row.streamed, false);
      assert.equal(row.outcome, "inconclusive");
    }
  });
}

for (const [label, turn, content, terminal, problem] of [
  ["no tool call", 1, { text: "No tool." }, "completed", "wrong_tool"],
  ["wrong Read argument", 1, { call: { name: "Read", args: { file_path: "not-the-fixture.json" } } }, "completed", "wrong_tool"],
  ["another tool request", 2, { call: { name: "Read", args: { file_path: FIXTURE_PATH } } }, "completed", "another_tool"],
  ["absent answer", 2, { text: "No fixture value." }, "completed", "answer_missing"],
  ["EOF after the answer", 2, undefined, "eof", "incomplete_stream"],
  ["incomplete terminal", 2, undefined, "incomplete", "incomplete_stream"],
  ["failed terminal", 2, undefined, "failed", "incomplete_stream"],
] as const) {
  test(`rejects ${label} with no content type`, async t => {
    const { first, code } = await run(t, { reply: ({ slot, reply }) => withContentType(
      slot.model === TERRA && slot.turn === turn ? reply(content, terminal) : reply(), null,
    ) });
    assert.equal(code, 1);
    assert.equal(first.results[0]?.sent, turn);
    assert.equal(first.results[0]?.terminal, terminal);
    assert.equal(first.results[0]?.outcome, "inconclusive");
    assert.equal(first.results[0]?.code, problem);
    assert.equal(first.results[0]?.contentTypeRaw, "missing");
  });
}

test("does not count EOF after old Terra status text as a pass or select row C", async t => {
  const { code, first, second } = await run(t, { reply: ({ slot, variant, reply }) => {
    if (slot.model === TERRA) {
      return variant.variant === "default" ? versionRefusal(slot.model) : modelRefusal(slot.model);
    }
    return reply(undefined, slot.model === OLD_TERRA ? "eof" : "completed");
  } });
  assert.equal(code, 1);
  assert.equal(first.results[2]?.outcome, "inconclusive");
  assert.equal(first.results[2]?.terminal, "eof");
  assert.equal(second?.next, "stop");
});

for (const [admission, refusal] of [["credential", "auth"], ["model", "model"], ["body", "shape"], ["provider", "provider"]] as const) {
  test(`refuses a wrong ${admission} before the credential read and transport`, async t => {
    let invoked = 0;
    const { code, first, reads } = await run(t, { admission, reply: ({ reply }) => { invoked++; return reply(); } });
    assert.equal(code, 1);
    assert.deepEqual(first.refusals, [refusal]);
    assert.equal(first.codexAttempts, 0);
    assert.equal(first.codexRequests, 0);
    assert.equal(invoked, 0);
    assert.equal(reads, 0);
  });
}

for (const [admission, sent] of [["claimed", 1], ["extra", 4]] as const) {
  test(`refuses a ${admission} slot with no additional credential reads or sends`, async t => {
    let invoked = 0;
    const { code, first, reads } = await run(t, { admission, reply: ({ reply }) => { invoked++; return reply(); } });
    assert.equal(code, 1);
    assert.deepEqual(first.refusals, ["slot"]);
    assert.equal(first.codexAttempts, sent);
    assert.equal(first.codexRequests, sent);
    assert.equal(invoked, sent);
    assert.equal(reads, 1);
  });
}

test("refuses refresh for an expiring credential before the fake transport sees the token URL", async t => {
  const { code, first } = await run(t, { expiring: true, reply: () => assert.fail("No refresh or inference may leave.") });
  assert.equal(code, 1);
  assert.deepEqual(first.refusals, ["destination"]);
  assert.equal(first.codexAttempts, 1);
  assert.equal(first.codexRequests, 0);
});

test("refuses another destination and a send outside the ledger before either can leave", async () => {
  const { createTransport } = await gate();
  const codes: string[] = [];
  let sends = 0;
  const transport = createTransport({ signal: new AbortController().signal, variant: { variant: "default", version: DEFAULT },
    pending: () => undefined, reserve: () => false, refuse: code => codes.push(code),
    send: async () => { sends++; return new Response(); } });
  for (const url of ["https://other.invalid/responses", "https://chatgpt.com/backend-api/codex/responses"]) {
    assert.equal((await transport(url, { method: "POST" })).status, 502);
  }
  assert.deepEqual(codes, ["destination", "slot"]);
  assert.equal(sends, 0);
});

test("retains the real 401 but returns a bodyless 502 to the handler", async () => {
  const { createTransport } = await gate();
  const turn = { slot: { model: TERRA, turn: 1 }, status: null, contentType: null,
    contentTypeRaw: null, fact: { kind: "missing" } } as const;
  const transport = createTransport({ signal: new AbortController().signal, variant: { variant: "default", version: DEFAULT },
    pending: () => turn, reserve: () => true, refuse: () => assert.fail("The request is valid."),
    send: async () => Response.json({ detail: "Do not relay this." }, { status: 401 }) });
  const response = await transport("https://chatgpt.com/backend-api/codex/responses", { method: "POST",
    headers: { "user-agent": DEFAULT_CODEX_USER_AGENT, originator: "codex_cli_rs" }, body: JSON.stringify({ model: TERRA, input: [] }) });
  assert.equal(response.status, 502);
  assert.equal(response.body, null);
  assert.equal(turn.status, 401);
});

test("does not admit a recognized refusal followed by extra error bytes", async t => {
  let cancelled = false;
  const { code, first, second } = await run(t, { reply: async ({ slot, reply }) => {
    if (slot.model !== TERRA) return reply();
    const prefix = new Uint8Array(await modelRefusal(TERRA).arrayBuffer());
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(prefix);
      controller.enqueue(new Uint8Array(4097 - prefix.length).fill(32));
    }, cancel() { cancelled = true; } }), { status: 400 });
  } });
  assert.equal(code, 1);
  assert.equal(second, undefined);
  assert.equal(first.results[0]?.status, 400);
  assert.equal(first.results[0]?.cutoff, "bytes");
  assert.equal(first.results[0]?.outcome, "inconclusive");
  assert.equal(cancelled, true);
});

test("rejects a completed terminal record without its SSE separator", async t => {
  const { code, first } = await run(t, { reply: async ({ slot, reply }) => {
    const response = reply();
    return slot.model === TERRA && slot.turn === 2
      ? new Response((await response.text()).slice(0, -2), { headers: response.headers }) : response;
  } });
  assert.equal(code, 1);
  assert.equal(first.results[0]?.terminal, "eof");
  assert.equal(first.results[0]?.outcome, "inconclusive");
});

test("rejects a redirected reply even without a redirect hop in the fetch double", async t => {
  const { code, first } = await run(t, { reply: ({ slot, reply, redirect }) => {
    assert.equal(redirect, "error");
    const response = reply();
    if (slot.model === TERRA) Object.defineProperty(response, "redirected", { value: true });
    return response;
  } });
  assert.equal(code, 1);
  assert.deepEqual(first.refusals, ["redirect"]);
  assert.equal(first.codexRequests, 1);
});

test("accepts the last permitted byte, then cancels at the next byte or the deadline", async t => {
  const { main, reportSchema } = await gate();
  const { root } = await temp(t);
  const network = t.mock.method(globalThis, "fetch", async () => assert.fail("No external fetch in a dry run."));
  const max = 4096;
  let cancellations = 0;
  for (const variant of ["exact", "over", "stall"] as const) {
    const dry: DryOptions = { replyBytes: max, ...(variant === "stall" ? { requestMs: 100 } : {}), reply: async ({ slot, reply }) => {
      const response = reply();
      if (slot.model !== TERRA || slot.turn !== 2) return response;
      const frame = new Uint8Array(await response.arrayBuffer());
      assert.ok(frame.length < max);
      const padding = new Uint8Array(max - frame.length + Number(variant === "over")).fill(32);
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(frame);
        controller.enqueue(padding);
        if (variant === "exact") controller.close();
      }, cancel() { cancellations++; } }), { headers: response.headers });
    } };
    const folders = await readdir(root);
    const code = await main(["--dry-run", "--evidence-root", root], io, dry);
    const folder = (await readdir(root)).find(name => !folders.includes(name));
    assert.ok(folder);
    const report = reportSchema.parse(JSON.parse(await readFile(join(root, folder, "report.json"), "utf8")));
    const cutoff = variant === "over" ? "bytes" : variant === "stall" ? "time" : null;
    assert.equal(report.results[0]?.cutoff, cutoff);
    assert.equal(report.results[0]?.code, cutoff === null ? null : `cutoff_${cutoff}`);
    assert.equal(report.results[0]?.contentType, "text/event-stream");
    assert.equal(report.results[0]?.outcome, cutoff === null ? "pass" : "inconclusive");
    assert.equal(code, cutoff === null ? 0 : 1);
    assert.equal(cancellations, variant === "exact" ? 0 : variant === "over" ? 1 : 2);
  }
  assert.equal(network.mock.callCount(), 0);
});

test("refuses live input before I/O under CI, without both TTYs, or without the exact phrase", async t => {
  const { main } = await gate();
  const { base, root } = await temp(t);
  const traces: string[] = [];
  t.after(recordFsPaths(base, (call) => traces.push(call)));
  const network = t.mock.method(globalThis, "fetch", async () => assert.fail("Do not send a live request."));
  const terminal = { ...io, env: { CODEX_HOME: root }, stdinIsTTY: true, stdoutIsTTY: true };
  const args = ["--live", "--evidence-root", root];
  for (const state of [
    { ...terminal, env: { ...terminal.env, CI: "" } }, { ...terminal, stdinIsTTY: false }, { ...terminal, stdoutIsTTY: false },
    { ...terminal, ask: async () => "wrong phrase" }, { ...terminal, ask: async () => undefined },
    { ...terminal, ask: async (prompt: string) => `${prompt.split("\n")[1]?.trim()} ` },
  ]) assert.equal(await main(args, state, { reply: () => assert.fail("Live mode must not use dry options.") }), 2);
  assert.equal(await main([...args, "--ua-version", "0.999.0"], terminal), 2);
  assert.deepEqual(traces, []);
  assert.equal(network.mock.callCount(), 0);
  assert.deepEqual(await readdir(root), []);
});

test("accepts the exact default phrase and reports missing sign-in without a fetch", async t => {
  const { main, reportSchema } = await gate();
  const { root } = await temp(t);
  const { root: codexHome } = await temp(t);
  const network = t.mock.method(globalThis, "fetch", async () => assert.fail("Do not send a live request."));
  const terminal = { ...io, env: { CODEX_HOME: codexHome }, stdinIsTTY: true, stdoutIsTTY: true,
    ask: async () => DEFAULT_PHRASE };

  assert.equal(await main(["--live", "--evidence-root", root], terminal), 1);
  const folders = await readdir(root);
  assert.equal(folders.length, 1);
  const [folder] = folders;
  assert.ok(folder);
  const report = reportSchema.parse(JSON.parse(await readFile(join(root, folder, "report.json"), "utf8")));
  assert.equal(report.stage, 1);
  assert.equal(report.failure, "sign_in_missing");
  assert.equal(network.mock.callCount(), 0);
});

const refusal: TurnObservation = { kind: "http_error", status: 400, error: { code: "client_version", floorVersion: "0.178.1" } };
const finishDefault = (ledger: ReturnType<typeof createLedger>, observation: TurnObservation) => {
  for (const model of [TERRA, ASTRA, OLD_TERRA] as const) {
    const slot = ledger.reserve(model, 1);
    assert.ok(slot.ok);
    assert.ok(slot.value.finish(observation).ok);
  }
  return ledger.finishStage();
};

test("requires an eligible unused stage 1 result and a separate phrase for stage 2", async () => {
  const { runRaisedStage } = await gate();
  const terminal = { ...io, env: {}, stdinIsTTY: true, stdoutIsTTY: true };
  const noSend = async () => assert.fail("Stage 2 must not start.");
  const wrong = createLedger(DEFAULT);
  const ineligible = finishDefault(wrong, { kind: "transport_failure" });
  assert.equal(await runRaisedStage(wrong, undefined, terminal, noSend), undefined);
  assert.equal(await runRaisedStage(wrong, ineligible, terminal, noSend), undefined);
  const ledger = createLedger(DEFAULT);
  const first = finishDefault(ledger, refusal);
  assert.equal(await runRaisedStage(ledger, first, { ...terminal, ask: async prompt => {
    assert.match(prompt, /user agent codex_cli_rs\/0\.178\.1/);
    return DEFAULT_PHRASE;
  } }, noSend), undefined);
  assert.equal(await runRaisedStage(ledger, first, terminal, noSend), undefined);
  assert.equal(ledger.sent, 3);
});

test("accepts the exact raised phrase and starts stage 2 once at the agreed version", async () => {
  const { runRaisedStage } = await gate();
  const ledger = createLedger(DEFAULT);
  const first = finishDefault(ledger, refusal);
  const terminal = { ...io, env: {}, stdinIsTTY: true, stdoutIsTTY: true, ask: async () =>
    "start the Codex model check: at most 4 Codex requests, 0 refreshes, 256 KiB and 60 s per reply, 5 min run, user agent codex_cli_rs/0.178.1" };
  const started: StageVariant[] = [];

  const result = await runRaisedStage(ledger, first, terminal, async variant => {
    started.push(variant);
    return "ran";
  });

  assert.equal(result, "ran");
  assert.deepEqual(started, [{ variant: "raised", version: "0.178.1" }]);
});

test("rejects overlong or non-printable raw content types in the report schema", async t => {
  const { reportSchema } = await gate();
  const { first: { folder: _folder, ...report } } = await run(t);
  for (const contentTypeRaw of ["a".repeat(101), "application/json\n"]) {
    const checked = reportSchema.safeParse({ ...report, results: [{ ...report.results[0], contentTypeRaw }] });
    assert.equal(checked.success, false);
    assert.deepEqual(checked.error?.issues.map(issue => issue.path), [["results", 0, "contentTypeRaw"]]);
  }
});

test("writes only a fixed refusal if evidence contains unapproved fields or text", async t => {
  const { saveReport } = await gate();
  const { first, second } = await run(t, raised);
  assert.ok(second);
  const { folder: _folder, ...validated } = first;
  for (const extra of [{ headers: {} }, { account_id: "demo" }, { response_id: "demo" }, { session_id: "demo" },
    { tool_call_id: "demo" }, { failure: "raw text" }, { results: [{ ...validated.results[0], text: "raw text" }] },
    { results: [{ ...validated.results[0], contentTypeRaw: "text/event-stream; note=fixture-note" }] },
    { results: [{ ...validated.results[0], contentType: "application/fixture-type" }] },
    { results: [{ ...validated.results[0], contentType: "text/event-stream; charset=utf-8" }] },
    { results: [{ ...validated.results[0], contentType: `text/${"a".repeat(65)}` }] }]) {
    const { root } = await temp(t);
    assert.equal(await saveReport(root, { ...validated, ...extra }), false);
    assert.deepEqual(JSON.parse(await readFile(join(root, "report.json"), "utf8")), { success: false, failure: "evidence" });
  }
});

test("pins the package script to the Codex model check", async () => {
  const pkg: { scripts: Record<string, string> } = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.scripts["probe:codex-models"], "tsx e2e/gates/codex-model-check.ts");
});
