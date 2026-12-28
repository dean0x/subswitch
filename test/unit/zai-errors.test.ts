import assert from "node:assert/strict";
import { it } from "node:test";
import { createConsoleLogger } from "../../src/logger.js";
import {
  logZaiError, parseZaiErrorCode, renderZaiJsonResponse, renderZaiUpstreamError, zaiErrorFrame,
} from "../../src/zai-errors.js";

const COMPLETE = { complete: true };
const UPSTREAM_TEXT = "FAKE-KEY-TEXT FAKE-MODEL next_flush_time=2030-01-01";
const REPLACE_KEY = "Replace the key, then run `subswitch restart`. If the relay gets the key from its environment, stop the relay and start it from a shell that has the new key.";
const NEUTRAL_429 = "Z.ai returned a rate limit response.";
const envelope = (code: unknown) => ({ error: { code, message: UPSTREAM_TEXT } });
const detail = (code: unknown) => JSON.stringify(envelope(code));
const upstreamHeaders = (retryAfter: string) => new Headers({
  "retry-after": retryAfter, "x-should-retry": "true", "x-detail": UPSTREAM_TEXT,
});

const planErrors = [
  ["1113", "Z.ai could not apply plan quota or account balance. Check your plan and balance."],
  ["1308", "You reached a Z.ai plan usage limit. Check your plan for the reset time."],
  ["1309", "Your Z.ai Coding Plan expired. Check your subscription."],
  ["1310", "You reached a Z.ai weekly or monthly limit. Check your plan for the reset time."],
  ["1311", "Your Z.ai plan does not include this model."],
  ["1313", "Z.ai limited requests under its Fair Usage Policy."],
  ["1314", "Your Z.ai enterprise package expired."],
  ["1315", "Z.ai accepts this key only for an enterprise coding package."],
  ["1316", "You reached a Z.ai 5-hour limit. Your balance does not cover extra use."],
  ["1317", "You reached a Z.ai 7-day limit. Your balance does not cover extra use."],
  ["1318", "You reached a Z.ai plan limit. The monthly spend limit blocks extra use."],
  ["1319", "You reached a Z.ai plan limit. The monthly spend limit blocks extra use."],
  ["1320", "You reached a Z.ai plan limit. The monthly spend limit blocks extra use."],
  ["1321", "You reached a Z.ai plan limit. The monthly spend limit blocks extra use."],
] as const;

for (const [code, message] of planErrors) {
  it(`returns fixed text and stops retries for ${code}`, () => {
    const reply = renderZaiUpstreamError(400, detail(code), upstreamHeaders("30"), COMPLETE);
    assert.equal(reply.status, 429);
    assert.equal(reply.type, "rate_limit_error");
    assert.equal(reply.message, message);
    assert.deepEqual(reply.headers, { "x-should-retry": "false" });
  });
}

const transientErrors = [
  ["1302", "Z.ai limited the request rate. Retry later.", "zai_rate_limited"],
  ["1305", "Z.ai is temporarily overloaded. Retry later.", "zai_overloaded"],
] as const;

for (const [code, message, event] of transientErrors) {
  it(`passes only a bounded digits-only retry-after for HTTP code ${code}`, () => {
    for (const retryAfter of ["0", "030", "999999"]) {
      const reply = renderZaiUpstreamError(503, detail(code), upstreamHeaders(retryAfter), COMPLETE);
      assert.deepEqual(reply, {
        status: 429, type: "rate_limit_error", message, headers: { "retry-after": retryAfter }, event, errorCode: code,
      });
    }
    for (const retryAfter of ["", "-1", "1.0", "1e2", "1, 2", "1000000", "Wed, 21 Oct 2015 07:28:00 GMT"]) {
      assert.deepEqual(renderZaiUpstreamError(429, detail(code), upstreamHeaders(retryAfter), COMPLETE).headers, {});
    }
  });

  it(`does not add retry headers for JSON or a stream error with code ${code}`, () => {
    const frame = { type: "error", ...envelope(Number(code)) };
    assert.deepEqual(renderZaiJsonResponse(JSON.stringify(frame), COMPLETE), {
      status: 429, type: "rate_limit_error", message, headers: {}, event, errorCode: code,
    });
    assert.deepEqual(zaiErrorFrame(frame), {
      type: "rate_limit_error", text: message, decision: { status: 429, headers: {} }, event, errorCode: code,
    });
  });
}

it("keeps a plan error status and no-retry header for a folded stream error", () => {
  assert.deepEqual(zaiErrorFrame({ type: "error", ...envelope("1308") }), {
    type: "rate_limit_error", text: "You reached a Z.ai plan usage limit. Check your plan for the reset time.",
    decision: { status: 429, headers: { "x-should-retry": "false" } }, event: "zai_plan_limit", errorCode: "1308",
  });
});

it("returns the replace-key reply for all auth codes and a codeless 401", () => {
  for (const code of [1000, "1001", 1002, "1003", 1004, "1005"]) {
    const reply = renderZaiUpstreamError(400, detail(code), upstreamHeaders("30"), COMPLETE);
    assert.equal(reply.status, 401);
    assert.equal(reply.type, "authentication_error");
    assert.equal(reply.message, REPLACE_KEY);
    assert.deepEqual(reply.headers, { "x-should-retry": "false" });
  }
  assert.deepEqual(renderZaiUpstreamError(401, detail(undefined), upstreamHeaders("30"), COMPLETE), {
    status: 401, type: "authentication_error", message: REPLACE_KEY, headers: {}, event: "zai_upstream_error",
  });
});

it("parses an allow-listed string or the same integer", () => {
  assert.deepEqual(parseZaiErrorCode(detail("1302"), COMPLETE), { ok: true, value: "1302" });
  assert.deepEqual(parseZaiErrorCode(detail(1302), COMPLETE), { ok: true, value: "1302" });
});

it("rejects invalid and unlisted codes without reflecting the body", () => {
  for (const body of [
    "not JSON", '{"error":{"code":"1302"', 'null', '[]',
    '{"error":{"__proto__":{"code":"1302"}}}',
    JSON.stringify({ type: "error", error: { type: "authentication_error", message: UPSTREAM_TEXT } }),
    ...[undefined, "__proto__", "constructor", "9999", "130200", 130200, 1302.5, "01302", " 1302", "1302\n", UPSTREAM_TEXT].map(detail),
  ]) {
    assert.equal(parseZaiErrorCode(body, COMPLETE).ok, false);
    assert.deepEqual(renderZaiUpstreamError(429, body, upstreamHeaders("30"), COMPLETE), {
      status: 429, type: "rate_limit_error", message: NEUTRAL_429, headers: {}, event: "zai_upstream_error",
    });
  }
});

it("refuses to parse a valid JSON prefix from an incomplete body", () => {
  const body = detail("1302");
  const incomplete = { complete: false };
  assert.deepEqual(parseZaiErrorCode(body, incomplete), { ok: false, error: "incomplete_body" });
  assert.deepEqual(parseZaiErrorCode("not JSON", incomplete), { ok: false, error: "incomplete_body" });
  assert.deepEqual(renderZaiUpstreamError(429, body, upstreamHeaders("30"), incomplete), {
    status: 429, type: "rate_limit_error", message: NEUTRAL_429, headers: {}, event: "zai_upstream_error",
  });
  assert.deepEqual(renderZaiJsonResponse(body, incomplete), {
    status: 502, type: "api_error", message: "Z.ai returned an error.", headers: {}, event: "zai_upstream_error",
  });
});

it("uses fixed status text and a bounded retry-after for other HTTP errors", () => {
  assert.deepEqual(renderZaiUpstreamError(403, UPSTREAM_TEXT, upstreamHeaders("30"), COMPLETE), {
    status: 403, type: "permission_error", message: "Z.ai refused access.", headers: { "retry-after": "30" }, event: "zai_upstream_error",
  });
  assert.deepEqual(renderZaiUpstreamError(503, UPSTREAM_TEXT, upstreamHeaders("not numeric"), COMPLETE), {
    status: 503, type: "api_error", message: "Z.ai returned an error.", headers: {}, event: "zai_upstream_error",
  });
});

it("uses a fixed stream error for an envelope without a listed code", () => {
  assert.deepEqual(zaiErrorFrame({ type: "error", error: { type: "authentication_error", message: UPSTREAM_TEXT } }), {
    type: "api_error", text: "Z.ai returned an error.", decision: { status: 502, headers: {} }, event: "zai_upstream_error",
  });
});

it("logs the selected event and only an allow-listed code once per error", () => {
  const lines: string[] = [];
  const logger = createConsoleLogger("warn", line => lines.push(line), false);
  logZaiError(logger, renderZaiUpstreamError(429, detail(1302), upstreamHeaders("30"), COMPLETE));
  logZaiError(logger, renderZaiJsonResponse(detail("9999"), COMPLETE));
  logZaiError(logger, zaiErrorFrame({ type: "error", ...envelope("1308") }));
  assert.deepEqual(lines, [
    "level=warn event=zai_rate_limited errorCode=1302",
    "level=warn event=zai_upstream_error",
    "level=warn event=zai_plan_limit errorCode=1308",
  ]);
});
