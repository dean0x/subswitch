import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { systemClock } from "../../src/routing/clock.js";
import { TOGETHER_API_KEY_ENV } from "../../src/together-auth.js";
import { textTurn } from "../fixtures/together/streams.js";
import { startFakeUpstream, startSubswitch } from "./fake-upstreams.js";

const sourceA = "claude-opus-5-5";
const sourceB = "claude-sonnet-5-5";
const target = { target: "together:fixture/shared", metered: true };
const other = { target: "together:fixture/other", metered: true };
const rule = (...fallbacks: (typeof target)[]) => ({ primary: "anthropic", fallbacks });
const rules = { [sourceA]: rule(target, other), [sourceB]: rule(target) };
const withoutA = { ...rules, [sourceA]: rule(other) };
const hit = [{ role: "user", content: "Pin fixture" }];
const toolTurn = [...hit, { role: "assistant", content: [{ type: "tool_use", id: "toolu_fixture", name: "Lookup", input: {} }] },
  { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_fixture", content: "result" }] }];

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "subswitch-pin-reload-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let now = Date.now();
  t.mock.method(systemClock, "now", () => now);
  const origin = await startFakeUpstream((_req, res) => {
    if (origin.requests.length <= 2) {
      res.writeHead(429, { "content-type": "application/json", "anthropic-ratelimit-unified-status": "rejected", "retry-after": "1" });
      res.end('{"type":"error","error":{"type":"rate_limit_error"}}');
    } else res.end("origin recovered");
  });
  t.after(origin.close);
  let hold: ((res: ServerResponse) => void) | undefined;
  const sendFallback = (res: ServerResponse) => res.writeHead(200, { "content-type": "text/event-stream" }).end(textTurn("stop"));
  const fallback = await startFakeUpstream((_req, res) => {
    if (hold === undefined) { sendFallback(res); return; }
    const notify = hold;
    hold = undefined;
    notify(res);
  });
  t.after(fallback.close);
  const configPath = join(dir, "config.json");
  const write = (modelRedirects = rules, hint?: string) => writeFile(configPath, JSON.stringify({ modelRedirects,
    anthropic: { baseUrl: origin.url }, providers: { together: { baseUrl: `${fallback.url}/v1` } }, hints: { notEnabled: hint },
  }), { mode: 0o600 });
  await write();
  let monotonic = 0;
  const relay = await startSubswitch({}, { providerDeps: { together: {
    env: { [TOGETHER_API_KEY_ENV]: "fixture-only-key" }, platform: "linux", exec: async () => assert.fail("Unexpected Keychain call"),
    setTimer: () => () => {},
  } }, reload: { source: { paths: [configPath], load: parse => parse({ configPath, env: {} }) }, clock: { monotonic: () => monotonic } } });
  t.after(relay.close);
  const post = async (model: string, messages: readonly unknown[] = hit) => {
    const response = await fetch(`${relay.url}/v1/messages`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, messages, max_tokens: 64 }), signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200);
    return response.text();
  };
  return { post, origin, fallback, endCooldown: () => { now += 300_000; },
    holdNext: (notify: (res: ServerResponse) => void) => { hold = notify; }, sendFallback,
    async apply(modelRedirects = rules, hint?: string) {
      await write(modelRedirects, hint);
      monotonic += 1000;
      const res = await fetch(`${relay.url}/__subswitch/health`, { signal: AbortSignal.timeout(5000) });
      assert.equal(res.status, 200);
      await res.text();
    },
  };
}

const expectTarget = (reply: string) => assert.match(reply, /"model":"fixture\/shared"/);

test("reload keeps unchanged fallback pins and removes only the pin of the changed rule", async t => {
  const rig = await fixture(t);
  expectTarget(await rig.post(sourceA));
  expectTarget(await rig.post(sourceB));
  assert.equal(rig.origin.requests.length, 2);
  rig.endCooldown();
  for (const source of [sourceA, sourceB]) {
    assert.equal(await rig.post(source, [{ role: "user", content: "Separate probe" }]), "origin recovered");
  }
  await rig.apply(rules, "Hint fixture");
  expectTarget(await rig.post(sourceA, toolTurn));
  expectTarget(await rig.post(sourceB, toolTurn));
  assert.equal(rig.origin.requests.length, 4);
  await rig.apply(withoutA);
  assert.equal(await rig.post(sourceA, toolTurn), "origin recovered");
  expectTarget(await rig.post(sourceB, toolTurn));
  await rig.apply();
  assert.equal(await rig.post(sourceA, toolTurn), "origin recovered");
  expectTarget(await rig.post(sourceB, toolTurn));
  assert.equal(rig.origin.requests.length, 6);
  assert.equal(rig.fallback.requests.length, 6);
});

test("a fallback held across removal and restore cannot publish an obsolete pin", async t => {
  const rig = await fixture(t);
  expectTarget(await rig.post(sourceB));
  const held = new Promise<ServerResponse>(resolve => rig.holdNext(resolve));
  const old = rig.post(sourceA);
  void old.catch(() => {});
  const timer = new AbortController();
  try {
    const response = await Promise.race([held, delay(4000, undefined, { signal: timer.signal })
      .then(() => assert.fail("The fallback did not reach the fixture"))]);
    await rig.apply(withoutA);
    await rig.apply();
    rig.sendFallback(response);
    expectTarget(await old);
    rig.endCooldown();
    for (const source of [sourceA, sourceB]) {
      assert.equal(await rig.post(source, [{ role: "user", content: "Separate probe" }]), "origin recovered");
    }
    assert.equal(await rig.post(sourceA, toolTurn), "origin recovered");
    expectTarget(await rig.post(sourceB, toolTurn));
    assert.equal(rig.fallback.requests.length, 3);
    assert.equal(rig.origin.requests.length, 5);
  } finally { timer.abort(); }
});
