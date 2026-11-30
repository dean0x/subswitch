import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { lstat, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { Agent as HttpAgent } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it, type TestContext } from "node:test";
import { dryTransport, main, runCheck } from "../../e2e/gates/explicit-messages-live-check.js";
import type { DryScenario } from "../../e2e/gates/explicit-messages-live-fake-upstream.js";
import { createClaudeCredentialStore, type ClaudeStoreDeps } from "../../src/claude-auth.js";
import { isPlainObject } from "../../src/plain-object.js";
import { ProfileAuth } from "../../src/routing/profile-auth.js";

const nativeReadRecorder = async (t: TestContext) => {
  const exec = t.mock.fn<NonNullable<ClaudeStoreDeps["exec"]>>(async () => ({ stdout: "{}", stderr: "" }));
  const native = createClaudeCredentialStore({}, { env: {}, platform: "darwin", exec });
  const blocked = new Error("The dry run must not use native profile auth.");
  // Record a fallthrough to native profile auth without opening any real store.
  t.mock.method(ProfileAuth.prototype, "get", async () => { await native.read(); throw blocked; });
  const auth = new ProfileAuth({}, { log: () => undefined });
  await assert.rejects(auth.get("claude", new AbortController().signal), blocked);
  assert.equal(exec.mock.callCount(), 1);
  exec.mock.resetCalls();
  return exec;
};

const runDry = async (t: TestContext, scenario: DryScenario) => {
  const native = await nativeReadRecorder(t);
  const evidenceRoot = await mkdtemp(join(await realpath(tmpdir()), "explicit-messages-evidence-"));
  t.after(() => rm(evidenceRoot, { recursive: true, force: true }));
  const fetch = t.mock.method(globalThis, "fetch", async () => assert.fail("No external fetch in the dry run."));
  const http = t.mock.method(HttpAgent.prototype, "createConnection", () => assert.fail("No HTTP sockets in the dry run."));
  const https = t.mock.method(HttpsAgent.prototype, "createConnection", () => assert.fail("No HTTPS sockets in the dry run."));
  const folders: string[] = [];
  const refusedStoreCalls: string[] = [];
  const out = (line: string) => {
    const prefix = "Client folder: ";
    if (!line.startsWith(prefix)) return;
    const folder = line.slice(prefix.length);
    folders.push(folder);
    assert.deepEqual(readdirSync(folder), ["package.json"]);
    assert.deepEqual(readdirSync(dirname(folder)).sort(), ["client", "home"]);
  };
  const code = await main(["--dry-run", "--evidence-root", evidenceRoot], {
    out, run: args => runCheck(args, out, { scenario, refusedStoreCalls }),
  });
  assert.equal(native.mock.callCount(), 0, "The dry run must not read the native store.");
  assert.deepEqual(refusedStoreCalls, []);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(http.mock.callCount(), 0);
  assert.equal(https.mock.callCount(), 0);
  const [folder] = folders;
  assert.equal(folders.length, 1);
  assert.ok(folder);
  await assert.rejects(lstat(dirname(folder)), { code: "ENOENT" });
  const files = await readdir(evidenceRoot);
  const [file] = files;
  assert.equal(files.length, 1);
  assert.ok(file);
  assert.match(file, /^explicit-messages-live-.*\.json$/);
  const report: unknown = JSON.parse(await readFile(join(evidenceRoot, file), "utf8"));
  assert.ok(isPlainObject(report));
  const child = report["child"];
  assert.ok(isPlainObject(child));
  const seconds = child["seconds"];
  assert.ok(typeof seconds === "number" && Number.isInteger(seconds) && seconds >= 0);
  return { code, report: { ...report, child: { ...child, seconds: 0 } } };
};

const request = (roles: string, status = 200, errorType: string | null = null) => ({ roles, thinking: true, status, errorType });
const child = (result = "none") => ({ exit: 0, signal: null, failure: null, seconds: 0, stderr: "none", result, subtype: null });
const evidence = {
  schemaVersion: 1, mode: "dry-run", simulated: true, outputLimit: 4096, success: false, requestCount: 0,
  requests: [], relayStatuses: [502], reasons: [], attempts: 1, refused: 0, otherNetwork: 0, stubReplies: 0,
  routeErrorCode: "route_unknown", child: child("api_error"), answerFit: "absent",
};

it("sends only one request at a time to the expected fake destination", async (t) => {
  const network = t.mock.method(globalThis, "fetch", async () => assert.fail("No external fetch."));
  const state: Parameters<typeof dryTransport>[0] = { requests: [], reasons: [], attempts: 0, refused: 0, continued: false };
  const file = { path: "/unused/package.json", name: "probe-file", content: '{"name":"probe-file"}' };
  const token = "fabricated";
  const stop = new AbortController();
  const send = dryTransport(state, file, token, "turn", stop.signal);
  const url = "https://api.anthropic.com/v1/messages";
  const body = { model: "claude-sonnet-5-5", max_tokens: 4096, messages: [
    { role: "user", content: "Read ./package.json once and return its name." }, { role: "system", content: "Later" },
  ] };
  const init = { method: "POST", redirect: "error", body: JSON.stringify(body), headers: {
    authorization: `Bearer ${token}`, "anthropic-version": "2023-06-01",
  } } as const;
  const first = send(url, init);
  assert.equal((await send(url, init)).status, 502);
  assert.equal((await first).status, 200);
  for (const [target, options] of [
    [`${url}/other`, init], [url, { ...init, method: "GET" }], [url, { ...init, redirect: "follow" }],
    [url, { ...init, body: JSON.stringify({ ...body, model: "other" }) }],
  ] as const) assert.equal((await send(target, options)).status, 502);
  stop.abort();
  assert.equal((await send(url, init)).status, 502);
  assert.deepEqual(state.reasons, ["in_flight", "destination", "destination", "destination", "model", "prior_failure"]);
  assert.equal(state.requests.length, 1);
  assert.equal(network.mock.callCount(), 0);
});

it("lists the simulated Messages probe in the npm scripts", async () => {
  const manifest: unknown = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
  assert.ok(isPlainObject(manifest) && isPlainObject(manifest["scripts"]));
  assert.equal(manifest["scripts"]["probe:explicit-messages"], "tsx e2e/gates/explicit-messages-live-check.ts");
});

it("keeps the later system entry in both turns and saves only closed facts", async (t) => {
  assert.deepEqual(await runDry(t, "turn"), { code: 0, report: { ...evidence,
    success: true, requestCount: 2, requests: [request("us"), request("usau")], relayStatuses: [200, 200],
    attempts: 2, routeErrorCode: null, child: child(), answerFit: "exact",
  } });
});

for (const [scenario, status, type] of [
  ["refusal", 400, "invalid_request_error"], ["unauthorized", 401, "authentication_error"],
] as const) {
  it(`stops after upstream ${status} with no second send or refresh`, async (t) => {
    assert.deepEqual(await runDry(t, scenario), { code: 1, report: { ...evidence,
      requestCount: 1, requests: [request("us", status, type)],
    } });
  });
}

it("blocks and counts the refresh for expired fabricated auth", async (t) => {
  assert.deepEqual(await runDry(t, "refresh"), { code: 1, report: { ...evidence,
    relayStatuses: [503], reasons: ["other_network"], attempts: 0, refused: 1, otherNetwork: 1,
    routeErrorCode: "profile_auth_unavailable",
  } });
});

it("refuses the fifth request before it reaches the upstream", async (t) => {
  assert.deepEqual(await runDry(t, "cap"), { code: 1, report: { ...evidence,
    requestCount: 4, requests: Array.from({ length: 4 }, () => request("us")), relayStatuses: [200, 200, 200, 200, 429],
    reasons: ["request_cap"], attempts: 5, refused: 1, child: child("other"),
  } });
});

for (const [scenario, reason, result] of [
  ["shape", "body", "api_error"], ["wrong-path", "read_path", "other"], ["wrong-value", "read_result", "other"],
  ["oversize-result", "read_result", "other"], ["extra-prompt-text", "prompt", "api_error"],
  ["oversize-user", "user_text", "api_error"], ["oversize-system", "system_text", "api_error"], ["oversize-output", "body", "api_error"],
] as const) {
  it(`refuses ${scenario} before any upstream send`, async (t) => {
    assert.deepEqual(await runDry(t, scenario), { code: 1, report: { ...evidence,
      reasons: [reason], refused: 1, child: child(result),
    } });
  });
}

it("refuses a continuation without the later system entry", async (t) => {
  assert.deepEqual(await runDry(t, "missing-later-system"), { code: 1, report: { ...evidence,
    requestCount: 1, requests: [request("us")], relayStatuses: [200, 502], attempts: 2, reasons: ["order"], refused: 1,
  } });
});

it("refuses a second attempt after the first upstream error", async (t) => {
  assert.deepEqual(await runDry(t, "repeat-after-refusal"), { code: 1, report: { ...evidence,
    requestCount: 1, requests: [request("us", 400, "invalid_request_error")], relayStatuses: [502, 502],
    attempts: 2, reasons: ["prior_failure"], refused: 1,
  } });
});

it("refuses a request without local relay auth before route dispatch", async (t) => {
  assert.deepEqual(await runDry(t, "relay-auth"), { code: 1, report: { ...evidence,
    relayStatuses: [403], attempts: 0, reasons: ["relay_auth"], refused: 1, routeErrorCode: null, child: child("auth"),
  } });
});

it("admits only one dry run at a time and releases its guard on error", async (t) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "probe-guard-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const args = { mode: "dry-run", evidenceRoot: join(root, "missing") } as const;
  const lines: string[] = [];
  const run = () => runCheck(args, line => lines.push(line));
  assert.deepEqual(await Promise.all([run(), run()]), [false, false]);
  assert.equal(await run(), false);
  assert.deepEqual(lines, ["The check already has an active run.", "Use a private evidence directory.", "Use a private evidence directory."]);
});

it("refuses every live flag with one fixed line before any work", async (t) => {
  const run = t.mock.fn(async () => assert.fail("The command must not start the probe."));
  for (const args of [["--live"], ["--live", "--evidence-root", "/unused"], ["--dry-run", "--live"]]) {
    const lines: string[] = [];
    assert.equal(await main(args, { run, out: line => lines.push(line) }), 2);
    assert.deepEqual(lines, ["The explicit Messages probe supports dry runs only."]);
  }
  assert.equal(run.mock.callCount(), 0);
});
