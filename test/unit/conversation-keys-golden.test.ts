import assert from "node:assert/strict";
import { it } from "node:test";
import { noopLogger } from "../../src/logger.js";
import { ContinuationStore } from "../../src/routing/continuation-store.js";
import { ProfileAuth, type BoundCredential } from "../../src/routing/profile-auth.js";
import { RequestHistory } from "../../src/routing/request-history.js";
import { RoutedAttempts } from "../../src/routing/routed-attempt.js";
import type { AccessProfile } from "../../src/routing/routing-types.js";
import { pin } from "../helpers/golden.js";

const profile: AccessProfile = {
  provider: "codex", product: "chatgpt-codex", billing: "subscription", account: "fixture-account",
  credential: { kind: "native-oauth", authFile: "/fixture/not-read.json" },
};
const target = { profile: "fixture-profile", model: "gpt-5.6-sol", effort: "high" as const };
const body = { model: "fixture-route", messages: [{ role: "user", content: "Fixture first turn." }] };

it("G8 pins the conversation key, owner key and outgoing session ID for fixed inputs", async t => {
  const history = new RequestHistory(new ContinuationStore());
  const { conversation, full } = history.resolve(body, "claude-code", body.model, "messages");
  const auth = new ProfileAuth({ [target.profile]: profile }, noopLogger);
  // Use a fixed credential generation without access to a sign-in file.
  t.mock.method(auth, "validate", () => {});
  const credential: BoundCredential = {
    provider: "codex", profile: target.profile, generation: "fixture-generation", binding: "fixture-binding",
    authHeaders: { authorization: "Bearer fixture" },
  };
  let session: string | null = null;
  const attempts = new RoutedAttempts(auth, noopLogger, async (_url, init) => {
    session = new Headers(init?.headers).get("session_id");
    return new Response("", { headers: { "content-type": "text/event-stream" } });
  });
  const prepared = await attempts.prepare({ profile, target, protocol: "messages", conversation, body: full, credential,
    signal: AbortSignal.timeout(5_000), refreshes: new Set() });
  t.after(() => prepared.cancel());
  assert.ok(session);
  pin("G8 conversation key", conversation, "a5e05aab153af245633c04033abaf82fd0dd2fadfe39dd76a9bbfc859c327084");
  pin("G8 owner key", prepared.owner, "6cca76029d466f332ada4854ff447d8efccdbd8416658d28f2fef83c2b92f591");
  pin("G8 session ID", session, "5bbd7a3c-6ae4-7635-ac21-b0a0df93473d");
});
