import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, writeFile, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { z } from "zod";
import { GROK_ERRORS } from "../../src/grok-errors.js";
import { createConsoleLogger } from "../../src/logger.js";
import { readExecLog } from "../helpers/cli-child.js";
import { cleanUp } from "../helpers/clean-up.js";
import { writeFakeGrok } from "../helpers/grok-fake-acp.js";
import { testGrokIo } from "../helpers/grok-relay-fixture.js";
import { startRelayChild, type RelayChild } from "../helpers/relay-child.js";
import { startFakeUpstream, startSubswitch } from "./fake-upstreams.js";

const TEXT = "This name belongs to a route that was removed. Subswitch has only Grok models here. Select `grok:grok`.";
const PRIVATE = "OldNameSentinel";

// The serve child must listen on loopback. Refuse its outbound calls, not listen().
const refuseOutbound = `data:text/javascript,${encodeURIComponent(`
  import { appendFileSync } from "node:fs";
  import { Socket } from "node:net";
  const deny = (call) => {
    appendFileSync(process.env.SUBSWITCH_TEST_EXEC_LOG, "network " + call + "\\n");
    throw new Error("Outbound calls are disabled in this test process");
  };
  Socket.prototype.connect = () => deny("connect");
  globalThis.fetch = async () => deny("fetch");
`)}`;

/** Each key that a block of the older route can hold. */
const allKeys = {
  enabled: true, aliases: { quick: "composer", ghost: "grok" }, allowPaidModels: true, requestTimeoutMs: 1_000,
  streamIdleTimeoutMs: 1_000, maxRunOutputTokens: 100, maxConversationTokens: 1_000, toolCallWindowMs: 100,
  maxConversations: 1, conversationIdleMs: 1_000, maxConcurrentRuns: 1,
};
const blocks = [
  ["all keys", allKeys],
  ["enabled false", { enabled: false }],
  ["aliases only", { aliases: allKeys.aliases }],
] as const;

/** A relay with an old block, whose programs are on its PATH and at the set path. No `grok` is there. */
const launch = async (t: TestContext, block: Readonly<Record<string, unknown>>): Promise<RelayChild> => {
  const relay = await startRelayChild({
    prepare: async folders => {
      const bin = join(folders.home, "programs");
      await mkdir(bin, { mode: 0o700 });
      for (const name of ["agent", "cursor-agent"]) await writeFile(join(bin, name), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    },
    config: folders => ({
      providers: { ollama: { enabled: false }, cursor: { ...block, binaryPath: join(folders.home, "programs", "agent") } },
      anthropic: { baseUrl: "http://127.0.0.1:9" },
      limits: { maxBufferedBodyBytes: 256 },
    }),
    env: folders => ({ NO_COLOR: "1", SUBSWITCH_LIMIT_RECORDING: "0", PATH: join(folders.home, "programs") }),
    extraImport: refuseOutbound,
    offlineDarwin: true,
  });
  t.after(relay.cleanup);
  await relay.waitFor("run `subswitch doctor`");
  return relay;
};

const paths = ["/v1/messages", "/v1/messages/count_tokens"] as const;
const post = (url: string, path: string, model: string, content = "Hi", headers: Record<string, string> = {}) =>
  fetch(`${url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ model, max_tokens: 16, messages: [{ role: "user", content }] }),
    signal: AbortSignal.timeout(5_000),
  });
const relayUrl = (relay: RelayChild) => `http://127.0.0.1:${relay.port}`;
const errorText = async (reply: Response) =>
  z.object({ error: z.object({ message: z.string() }) }).parse(await reply.json()).error.message;

/** Both endpoints, with a body below the buffer limit and one above it. */
const assertRemoved = async (relay: RelayChild, model: string) => {
  const expected = JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: TEXT } });
  for (const path of paths) {
    for (const content of ["Hi", "x".repeat(1_024)]) {
      const reply = await post(relayUrl(relay), path, model, content);
      const label = `${path}: ${model.slice(0, 60)} (${content.length})`;
      assert.equal(reply.status, 400, label);
      assert.equal(await reply.text(), expected, label);
    }
  }
};

for (const [label, block] of blocks) {
  it(`an old block with ${label} loads, gives the fixed text for Composer and paid names, and starts nothing`, async t => {
    const relay = await launch(t, block);
    assert.match(relay.stderr, /^  cursor\s+0 models\s+\(removed\)/m);
    // The last name is longer than the read window of 8 KiB, so only its start can be read.
    for (const model of ["composer", "cursor:composer", "cursor:composer-2.5", "cursor:composer-2.5-fast",
      "cursor:claude-opus-5-5-high", "cursor:gpt-6.3-astra-high", "cursor:quick", "cursor:ghost", `cursor:${"a".repeat(10_000)}`]) {
      await assertRemoved(relay, model);
    }
    assert.deepEqual(await readExecLog(relay.folders), ["preload"], "no program and no outbound call");
  });
}

it("gives the fixed text for a malformed old name and keeps the name out of the log", async t => {
  const relay = await launch(t, {});
  for (const model of ["cursor:", `cursor:bad name ${PRIVATE}`, `cursor:../${PRIVATE}`, `cursor:-${PRIVATE}`,
    `cursor:${PRIVATE.repeat(10)}`, `cursor:${PRIVATE.repeat(1_000)}`]) {
    await assertRemoved(relay, model);
  }
  assert.ok(!`${relay.stdout}${relay.stderr}`.includes(PRIVATE), "A malformed name is in the log");
  assert.deepEqual(await readExecLog(relay.folders), ["preload"]);
});

/** Send the start of a body that declares more bytes, and give the reply that arrives before the rest. */
const replyToStart = (relay: RelayChild, path: string, start: string): Promise<{ status: number | undefined; text: string }> =>
  new Promise((resolve, reject) => {
    const request = httpRequest(`${relayUrl(relay)}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "1000000" },
      signal: AbortSignal.timeout(5_000),
    }, reply => {
      const chunks: Buffer[] = [];
      reply.on("data", (chunk: Buffer) => chunks.push(chunk));
      reply.on("error", reject);
      reply.on("end", () => {
        request.destroy();
        resolve({ status: reply.statusCode, text: Buffer.concat(chunks).toString("utf8") });
      });
    });
    request.on("error", reject);
    request.write(start);
  });

it("gives the reply of the new route for a saved Grok name in an oversized body, also before the body ends", async t => {
  const relay = await launch(t, {});
  const tooLarge = JSON.stringify({ type: "error", error: { type: "request_too_large", message: "request body exceeds 256 bytes" } });
  for (const model of ["grok:grok-4.6", "cursor:grok-4.6", "cursor:cursor-grok-4.6-medium-fast"]) {
    for (const path of paths) {
      const reply = await post(relayUrl(relay), path, model, "x".repeat(1_024));
      assert.deepEqual({ status: reply.status, text: await reply.text() }, { status: 413, text: tooLarge }, `${path}: ${model}`);
      const start = `{"model":"${model}","messages":[{"role":"user","content":"${"x".repeat(1_024)}`;
      assert.deepEqual(await replyToStart(relay, path, start), { status: 413, text: tooLarge }, `${path}: ${model} (start)`);
    }
  }
  assert.deepEqual(await readExecLog(relay.folders), ["preload"]);
});

for (const [label, block] of blocks) {
  it(`with ${label} in the old block, bare grok and saved Grok names go to the new route`, async t => {
    const relay = await launch(t, block);
    for (const model of ["grok", "cursor:grok", "cursor:grok-4.7-high", "cursor:cursor-grok-4.6-low-fast"]) {
      const reply = await post(relayUrl(relay), "/v1/messages", model);
      assert.equal(reply.status, 503, model);
      assert.equal(await errorText(reply), GROK_ERRORS.binary_missing.text, model);
      const count = await post(relayUrl(relay), "/v1/messages/count_tokens", model);
      assert.equal(count.status, 200, model);
      await count.arrayBuffer();
    }
    assert.deepEqual(await readExecLog(relay.folders), ["preload"], "no older program starts");
  });
}

it("with a saved sign-in fallback for bare grok, a failed request of the new route does not go to Claude", async t => {
  const origin = await startFakeUpstream((_req, res) => res.end("from Claude"));
  cleanUp(t, origin.close);
  const home = await realpath(await mkdtemp(join(tmpdir(), "removed-route-")));
  cleanUp(t, () => rm(home, { recursive: true, force: true }));
  const bin = join(home, "programs");
  await mkdir(bin, { mode: 0o700 });
  await writeFakeGrok(bin, { signedOut: true });
  const logs: string[] = [];
  const proxy = await startSubswitch({ anthropic: { baseUrl: origin.url }, authFallbacks: { grok: { claudeModel: "opus" } } },
    { logger: createConsoleLogger("info", line => logs.push(line)), providerDeps: { grok: { io: testGrokIo(home, bin) } } });
  cleanUp(t, proxy.close);

  const reply = await post(proxy.url, "/v1/messages", "grok", "Hi",
    { authorization: "Bearer sk-ant-oat01-fixture", "anthropic-version": "2023-06-01" });

  assert.equal(await errorText(reply), GROK_ERRORS.grok_not_signed_in.text);
  assert.equal(origin.requests.length, 0);
  assert.deepEqual(logs.filter(line => line.includes("event=auth_fallback")),
    ["level=warn event=auth_fallback_ignored model=grok-4.7 reason=source_not_allowed"]);
});

it("keeps the own target of a user alias named grok", async t => {
  const logs: string[] = [];
  const proxy = await startSubswitch({ providers: { codex: { aliases: { grok: "gpt-5.5" } } } },
    { logger: createConsoleLogger("info", line => logs.push(line)) });
  cleanUp(t, proxy.close);
  const reply = await post(proxy.url, "/v1/messages/count_tokens", "grok");
  assert.equal(reply.status, 200);
  await reply.arrayBuffer();
  assert.deepEqual(logs.filter(line => line.includes("event=alias_shadowed")),
    ['level=warn event=alias_shadowed model="grok -> gpt-5.5 (alias takes precedence over the built-in bare name)" provider=codex']);
  assert.ok(logs.some(line => /event=request_complete\b.*route=codex:count_tokens:gpt-5\.5\b/.test(line)), logs.join("\n"));
});
