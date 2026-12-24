import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { listenServer } from "../../src/server.js";
import { assistant, builtins, init, result, tool } from "../fixtures/cursor-events.js";
import { fixture, issue, messageOf, model, request, runFailed, runFailedText, signInStderr, success, textBlock, user }
  from "../helpers/cursor-cli-leg-fixture.js";

const signInFailedText = "The Cursor sign-in is absent or expired. Run `agent login` in your own Terminal.";
const signInSourceText = "Cursor CLI did not use a Cursor sign-in. Run `agent login` in your own Terminal.";

test("refuses an unknown model exit without sending stderr or falling back", async (t) => {
  const relay = await fixture(t, { runs: { unknown: { exit: 1, stderr: "Cannot use this model: composer-2.5. Available models: FAKE-CURSOR-STDERR" } } });
  await issue(await relay.post(request("unknown")), 400, "invalid_request_error", "Cursor CLI does not know this model.");
  assert.equal(relay.upstream.requests.length, 0);
  assert.doesNotMatch(JSON.stringify(relay.logs), /FAKE-CURSOR-STDERR/);
});

const usageRefusal = "You have reached your usage limit. FAKE-CURSOR-USAGE";

test("returns the fixed 502 for a Cursor usage refusal on stderr", async t => {
  const relay = await fixture(t, { runs: { refused: { exit: 1, stderr: usageRefusal } } });
  await runFailed(await relay.post(request("refused")));
  assert.match(JSON.stringify(relay.logs), /"event":"cursor_run_failed"/);
  assert.doesNotMatch(JSON.stringify(relay.logs), /FAKE-CURSOR-USAGE/);
  assert.equal(relay.upstream.requests.length, 0);
});

test("passes a Cursor refusal in assistant text to the client unchanged", async t => {
  const relay = await fixture(t, { runs: { refused: success(usageRefusal) } });
  const reply = await relay.post(request("refused"));
  assert.equal(reply.status, 200);
  assert.deepEqual((await messageOf(reply)).content, [textBlock(usageRefusal)]);
  assert.doesNotMatch(JSON.stringify(relay.logs), /FAKE-CURSOR-USAGE/);
});

for (const [label, stderr] of [
  ["signed out", signInStderr],
  ["authentication required", "Authentication required. Please run 'agent login' first.\nFAKE-CURSOR-STDERR"],
  ["unauthorized", "Error: Unauthorized\nFAKE-CURSOR-STDERR"],
] as const) {
  test(`returns a local sign-in error for ${label} on exit 1 even with a fallback row`, async t => {
    const relay = await fixture(t, { runs: { refused: { exit: 1, stderr } } }, {}, {
      authFallbacks: { [model]: { claudeModel: "opus" } },
    });
    await issue(await relay.post(request("refused")), 401, "authentication_error", signInFailedText);
    const logs = JSON.stringify(relay.logs);
    assert.match(logs, /"event":"cursor_sign_in_failed"/);
    // The fallback route logs the catalog ID, not the qualified request name.
    assert.match(logs, /"model":"composer-2\.5"/);
    assert.doesNotMatch(logs, /FAKE-CURSOR-STDERR/);
    assert.equal(relay.upstream.requests.length, 0);
    assert.deepEqual(await relay.workspaces(), []);
  });
}

for (const [label, stderr] of [
  ["an upgrade prompt", "You have reached your usage limit. Log in to upgrade your plan."],
  ["an API key mention", "Usage limit reached for your API key."],
] as const) {
  test(`returns the general Cursor run error for a usage refusal with ${label}`, async t => {
    const relay = await fixture(t, { runs: { refused: { exit: 1, stderr: `${stderr}\nFAKE-CURSOR-STDERR` } } });
    await runFailed(await relay.post(request("refused")));
    const logs = JSON.stringify(relay.logs);
    assert.match(logs, /"event":"cursor_run_failed"/);
    assert.doesNotMatch(logs, /cursor_sign_in_failed|FAKE-CURSOR-STDERR/);
    assert.equal(relay.upstream.requests.length, 0);
  });
}

const signedOutText = "The Cursor sign-in is absent. Run `agent login` in your own Terminal.";
const signInUnknownText = "Subswitch could not verify the Cursor sign-in.";
const cursorFallback = { [model]: { claudeModel: "opus" } };

for (const authFallbacks of [{}, cursorFallback]) {
  test(`refuses a signed-out Cursor workspace ${Object.keys(authFallbacks).length === 0 ? "without" : "with"} a fallback row`, async t => {
    const relay = await fixture(t, { status: { stdout: "Not logged in\n" }, neutralStatus: { stdout: "Logged in\n" } }, {}, { authFallbacks });
    await issue(await relay.post(request("not for the CLI")), 401, "authentication_error", signedOutText);
    assert.deepEqual((await relay.trace()).map(({ kind, stdin, hasAgents }) => [kind, stdin, hasAgents]),
      [["list", "", false], ["status", "", false]]);
    assert.equal(relay.upstream.requests.length, 0);
    assert.deepEqual(await relay.workspaces(), []);
    assert.deepEqual(await relay.configs(), ["cli"]);
  });
}

for (const [name, status] of [
  ["oversize output", { stdout: `Logged in\n${"x".repeat(4096)}` }],
  ["garbled text", { stdout: "FAKE-CURSOR-UNEXPECTED", stderr: "Logged in\n" }],
  ["a nonzero exit", { stdout: "Logged in\n", exit: 1 }],
] as const) {
  test(`keeps ${name} from Cursor status local even with a fallback row`, async t => {
    const relay = await fixture(t, { status }, {}, { authFallbacks: cursorFallback });
    await issue(await relay.post(request("not for the CLI")), 503, "api_error", signInUnknownText);
    assert.deepEqual(relay.forms.map(({ kind }) => kind), ["mcp-list", "status"]);
    assert.equal((await relay.trace()).find(row => row.kind === "status")?.stdin, "");
    assert.equal(relay.upstream.requests.length, 0);
    assert.doesNotMatch(JSON.stringify(relay.logs), /FAKE-CURSOR-UNEXPECTED/);
    assert.deepEqual(await relay.workspaces(), []);
  });
}

test("checks the same Cursor workspace again on resume and refuses a new sign-out", async t => {
  const runs = { first: success("answer"), next: success("again") };
  const relay = await fixture(t, { runs });
  const first = request("first");
  const response = await relay.post(first);
  assert.equal(response.status, 200);
  const answer = { role: "assistant", content: (await messageOf(response)).content };
  const follow = { ...first, messages: [...first.messages, answer, user("next")] };
  await relay.setScenario({ runs, neutralStatus: { stdout: "Logged in\n" }, status: { stdout: "Not logged in\n" } });
  await issue(await relay.post(follow), 401, "authentication_error", signedOutText);
  const trace = (await relay.trace()).filter(row => row.kind === "status" || row.kind === "-p");
  assert.deepEqual(trace.map(row => [row.kind, row.stdin]), [["status", ""], ["-p", "first"], ["status", ""]]);
  assert.equal(new Set(trace.map(row => row.cwd)).size, 1);
  assert.equal(new Set(trace.map(row => row.configDir)).size, 1);
  assert.equal(trace[0]?.hasAgents, false);
  await relay.setScenario({ runs });
  const next = await relay.post(follow);
  assert.equal(next.status, 200);
  assert.deepEqual((await messageOf(next)).content, [textBlock("again")]);
});

for (const [label, run] of [
  ["after stdout", { events: [init], exit: 1 }],
  ["on exit 0", { exit: 0 }],
] as const) {
  test(`does not classify stderr as a sign-in error ${label}`, async t => {
    const relay = await fixture(t, { runs: { refused: { ...run, stderr: signInStderr } } });
    await runFailed(await relay.post(request("refused")));
    assert.doesNotMatch(JSON.stringify(relay.logs), /cursor_sign_in_failed|FAKE-CURSOR-STDERR/);
  });
}

for (const [label, event, expectedStatus, expectedType, message] of [
  ["non-UUID init", { ...init, session_id: "FAKE-CURSOR-INVALID-ID" }, 502, "api_error", runFailedText],
  ["non-login init", { ...init, apiKeySource: "FAKE-CURSOR-NOT-LOGIN" }, 401, "authentication_error", signInSourceText],
  ["unexpected built-in result", tool("readToolCall", "read", {}, { success: "FAKE-CURSOR-TOOL-CANARY" }), 502, "api_error", "Cursor CLI returned an unexpected built-in tool result."],
] as const) {
  test(`stops a run on ${label} and removes its workspace`, async (t) => {
    const events = label === "unexpected built-in result" ? [init, tool("readToolCall", "read"), event] : [event];
    const relay = await fixture(t, { runs: { stop: { events, hold: true } } });
    await issue(await relay.post(request("stop")), expectedStatus, expectedType, message);
    assert.equal((await relay.trace()).filter(({ kind }) => kind === "term").length, 1);
    assert.deepEqual(await relay.workspaces(), []);
    assert.deepEqual(await relay.configs(), ["cli"]);
    assert.equal(relay.upstream.requests.length, 0);
    assert.ok(relay.logs.some((entry) => JSON.stringify(entry).includes(label === "non-login init" ? "cursor_sign_in_source" :
      label === "non-UUID init" ? "cursor_run_failed" : "cursor_builtin_result_not_denied")));
    assert.doesNotMatch(JSON.stringify(relay.logs), /FAKE-CURSOR|00000000-0000-4000/);
    const [row] = await relay.usage();
    assert.equal(row?.source, "estimate");
    assert.ok((row?.inputTokens ?? 0) > 8000);
  });
}

test("continues after a denied built-in result", async (t) => {
  const { kind, denial } = builtins[0];
  const relay = await fixture(t, { runs: { denied: { events: [init, tool(kind, "read"), tool(kind, "read", {}, denial), assistant("allowed"), result] } } });
  const response = await relay.post(request("denied"));
  assert.equal(response.status, 200);
  assert.deepEqual((await messageOf(response)).content, [textBlock("allowed")]);
  assert.equal((await relay.trace()).filter(({ kind: k }) => k === "term").length, 0);
});

test("refuses unsafe startup state before any CLI start", async (t) => {
  const relay = await fixture(t, {}, {}, { unsafeState: true });
  await issue(await relay.post(request("state")), 503, "api_error",
    "Subswitch could not use a private Cursor state folder. Subswitch tries the start again on the next valid request after 30 seconds.");
  assert.deepEqual(relay.forms, []);
});

test("refuses a missing MCP entry and starts no chat", async (t) => {
  const relay = await fixture(t, {}, {}, { missingEntry: true });
  await issue(await relay.post(request("entry")), 503, "api_error", "The Cursor MCP entry is missing. Use a built Subswitch package.");
  assert.deepEqual(relay.forms.map(({ kind }) => kind), ["mcp-list"]);
  assert.deepEqual(await relay.workspaces(), []);
});

for (const [label, list, timeout] of [
  ["failed", { exit: 1 }, 3000], ["over cap", { stdout: "x".repeat(65537) }, 3000],
  ["timed-out", { hold: true }, 600],
] as const) {
  test(`refuses a ${label} MCP list before it creates a workspace`, async (t) => {
    const relay = await fixture(t, { list }, { requestTimeoutMs: timeout });
    await issue(await relay.post(request("list")), 503, "api_error", "Cursor CLI could not complete its MCP checks.");
    assert.deepEqual(relay.forms.map(({ kind }) => kind), ["mcp-list"]);
    assert.deepEqual(await relay.workspaces(), []);
  });
}

test("refuses a new chat when MCP enable fails and removes its workspace", async (t) => {
  const relay = await fixture(t, { enable: { exit: 1 }, runs: { enable: success("unexpected reply") } });
  await issue(await relay.post(request("enable")), 503, "api_error", "Cursor CLI could not complete its MCP checks.");
  assert.deepEqual(relay.forms.map(({ kind }) => kind), ["mcp-list", "status", "mcp-enable"]);
  assert.deepEqual(await relay.workspaces(), []);
});

describe("Cursor prompt-free command deadlines", { concurrency: 2 }, () => {
  test("keeps a status timeout local even with a fallback row", async t => {
    const relay = await fixture(t, { status: { hold: true } }, {}, { authFallbacks: cursorFallback });
    await issue(await relay.post(request("not for the CLI")), 503, "api_error", signInUnknownText);
    assert.deepEqual((await relay.trace()).map(({ kind, stdin }) => [kind, stdin]),
      [["list", ""], ["status", ""], ["term", undefined]]);
    assert.equal(relay.upstream.requests.length, 0);
    assert.deepEqual(await relay.workspaces(), []);
  });

  test("stops the MCP list child at its own deadline", { timeout: 14_000 }, async (t) => {
    const relay = await fixture(t, { list: { hold: true } }, { requestTimeoutMs: 12_000 });
    const reply = await relay.post(request("list"), undefined, AbortSignal.timeout(13_000));
    await issue(reply, 503, "api_error", "Cursor CLI could not complete its MCP checks.");
    assert.deepEqual(relay.forms.map(({ kind }) => kind), ["mcp-list"]);
    assert.deepEqual(await relay.workspaces(), []);
    for (let i = 0; i < 50 && (await relay.trace()).length < 2; i++) await delay(20);
    assert.deepEqual((await relay.trace()).map(({ kind }) => kind), ["list", "term"]);
  });
});

test("does not sweep another relay's live workspace when the port is busy", async (t) => {
  const relay = await fixture(t, { runs: { owner: success("owner") } }, {}, { staleWorkspace: true });
  const owner = await relay.post(request("owner"));
  assert.equal(owner.status, 200);
  await owner.text();
  const original = await relay.workspaces();
  assert.equal(original.length, 1);
  assert.deepEqual(await relay.siblingWorkspaces(), ["00000000-0000-4000-8000-000000000099"]);
  const second = relay.makeRelay(relay.port);
  const bind = await listenServer(second.server, relay.port, "127.0.0.1");
  await second.handler.close?.();
  assert.ok(!bind.ok && bind.error.code === "EADDRINUSE");
  assert.deepEqual(relay.preparedPorts, [relay.port]);
  assert.deepEqual(await relay.workspaces(), original);
  assert.deepEqual((await relay.configs()).sort(), [...original, "cli"].sort());
});
