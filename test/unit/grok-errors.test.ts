import assert from "node:assert/strict";
import { it } from "node:test";
import * as errors from "../../src/grok-errors.js";
import { upstreamStatusToAnthropicError } from "../../src/errors.js";
import { GROK_EVENTS } from "../../src/provider-events.js";

const RESTART = "Then run `subswitch stop` and `subswitch serve --detach`. "
  + "With Devflow, run `devflow proxy --disable` and `devflow proxy --enable`.";
const TOO_MANY_CHATS = "All places for Grok chats are in use. Send your message again later. "
  + "A chat that waits for a tool result can give its place after 2 minutes. "
  + `For more places, raise \`providers.grok.maxActivePrompts\` and \`providers.grok.maxLiveProcesses\`. ${RESTART}`;
const NO_REPLY = "Grok did not return a reply. Check your Grok usage limit.";

const rows = {
  bad_id: [400, "This route has only Grok models."],
  route_off: [400, "Grok is not turned on. Set `providers.grok.enabled` to `true`."],
  invalid_request: [400, "The request has an invalid format for Grok."],
  stop_sequences_unsupported: [400, "The Grok route does not support stop sequences."],
  forced_tool_choice: [400, "The Grok route does not support forced tool choice."],
  image_unsupported: [400, "The Grok route does not support images. Go back with `/rewind`, or start a new chat."],
  document_unsupported: [400, "The Grok route does not support documents. Go back with `/rewind`, or start a new chat."],
  grok_not_signed_in: [401, "Grok is not signed in. Start `grok` in your terminal and sign in there. Wait 30 seconds, then send your message again."],
  permission_denied: [403, "Grok did not permit this request."],
  refusal: [409, "Grok refused this request."],
  prompt_blocked: [409, "Grok did not accept this message. One of your own Grok hooks, or a rule of your organization, can block messages. Check your Grok hooks, then send your message again."],
  tool_list_changed: [409, "The tool list changed during the Grok conversation. Send a new message."],
  system_text_changed: [409, "The system text changed during the Grok conversation. Send a new message."],
  tool_results_mismatch: [409, "The tool results do not match the held Grok tool calls."],
  result_not_used: [409, "The Grok conversation can not use this tool result. Send a new message."],
  hold_timeout: [409, "This tool call took longer than the time limit (1800 s by default), with its permission prompt. Send your message again. Start long work in the background."],
  builtin_tool_blocked: [409, "Grok used one of its own tools, outside the permissions of Claude Code. Subswitch stopped the chat. Send a new message to continue."],
  model_unavailable: [409, "Grok did not confirm the model for this chat."],
  request_already_failed: [409, "This request failed in an earlier reply."],
  no_valid_call: [409, "Grok ended the turn with no text and no valid tool call. Send a new message."],
  prompt_too_large: [413, "The prompt exceeds the Grok prompt size limit."],
  tool_result_too_large: [413, "A tool result is larger than 1 MiB. Go back with `/rewind` and ask for a smaller part."],
  quota: [429, NO_REPLY],
  empty_reply: [429, NO_REPLY],
  busy: [503, TOO_MANY_CHATS],
  process_cap: [503, TOO_MANY_CHATS],
  conversation_cap: [429, "Subswitch has reached the limit for Grok conversations."],
  conversation_busy: [429, "This Grok conversation already has a request in progress."],
  eviction_pending: [429, "Subswitch did not start Grok because cleanup did not finish."],
  acp_protocol: [502, "Grok did not send a valid ACP reply within the limits."],
  grok_error: [502, "Grok ended the turn with an error. Update Grok."],
  session_not_found: [502, "Grok could not find the session. Send a new message."],
  late_tool_call: [502, "Grok made a tool call after the tool call window closed."],
  too_many_tool_calls: [502, "This message reached the limit of 256 tool calls, or of tool calls at the same time. The Grok conversation ended. Send a new message."],
  tool_id_collision: [502, "Subswitch could not assign a unique ID to a Grok tool call."],
  process_exited: [502, "The Grok process stopped before the turn ended."],
  permission_unanswerable: [502, "Subswitch could not answer the Grok permission request."],
  process_check_timeout: [503, "The check of the new Grok process did not finish in time."],
  unavailable: [503, "The Grok service is not available."],
  server_stopping: [503, "The Grok service will stop."],
  relay_shutting_down: [503, "The relay will stop."],
  start_failed: [503, "Subswitch could not start Grok. Subswitch can try again after 30 seconds."],
  controls_unavailable: [503, "Subswitch could not set up the required Grok tool controls."],
  guard_failed: [503, "The tool guard did not pass its test. Grok did not start. Run `subswitch doctor` to check that the required programs are present."],
  guard_timeout: [503, "The test of the Grok tool guard took too long. Grok did not start. Send your message again."],
  hooks_unconfirmed: [503, "Grok did not load the tool guard of Subswitch. Your message was not sent. Your organization can turn off Grok hooks."],
  tool_list_unknown: [503, "Grok did not show a tool list that Subswitch knows. Your message was not sent. Update Subswitch."],
  state_in_repository: [503, "The Subswitch state folder is in a git repository. Set XDG_CACHE_HOME to a folder outside it."],
  binary_missing: [503, "Subswitch could not find the `grok` program. It looks in the relay's PATH, `~/.local/bin`, `~/.grok/bin`, `/opt/homebrew/bin` and `/usr/local/bin`. Install Grok Build. If it is installed, set `providers.grok.binaryPath` to its absolute path. " + RESTART],
  launcher_unverified: [503, "Subswitch found Grok but did not accept the installation. You or root must own the program and each folder above it, and other users must not have write access. Subswitch can refuse a `grok` on `PATH` in a git repository. If you trust the program, set `providers.grok.binaryPath` to its absolute path. " + RESTART],
  version_unsupported: [503, "This route needs Grok 2.0.25 or later. Update Grok, wait 30 seconds, then send your message again."],
  version_untested: [503, "This route has no test for this Grok version. Update Subswitch."],
  program_changed: [503, "The Grok program changed during the start. Send your message again."],
  start_timeout: [504, "Subswitch timed out before Grok was ready."],
  turn_timeout: [504, "This message reached the time limit for one message. The Grok conversation ended. Send a new message."],
  stream_idle: [504, "Grok did not send an update before the stream idle limit."],
  deadline_exceeded: [504, "The Grok service reached its time limit."],
} as const;

const codes = Object.keys(rows) as (keyof typeof rows)[];

it("each Grok error row has its exact text and status, and only a full relay permits a retry", () => {
  assert.deepEqual(Object.keys(errors.GROK_ERRORS).sort(), [...codes].sort());
  const names = new Set<string>(Object.values(GROK_EVENTS));
  for (const code of codes) {
    const [status, text] = rows[code];
    const row = errors.GROK_ERRORS[code];
    const headers = code === "busy" || code === "process_cap" ? { "retry-after": "15" } : { "x-should-retry": "false" };
    assert.deepEqual({ status: row.status, type: row.type, headers: row.headers, text: row.text },
      { status, type: upstreamStatusToAnthropicError(status).type, headers, text }, code);
    assert.ok(names.has(row.event), `${code} uses a Grok event`);
    assert.match(row.event, /^grok_/);
  }
});

it("a guard timeout has its own log event", () => {
  assert.equal(errors.GROK_ERRORS.guard_timeout.event, "grok_guard_timeout");
});

it("a model fault gives only Grok choices in the form the user must type", () => {
  const listed = [{ modelId: "grok-4.7" }, { modelId: "gpt-6.2-sol" }, { modelId: "grok-4.6" }, { modelId: "grok-4.6" },
    { modelId: "Grok-4.5" }, { modelId: "grok-4.5 FAKE-TEXT" }, null];
  const reply = errors.grokErrorReply({ code: "model_unavailable", model: "grok-9", listed,
    listedId: row => (row as { modelId?: unknown } | null)?.modelId });
  assert.equal(reply.status, 409);
  assert.equal(reply.text, "Grok did not confirm the model grok-9 for this chat. Listed models: grok:grok-4.7, grok:grok-4.6.");
});

it("reports the model fault without choices when it has no list", () => {
  const reply = errors.grokErrorReply({ code: "model_unavailable", model: "grok-4.7" });
  assert.equal(reply.text, "Grok did not confirm the model grok-4.7 for this chat.");
});

it("a list of models gives at most 20 names and no name of another form", () => {
  const listed = Array.from({ length: 21 }, (_, index) => `grok-${index + 1}`);
  const reply = errors.grokErrorReply({ code: "model_unavailable", model: "grok-99", listed });
  assert.equal(reply.text, `Grok did not confirm the model grok-99 for this chat. Listed models: ${listed.slice(0, 20).map(id => `grok:${id}`).join(", ")}.`);
  const unsafe = errors.grokErrorReply({ code: "model_unavailable", model: "/home/<user>/token", listed: ["grok-4.7"] });
  assert.deepEqual(unsafe, errors.GROK_ERRORS.model_unavailable);
});

it("error text of the program never reaches a reply", () => {
  const fake = "FAKE-GROK-TOKEN /home/<user>/.grok/auth";
  for (const [code, expected] of [[-32_000, "grok_not_signed_in"], [-32_603, "grok_error"], [-32_001, "grok_error"]] as const) {
    const raw = { code, message: fake, data: { message: fake } };
    const reply = errors.grokErrorReply(errors.grokPeerError(raw));
    assert.deepEqual(reply, errors.GROK_ERRORS[expected]);
    assert.ok(!JSON.stringify(reply).includes(fake), "The reply must not include program text");
  }
});
