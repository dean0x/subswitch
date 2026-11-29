// Follow the same relay path as Claude Code. The parent delegates once, then returns the child answer.
import { readdir } from "node:fs/promises";
import { readBoundedBody } from "../../src/provider-transport.ts";

const [step, prompt] = process.argv.slice(2);
const base = process.env.ANTHROPIC_BASE_URL;
const auth = process.env.ANTHROPIC_AUTH_TOKEN;
const files = await readdir(".");
if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(base ?? "") || !auth || files.length !== 1 || files[0] !== "package.json") process.exit(2);

const turn = async messages => {
  const signal = AbortSignal.timeout(5000);
  const res = await fetch(`${base}/v1/messages`, {
    method: "POST", signal, redirect: "error",
    headers: { "content-type": "application/json", authorization: `Bearer ${auth}` },
    body: JSON.stringify({ model: "claude-opus-5-5", max_tokens: 256, messages }),
  });
  const body = await readBoundedBody(res.body, 64 * 1024, signal);
  return res.ok && body.complete && !body.truncated ? JSON.parse(body.text).content?.[0] : undefined;
};

try {
  const messages = [{ role: "user", content: prompt }];
  const first = await turn(messages);
  let result = first;
  if (step === "subagent") {
    if (first?.type !== "tool_use" || first.name !== "Agent" || first.input?.subagent_type !== "redirect_probe") process.exit(1);
    const child = await turn([{ role: "user", content: first.input.prompt }]);
    if (child?.type !== "text") process.exit(1);
    result = await turn([...messages, { role: "assistant", content: [first] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: first.id, content: child.text }] }]);
  }
  if (result?.type !== "text") process.exit(1);
  process.stdout.write(JSON.stringify({ is_error: false, result: result.text }));
} catch { process.exitCode = 1; }
