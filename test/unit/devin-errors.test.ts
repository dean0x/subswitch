import assert from "node:assert/strict";
import { it } from "node:test";
import * as errors from "../../src/devin-errors.js";
import * as events from "../../src/provider-events.js";

const statusByCode = {
  bad_id: 400, invalid_request: 400, stop_sequences_unsupported: 400, forced_tool_choice: 400,
  image_unsupported: 400, document_unsupported: 400, devin_not_signed_in: 401, permission_denied: 403,
  tool_list_changed: 409, system_text_changed: 409, tool_results_mismatch: 409, result_not_used: 409, hold_timeout: 409,
  builtin_tool_blocked: 409, model_unavailable: 409, request_already_failed: 409, refusal: 409, no_valid_call: 409,
  prompt_too_large: 413, tool_result_too_large: 413,
  quota: 429, empty_reply: 429, busy: 429, process_cap: 429, conversation_cap: 429, conversation_busy: 429, eviction_pending: 429,
  acp_protocol: 502, devin_error: 502, session_not_found: 502, late_tool_call: 502, too_many_tool_calls: 502,
  tool_id_collision: 502, process_exited: 502, permission_unanswerable: 502,
  process_check_timeout: 503, unavailable: 503, server_stopping: 503, relay_shutting_down: 503, start_failed: 503,
  controls_unavailable: 503, state_in_repository: 503, binary_missing: 503, launcher_unverified: 503,
  version_unsupported: 503, hooks_unconfirmed: 503,
  start_timeout: 504, turn_timeout: 504, stream_idle: 504, deadline_exceeded: 504,
} as const;

type ErrorCode = keyof typeof statusByCode;
const codes = Object.keys(statusByCode) as ErrorCode[];
const peer = (kind: unknown, retryAfterSeconds?: unknown) => errors.devinPeerError({
  code: -32001, data: { "cognition.ai/errorKind": kind, "cognition.ai/retryAfterSeconds": retryAfterSeconds,
    "cognition.ai/retryable": true },
});

it("TP-189: only local request form errors use 400; no row uses 422", () => {
  assert.ok(errors.DEVIN_ERRORS, "The table must exist");
  assert.deepEqual(Object.keys(errors.DEVIN_ERRORS).sort(), [...codes].sort());
  for (const code of codes) assert.equal(errors.DEVIN_ERRORS[code].status, statusByCode[code], code);
  assert.match(errors.DEVIN_ERRORS.turn_timeout.text, /time limit for one message/);
  assert.match(errors.DEVIN_ERRORS.too_many_tool_calls.text, /limit of 256 tool calls/);
  assert.equal(errors.DEVIN_ERRORS.result_not_used.text, "The Devin conversation can not use this tool result. Send a new message.");
  assert.equal(errors.DEVIN_ERRORS.builtin_tool_blocked.text,
    "Devin reported a tool call that Subswitch could not match to a tool of Claude Code. Such a call can run outside the permissions of Claude Code, so Subswitch stopped the turn. Send a new message to continue.");
  assert.equal(errors.DEVIN_ERRORS.no_valid_call.text, "Devin ended the turn with no text and no valid tool call. Send a new message.");
  assert.equal(errors.DEVIN_ERRORS.state_in_repository.text,
    "The Subswitch state folder is in a git repository. Set XDG_CACHE_HOME to a folder outside it.");
  assert.partialDeepStrictEqual(errors.DEVIN_ERRORS.binary_missing, { status: 503, headers: { "x-should-retry": "false" },
    text: "Subswitch could not find the Devin CLI. Install it with curl or Homebrew. "
      + "If it is installed, set `providers.devin.binaryPath` to its absolute path. "
      + "Then run `subswitch restart`. With Devflow, run `devflow proxy --disable` and `devflow proxy --enable`." });
  assert.equal(errors.DEVIN_ERRORS.launcher_unverified.text,
    "Subswitch found Devin but did not accept the installation. Use the native CLI from curl or Homebrew. "
      + "You or root must own the program and each folder above it, and other users must not have write access.");
});

it("TP-67: only the two short wait rows permit retry and all events use the Devin scope", () => {
  assert.ok(events.DEVIN_EVENTS, "The events must exist");
  assert.equal(events.DEVIN_EVENTS.usageRecordingDropped, "devin_usage_recording_dropped");
  const eventNames = new Set(Object.values(events.DEVIN_EVENTS));
  for (const code of codes) {
    const row = errors.DEVIN_ERRORS[code];
    assert.deepEqual(row.headers, code === "process_check_timeout" || code === "eviction_pending"
      ? { "retry-after": "30" } : { "x-should-retry": "false" }, code);
    assert.ok(eventNames.has(row.event), code);
    assert.match(row.event, /^devin_/);
  }
});

it("TP-59: adds only an in-range integer quota hint to the fixed reply", () => {
  assert.equal(typeof errors.devinErrorReply, "function");
  for (const hint of [1, 86_400]) {
    const reply = errors.devinErrorReply(peer("resource_exhausted", hint));
    assert.equal(reply.type, "rate_limit_error");
    assert.match(reply.text, new RegExp(` ${hint} seconds?\\.`));
    assert.deepEqual(reply.headers, { "x-should-retry": "false" });
  }
  for (const hint of [0, -1, 86_401, 1.5, "5", Infinity, undefined]) {
    assert.deepEqual(errors.devinErrorReply(peer("empty_response", hint)), errors.DEVIN_ERRORS.quota);
  }
  assert.deepEqual(errors.devinErrorReply(peer("unavailable", 5)), errors.DEVIN_ERRORS.unavailable);
});

it("TP-62: unrecognized errors use fixed text, never CLI text", () => {
  assert.equal(typeof errors.devinPeerError, "function");
  const fake = "FAKE-DEVIN-KEY-DO-NOT-PRINT";
  for (const kind of ["unknown", "constructor", "__proto__", fake, null, { text: fake }]) {
    const raw = { code: -32001, message: fake,
      data: { "cognition.ai/errorKind": kind, "cognition.ai/retryAfterSeconds": fake, message: fake } };
    const reply = errors.devinErrorReply(errors.devinPeerError(raw));
    assert.equal(reply.status, 502);
    assert.match(reply.text, /devin update/);
    assert.ok(!JSON.stringify(reply).includes(fake), "The reply or event must not include CLI text");
  }
  assert.deepEqual(errors.devinErrorReply(peer("session_not_found")), errors.DEVIN_ERRORS.session_not_found);
  assert.deepEqual(errors.devinErrorReply(errors.devinPeerError({ code: -32001, data: [fake] })), errors.DEVIN_ERRORS.devin_error);
});

it("TP-64: the version error names the floor and the command for the install layout", () => {
  assert.equal(typeof errors.devinErrorReply, "function");
  for (const [layout, command] of [["curl", "devin update"], ["homebrew", "brew upgrade devin-cli"]] as const) {
    const reply = errors.devinErrorReply({ code: "version_unsupported", layout });
    assert.equal(reply.status, 503);
    assert.match(reply.text, /3000\.17\.27/);
    assert.ok(reply.text.includes(command), layout);
  }
});

it("TP-66: maps only the known ACP error kinds and gives numeric sign-in and quota codes precedence", () => {
  assert.equal(typeof errors.devinPeerError, "function");
  for (const [kind, status, type] of [
    ["content_filter", 409, "invalid_request_error"], ["permission_denied", 403, "permission_error"],
    ["deadline_exceeded", 504, "api_error"], ["unavailable", 503, "api_error"], ["server_stopping", 503, "api_error"],
    ["empty_response", 429, "rate_limit_error"], ["resource_exhausted", 429, "rate_limit_error"],
  ] as const) {
    const reply = errors.devinErrorReply(peer(kind));
    assert.equal(reply.status, status, kind);
    assert.equal(reply.type, type, kind);
  }
  assert.equal(errors.devinErrorReply(peer("content_filter")).text, "Devin refused this request.");
  assert.equal(errors.DEVIN_ERRORS.refusal.text, "Devin refused this request.");
  const data = { "cognition.ai/errorKind": "content_filter" };
  const signIn = errors.devinErrorReply(errors.devinPeerError({ code: -32000, data }));
  assert.equal(signIn.status, 401);
  assert.match(signIn.text, /devin auth login/);
  assert.deepEqual(errors.devinErrorReply(errors.devinPeerError({ code: -32011, data })), errors.DEVIN_ERRORS.quota);
});

it("names the wanted model and at most 20 valid offered IDs", () => {
  const listed = Array.from({ length: 21 }, (_, i) => `claude-opus-${i + 1}`);
  const reply = errors.devinErrorReply({ code: "model_unavailable", model: "Opus", listed: ["opus BAD", "sonnet", null, "sonnet", ...listed] });
  assert.equal(reply.status, 409);
  assert.equal(reply.text, `Devin did not list Opus. Listed models: sonnet, ${listed.slice(0, 19).join(", ")}.`
    + " The `subswitch models` command does not show account offers.");
  assert.doesNotMatch(errors.devinErrorReply({ code: "model_unavailable", model: "unsafe value" }).text, /unsafe value/);
});
