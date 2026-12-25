import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createInterface } from "node:readline";
import "../helpers/network-guard.mjs";

const [mode, bad] = process.argv.slice(2);
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
const lines = input[Symbol.asyncIterator]();
const text = (text) => ({ type: "text", text });
const base = process.env.ANTHROPIC_BASE_URL;
assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
// The test owns the parent of the isolated run and scenario folders.
const trace = (name) => resolve("../../../../", name);
appendFileSync(trace("clients"), `${process.pid}\n`);
appendFileSync(trace("ports"), `${new URL(base).port}\n`);
const request = async (messages, variant = 0, path = "/v1/messages", key = process.env.ANTHROPIC_AUTH_TOKEN) => {
  const response = await fetch(`${base}${path}`, { method: "POST", redirect: "error", signal: AbortSignal.timeout(7_000),
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: "cursor:grok-4.7", max_tokens: 16_000, output_config: { effort: "low" },
      system: mode === "private" || mode === "rule" ? bad : "Sample system text.", messages,
      tools: [{ name: "Read", description: `Read a sample file ${variant}`,
        input_schema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] } }] }) });
  return { status: response.status, body: response.ok ? await response.json() : await response.text() };
};

const nextUser = async () => JSON.parse((await lines.next()).value).message.content;
const numbered = (source) => source.split("\n").map((line, i) => `${i + 1}\t${line}`).join("\n");
const sample = async (file) => readFile(file, "utf8");
const output = (result) => `${JSON.stringify({ type: "result", subtype: "success", is_error: false, result })}\n`;

async function changeUsage() {
  const path = join("../state/cursor-usage", new URL(base).port, "cursor-usage.jsonl");
  for (let i = 0; i < 100; i++) {
    const row = await readFile(path, "utf8").catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return "";
    });
    if (row.endsWith("\n")) {
      const record = JSON.parse(row);
      await writeFile(path, `${JSON.stringify({ ...record, outputTokens: record.outputTokens + 1 })}\n`);
      return;
    }
    await delay(10);
  }
  assert.fail("The fixture did not find one complete usage record.");
}

async function complete(messages) {
  if (mode === "no-observation") await mkdir("../host.json");
  if (mode === "no-usage") await writeFile("../state/cursor-usage", "fixture blocker", { flag: "wx" });
  const { status, body } = await request(messages);
  assert.equal(status, 200);
  const later = await nextUser();
  if (mode !== "no-tool") {
    const calls = body.content.filter(({ type }) => type === "tool_use");
    assert.equal(calls.length, 2);
    const results = await Promise.all(calls.map(async ({ id, name, input }) => {
      const file = ["alpha.txt", "beta.txt"].find((name) => resolve(name) === input.file_path);
      assert.ok(name === "Read" && file !== undefined);
      return { type: "tool_result", tool_use_id: id, content: numbered(await sample(file)) };
    }));
    if (mode !== "no-later") results.push(text(`The user sent a new message while you were working: ${later}`));
    const response = await request([...messages, { role: "assistant", content: body.content }, { role: "user", content: results }]);
    assert.equal(response.status, 200);
  }
  if (mode === "wrong-usage") await changeUsage();
  const words = [await sample("alpha.txt"), await sample("beta.txt"), later].map((value) => value.match(/[a-z]+-[a-f0-9]{8}/)?.[0]);
  assert.ok(words.every(Boolean));
  if (mode === "wrong-answer") words.pop();
  const line = output(words.join(" "));
  if (mode === "no-result") return;
  process.stdout.write(mode === "invalid-json" ? `not JSON\n${line}` : mode === "second-result" ? line + line : line);
}

const acceptance = new Set(["no-observation", "no-usage", "no-tool", "no-later", "wrong-usage", "wrong-answer", "no-result", "invalid-json", "second-result"]);

try {
  const first = await nextUser();
  const messages = [{ role: "user", content: [text(first)] }];
  if (mode === "client") {
    process.stderr.write(bad);
    process.exitCode = 9;
  } else if (mode === "wrong-result") {
    const { body } = await request(messages);
    const calls = body.content.filter(({ type }) => type === "tool_use");
    assert.equal(calls.length, 2);
    assert.ok(calls.every(({ name, input }) => name === "Read" && input.file_path.startsWith(resolve("."))));
    const results = calls.reverse().map(({ id }) => ({ type: "tool_result", tool_use_id: id, content: bad }));
    await request([...messages, { role: "assistant", content: body.content }, { role: "user", content: results }]);
  } else if (acceptance.has(mode)) {
    await complete(messages);
  } else if (mode === "bad-key" || mode === "bad-endpoint") {
    const { status } = mode === "bad-key" ? await request(messages, 0, "/v1/messages", "sample-wrong-bearer")
      : await request(messages, 0, "/fixture-other");
    appendFileSync(trace("statuses"), `${status}\n`);
  } else if (mode === "request-cap") {
    for (let i = 0; i < 25; i++) {
      const { status } = await request(messages, 0, "/v1/messages/count_tokens");
      appendFileSync(trace("statuses"), `${status}\n`);
      if (status !== 200) break;
    }
  } else if (mode === "send-cap" || mode === "call-cap") {
    for (let i = 0; i < 10; i++) if ((await request(messages, i)).status !== 200) break;
  } else {
    await request(messages);
  }
} catch {
  process.exitCode = 1;
} finally {
  input.close();
  process.stdin.pause();
}
