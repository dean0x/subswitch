import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { KIMI_REGION_TABLE } from "../../src/kimi-constants.js";
import { createKimiNativeStore, type KimiTokenRecord } from "../../src/kimi-native-store.js";
import type { LogFields, LogLevel } from "../../src/logger.js";
import { isPlainObject } from "../../src/plain-object.js";
import { GOLDEN_EVENT_BYTES, GOLDEN_MODEL, GOLDEN_TOOL, kimiGolden } from "../fixtures/kimi-golden.js";
import { sseHandler, startFakeUpstream, startSubswitch, type RecordedRequest } from "./fake-upstreams.js";

const fixtureAuthFile = async (t: TestContext): Promise<string> => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "subswitch-kimi-golden-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, ".kimi-code", "credentials");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const authFile = join(folder, KIMI_REGION_TABLE.global.credentialFile);
  const fakeToken = () => `FAKE-KIMI-TOKEN-${randomUUID()}`;
  const record: KimiTokenRecord = {
    access_token: fakeToken(), refresh_token: fakeToken(),
    expires_at: Math.floor(Date.now() / 1000) + 3600, scope: "kimi-code", token_type: "Bearer", expires_in: 3600,
  };
  await writeFile(authFile, JSON.stringify(record), { mode: 0o600 });
  return authFile;
};

const startRig = async (t: TestContext, upstream: string) => {
  const authFile = await fixtureAuthFile(t);
  const kimi = await startFakeUpstream(sseHandler(upstream));
  t.after(kimi.close);
  const baseUrl = `${kimi.url}/coding/v1`;
  const upstreamPath = "/coding/v1/messages?beta=true";
  const fakeFetch: typeof fetch = async (input, init) => {
    assert.equal(String(input), `${kimi.url}${upstreamPath}`);
    assert.equal(init?.redirect, "error");
    return fetch(input, init);
  };
  const logs: [LogLevel, string, LogFields][] = [];
  const relay = await startSubswitch({
    anthropic: { baseUrl: kimi.url },
    providers: { kimi: { authFile, baseUrl, maxSseEventBytes: GOLDEN_EVENT_BYTES } },
  }, {
    logger: { log: (level, event, fields = {}) => {
      // Compare the records apart from the variable elapsed time.
      if (event === "request_complete") {
        const { latencyMs, ...stable } = fields;
        assert.ok(Number.isInteger(latencyMs));
        logs.push([level, event, stable]);
      } else {
        logs.push([level, event, fields]);
      }
    } },
    providerDeps: { kimi: { openStore: createKimiNativeStore, fetch: fakeFetch, now: Date.now } },
    checkConfig: (config) => assert.equal(config.providers.kimi.authFile, authFile),
  });
  t.after(relay.close);
  const post = (messages: readonly unknown[]) => fetch(`${relay.url}/v1/messages`, {
    method: "POST", headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: GOLDEN_MODEL, max_tokens: 64, stream: true, messages }),
  });
  return { post, logs, requests: kimi.requests, upstreamPath };
};

const assistantContent = (request: RecordedRequest | undefined): unknown => {
  assert.ok(request);
  const body: unknown = JSON.parse(new TextDecoder().decode(request.body));
  assert.ok(isPlainObject(body) && Array.isArray(body["messages"]));
  const assistant: unknown = body["messages"][1];
  assert.ok(isPlainObject(assistant) && assistant["role"] === "assistant");
  return assistant["content"];
};

for (const fixture of kimiGolden) {
  it(`keeps the Kimi leg golden output and replay for ${fixture.name}`, async (t) => {
    const { post, logs, requests, upstreamPath } = await startRig(t, fixture.upstream);
    const user = { role: "user", content: "Read the fixture file" };
    const response = await post([user]);
    const wire = Buffer.from(await response.arrayBuffer());
    assert.equal(response.status, 200);
    assert.deepEqual(wire, Buffer.from(fixture.wire));
    assert.deepEqual(logs, fixture.logs);

    // Probe the cache through the next request, as a client does after a tool call.
    const content = [{ type: "text", text: "Read café" }, GOLDEN_TOOL];
    const followUp = await post([
      user, { role: "assistant", content },
      { role: "user", content: [{ type: "tool_result", tool_use_id: GOLDEN_TOOL.id, content: "fixture text" }] },
    ]);
    await followUp.arrayBuffer();
    assert.equal(followUp.status, 200);
    assert.deepEqual(requests.map((request) => request.url), [upstreamPath, upstreamPath]);
    assert.deepEqual(assistantContent(requests[1]), [...fixture.writes.flatMap(([, blocks]) => blocks), ...content]);
  });
}
