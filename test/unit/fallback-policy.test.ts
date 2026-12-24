import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadConfig } from "../../src/config.js";
import { noopLogger } from "../../src/logger.js";
import * as failures from "../../src/routing/provider-failure.js";
import * as attempts from "../../src/routing/quota-attempt.js";
import { QuotaStore } from "../../src/routing/quota-store.js";
import type { ClassifiedFailure } from "../../src/routing/routing-types.js";
import { SharedRouting } from "../../src/routing/shared-routing.js";
import { nativeCredential } from "../fixtures/native-profile.js";

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;
const UNIFIED = "anthropic-ratelimit-unified";
const source = "claude-opus-5-5";
const primary = { provider: "claude", product: "claude-code", account: "passthrough", allowanceGroup: "claude-code", modelScope: source } as const;
const codex = { provider: "codex", product: "chatgpt-codex", account: "fixture" } as const;
const quotaFixture = () => {
  let now = NOW;
  const clock = { now: () => now, monotonic: () => now, random: () => 0.5 };
  return { quota: new QuotaStore(clock), clock, advance: (ms: number) => { now += ms; } };
};
const body = (error: Record<string, string>) => ({ text: JSON.stringify({ error }), complete: true, truncated: false });
const limitHeaders = [`${UNIFIED}-status`, "rejected"];

const limit = (retryAt?: number): ClassifiedFailure => ({
  kind: "rate_limit", status: 429, evidence: "unknown", scope: primary, windows: [],
  bodyTruncated: false, responseCommitted: false, ...(retryAt === undefined ? {} : { retryAt }),
});

const config = (routes = {}) => {
  const result = loadConfig({ configPath: "/fixture/config.json", env: {}, readFile: () => JSON.stringify(routes) });
  assert.ok(result.ok);
  return result.value.config;
};

describe("Anthropic limit headers", () => {
  for (const window of ["", "-5h", "-7d", "-7d-sonnet", "-7d-opus"]) {
    it(`recognizes a rejected ${window || "unified"} window on an origin 429`, () => {
      assert.deepEqual(attempts.passthroughScope(source), primary);
      const failure = failures.anthropicLimitFailure([`${UNIFIED}${window}-STATUS`, "rejected"], primary, NOW);
      assert.equal(failure?.kind, "rate_limit");
      assert.equal(failure.status, 429);
      assert.deepEqual(failure.scope, primary);
      assert.equal(failure.windows[0]?.exhausted, true);
    });
  }

  for (const [name, raw] of [
    ["no headers", []],
    ["overage only", [`${UNIFIED}-overage-status`, "rejected"]],
    ["an allowed window", [`${UNIFIED}-status`, "allowed"]],
    ["conflicting duplicate statuses", [...limitHeaders, `${UNIFIED}-status`, "allowed"]],
    ["conflicting window statuses", [...limitHeaders, `${UNIFIED}-5h-status`, "allowed"]],
    ["a comma-joined status", [`${UNIFIED}-status`, "rejected, rejected"]],
  ] as const) {
    it(`does not trigger for ${name}`, () => {
      assert.equal(failures.anthropicLimitFailure(raw, primary, NOW), undefined);
    });
  }

  for (const [name, raw, expected] of [
    ["a valid reset before Retry-After", [...limitHeaders, `${UNIFIED}-reset`, `${(NOW + 90_000) / 1000}`, "Retry-After", "180"], NOW + 90_000],
    ["a long reset capped at one hour", [...limitHeaders, `${UNIFIED}-reset`, `${(NOW + 2 * HOUR) / 1000}`], NOW + HOUR],
    ["Retry-After when the reset is invalid", [...limitHeaders, `${UNIFIED}-reset`, "not-a-date", "Retry-After", "180"], NOW + 180_000],
    ["a long Retry-After capped at one hour", [...limitHeaders, "Retry-After", "86400"], NOW + HOUR],
    ["no retry time when the reset is stale and Retry-After is invalid", [...limitHeaders, `${UNIFIED}-reset`, "1", "Retry-After", "bad"], undefined],
    ["no retry time from a window without rejection", [...limitHeaders, `${UNIFIED}-5h-reset`, `${(NOW + 90_000) / 1000}`], undefined],
  ] as const) {
    it(`uses ${name}`, () => {
      assert.equal(failures.fallbackRetryAt(raw, NOW), expected);
      assert.equal(failures.anthropicLimitFailure(raw, primary, NOW)?.retryAt, expected);
    });
  }

  it("uses the store backoff when both header times are absent", () => {
    const { quota, advance } = quotaFixture();
    const failure = failures.anthropicLimitFailure(limitHeaders, primary, NOW);
    assert.ok(failure);
    assert.equal(attempts.recordScopeLimit(quota, failure), true);
    advance(59_999);
    assert.equal(quota.readiness(primary), "exhausted");
    advance(1);
    assert.equal(quota.readiness(primary), "eligible-for-retry");
  });
});

describe("quota attempt protocol", () => {
  for (const bypassReserve of [false, true]) {
    for (const [end, result, revisions] of [
      ["succeed", "available", 1], ["limit", "exhausted", 2], ["fail", "exhausted", 2],
      ["abort", "eligible-for-retry", 1], ["finish", "eligible-for-retry", 1],
    ] as const) {
      it(`${end} ends a ${bypassReserve ? "bypassed" : "reserved"} attempt once`, () => {
        const { quota, advance } = quotaFixture();
        quota.fail(limit());
        advance(60_000);
        const attempt = attempts.beginQuotaAttempt(quota, primary, { bypassReserve });
        assert.ok(attempt);
        assert.equal(quota.readiness(primary), bypassReserve ? "eligible-for-retry" : "probing");
        switch (end) {
          case "succeed": attempt.succeed(); break;
          case "limit": attempt.limit(limit()); break;
          case "fail": attempt.fail(); break;
          case "abort": attempt.abort(); break;
          case "finish": attempt.finish(); break;
        }
        attempt.limit(limit());
        attempt.succeed();
        attempt.finish();
        assert.equal(quota.observationRevision(primary), bypassReserve && end === "fail" ? 1 : revisions);
        assert.equal(quota.readiness(primary), bypassReserve && end === "fail" ? "eligible-for-retry" : result);
      });
    }
  }

  it("does not admit a second probe or an exhausted scope", () => {
    const { quota, advance } = quotaFixture();
    quota.fail(limit());
    assert.equal(attempts.beginQuotaAttempt(quota, primary, { bypassReserve: false }), undefined);
    advance(60_000);
    const probe = attempts.beginQuotaAttempt(quota, primary, { bypassReserve: false });
    assert.ok(probe?.probing);
    assert.equal(attempts.beginQuotaAttempt(quota, primary, { bypassReserve: false }), undefined);
    probe.finish();
    assert.equal(quota.readiness(primary), "eligible-for-retry");
  });

  it("records one cooldown for ten replies, and only the owner can record a probe limit", async () => {
    const { quota, advance, clock } = quotaFixture();
    const record = () => attempts.recordScopeLimit(quota, limit());
    const replies = await Promise.all(Array.from({ length: 10 }, async () => record()));
    assert.equal(replies.filter(Boolean).length, 1);
    assert.equal(quota.observationRevision(primary), 1);
    advance(60_000);
    const probe = attempts.beginQuotaAttempt(quota, primary, { bypassReserve: false });
    assert.ok(probe?.probing);
    assert.equal(record(), false);
    assert.equal(attempts.recordScopeLimit(quota, limit(), Symbol("wrong probe")), false);
    probe.limit(limit(), { maxRetryAt: clock.now() + HOUR });
    assert.equal(quota.observationRevision(primary), 2);
    assert.equal(quota.readiness(primary), "exhausted");
  });

  it("caps a fallback's Codex limit and does not change the primary scope", () => {
    const { quota, advance } = quotaFixture();
    const scope = attempts.fallbackScope("codex", "gpt-6-sol");
    assert.ok(scope);
    const failure = failures.classifyFailure(codex, 429, body({ code: "usage_limit_reached" }), NOW, "86400");
    assert.equal(attempts.recordScopeLimit(quota, { ...failure, scope }, undefined, NOW + HOUR), true);
    assert.equal(quota.readiness(primary), "unknown");
    advance(HOUR - 1);
    assert.equal(quota.readiness(scope), "exhausted");
    advance(1);
    assert.equal(quota.readiness(scope), "eligible-for-retry");
    assert.equal(quota.observations(scope)[0]?.resetAt, NOW + HOUR);
  });

  it("preserves two uncapped limits on one exhausted explicit route scope", () => {
    const { quota, advance } = quotaFixture();
    const first = attempts.beginQuotaAttempt(quota, primary, { bypassReserve: false });
    const second = attempts.beginQuotaAttempt(quota, primary, { bypassReserve: false });
    assert.ok(first && second);
    first.limit(limit(NOW + 24 * HOUR));
    second.limit(limit(NOW + 2 * HOUR));
    assert.equal(quota.observationRevision(primary), 2);
    advance(24 * HOUR - 1);
    assert.equal(quota.readiness(primary), "exhausted");
    advance(1);
    assert.equal(quota.readiness(primary), "eligible-for-retry");
  });
});

describe("usage limit classification", () => {
  for (const product of ["chatgpt-codex", "claude-code", "anthropic-unknown"]) {
    for (const field of ["type", "code"]) {
      it(`classifies ${product} usage_limit_reached in ${field} only at 429`, () => {
        const envelope = body({ [field]: "usage_limit_reached" });
        const profile = { ...codex, product };
        assert.equal(failures.classifyFailure(profile, 429, envelope, NOW).kind, product === "anthropic-unknown" ? "unknown" : "quota");
        assert.equal(failures.classifyFailure(profile, 400, envelope, NOW).kind, "unknown");
      });
    }
  }

  it("uses the injected quota store on an explicit route with a Codex usage limit", async t => {
    const { quota, clock } = quotaFixture();
    const profiles = Object.fromEntries(["a", "b"].map(account => [account, {
      provider: "codex", product: "chatgpt-codex", billing: "subscription", account,
      credential: nativeCredential("codex", account),
    }]));
    let count = 0;
    const routing = new SharedRouting(config({ configVersion: 2, accessProfiles: profiles, routes: { work: {
      clients: ["claude-code"], primary: { profile: "a", model: "gpt-6-sol", effort: "high" },
      fallbacks: [{ profile: "b", model: "gpt-6-sol", effort: "high" }],
    } } }), noopLogger, clock, async () => {
      if (++count === 1) return Response.json({ error: { type: "usage_limit_reached" } }, { status: 429 });
      const events = [
        { type: "response.created", response: { id: "fixture", status: "in_progress", output: [] } },
        { type: "response.completed", response: { id: "fixture", status: "completed", output: [] } },
      ];
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    }, undefined, quota);
    t.after(() => routing.close());
    const action = routing.actions.create("claude-code", "fixture");
    const signal = new AbortController().signal;
    const body = { model: "work", max_tokens: 128, stream: false, messages: [{ role: "user", content: "fixture" }] };
    const events = routing.events(body, "claude-code", "work", signal, routing.actions.context(action.id, "claude-code"));
    const outcome = [];
    for await (const event of events) outcome.push(event);
    assert.equal(count, 2);
    assert.ok(outcome.length > 0);
    const scope = routing.attempts.auth.scope(await routing.attempts.auth.get("a", signal));
    assert.equal(quota.readiness(scope), "exhausted");
  });
});
