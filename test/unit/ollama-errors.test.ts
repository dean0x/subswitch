import assert from "node:assert/strict";
import { it } from "node:test";
import { classifyOllamaUpstreamError, OLLAMA_ERRORS, renderOllamaError } from "../../src/ollama-errors.js";
import type { OllamaErrorCode } from "../../src/ollama-errors.js";
import { OLLAMA_EVENTS, OLLAMA_FIELD_DROP_CODES } from "../../src/provider-events.js";
import { ollamaChatErrorReplies } from "../fixtures/ollama-replies.js";

const version = "0.40.25";
const replies = ollamaChatErrorReplies[version];
const overflow = replies[1].body;

it("classifies each recorded overflow and load failure at each proven version", () => {
  for (const [tag, fixtures] of Object.entries(ollamaChatErrorReplies)) {
    for (const { kind, status, body, code } of fixtures) {
      assert.equal(classifyOllamaUpstreamError(status, body, tag, kind), code, `${tag} ${body}`);
    }
  }
});

it("does not apply a recorded error pattern to another runner, version or status", () => {
  for (const { kind, status, body, code } of replies) {
    const fallback = status === 400 ? "request_refused" : "server_error";
    for (const tag of ["0.22.1", "0.40.22", "0.40.25-rc1", "0.40.26"]) {
      assert.equal(classifyOllamaUpstreamError(status, body, tag, kind), fallback, `${tag} ${body}`);
    }
    for (const other of [undefined, "go", "llama-shift", "llama-no-shift", "mlx"] as const) {
      if (other === kind) continue;
      // The first, second and fourth llama startup prefixes are common to both llama kinds.
      const commonLoad = code === "model_too_large" && kind !== "mlx" && !body.includes("projector");
      if (commonLoad && (other === "llama-shift" || other === "llama-no-shift")) continue;
      assert.equal(classifyOllamaUpstreamError(status, body, version, other), fallback, `${other} ${body}`);
    }
    if (status === 400) {
      assert.equal(classifyOllamaUpstreamError(500, body, version, kind), "server_error", body);
    } else {
      assert.equal(classifyOllamaUpstreamError(400, body, version, kind), "request_refused", body);
    }
    assert.equal(classifyOllamaUpstreamError(503, body, version, kind), "busy");
  }
  assert.equal(classifyOllamaUpstreamError(400, '{"error":"the input length exceeds the context length"}', version, "llama-shift"), "request_refused");
});

it("requires the exact local envelope and decimal overflow counts", () => {
  const forwarded = overflow.replace('{"error":', '{"StatusCode":400,"Status":"Bad Request","error":');
  for (const body of [
    "", overflow.slice(0, -1), `${overflow}\n`, overflow.replace('":"', '": "'),
    overflow.replace('{"error":', '{"error":"another message","error":'),
    overflow.replace('"}', '","remote_host":"example.test"}'), forwarded,
    overflow.replace("increasing it", "increasing it\\q"),
    overflow.replace("65536", "+65536"), overflow.replace("65536", "65536.0"),
    overflow.replace("size (65536", "size (6e4"), overflow.replace("increasing it", "increasing it\\n"),
  ]) {
    assert.equal(classifyOllamaUpstreamError(400, body, version, "llama-no-shift"), "request_refused", body);
  }
  assert.equal(classifyOllamaUpstreamError(413, forwarded, version, "llama-no-shift"), "request_refused");
});

it("does not classify an incomplete or over-cap load reply as a known error", () => {
  const prefix = "llama-server reported out-of-memory during startup: ";
  const envelope = JSON.stringify({ error: prefix });
  const room = 2048 - Buffer.byteLength(envelope);
  const exactCap = JSON.stringify({ error: prefix + "é".repeat(Math.floor(room / 2)) + " ".repeat(room % 2) });
  assert.equal(Buffer.byteLength(exactCap), 2048);
  assert.equal(classifyOllamaUpstreamError(500, exactCap, version, "llama-shift"), "model_too_large");
  const overCap = `${exactCap.slice(0, -2)}é"}`;
  const wrongPrefix = JSON.stringify({ error: `startup: ${prefix}sample stderr` });
  const forwarded = JSON.stringify({ StatusCode: 500, Status: "Internal Server Error", error: `${prefix}sample stderr` });
  for (const body of [overCap, exactCap.slice(0, -1), wrongPrefix, forwarded]) {
    assert.equal(classifyOllamaUpstreamError(500, body, version, "llama-shift"), "server_error");
  }
});

it("maps errors by actual HTTP status when the body does not match", () => {
  for (const [status, code] of [
    [404, "model_not_found"], [429, "busy"], [503, "busy"], [401, "request_refused"], [403, "request_refused"],
    [400, "request_refused"], [499, "request_refused"], [500, "server_error"], [599, "server_error"], [200, "bad_reply"],
  ] as const) {
    assert.equal(classifyOllamaUpstreamError(status, '{"StatusCode":500,"Status":"other","error":"upstream detail"}', version, "mlx"), code);
  }
});

const INVALID = "invalid_request_error";
const API = "api_error";
const REJECTED = "ollama_request_rejected";
const expected = {
  off: [400, INVALID, "Ollama is not turned on.", "", undefined],
  invalid_id: [400, INVALID, "Invalid model id after the ollama: qualifier.", "", "invalid_qualified"],
  invalid_qualifier: [400, INVALID, "Use ollama:<name> with a lower-case prefix and no leading space.", "", "invalid_qualified"],
  unsupported_path: [400, INVALID, "This path does not support ollama: models.", "", undefined],
  unread_model: [400, INVALID, "Subswitch could not read the model of this request, and the request names an ollama: model.", "Put the model field first in the request body.", "ollama_unread_model"],
  request_invalid: [400, INVALID, "The request has a malformed body or history for the Ollama route.", "", REJECTED],
  content_unsupported: [400, INVALID, "This Ollama model cannot take some content of this request without loss.", "Pick a model that supports this content, or remove it.", REJECTED],
  not_installed: [400, INVALID, "Subswitch found no Ollama that it can start.", "Subswitch does not start an Ollama from Homebrew on Apple silicon; start it yourself, then the route works. To install Ollama, go to https://ollama.com/download.", "ollama_not_installed"],
  too_old: [400, INVALID, "This Ollama version is too old for Subswitch.", "Update Ollama to 0.40.23 or newer. Download it from https://ollama.com/download.", "ollama_version_unsupported"],
  not_ollama: [400, INVALID, "The server at the Ollama address did not answer as Ollama.", "Check providers.ollama.address or stop the other program on that port.", "ollama_server_unrecognized"],
  owner_refused: [400, INVALID, "The Ollama server is not run by your user.", "Run Ollama as your own user.", "ollama_owner_refused"],
  listener_exposed: [400, INVALID, "The Ollama server listens on every network interface, so Subswitch does not send prompts to it.", "Set Ollama to listen on this computer only.", "ollama_listener_exposed"],
  owner_unverified: [503, API, "Subswitch could not check who runs the Ollama server.", "Retry; if it repeats, run subswitch doctor.", "ollama_owner_unverified"],
  relay_record_unavailable: [503, API, "Subswitch could not save its relay record.", "Correct the state folder and restart Subswitch.", undefined],
  start_failed: [503, API, "Ollama did not start.", "Open Ollama once, then retry.", "ollama_start_failed", "30"],
  start_timeout: [503, API, "Ollama is still starting.", "Retry in a few seconds.", "ollama_start_timeout", "5"],
  unreachable: [503, API, "Subswitch could not reach the Ollama server.", "Run subswitch doctor.", "ollama_unreachable"],
  model_not_found: [404, "not_found_error", "This model is not installed in Ollama.", "Pull it with ollama pull, or pick another model in the agent picker.", "ollama_model_not_found"],
  model_pending: [503, API, "Subswitch has not finished its check of this Ollama model.", "Retry in a few seconds.", "ollama_model_pending", "2"],
  model_changed: [503, API, "This Ollama model changed after Subswitch checked it.", "Retry; Subswitch checks it again.", "ollama_model_changed", "2"],
  model_unsupported: [400, INVALID, "This Ollama model cannot serve Claude Code: it lacks tool support or enough context.", "Pick a model that doctor lists as routable.", "ollama_model_unsupported"],
  model_unverified: [400, INVALID, "Subswitch cannot verify that this Ollama model runs on this machine.", "Update Subswitch, or pick a model that doctor lists as routable.", "ollama_model_unverified"],
  cloud_refused: [400, INVALID, "This Ollama model runs off this machine, so Subswitch does not route to it.", "Pick a local model.", "ollama_cloud_refused"],
  prompt_too_long: [400, INVALID, "prompt is too long: the request does not fit the context of this local model.", "", "ollama_prompt_too_long"],
  forced_tool_choice: [400, INVALID, "The Ollama route does not accept a forced tool choice.", "", REJECTED],
  image_url: [400, INVALID, "The Ollama route accepts only base64 images.", "", REJECTED],
  tool_unsupported: [400, INVALID, "The Ollama route does not run server tools or deferred tools.", "Turn off the server tool, or route this agent to another provider.", REJECTED],
  field_unsupported: [400, INVALID, "The Ollama route cannot keep the meaning of a field in this request.", "Update Subswitch, or route this agent to another provider.", REJECTED],
  model_too_large: [400, INVALID, "This Ollama model does not fit in memory at the context that Subswitch needs.", "Close other models in Ollama, or pick a smaller model.", "ollama_model_too_large"],
  request_refused: [400, INVALID, "Ollama refused the request.", "", "ollama_request_refused"],
  busy: [503, API, "Ollama is busy. Retry later.", "", "ollama_busy", "123456"],
  server_error: [502, API, "Ollama returned an error.", "Run subswitch doctor.", "ollama_upstream_error"],
  stream_error: [502, API, "Ollama stopped with an error during the reply.", "", "ollama_stream_interrupted"],
  bad_reply: [502, API, "Ollama sent a reply that Subswitch cannot read.", "", "ollama_reply_invalid"],
  timeout: [504, API, "Ollama request timed out.", "Raise providers.ollama.requestTimeoutMs or streamIdleTimeoutMs.", "ollama_timeout"],
} as const satisfies Readonly<Record<OllamaErrorCode, readonly [number, string, string, string, string | undefined, string?]>>;

it("renders the reply and optional event for each error", () => {
  assert.deepEqual(Object.keys(OLLAMA_ERRORS).sort(), Object.keys(expected).sort());
  for (const code in expected) {
    const row = code as keyof typeof expected;
    const [status, type, text, hint, event, retryAfter] = expected[row];
    const message = hint ? `${text} ${hint}` : text;
    const common = { code, type, message, event };
    const options = { retryAfter: "123456" };
    const headers = retryAfter === undefined ? {} : { "retry-after": retryAfter };
    for (const phase of ["before_headers", "aggregate"] as const) {
      assert.deepEqual(renderOllamaError(row, phase, options), { ...common, form: "http", status, headers }, `${code} ${phase}`);
    }
    assert.deepEqual(renderOllamaError(row, "after_headers", options), { ...common, form: "sse" }, code);
  }
});

it("chooses the fixed update line for the known install kind", () => {
  for (const [installKind, line] of [
    ["app_bundle", "Open the Ollama app and install its update, or download it from https://ollama.com/download."],
    ["homebrew", "Run: brew upgrade ollama"],
    ["other", "Download it from https://ollama.com/download."],
  ] as const) {
    const error = renderOllamaError("too_old", "before_headers", { installKind });
    assert.equal(error.message, `This Ollama version is too old for Subswitch. Update Ollama to 0.40.23 or newer. ${line}`);
  }
});

it("does not use a missing, non-decimal or unbounded upstream retry-after", () => {
  for (const retryAfter of [undefined, "", "1234567", "-1", "4.0", "８０", "Sun, 22 Dec 2026 12:00:00 GMT", "2\n", " 2"]) {
    const error = renderOllamaError("busy", "before_headers", { retryAfter });
    assert.equal(error.form, "http");
    assert.deepEqual(error.headers, {}, retryAfter);
  }
});

it("pins the event and closed codes for safe field drops", () => {
  assert.equal(OLLAMA_EVENTS.fieldDropped, "ollama_field_dropped");
  assert.deepEqual(OLLAMA_FIELD_DROP_CODES, ["tool_choice_none", "budget_tokens", "context_management"]);
});
