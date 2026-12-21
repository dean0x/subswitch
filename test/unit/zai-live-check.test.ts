import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import pkg from "../../package.json" with { type: "json" };
import { capTransport, LIVE_PHRASE, main } from "../../e2e/gates/zai-live-check.js";
import { SUBSWITCH_VERSION } from "../../src/version.js";

it("runs the registered probe offline in CI and records only simulated results", async t => {
  const command = Object.entries(pkg.scripts).find(([name]) => name === "probe:zai")?.[1];
  assert.equal(command, "tsx e2e/gates/zai-live-check.ts");
  const root = await mkdtemp(join(await realpath(tmpdir()), "zai-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const child = spawnSync(process.execPath, ["--import", "tsx", "e2e/gates/zai-live-check.ts", "--dry-run", "--evidence-root", root], {
    env: { PATH: process.env["PATH"], TMPDIR: root, CI: "true", TSX_DISABLE_CACHE: "1", SUBSWITCH_CONFIG: join(root, "absent.json") },
    encoding: "utf8", timeout: 10_000,
  });
  assert.equal(child.status, 0, child.stdout);
  const dirs = await readdir(root);
  assert.equal(dirs.length, 1, "remove the scratch config and client folder");
  const report: unknown = JSON.parse(await readFile(join(root, dirs[0] ?? "", "report.json"), "utf8"));
  assert.deepEqual(report, { mode: "dry-run", success: true, attempts: 8, checks: [
    { name: "stream_and_effort", source: "simulated", ok: true },
    { name: "tool_call_and_fold", source: "simulated", ok: true },
    { name: "tool_replay", source: "simulated", ok: true },
    { name: "tool_cache_miss", source: "simulated", ok: true },
    { name: "count_tokens", source: "simulated", ok: true },
    { name: "cancel", source: "simulated", ok: true },
    { name: "bad_key", source: "simulated", ok: true },
    { name: "plan_limit", source: "simulated", code: 1308, ok: true },
    { name: "rate_limit", source: "simulated", code: 1302, ok: true },
  ] });
});

it("checks CI, both terminal handles, and the exact cap phrase before live setup", async () => {
  const args = ["--live", "--evidence-root", "/probe-evidence"];
  const io = { env: {}, stdinIsTTY: true, stdoutIsTTY: true, out() {},
    ask: async (prompt: string) => { assert.match(prompt, /6 requests, 256 output tokens per request, no retry/); return LIVE_PHRASE; },
    run: async () => { assert.fail("A refused run must not reach setup"); },
  };
  for (const change of [{ env: { CI: "false" } }, { env: { GITHUB_ACTIONS: "true" } },
    { stdinIsTTY: false }, { stdoutIsTTY: false }, { ask: async () => "yes" }]) {
    assert.equal(await main(args, { ...io, ...change }), 2);
  }
  assert.equal(await main(args, { ...io, run: async args => args.mode === "live" }), 0);
});

const URL = "https://api.z.ai/api/anthropic/v1/messages";
const base = { model: "glm-5.4", max_tokens: 256, stream: true, messages: [{ role: "user", content: "ready" }],
  output_config: { effort: "low" } };
const request = (body: Record<string, unknown> = base): RequestInit => ({ method: "POST", redirect: "error",
  body: JSON.stringify(body), headers: { accept: "text/event-stream", "anthropic-version": "2023-06-01",
    authorization: "Bearer offline-fixture-value", "content-type": "application/json", "user-agent": `subswitch/${SUBSWITCH_VERSION}` },
});

it("checks the bad-key wire envelope, not just the relay's fixed 401 text", async () => {
  const auth = JSON.stringify({ error: { code: "1002" } });
  for (const [body, expected] of [[auth, true], [JSON.stringify({ type: "error", error: { type: "authentication_error" } }), true],
    ["not JSON", false], [JSON.stringify({ error: { code: 1308 } }), false], [auth.padEnd(2049), false]] as const) {
    const cap = capTransport("live", async (_name, _url, init) => {
      assert.equal(new Headers(init.headers).get("authorization"), "Bearer invalid-for-zai-probe");
      return new Response(body, { status: 401 });
    }, "fixed", new AbortController().signal);
    const attempt = cap.begin("bad_key");
    const response = await cap.capped(URL, request());
    assert.equal(await response.text(), body);
    assert.equal(attempt.authEnvelope, expected);
  }
});

it("makes one transport attempt per case, even after a transport fault", async () => {
  let calls = 0;
  const cap = capTransport("live", async () => { calls++; throw new Error("fixture fault"); }, "fixed", new AbortController().signal);
  cap.begin("stream_and_effort");
  await assert.rejects(cap.capped(URL, request()), /fixture fault/);
  assert.equal((await cap.capped(URL, request())).status, 502);
  assert.equal(calls, 1);
});

it("refuses requests over the run cap", async () => {
  let calls = 0;
  const cap = capTransport("live", async () => { calls++; return new Response(null, { status: 204 }); }, "fixed", new AbortController().signal);
  for (let attempt = 0; attempt < 7; attempt++) {
    cap.begin("stream_and_effort");
    assert.equal((await cap.capped(URL, request())).status, attempt < 6 ? 204 : 502);
  }
  assert.equal(calls, 6);
});

it("does not send an unexpected destination, model, or output cap", async () => {
  for (const [url, body] of [[URL + "?other", base], [URL, { ...base, model: "glm-5.4[1m]" }],
    [URL, { ...base, max_tokens: 257 }], [URL, { ...base, max_tokens: 1.5 }]] as const) {
    const cap = capTransport("live", async () => assert.fail("Must not send"), "fixed", new AbortController().signal);
    cap.begin("stream_and_effort");
    assert.equal((await cap.capped(url, request(body))).status, 502);
    assert.equal(cap.attempts, 0);
  }
});

it("checks every tool result against the exact per-run fixture", async () => {
  const fixture = '1\t{"name":"probe-current"}';
  const tool = (content: string) => ({ type: "tool_result", tool_use_id: "toolu_probe", content });
  for (const [results, expected] of [[[tool(fixture)], 204], [[tool(fixture), tool(fixture + " ")], 502], [[], 502]] as const) {
    const cap = capTransport("live", async () => new Response(null, { status: 204 }), fixture, new AbortController().signal);
    cap.begin("tool_cache_miss");
    assert.equal((await cap.capped(URL, request({ ...base, messages: [{ role: "user", content: results }] }))).status, expected);
  }
});
