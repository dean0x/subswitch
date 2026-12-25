import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import "../helpers/network-guard.mjs";

const [mode, bad] = process.argv.slice(2);
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
const lines = input[Symbol.asyncIterator]();
const text = (text) => ({ type: "text", text });
const base = process.env.ANTHROPIC_BASE_URL;
assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
// The test owns the parent of the isolated run and scenario folders.
appendFileSync(resolve("../../../../clients"), `${process.pid}\n`);
const request = async (messages, variant = 0) => {
  const response = await fetch(`${base}/v1/messages`, { method: "POST", redirect: "error", signal: AbortSignal.timeout(7_000),
    headers: { "content-type": "application/json", authorization: `Bearer ${process.env.ANTHROPIC_AUTH_TOKEN}` },
    body: JSON.stringify({ model: "cursor:grok-4.7", max_tokens: 16_000, output_config: { effort: "low" },
      system: mode === "private" || mode === "rule" ? bad : "Sample system text.", messages,
      tools: [{ name: "Read", description: `Read a sample file ${variant}`,
        input_schema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] } }] }) });
  return { status: response.status, body: await response.json() };
};

try {
  const first = JSON.parse((await lines.next()).value).message.content;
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
