import assert from "node:assert/strict";
import { it } from "node:test";
import {
  checkResults, createLedger, dryRun, livePhrase, plannedSpawns, planLive, preventionReport, runAgyGate,
} from "../../e2e/gates/agy-live-check.js";
import { cancelClient, controlRun, runLive } from "../../e2e/gates/agy-live-mode.js";
import { prepareAgyWorkspaces } from "../../src/agy-workspace.js";
import { fakeAgyInMemory, fakeAgyMcpClient } from "../helpers/agy-fake-acp.js";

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
  assert.match(livePhrase(), /text, read then search_web, cancel and follow-up, parallel reads; 4 ACP spawns, 5 version checks, 5 prompts \(1\/1\/2\/1\); 90 s and 256 KiB per run; 4 KiB per tool result; Read and Grep only/);
});

const beginText = () => {
  const meter = createLedger();
  assert.equal(meter.spawn("version"), true);
  assert.equal(meter.begin("text"), true);
  assert.equal(meter.spawn("version"), true);
  assert.equal(meter.spawn("acp"), true);
  return meter;
};

it("refuses a second ACP start in the same run before dispatch", () => {
  const meter = beginText();
  assert.equal(meter.spawn("acp"), false);
  assert.deepEqual(meter.counts(), { acp: 1, version: 2, prompts: 0, refused: true });
});

it("refuses a second version check in the same run before dispatch", () => {
  const meter = beginText();
  assert.equal(meter.spawn("version"), false);
  assert.deepEqual(meter.counts(), { acp: 1, version: 2, prompts: 0, refused: true });
});

it("refuses a prompt retry before dispatch and stops the gate", () => {
  const meter = beginText();
  assert.equal(meter.prompt(), true);
  assert.equal(meter.prompt(), false);
  assert.equal(meter.begin("read_search"), false);
  assert.deepEqual(meter.counts(), { acp: 1, version: 2, prompts: 1, refused: true });
});

const runs = [["text", 1], ["read_search", 1], ["cancel", 2], ["parallel", 1]] as const;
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
    ["text", true], ["read_search", true], ["cancel", true], ["parallel", true],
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
  const probe = controlRun("read_search", [fixture], checkResults, () => { stopped = true; }).probe(() => true);
  assert.equal(probe.admitTools?.([{ type: "tool_use", id: "tool-1", name: "Read", input: { file_path: "/fixture/other.json" } }]), false);
  assert.equal(stopped, true);
});

it("refuses a different tool result at the in-memory egress check", () => {
  const fixture = { path: "/fixture/case.json", output: "expected" };
  let stopped = false;
  const probe = controlRun("read_search", [fixture], checkResults, () => { stopped = true; }).probe(() => true);
  assert.equal(probe.admitTools?.([{ type: "tool_use", id: "tool-1", name: "Read", input: { file_path: fixture.path } }]), true);
  assert.equal(probe.admitResults([{ content: [{ type: "text", text: "other" }] }]), false);
  assert.equal(stopped, true);
});

for (const bind of [true, false]) it(`checks the native relay path with a fake peer (MCP session: ${bind})`, async () => {
  let responseFact = "not_called";
  const result = await runLive({ runs: ["text"], ledger: createLedger(), signal: AbortSignal.timeout(5_000), timeoutMs: 4_000,
    replyBytes: 256 * 1024, checkResults,
    prepareWorkspaces: (state, port) => prepareAgyWorkspaces(state, port, {
      entryPath: "/mock/hook.js", nodePath: "/mock/node",
      fileFs: { uid: 100, realpath: (path) => path, checkExecutable: () => {},
        lstat: (path) => ({ uid: 100, mode: 0o755, isFile: () => path.startsWith("/mock/"),
          isDirectory: () => path === "/" || path === "/mock" }) },
    }),
    makeRunner: (admitSpawn) => fakeAgyInMemory({ prompts: [[
      ...(bind ? [{ kind: "mcp", tools: [], keepSession: true } as const] : []),
      { kind: "text", deltas: ["subswitch-ready"], intervalMs: 150 },
    ]] }, {
      admitSpawn, trace: async () => {}, connect: fakeAgyMcpClient,
    }).runner,
    startClaude: async ({ address, session, prompt, signal }) => {
      const response = await fetch(`http://127.0.0.1:${address.port}/v1/messages`, { method: "POST", signal, redirect: "error",
        headers: { authorization: `Bearer ${session.key}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "agy:neon", stream: true, max_tokens: 128, messages: [{ role: "user", content: prompt }] }),
      });
      const text = await response.text();
      responseFact = `${response.status}:${text}`;
      return { code: response.ok && text.includes("subswitch-ready") ? 0 : 1, signal: null,
        stdout: '{"is_error":false,"result":"subswitch-ready"}', stderr: "" };
    },
  });
  assert.deepEqual(result.reports.map(({ run, passed, usage, requests }) => ({ run, passed, usage, requests })),
    [{ run: "text", passed: bind, usage: "estimate", requests: 1 }], responseFact);
  assert.partialDeepStrictEqual(result.reports[0], {
    mcpBound: bind, ping: true, textDelta: true, eofExit: true, processExit: "clean",
  });
  assert.deepEqual(result.counts, { acp: 1, version: 2, prompts: 1, refused: false });
});
