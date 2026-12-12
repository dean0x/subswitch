import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import type { CursorRunner } from "../../src/cursor-runner.js";
import type { KimiTokenRecord } from "../../src/kimi-native-store.js";
import { ok } from "../../src/result.js";
import type { ProviderDeps } from "../../src/server.js";
import { TOGETHER_API_KEY_ENV } from "../../src/together-auth.js";
import { assistant, init, result, thinking } from "../fixtures/cursor-events.js";
import { geminiCandidate, startGeminiFake } from "../fixtures/gemini.js";
import { messageFrames, nativeEvents } from "../fixtures/native-messages.js";
import { chatChunk, chatSse } from "../helpers/chat-sse.js";
import { signedInProcess } from "../helpers/cursor-fake-agent.js";
import { makeAccessToken, makeAuthFileContent, sseHandler, startFakeUpstream, startSubswitch } from "./fake-upstreams.js";

const TEXT = "Visible reply sentinel";
const THOUGHT = "Private fixture reasoning";
const SIGNATURE = "fabricated+/signature==";

interface LegFixture {
  readonly model: string;
  readonly providers: Record<string, unknown>;
  readonly providerDeps?: ProviderDeps;
}

const privateFolder = async (t: TestContext) => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "leg-thinking-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

const startSse = async (t: TestContext, body: string) => {
  const upstream = await startFakeUpstream(sseHandler(body));
  t.after(upstream.close);
  return upstream.url;
};

const codex = async (t: TestContext): Promise<LegFixture> => {
  const response = { id: "resp_fixture", model: "gpt-5.5" };
  const reason = { type: "reasoning", id: "rs_fixture", summary: [] };
  const message = { type: "message", id: "msg_fixture", role: "assistant" };
  const baseUrl = await startSse(t, messageFrames([
    { type: "response.created", response: { ...response, status: "in_progress" } },
    { type: "response.output_item.added", output_index: 0, item: reason },
    { type: "response.output_item.done", output_index: 0, item: { ...reason, encrypted_content: THOUGHT } },
    { type: "response.output_item.added", output_index: 1, item: message },
    { type: "response.output_text.delta", output_index: 1, item_id: message.id, delta: TEXT },
    { type: "response.output_item.done", output_index: 1, item: message },
    { type: "response.completed", response: { ...response, status: "completed", usage: { input_tokens: 12, output_tokens: 5 } } },
  ]).join(""));
  const authFile = join(await privateFolder(t), "auth.json");
  await writeFile(authFile, makeAuthFileContent(makeAccessToken(Date.now() + 86_400_000)), { mode: 0o600 });
  return { model: "gpt-5.5", providers: { codex: { baseUrl, oauthTokenUrl: `${baseUrl}/token`, authFile } } };
};

const kimi = async (t: TestContext): Promise<LegFixture> => {
  const baseUrl = await startSse(t, messageFrames(nativeEvents([
    { type: "text", text: TEXT },
    { type: "thinking", thinking: THOUGHT, signature: SIGNATURE },
    { type: "redacted_thinking", data: "fabricated+/redacted==" },
  ], { signatureInDeltas: true })).join(""));
  const record: KimiTokenRecord = { access_token: `fixture-access-${randomUUID()}`, refresh_token: `fixture-refresh-${randomUUID()}`,
    expires_at: Math.floor(Date.now() / 1000) + 3600, scope: "kimi-code", token_type: "Bearer", expires_in: 3600 };
  return { model: "kimi:k3", providers: { kimi: { baseUrl, oauthTokenUrl: `${baseUrl}/token` } }, providerDeps: {
    kimi: { now: Date.now, fetch, openStore: () => ({ coordinationKey: "fixture-kimi-thinking",
      read: async () => ({ record, raw: JSON.stringify(record) }), readMarker: async () => undefined,
      withLease: async () => assert.fail("A fresh fixture grant must not renew"),
    }) },
  } };
};

const together = async (t: TestContext): Promise<LegFixture> => {
  const baseUrl = await startSse(t, chatSse([
    chatChunk({ reasoning_content: THOUGHT }), chatChunk({ content: TEXT }), chatChunk({}, "stop"), "[DONE]",
  ]));
  return { model: "together:fixture/model", providers: { together: { baseUrl: `${baseUrl}/v1` } }, providerDeps: {
    together: { env: { [TOGETHER_API_KEY_ENV]: "fixture-together-key" }, platform: "linux", setTimer: () => () => {},
      exec: async () => assert.fail("The fake environment supplies the Together key") },
  } };
};

const gemini = async (t: TestContext): Promise<LegFixture> => {
  const fake = await startGeminiFake(t, sseHandler(geminiCandidate([
    { text: THOUGHT, thought: true, thoughtSignature: SIGNATURE }, { text: TEXT },
  ], "STOP")));
  return { model: "gemini-4-hydrogen-high", providers: { gemini: {} }, providerDeps: { gemini: fake.deps } };
};

const cursor = async (t: TestContext): Promise<LegFixture> => {
  const root = await privateFolder(t);
  const stateDir = join(root, "state");
  const entryPath = join(root, "entry.js");
  await mkdir(stateDir, { mode: 0o700 });
  await writeFile(entryPath, "// Fixture entry.\n");
  const events = [init, thinking(THOUGHT), assistant(TEXT), result].map(event => `${JSON.stringify(event)}\n`);
  const runner: CursorRunner = { start: ({ kind }) => {
    if (kind === "status") return ok(signedInProcess());
    return ok({
      stdin: new Writable({ write(_chunk, _encoding, done) { done(); } }),
      stdout: Readable.from(kind === "run" ? events : []),
      stderr: Promise.resolve(ok(Buffer.alloc(0))), exited: Promise.resolve(ok({ code: 0, signal: null })), killGroup: () => {},
    });
  } };
  return { model: "cursor:composer-2.5", providers: { cursor: {} }, providerDeps: {
    cursor: { prepare: async () => ok({ stateDir, entryPath, runnerFor: () => runner }) },
  } };
};

const Block = z.object({ type: z.string(), text: z.string().optional() });
const Assistant = z.object({ type: z.literal("message"), role: z.literal("assistant"), content: z.array(Block) });
const Frame = z.object({ type: z.string(), message: Assistant.optional(), content_block: Block.optional(),
  delta: z.object({ type: z.string().optional(), text: z.string().optional(), stop_reason: z.string().nullable().optional() }).optional(),
});

const assertNoThinking = (type: string | undefined) => {
  assert.ok(type !== "thinking" && type !== "redacted_thinking", `Client output contains ${type}`);
};

const assertStream = async (response: Response) => {
  assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream\b/);
  const frames = (await response.text()).split("\n").filter(line => line.startsWith("data: "))
    .map(line => Frame.parse(JSON.parse(line.slice(6))));
  assert.equal(frames[0]?.type, "message_start");
  assert.ok(frames[0].message);
  assert.equal(frames.some(frame => frame.type === "error"), false);
  const text = frames.map(({ content_block: block, delta }) =>
    (block?.type === "text" ? block.text ?? "" : "") + (delta?.type === "text_delta" ? delta.text ?? "" : "")).join("");
  assert.equal(text, TEXT);
  assert.equal(frames.find(frame => frame.type === "message_delta")?.delta?.stop_reason, "end_turn");
  assert.equal(frames.at(-1)?.type, "message_stop");
  for (const frame of frames) {
    assertNoThinking(frame.type);
    assertNoThinking(frame.content_block?.type);
    assertNoThinking(frame.delta?.type);
    for (const block of frame.message?.content ?? []) assertNoThinking(block.type);
  }
};

const assertAggregate = async (response: Response) => {
  assert.match(response.headers.get("content-type") ?? "", /^application\/json\b/);
  const message = Assistant.extend({ stop_reason: z.string() }).parse(await response.json());
  assert.equal(message.content.filter(block => block.type === "text").map(block => block.text).join(""), TEXT);
  assert.equal(message.stop_reason, "end_turn");
  for (const block of message.content) assertNoThinking(block.type);
};

for (const [leg, start] of Object.entries({ codex, kimi, together, gemini, cursor })) {
  for (const stream of [true, false]) {
    test(`${leg} keeps reasoning out of the ${stream ? "stream" : "aggregate"} Messages reply`, async t => {
      const { model, providers, providerDeps } = await start(t);
      const anthropic = await startFakeUpstream((_req, res) => res.writeHead(418).end());
      t.after(anthropic.close);
      const proxy = await startSubswitch({ anthropic: { baseUrl: anthropic.url }, providers },
        providerDeps === undefined ? {} : { providerDeps });
      t.after(proxy.close);
      const response = await fetch(`${proxy.url}/v1/messages`, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, stream, max_tokens: 128, messages: [{ role: "user", content: "Hello" }] }),
        signal: AbortSignal.timeout(5000),
      });
      assert.equal(response.status, 200);
      await (stream ? assertStream : assertAggregate)(response);
      assert.equal(anthropic.requests.length, 0);
      assert.deepEqual(proxy.refusedStoreCalls, []);
    });
  }
}
