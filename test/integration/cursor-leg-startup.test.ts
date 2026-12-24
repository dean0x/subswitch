import assert from "node:assert/strict";
import { chmod, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { CURSOR_SESSION_ERRORS } from "../../src/cursor-errors.js";
import type { CursorHostDeps } from "../../src/cursor-host.js";
import { err, ok } from "../../src/result.js";
import { textDelta } from "../fixtures/cursor-sdk-events.js";
import { createFakeHost, FIXTURE_KEY, settle } from "../helpers/cursor-fake-host.js";
import { installCursorHost, type FakeSdkInstall } from "../helpers/cursor-fake-sdk.js";
import { writeSignIn } from "../helpers/cursor-host-child.js";
import {
  END, errorBody, fixture, follow, issue, messageOf, model, realHostFixture, request, resultFor, say, script, textBlock, until,
  type CursorRelay,
} from "../helpers/cursor-leg-fixture.js";
import { toolCall } from "../helpers/cursor-session-rig.js";

let install: FakeSdkInstall;
before(() => { install = installCursorHost(); });
after(() => install.remove());

type Code = keyof typeof CURSOR_SESSION_ERRORS;
const authFallbacks = { [model]: { claudeModel: "opus" } };
const refused = (response: Response, code: Code) => {
  const { status, type, text } = CURSOR_SESSION_ERRORS[code];
  return issue(response, status, type, text);
};
/** The row is the full answer: it is in the log, no other provider got the request, and no run started. */
const staysLocal = (relay: Pick<CursorRelay, "events" | "upstream" | "count">, code: Code) => {
  assert.ok(relay.events().includes(CURSOR_SESSION_ERRORS[code].event));
  assert.deepEqual([relay.upstream.requests.length, relay.count("send")], [0, 0]);
};

for (const [code, deps] of [
  ["auth_file_unavailable", { auth: () => err("auth_file_unavailable") }],
  ["sdk_incompatible", { prepare: async () => err("sdk_incompatible") }],
  ["state_folder", { prepare: async () => err("state_folder") }],
  ["state_in_repository", { prepare: async () => err("state_in_repository") }],
] as const satisfies readonly (readonly [Code, Partial<CursorHostDeps>])[]) {
  test(`keeps ${code} local before any host start, also with a fallback row`, async (t) => {
    const relay = await fixture(t, { authFallbacks }, createFakeHost(deps));
    for (const stream of [false, true]) await refused(await relay.post({ ...request("local"), stream }), code);
    staysLocal(relay, code);
    assert.equal(relay.fake.children.length, 0);
  });
}

for (const [kind, reply, codes] of [
  ["hello", "start_fault", ["signed_out", "key_refused", "auth_file_unavailable", "auth_file_unsafe", "sdk_missing", "sdk_incompatible"]],
  ["create", "operation_fault", ["signed_out", "key_refused", "auth_file_unavailable", "auth_file_unsafe",
    "rate_limited", "usage_limit", "plan_no_sdk", "network_error", "run_failed"]],
] as const) {
  for (const code of codes) {
    test(`keeps the ${reply} ${code} of the host local, also with a fallback row`, async (t) => {
      const relay = await fixture(t, { authFallbacks }, createFakeHost({ mute: [kind] }));
      const response = relay.post(request("local"));
      await until(`the command ${kind}`, () => relay.count(kind) === 1);
      await settle();
      const child = relay.fake.child();
      child.reply(child.last(kind), { kind: reply, code } as Parameters<typeof child.reply>[1]);
      await refused(await response, code);
      staysLocal(relay, code);
    });
  }
}

test("keeps the start_fault host_start_failed of the host local, also with a fallback row", async (t) => {
  const relay = await fixture(t, { authFallbacks }, createFakeHost({ mute: ["hello"] }));
  const reply = relay.post(request("local"));
  await until("the command hello", () => relay.count("hello") === 1);
  await settle();
  const child = relay.fake.child();
  child.reply(child.last("hello"), { kind: "start_fault", code: "host_start_failed" });
  const response = await reply;
  const { status, type, text } = CURSOR_SESSION_ERRORS.host_start_failed;
  // The client can send this one again after the start delay.
  assert.deepEqual([response.status, response.headers.get("retry-after"), await response.json()], [status, "30", errorBody(type, text)]);
  staysLocal(relay, "host_start_failed");
});

test("stops a host that does not create a chat in 65 s, and starts a new one for the next request", async (t) => {
  const relay = await fixture(t, { authFallbacks }, createFakeHost({ mute: ["create"] }));
  let status: number | undefined;
  const reply = relay.post(request("wait")).then((response) => { status = response.status; return response; });
  await until("the create", () => relay.count("create") === 1);
  await settle();
  await relay.fake.advance(64_999);
  assert.deepEqual([status, relay.fake.child().kills()], [undefined, 0]);
  await relay.fake.advance(1);
  await refused(await reply, "host_stopped");
  staysLocal(relay, "host_stopped");
  assert.equal(relay.fake.child().kills(), 1);
  relay.fake.muted.delete("create");
  assert.equal((await relay.run(request("next"), say("next"), END)).status, 200);
  assert.equal(relay.fake.children.length, 2);
});

test("checks the sign-in for each new chat, with no new host after a new sign-in", async (t) => {
  let signedIn = true;
  const relay = await fixture(t, { authFallbacks }, createFakeHost({
    auth: () => signedIn ? ok({ source: "env", key: FIXTURE_KEY }) : err("signed_out"),
  }));
  assert.equal((await relay.run(request("first"), say("first"), END)).status, 200);
  signedIn = false;
  await refused(await relay.post(request("second")), "signed_out");
  assert.deepEqual([relay.count("create"), relay.upstream.requests.length], [1, 0]);
  signedIn = true;
  assert.equal((await relay.run(request("third"), say("third"), END)).status, 200);
  assert.equal(relay.fake.children.length, 1);
});

test("refuses the next turn of an open chat after a sign-out, but takes the result of its held call", async (t) => {
  let signedIn = true;
  const relay = await fixture(t, { authFallbacks }, createFakeHost({
    auth: () => signedIn ? ok({ source: "env", key: FIXTURE_KEY }) : err("signed_out"),
  }));
  const first = request("first");
  const { message } = await relay.hold(first, toolCall(1, 1, {}, "alpha"));
  signedIn = false;
  const answer = follow(first, message, [resultFor(message.content[0] ?? {}, "result")]);
  const done = await messageOf(await relay.resume(answer, say("done"), END));
  assert.deepEqual(done.content, [textBlock("done")]);
  const next = follow(answer, done, "next");
  for (const stream of [false, true]) await refused(await relay.post({ ...next, stream }), "signed_out");
  assert.deepEqual([relay.count("create"), relay.count("answer"), relay.count("send"), relay.upstream.requests.length], [1, 1, 1, 0]);
  // After a new sign-in, a new chat gets the full history.
  signedIn = true;
  assert.equal((await relay.run(next, say("again"), END)).status, 200);
  assert.equal(relay.count("create"), 2);
  assert.match(relay.prompts().at(-1) ?? "", /first[^]*done[^]*next/);
});

test("gives a refusal in the text of the model to the client unchanged", async (t) => {
  const relay = await fixture(t, { authFallbacks });
  const text = "You have reached your usage limit. FAKE-CURSOR-USAGE";
  const reply = await relay.run(request("refused"), say(text), END);
  assert.equal(reply.status, 200);
  assert.deepEqual((await messageOf(reply)).content, [textBlock(text)]);
  assert.doesNotMatch(JSON.stringify(relay.logs), /FAKE-CURSOR-USAGE/);
  assert.equal(relay.upstream.requests.length, 0);
});

test("does not use the sign-in of a real .cursor folder in the home of the user", async (t) => {
  const plant = async (home: string) => writeSignIn(home);
  const signedOut = await realHostFixture(t, install, { authFallbacks, signedOut: true, prepare: plant });
  await refused(await signedOut.post(request(script(["update", textDelta("late")]))), "signed_out");
  assert.deepEqual([signedOut.children.length, signedOut.upstream.requests.length], [0, 0]);

  const relay = await realHostFixture(t, install, { prepare: plant });
  assert.equal((await relay.post(request(script(["update", textDelta("ready")])))).status, 200);
  // The SDK reads no stored sign-in, and the home of the host has no folder from the home of the user.
  assert.deepEqual(await relay.records("load"), []);
  assert.deepEqual(await readdir(join(relay.stateDir, "cursor-sdk/home")), []);
});

test("starts no host and makes no folder with the state folder in a repository", async (t) => {
  const relay = await realHostFixture(t, install, { authFallbacks, prepare: (home) => mkdir(join(home, ".git")) });
  await refused(await relay.post(request(script(["update", textDelta("late")]))), "state_in_repository");
  assert.deepEqual([relay.children.length, relay.upstream.requests.length, await readdir(relay.stateDir)], [0, 0, []]);
});

test("starts no host with a state folder that is open to other users", async (t) => {
  const relay = await realHostFixture(t, install, { authFallbacks });
  await chmod(relay.stateDir, 0o755);
  await refused(await relay.post(request(script(["update", textDelta("late")]))), "state_folder");
  assert.deepEqual([relay.children.length, relay.upstream.requests.length, await readdir(relay.stateDir)], [0, 0, []]);
});
