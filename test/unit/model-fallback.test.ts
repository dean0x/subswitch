import assert from "node:assert/strict";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { test, type TestContext } from "node:test";
import type { AnthropicForwardHooks, ForwardedBody } from "../../src/anthropic-passthrough.js";
import { loadConfig, providerConfigFor } from "../../src/config.js";
import { noopLogger, type LogFields } from "../../src/logger.js";
import { createFallbackCoordinator, type FallbackReport } from "../../src/model-fallback.js";
import type { PrimaryRedirect } from "../../src/model-redirect.js";
import type { ProviderMessageOptions, UpstreamFailureObserver } from "../../src/provider-handler.js";
import { fallbackScope, passthroughScope } from "../../src/routing/quota-attempt.js";
import { QuotaStore } from "../../src/routing/quota-store.js";
import type { ClassifiedFailure } from "../../src/routing/routing-types.js";
import { buildTestDeps } from "../helpers/server-deps.js";

const first = { provider: "codex", id: "first", marker: "source->codex:first", metered: false } as const;
const second = { provider: "kimi", id: "second", marker: "source->kimi:second", metered: false } as const;
const rule: PrimaryRedirect = {
  kind: "primary", source: "source", marker: "source->anthropic", fallbacks: [first, second], triggers: ["limit"],
};
const primaryScope = passthroughScope(rule.source);
const firstScope = fallbackScope(first.provider, first.id);
const secondScope = fallbackScope(second.provider, second.id);
const trigger = { status: 429, rawHeaders: ["anthropic-ratelimit-unified-status", "rejected"] } as const;
const limit: ClassifiedFailure = {
  kind: "quota", status: 429, evidence: "unknown", windows: [], bodyTruncated: false, responseCommitted: false,
};

const fixture = (activeRule = rule, jitter = 0.5) => {
  let now = 0;
  const clock = { now: () => now, monotonic: () => now, random: () => jitter };
  const quota = new QuotaStore(clock);
  const warnings: LogFields[] = [];
  const calls: string[] = [];
  const forwards: { body: ForwardedBody | undefined; rawHeaders: readonly string[] | undefined; hasHook: boolean }[] = [];
  const hops: { id: string; body: Buffer; parsed: unknown }[] = [];
  const unsigned = new Set<string>();
  let reply = (res: ServerResponse, _observe?: UpstreamFailureObserver): void => close(res, 200);
  const handleMessages = async (_req: IncomingMessage, res: ServerResponse, body: Buffer, parsed: unknown,
    id: string, options?: ProviderMessageOptions): Promise<undefined> => {
    calls.push(id);
    hops.push({ id, body, parsed });
    reply(res, options?.observe);
    return undefined;
  };
  const heads = new WeakMap<ServerResponse, AnthropicForwardHooks>();
  const coordinator = createFallbackCoordinator({ quota, clock, signedIn: provider => !unsigned.has(provider),
    logger: { log: (level, event, fields) => { if (level === "warn" && event === "model_fallback" && fields) warnings.push(fields); } },
    forwardAnthropic: (_req, res, body, hooks, rawHeaders?: readonly string[]) => {
      calls.push("primary");
      forwards.push({ body, rawHeaders, hasHook: hooks !== undefined });
      if (hooks) heads.set(res, hooks);
    },
    providers: {
      codex: { handleMessages }, kimi: { handleMessages }, together: { handleMessages },
      cursor: { handleMessages }, gemini: { handleMessages }, zai: { handleMessages }, agy: { handleMessages }, ollama: { handleMessages }, devin: { handleMessages }, grok: { handleMessages },
    },
  });
  const start = async (text: unknown = "start", continuation?: unknown, url = "/v1/messages", body?: Buffer, options?: {
    rule?: PrimaryRedirect;
    method?: string;
    anthropic?: { bytes: Buffer; rawHeaders: readonly string[] };
  }) => {
    const req = new IncomingMessage(new Socket());
    req.method = options?.method ?? "POST";
    req.url = url;
    const res = new ServerResponse(req);
    const reports: FallbackReport[] = [];
    const selected = options?.rule ?? activeRule;
    const messages = [{ role: "user", content: text }, ...(continuation === undefined ? [] : [{ role: "user", content: continuation }])];
    const parsed = { model: selected.source, messages };
    await coordinator.run(req, res, selected, body ?? Buffer.from(JSON.stringify(parsed)), parsed, state => reports.push(state), options?.anthropic);
    return { res, reports, head: heads.get(res)?.onLimitReply };
  };
  return { quota, warnings, calls, unsigned, start, forwards, hops, advance: (ms: number) => { now += ms; },
    setReply: (handler: typeof reply) => { reply = handler; } };
};

const close = (res: ServerResponse, status?: number): void => {
  if (status !== undefined) res.writeHead(status);
  res.emit("close");
};
const toolResult = [{ type: "tool_result", tool_use_id: "call", content: "result" }];

const engage = async (f: ReturnType<typeof fixture>) => {
  const primary = await f.start();
  const takeover = primary.head?.(trigger);
  assert.ok(takeover);
  await takeover({ replay: () => close(primary.res, 429) });
  return primary;
};

test("a confirmed limit dispatches one fallback and leaves the primary in cooldown", async () => {
  const f = fixture();
  const firstTurn = await engage(f);
  assert.deepEqual(firstTurn.reports.at(-1), {
    route: "codex:messages:first", fallbackTo: "codex:first", redirect: first.marker, attemptOrder: 2,
  });
  assert.equal(f.quota.readiness(primaryScope), "exhausted");
  await f.start("another conversation");
  assert.deepEqual(f.calls, ["primary", "first", "first"]);
  assert.deepEqual(f.warnings, [{
    route: "anthropic", redirect: rule.marker, attemptOrder: 1, fallbackReason: "limit", cooldownUntil: 60_000,
  }]);
});

test("parallel primary replies for one limit emit only one warning", async () => {
  const f = fixture();
  const firstReply = await f.start();
  const secondReply = await f.start("another conversation");
  assert.ok(firstReply.head?.(trigger));
  assert.ok(secondReply.head?.(trigger));
  close(firstReply.res, 429);
  close(secondReply.res, 429);
  assert.deepEqual(f.warnings.map(line => line.fallbackReason), ["limit"]);
});

test("a leg fault without a head frees its probe before the origin reply", async () => {
  const f = fixture();
  f.quota.fail({ ...limit, scope: firstScope });
  f.advance(60_000);
  f.setReply(() => { throw new Error("leg fault"); });
  const { res, reports } = await engage(f);
  assert.deepEqual(f.calls, ["primary", "first"]);
  assert.equal(res.statusCode, 429);
  assert.equal(reports.at(-1)?.route, "anthropic");
  assert.equal(f.quota.readiness(firstScope), "eligible-for-retry");
});

test("a tool result keeps its pin while a boundary request can take the probe", async () => {
  const f = fixture();
  await engage(f);
  f.advance(60_000);
  await f.start("start", toolResult);
  const probe = await f.start("start", "next");
  await f.start("other");
  assert.deepEqual(f.calls, ["primary", "first", "first", "primary", "first"]);
  close(probe.res, 204);
  await f.start("start", toolResult);
  assert.equal(f.calls.at(-1), "primary");
  assert.deepEqual(f.warnings.map(line => line.fallbackReason), ["limit", "probe", "returned"]);
});

const sourceA = "claude-fixture-a";
const sourceB = "claude-fixture-b";
const sharedTarget = { target: "together:fixture/shared", metered: true };
const otherTarget = { target: "together:fixture/other", metered: true };
const reloadRules = {
  [sourceA]: { primary: "anthropic", fallbacks: [sharedTarget] },
  [sourceB]: { primary: "anthropic", fallbacks: [sharedTarget] },
};
const withoutBinding = { ...reloadRules, [sourceA]: { primary: "anthropic", fallbacks: [otherTarget] } };
const reordered = { ...reloadRules, [sourceA]: { primary: "anthropic", fallbacks: [otherTarget, sharedTarget] } };
const sharedRoute = "together:messages:fixture/shared";

function reloadFixture(t: TestContext, destinationFor = providerConfigFor) {
  const parse = (input: object) => {
    const result = loadConfig({ configPath: "fixture.json", env: {}, readFile: () => JSON.stringify(input) });
    assert.ok(result.ok);
    return result.value;
  };
  let file = parse({ modelRedirects: reloadRules });
  const built = buildTestDeps(file.config, noopLogger, { providerConfigFor: destinationFor });
  assert.ok(built.ok);
  const deps = built.value;
  let snapshot = deps.initialSnapshot;
  const quota = deps.sharedRouting?.quota;
  assert.ok(quota);

  // Stub the metered rule handler, not the local reply for direct requests without a block.
  assert.notEqual(snapshot.togetherRedirect, snapshot.providers.together);
  let hold = false;
  const handle = t.mock.method(snapshot.togetherRedirect, "handleMessages", async (_req: IncomingMessage, res: ServerResponse) => {
    if (!hold) close(res, 200);
    return undefined;
  });
  const reload = (input: object) => {
    const next = parse(input);
    const result = deps.buildReloadSnapshot(next, file, snapshot);
    assert.ok(result.ok);
    snapshot = result.value;
    file = next;
  };
  const start = async (source: string, continuation?: unknown) => {
    const selected = snapshot.modelRedirects.match(source);
    assert.equal(selected?.kind, "primary");
    assert.ok(snapshot.fallback);
    const req = new IncomingMessage(new Socket());
    req.method = "POST";
    req.url = "/v1/messages";
    const res = new ServerResponse(req);
    const messages = [{ role: "user", content: "start" }, ...(continuation === undefined ? [] : [{ role: "user", content: continuation }])];
    const parsed = { model: source, messages };
    let route: string | undefined;
    await snapshot.fallback.run(req, res, selected, Buffer.from(JSON.stringify(parsed)), parsed, report => {
      route = report.route;
      if (route === "anthropic") res.destroy();
    });
    return { res, route };
  };
  const pin = async (source: string, pending = false) => {
    const scope = passthroughScope(source);
    quota.fail({ ...limit, scope, retryAt: quota.clock.now() + 60_000 });
    hold = pending;
    const { res, route } = await start(source);
    hold = false;
    assert.equal(route, sharedRoute);
    assert.equal(handle.mock.calls.at(-1)?.arguments[1], res);
    quota.success(scope);
    return res;
  };
  return { reload, start, pin, get fallback() { return snapshot.fallback; } };
}

test("a hint or unrelated redirect change keeps the coordinator and its tool pin", async t => {
  const f = reloadFixture(t);
  const before = f.fallback;
  await f.pin(sourceA);
  f.reload({ modelRedirects: reloadRules, hints: { notEnabled: "Ask about {id}." } });
  assert.equal(f.fallback, before);
  assert.equal((await f.start(sourceA, toolResult)).route, sharedRoute);
  f.reload({ modelRedirects: { ...reloadRules, "claude-fixture-other": otherTarget } });
  assert.equal(f.fallback, before);
  assert.equal((await f.start(sourceA, toolResult)).route, sharedRoute);
});

test("a provider change replaces the coordinator", t => {
  const f = reloadFixture(t);
  const before = f.fallback;
  f.reload({ modelRedirects: reloadRules, providers: { together: { outputCap: 123 } } });
  assert.notEqual(f.fallback, before);
});

test("only a sign-in input change replaces the coordinator when the provider stays the same", t => {
  const f = reloadFixture(t, (config, id) => {
    if (id !== "together") return providerConfigFor(config, id);
    const credential = providerConfigFor(config, "codex");
    assert.equal(credential.kind, "oauth-file");
    return { ...credential, displayName: config.hints?.notEnabled ?? "Before",
      authFile: `/fixture/auth-${config.limits.maxBufferedBodyBytes}.json` };
  });
  const before = f.fallback;
  f.reload({ modelRedirects: reloadRules, hints: { notEnabled: "After" } });
  assert.equal(f.fallback, before);
  f.reload({ modelRedirects: reloadRules, limits: { maxBufferedBodyBytes: 12345 } });
  assert.notEqual(f.fallback, before);
});

test("a reload removes only the pin whose source rule lost the shared target", async t => {
  const f = reloadFixture(t);
  await f.pin(sourceA);
  await f.pin(sourceB);
  f.reload({ modelRedirects: withoutBinding });
  assert.equal((await f.start(sourceB, toolResult)).route, sharedRoute);
  assert.equal((await f.start(sourceA, toolResult)).route, "anthropic");
  f.reload({ modelRedirects: reloadRules });
  assert.equal((await f.start(sourceA, toolResult)).route, "anthropic");
  assert.equal((await f.start(sourceB, toolResult)).route, sharedRoute);
});

for (const change of ["retained", "removed", "restored"] as const) {
  test(`a late hop writes a pin only if its binding stayed present (${change})`, async t => {
    const f = reloadFixture(t);
    const before = f.fallback;
    const pending = await f.pin(sourceA, true);
    f.reload({ modelRedirects: change === "retained" ? reordered : withoutBinding });
    assert.notEqual(f.fallback, before);
    if (change === "restored") f.reload({ modelRedirects: reloadRules });
    close(pending, 200);
    if (change === "removed") f.reload({ modelRedirects: reloadRules });
    assert.equal((await f.start(sourceA, toolResult)).route, change === "retained" ? sharedRoute : "anthropic");
  });
}

test("a pinned tool result skips its fallback in cooldown and does not probe the primary", async () => {
  const f = fixture();
  await engage(f);
  f.advance(60_000);
  f.quota.fail({ ...limit, scope: firstScope });
  await f.start("start", toolResult);
  assert.equal(f.calls.at(-1), "second");
  assert.equal(f.quota.readiness(primaryScope), "eligible-for-retry");
});

test("a failed direct fallback does not dispatch another leg", async () => {
  const f = fixture();
  f.unsigned.add(first.provider);
  f.quota.fail({ ...limit, scope: primaryScope });
  f.setReply(res => close(res, 403));
  const { res } = await f.start();
  assert.equal(res.statusCode, 403);
  assert.deepEqual(f.calls, ["second"]);
});

test("a fallback limit cools down only its scope with a one-hour cap", async () => {
  const f = fixture();
  f.setReply((res, observe) => {
    observe?.({ ...limit, retryAt: 86_400_000 });
    close(res, 429);
  });
  const { res } = await engage(f);
  assert.equal(res.statusCode, 429);
  f.advance(3_599_999);
  assert.equal(f.quota.readiness(firstScope), "exhausted");
  assert.equal(f.quota.readiness(secondScope), "unknown");
  f.advance(1);
  assert.equal(f.quota.readiness(firstScope), "eligible-for-retry");
  assert.deepEqual(f.warnings.map(line => line.fallbackReason), ["limit", "fallback_limit"]);
});

test("a non-trigger reply cannot open a translated leg", async () => {
  const f = fixture();
  const { head, res } = await f.start();
  assert.ok(head);
  assert.equal(head({ status: 429, rawHeaders: ["anthropic-ratelimit-unified-status", "allowed"] }), undefined);
  close(res, 429);
  assert.deepEqual(f.calls, ["primary"]);
  assert.equal(f.quota.readiness(primaryScope), "unknown");
});

test("an out-of-scope path forwards without a hook even during cooldown", async () => {
  const f = fixture();
  f.quota.fail({ ...limit, scope: primaryScope });
  const result = await f.start("start", undefined, "/v1/messages/count_tokens");
  assert.equal(result.head, undefined);
  assert.deepEqual(f.calls, ["primary"]);
});

const namedRule = { ...rule, source: "review-agent", claudeModel: "claude-opus-5-5" };
const anthropic = { bytes: Buffer.from('{"model":"claude-opus-5-5","messages":[{"role":"user","content":"start"}]}'),
  rawHeaders: ["Anthropic-Beta", "feature", "content-length", "75"] };

for (const [method, path, hasHook] of [
  ["POST", "/v1/messages", true],
  ["POST", "/v1/messages/count_tokens", false],
  ["GET", "/v1/messages", false],
] as const) {
  test(`${method} ${path} forwards the supplied primary body and headers`, async () => {
    const f = fixture(namedRule);
    const { res } = await f.start("start", undefined, path, undefined, { method, anthropic });
    close(res, 200);
    assert.deepEqual(f.forwards, [{ body: { kind: "complete", bytes: anthropic.bytes }, rawHeaders: anthropic.rawHeaders, hasHook }]);
  });
}

test("a named fallback hop receives the original bytes, parsed body and target id", async () => {
  const f = fixture(namedRule);
  const original = Buffer.from(' { "model":"review-agent", "messages":[{"role":"user","content":"start"}] }');
  const { res, head } = await f.start("start", undefined, undefined, original, { anthropic });
  await head?.(trigger)?.({ replay: () => close(res, 429) });
  assert.deepEqual(f.hops, [{ body: original, parsed: { model: "review-agent", messages: [{ role: "user", content: "start" }] }, id: "first" }]);
});

test("named sources on the same Claude model do not share a conversation pin", async () => {
  const f = fixture(namedRule);
  f.unsigned.add(first.provider);
  await engage(f);
  f.unsigned.delete(first.provider);
  f.advance(60_000);
  const other = await f.start("start", toolResult, undefined, undefined, { rule: { ...namedRule, source: "survey-agent" } });
  close(other.res, 200);
  await f.start("start", toolResult);
  assert.deepEqual(f.calls, ["primary", "second", "primary", "second"]);
});

test("a conversation key fault cannot start a fallback or stop the origin relay", async () => {
  const f = fixture();
  f.quota.fail({ ...limit, scope: primaryScope });
  const message = `[{"type":"text","text":"x","nested":${"[".repeat(12_000)}0${"]".repeat(12_000)}}]`;
  const parsed: unknown = JSON.parse(message);
  const body = Buffer.from(`{"model":"source","messages":[{"role":"user","content":${message}}]}`);
  const request = await f.start(parsed, undefined, "/v1/messages", body);
  assert.equal(request.head, undefined);
  assert.deepEqual(f.calls, ["primary"]);
});

test("all skipped entries during cooldown result in one hookless primary dispatch", async () => {
  const f = fixture();
  f.quota.fail({ ...limit, scope: primaryScope });
  f.unsigned.add(first.provider);
  f.unsigned.add(second.provider);
  const request = await f.start();
  assert.deepEqual(f.calls, ["primary"]);
  assert.equal(request.head, undefined);
});

test("an unread trigger body never takes a fallback probe", async () => {
  const f = fixture();
  f.quota.fail({ ...limit, scope: firstScope });
  f.advance(60_000);
  const request = await f.start();
  assert.ok(request.head?.(trigger));
  assert.equal(f.quota.readiness(firstScope), "eligible-for-retry");
  close(request.res, 429);
  assert.deepEqual(f.calls, ["primary"]);
});

test("a client close before takeover prevents dispatch and leaves the fallback probe free", async () => {
  const f = fixture();
  f.quota.fail({ ...limit, scope: firstScope });
  f.advance(60_000);
  const request = await f.start();
  const takeover = request.head?.(trigger);
  assert.ok(takeover);
  request.res.destroy();
  close(request.res);
  await takeover({ replay: () => assert.fail("closed client must not get a reply") });
  assert.deepEqual(f.calls, ["primary"]);
  assert.equal(f.quota.readiness(firstScope), "eligible-for-retry");
});

test("the origin reply wins if a fallback becomes unavailable during capture", async () => {
  const f = fixture();
  const request = await f.start();
  const takeover = request.head?.(trigger);
  assert.ok(takeover);
  f.unsigned.add(first.provider);
  f.unsigned.add(second.provider);
  let replays = 0;
  await takeover({ replay: () => { replays++; close(request.res, 429); } });
  assert.equal(replays, 1);
  assert.deepEqual(f.calls, ["primary"]);
});

test("a normal success that closes after a parallel limit cannot end the cooldown", async () => {
  const f = fixture();
  const slow = await f.start("slow");
  await engage(f);
  close(slow.res, 200);
  assert.equal(f.quota.readiness(primaryScope), "exhausted");
});

test("a late primary success keeps the newer fallback pin after another conversation recovers", async () => {
  const f = fixture();
  const slow = await f.start();
  await engage(f);
  close(slow.res, 200);
  f.advance(60_000);
  const probe = await f.start("other conversation");
  close(probe.res, 200);
  await f.start("start", toolResult);
  assert.equal(f.calls.at(-1), "first");
  assert.deepEqual(f.warnings.map(line => line.fallbackReason), ["limit", "probe", "returned"]);
});

test("a late primary limit still serves its fallback but does not renew a recovered cooldown", async () => {
  const f = fixture();
  const late = await f.start();
  await engage(f);
  f.advance(60_000);
  const recovered = await f.start("other conversation");
  close(recovered.res, 200);
  const takeover = late.head?.(trigger);
  assert.ok(takeover);
  await takeover({ replay: () => assert.fail("fallback available") });
  assert.equal(f.calls.at(-1), "first");
  assert.equal(f.quota.readiness(primaryScope), "available");
  assert.deepEqual(f.warnings.map(line => line.fallbackReason), ["limit", "probe", "returned"]);
});

test("a late fallback limit does not extend the cooldown for its first peer reply", async () => {
  const f = fixture();
  f.quota.fail({ ...limit, scope: primaryScope, retryAt: 3_600_000 });
  const pending: UpstreamFailureObserver[] = [];
  f.setReply((_res, observe) => { assert.ok(observe); pending.push(observe); });
  const firstRequest = await f.start();
  const secondRequest = await f.start("other conversation");
  assert.equal(pending.length, 2);
  pending[0]?.(limit);
  close(firstRequest.res, 429);
  f.advance(60_000);
  pending[1]?.(limit);
  close(secondRequest.res, 429);
  assert.equal(f.quota.readiness(firstScope), "eligible-for-retry");
  assert.deepEqual(f.warnings.map(line => line.fallbackReason), ["fallback_limit"]);
});

test("a non-limit probe error restores cooldown, but a close without a head frees the probe", async () => {
  const f = fixture();
  await engage(f);
  f.advance(60_000);
  const aborted = await f.start("start", "continue");
  assert.equal(f.quota.readiness(primaryScope), "probing");
  close(aborted.res);
  assert.equal(f.quota.readiness(primaryScope), "eligible-for-retry");
  const failed = await f.start("start", "continue");
  close(failed.res, 500);
  assert.equal(f.quota.readiness(primaryScope), "exhausted");
});

const overloadRule: PrimaryRedirect = { ...rule, triggers: ["limit", "overload"] };
const overloadHead = { status: 529, rawHeaders: ["Retry-After", "86400"] } as const;

test("an overload hop starts no cooldown or pin and relays the next tool turn refusal", async () => {
  const f = fixture(overloadRule);
  const request = await f.start();
  await request.head?.(overloadHead)?.({ replay: () => close(request.res, 529) });
  const next = await f.start("start", toolResult);
  await next.head?.({ status: 429, rawHeaders: [] })?.({ replay: () => close(next.res, 429) });
  if (!next.res.headersSent) close(next.res, 429);
  assert.deepEqual([
    request.res.headersSent && request.res.statusCode,
    f.quota.readiness(primaryScope), f.calls, next.res.headersSent && next.res.statusCode,
  ], [200, "unknown", ["primary", "first", "primary"], 429]);
});

test("an overload probe caps Retry-After at 60 seconds without a new limit", async () => {
  // A seeded observation gives a probe with no prior failures. The fixture's
  // jitter gives a 48 s local backoff, so dropping Retry-After also fails.
  const f = fixture(overloadRule, 0);
  f.quota.observe(primaryScope, [{ id: "window", exhausted: true, observedAt: 0, source: "inference" }], 0);
  const observations = f.quota.observations(primaryScope);
  const request = await f.start();
  await request.head?.({ ...overloadHead, rawHeaders: [...overloadHead.rawHeaders, ...trigger.rawHeaders] })?.({
    replay: () => close(request.res, 529),
  });
  assert.deepEqual([
    f.calls, f.quota.cooldownUntil(primaryScope), f.quota.observations(primaryScope),
  ], [["primary", "first"], 60_000, observations]);
});

test("a non-limit recovery probe also caps the store backoff after a rejected 429", async () => {
  const f = fixture(overloadRule);
  await engage(f);
  f.advance(60_000);
  const probe = await f.start("start", "continue");
  const hop = probe.head?.(overloadHead);
  assert.ok(hop);
  await hop({ replay: () => assert.fail("fallback available") });
  f.advance(59_999);
  assert.equal(f.quota.readiness(primaryScope), "exhausted");
  f.advance(1);
  assert.equal(f.quota.readiness(primaryScope), "eligible-for-retry");
});

test("a non-limit hop clears a prior limit pin but not a newer pin from a parallel turn", async () => {
  for (const parallelLimit of [false, true]) {
    const f = fixture(overloadRule);
    await engage(f);
    f.advance(60_000);
    close((await f.start("another conversation")).res, 200);
    const request = await f.start("start", "continue");
    const hop = request.head?.(overloadHead);
    assert.ok(hop);
    if (parallelLimit) {
      await engage(f);
      f.advance(60_000);
      close((await f.start("another conversation")).res, 200);
    }
    await hop({ replay: () => assert.fail("fallback available") });
    await f.start("start", toolResult);
    assert.equal(f.calls.at(-1), parallelLimit ? "first" : "primary");
  }
});

test("a quota fault before fallback admission leaves the client on the origin reply", async () => {
  const f = fixture();
  const request = await f.start();
  const takeover = request.head?.(trigger);
  assert.ok(takeover);
  const reserve = f.quota.reserve.bind(f.quota);
  f.quota.reserve = (scope, reservation) => {
    if (scope.product === "model-fallback") throw new Error("quota_store_full");
    return reserve(scope, reservation);
  };
  await takeover({ replay: () => close(request.res, 429) });
  assert.deepEqual(f.calls, ["primary"]);
  assert.equal(request.res.statusCode, 429);
  assert.equal(f.quota.readiness(firstScope), "unknown");
});
