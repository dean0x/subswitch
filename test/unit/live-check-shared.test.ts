import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { it, type TestContext } from "node:test";
import * as shared from "../../e2e/gates/live-check-shared.js";
import { startFakeUpstream } from "../integration/fake-upstreams.js";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const replyLimit = 16;
const fullReply = "é".repeat(8);
const replyTestOptions = { timeout: 4000 };

async function requestBoundReply(t: TestContext, send: (res: ServerResponse) => void,
  options: { readonly aborted?: boolean; readonly timeoutMs?: number } = {}) {
  const stop = new AbortController();
  const refusals: string[] = [];
  if (options.aborted) stop.abort();
  const loopback = await startFakeUpstream((_req, res) => {
    shared.boundClaudeReply(res, stop.signal, (code) => {
      refusals.push(code);
      stop.abort();
    }, replyLimit, options.timeoutMs ?? 1000);
    send(res);
  });
  t.after(() => loopback.close());
  const reply = await fetch(loopback.url, { signal: AbortSignal.timeout(2000), redirect: "error" })
    .then((res) => res.text())
    .then((text) => ({ ok: true, text } as const), (error: unknown) => ({ ok: false, error } as const));
  return { reply, refusals };
}

it("holds each free port until all ports are known", async (t) => {
  const listen = t.mock.method(Server.prototype, "listen");
  const listensAtClose: number[] = [];
  const original = Server.prototype.close;
  t.mock.method(Server.prototype, "close", function (this: Server, callback?: (error?: Error) => void) {
    listensAtClose.push(listen.mock.callCount());
    return original.call(this, callback);
  });
  const ports = await shared.freePorts("a", "b", "c");
  assert.deepEqual(Object.keys(ports), ["a", "b", "c"]);
  assert.equal(new Set(Object.values(ports)).size, 3);
  assert.deepEqual(listensAtClose, [3, 3, 3]);
});

it("allows a Claude reply at the byte limit", replyTestOptions, async (t) => {
  const { reply, refusals } = await requestBoundReply(t, (res) => {
    res.write(fullReply);
    res.end();
  });
  assert.deepEqual(refusals, []);
  assert.deepEqual(reply, { ok: true, text: fullReply });
});

it("refuses a Claude reply over the byte limit across writes", replyTestOptions, async (t) => {
  const { reply, refusals } = await requestBoundReply(t, (res) => {
    res.write(fullReply);
    res.write("x");
    res.end();
  });
  assert.deepEqual(refusals, ["cost_cap"]);
  assert.ok(!reply.ok && reply.error instanceof TypeError);
});

it("refuses a Claude reply over the byte limit in one end call", replyTestOptions, async (t) => {
  const { reply, refusals } = await requestBoundReply(t, (res) => res.end(`${fullReply}x`));
  assert.deepEqual(refusals, ["cost_cap"]);
  assert.ok(!reply.ok && reply.error instanceof TypeError);
});

it("refuses a stalled Claude reply after its deadline", replyTestOptions, async (t) => {
  const { reply, refusals } = await requestBoundReply(t, (res) => res.write("start"), { timeoutMs: 50 });
  assert.deepEqual(refusals, ["reply_timeout"]);
  assert.ok(!reply.ok && reply.error instanceof TypeError);
});

it("closes a Claude reply immediately if its signal starts aborted", replyTestOptions, async (t) => {
  let closedImmediately = false;
  const { reply, refusals } = await requestBoundReply(t, (res) => {
    closedImmediately = res.destroyed;
    if (!closedImmediately) res.end("unexpected");
  }, { aborted: true });
  assert.equal(closedImmediately, true);
  assert.deepEqual(refusals, []);
  assert.ok(!reply.ok && reply.error instanceof TypeError);
});

it("copies the repo package file when the check has no Read fixture", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "subswitch-read-test-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const client = await shared.prepareClientFolder(scratch, repo);
  assert.ok(client.ok);
  assert.deepEqual(await readdir(client.value), ["package.json"]);
  assert.equal(await readFile(join(client.value, "package.json"), "utf8"), await readFile(join(repo, "package.json"), "utf8"));
});

it("writes only the supplied package fixture when the check has one", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "subswitch-read-test-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const fixture = '{"name":"probe-test"}';
  const client = await shared.prepareClientFolder(scratch, repo, fixture);
  assert.ok(client.ok);
  assert.deepEqual(await readdir(client.value), ["package.json"]);
  assert.equal(await readFile(join(client.value, "package.json"), "utf8"), fixture);
});

it("writes one small package file with a different name for each run", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "subswitch-read-test-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const values: string[] = [];
  for (let run = 0; run < 2; run++) {
    const fixture = shared.createReadFixture();
    const client = await shared.prepareClientFolder(scratch, repo, fixture.packageJson);
    assert.ok(client.ok);
    assert.deepEqual(await readdir(client.value), ["package.json"]);
    const file = await readFile(join(client.value, "package.json"), "utf8");
    assert.match(file, /^\{"name":"probe-[a-f0-9-]{36}"\}$/);
    assert.equal(fixture.readOutput, `1\t${file}`);
    values.push(file);
  }
  assert.notEqual(values[0], values[1]);
});

const expected = '1\t{"name":"probe-this-run"}';
const result = (content: unknown) => ({ type: "tool_result", tool_use_id: "toolu_fixture", content });
const body = (...blocks: unknown[]) => ({ messages: [{ role: "user", content: blocks }] });

it("accepts only the exact result as a string or a text block", () => {
  assert.deepEqual(shared.checkToolResults(body(), expected), { ok: true, value: false });
  assert.deepEqual(shared.checkToolResults(body(result(expected)), expected), { ok: true, value: true });
  assert.deepEqual(shared.checkToolResults(body(result([{ type: "text", text: expected }])), expected), { ok: true, value: true });
  const note = (text: string) => `\n\n<system-reminder>\n${text}\n</system-reminder>`;
  const left = note("<total_tokens>14999978 tokens left</total_tokens>");
  assert.deepEqual(shared.checkToolResults(body(result(expected + left)), expected), { ok: true, value: true });
  for (const text of [left, left + expected, `changed${expected}${left}`, expected + left + left, `${expected}${left}more`, expected + note("other text"),
    expected + note("<total_tokens>many tokens left</total_tokens>")]) {
    assert.deepEqual(shared.checkToolResults(body(result(text)), expected), { ok: false, error: "broken_cap" }, text);
  }
});

for (const [name, input] of [
  ["an old value", body(result(expected.replace("this", "last")))],
  ["extra text in a different result", body(result(expected), result(`${expected}\nextra`))],
  ["an unknown result shape", body(result({ text: expected }))],
  ["an unknown block field", body({ ...result(expected), extra: "unexpected" })],
  ["an error result", body({ ...result(expected), is_error: true })],
] as const) {
  it(`refuses ${name}`, () => {
    assert.deepEqual(shared.checkToolResults(input, expected), { ok: false, error: "broken_cap" });
  });
}

it("refuses a result over 4 KiB even when its text matches", () => {
  const oversized = "é".repeat(2049);
  assert.deepEqual(shared.checkToolResults(body(result(oversized)), oversized), { ok: false, error: "broken_cap" });
});
