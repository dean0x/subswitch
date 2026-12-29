import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { GROK_ERRORS } from "../../src/grok-errors.js";
import { cleanUp } from "../helpers/clean-up.js";
import { writeFakeGrok, type FakeGrok } from "../helpers/grok-fake-acp.js";
import { unlock } from "../helpers/grok-workspaces.js";
import { startRelayChild } from "../helpers/relay-child.js";

const WAIT_MS = 10_000;

// The relay asks `ps` for the start time of its program, and the exec preload refuses each `execFile`. This module
// answers that one query with a fixed time. It starts no program, and every other call stays refused.
const answerStartTime = `data:text/javascript,${encodeURIComponent(`
  import childProcess from "node:child_process";
  import { syncBuiltinESMExports } from "node:module";
  const refused = childProcess.execFile;
  childProcess.execFile = (file, args, options, done) => {
    if (file !== "/bin/ps" || args.join(" ") !== "-p " + Number(args[1]) + " -o pid= -o lstart=") {
      return refused(file, args, options, done);
    }
    process.nextTick(done, null, args[1] + " Sun Dec 27 00:00:00 2026\\n", "");
  };
  syncBuiltinESMExports();
`)}`;

const within = <T>(wait: Promise<T>, what: string): Promise<T> => Promise.race([
  wait, delay(WAIT_MS, undefined, { ref: false }).then(() => assert.fail(`No ${what} in ${WAIT_MS} ms`)),
]);

const isRunning = (pid: number): boolean => {
  try { return process.kill(pid, 0); }
  catch { return false; }
};

/**
 * The status of a health request, or the cause of its failure. The open stream holds the only other connection to the
 * relay, so this request needs a new one.
 */
const health = (port: number): Promise<number | string> =>
  fetch(`http://127.0.0.1:${port}/__subswitch/health`, { signal: AbortSignal.timeout(1_000) }).then(
    async response => { await response.arrayBuffer(); return response.status; },
    (error: Error) => String(error.cause ?? error));

it("serve stops the Grok program and its surviving descendant before it closes the listener", { timeout: 25_000 }, async t => {
  // The descendant of the program connects here. Each of its lines is a signal from that process.
  const listener = createServer();
  cleanUp(t, () => { listener.close(); });
  const accepted = once(listener, "connection") as Promise<[Socket]>;
  listener.listen(0, "127.0.0.1");
  await within(once(listener, "listening"), "listener");
  const address = listener.address();
  assert.ok(address !== null && typeof address === "object");

  const fake: { program?: FakeGrok } = {};
  const relay = await startRelayChild({
    prepare: async ({ home }) => {
      fake.program = await writeFakeGrok(home, {
        turns: [[{ do: "descendant", port: address.port }, { do: "say", text: "one" }, { do: "wait" }]],
      });
    },
    config: ({ home }) => ({
      providers: { grok: { binaryPath: join(home, "grok") }, ollama: { enabled: false } },
      anthropic: { baseUrl: "http://127.0.0.1:9" },
    }),
    env: { NO_COLOR: "1", SUBSWITCH_LIMIT_RECORDING: "0", SUBSWITCH_TEST_GROK_FAKE: "1" },
    extraImport: answerStartTime,
  });
  cleanUp(t, relay.cleanup);
  // A failed test can leave the locked chat folder.
  cleanUp(t, () => unlock(relay.folders.cacheHome, 0));
  await relay.waitFor("run `subswitch doctor`");

  const reply = await fetch(`http://127.0.0.1:${relay.port}/v1/messages`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "grok:grok", max_tokens: 64, stream: true, messages: [{ role: "user", content: "Hi" }] }),
    signal: AbortSignal.timeout(2 * WAIT_MS),
  });
  assert.equal(reply.status, 200);
  assert.ok(reply.body);
  const chunks = reply.body.pipeThrough(new TextDecoderStream())[Symbol.asyncIterator]();
  let stream = "";
  for (let i = 0; i < 100 && !stream.includes('"text":"one"'); i++) {
    const chunk = await within(chunks.next(), "text of the open stream");
    assert.equal(chunk.done, false, `The stream ended: ${stream}`);
    stream += String(chunk.value);
  }
  assert.ok(stream.includes('"text":"one"'), stream);

  const [socket] = await within(accepted, "descendant");
  cleanUp(t, () => { socket.destroy(); });
  let gone = false;
  const closed = once(socket, "close").then(() => { gone = true; });
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  const descendant = Number((await within(lines.next(), "pid of the descendant")).value);
  const records = await fake.program?.records() ?? [];
  const started = records.find(record => record.kind === "start" && (record["args"] as string[])[0] !== "--version");
  const program = Number(started?.["pid"]), chat = dirname(String(started?.["cwd"]));
  assert.ok(existsSync(join(chat, "acp-owner")), "The chat folder has its owner record");
  assert.ok(program > 1 && descendant > 1 && program !== descendant);
  // Only a failed test leaves one of these two processes.
  cleanUp(t, () => { for (const pid of gone ? [] : [program, descendant]) if (isRunning(pid)) process.kill(pid, "SIGKILL"); });
  assert.ok(isRunning(program) && isRunning(descendant), "The program and its descendant run while the stream is open");

  assert.ok(relay.child.kill("SIGTERM"));

  // The descendant got the signal of the stop and still runs, so the providers did not stop yet.
  assert.equal((await within(lines.next(), "stop signal at the descendant")).value, "term");
  assert.equal(await health(relay.port), 200, "The listener stays open while the providers stop");
  assert.equal(gone, false, "The descendant survives the first signal");

  for (let i = 0; i < 100; i++) {
    const chunk = await within(chunks.next(), "end of the stream");
    if (chunk.done === true) break;
    stream += String(chunk.value);
  }
  const last = stream.trimEnd().split("\n\n").at(-1);
  assert.equal(last, `event: error\ndata: ${JSON.stringify({
    type: "error", error: { type: "api_error", message: GROK_ERRORS.relay_shutting_down.text },
  })}`);

  assert.deepEqual(await within(relay.exited, "exit of the relay"), [0, null]);
  assert.equal(existsSync(chat), false, "The relay removes the chat folder before it exits");
  await within(closed, "end of the descendant");
  // The system can remove an ended process from its table a moment after its connection closes.
  for (let i = 0; i < 100 && (isRunning(program) || isRunning(descendant)); i++) await delay(10);
  assert.deepEqual([program, descendant].map(isRunning), [false, false]);
});
