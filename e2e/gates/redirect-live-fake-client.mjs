// Exercise the relay with one client, a local title and count, and a full Agent exchange.
import { readdir } from "node:fs/promises";
import { readBoundedBody } from "../../src/provider-transport.ts";

const [mainPrompt, agentPrompt, scenario] = process.argv.slice(2);
const base = process.env.ANTHROPIC_BASE_URL;
const auth = process.env.ANTHROPIC_AUTH_TOKEN;
const files = await readdir(".");
if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(base ?? "") || !auth || files.length !== 1 || files[0] !== "package.json") process.exit(2);
if (scenario === "unknown-option") {
  process.stderr.write("error: unknown option '--max-turns'\n");
  process.exit(1);
}

const model = "claude-opus-5-5";
const auxModel = "claude-haiku-4-5";
const tools = [{ name: "Agent", description: "Start one subagent.", input_schema: { type: "object", properties: {
  subagent_type: { type: "string" }, description: { type: "string" }, prompt: { type: "string" },
} } }];
const mainBody = { model, max_tokens: 256, system: [{ type: "text", text: "Dry main system prompt." }], tools };
const user = content => ({ role: "user", content });

const request = async (path, body) => {
  const signal = AbortSignal.timeout(5000);
  const res = await fetch(`${base}${path}`, { method: "POST", signal, redirect: "error",
    headers: { "content-type": "application/json", authorization: `Bearer ${auth}` }, body: JSON.stringify(body) });
  const data = await readBoundedBody(res.body, 64 * 1024, signal);
  return { status: res.status, body: data.complete && !data.truncated ? JSON.parse(data.text) : undefined };
};
const turn = async body => {
  const result = await request("/v1/messages", body);
  return result.status === 200 ? result.body?.content?.[0] : undefined;
};

try {
  const auxBody = { model: auxModel, max_tokens: 8, messages: [user("Title")] };
  const count = await request("/v1/messages/count_tokens", auxBody);
  if (count.status !== 200 || count.body?.input_tokens !== 1 || (await turn(auxBody))?.type !== "text") process.exit(1);

  // Claude Code adds its own reminder blocks to user turns, and an agentId note to the Agent result.
  const reminder = text => `<system-reminder>\n${text}\n</system-reminder>`;
  const mainMessage = user([{ type: "text", text: reminder("Dry agent list.") }, { type: "text", text: mainPrompt }]);
  const extraMessage = user("Extra message.");
  // Claude Code also sends a later system message after the prompt.
  const later = { role: scenario === "developer-role" ? "developer" : "system", content: "Dry later instruction." };
  const mainMessages = scenario === "extra-main-message" ? [mainMessage, extraMessage, later] : [mainMessage, later];
  const first = await turn({ ...mainBody, messages: mainMessages });
  if (first?.type !== "tool_use" || first.name !== "Agent" || first.input?.subagent_type !== "redirect_probe" ||
    first.input.prompt !== agentPrompt) process.exit(1);
  const child = await turn({ model, max_tokens: 256, system: [{ type: "text", text: "Dry subagent system message." }],
    messages: [user(`${reminder("Dry context.")}\n\n${first.input.prompt}`)] });
  if (child?.type !== "text") process.exit(1);
  const resultBlocks = [{ type: "tool_result", tool_use_id: first.id, content: [{ type: "text", text: child.text },
    { type: "text", text: "agentId: a0dry (internal ID, not shown to the user)" }] }, { type: "text", text: reminder("Dry reminder.") }];
  if (scenario === "extra-result") resultBlocks.push({ type: "tool_result", tool_use_id: "call_extra", content: "Extra result." });
  if (scenario === "extra-text") resultBlocks.push({ type: "text", text: "Extra text." });
  const history = scenario === "extra-continuation-message" ? [mainMessage, extraMessage, later] : [mainMessage, later];
  const continuation = { ...mainBody, messages: [...history, { role: "assistant", content: [first] }, user(resultBlocks)] };
  const final = await turn(continuation);
  if (final?.type !== "text") process.exit(1);

  if (scenario === "cap") {
    for (let n = 4; n <= 7; n += 1) {
      const next = await request("/v1/messages", { ...continuation, max_tokens: n });
      if (n < 7 && next.status !== 200) process.exit(1);
      if (n === 7 && (next.status !== 429 ||
        !next.body?.error?.message?.includes("The redirect probe reached its Codex request limit."))) process.exit(1);
    }
  }
  process.stdout.write(JSON.stringify({ is_error: false, result: final.text }));
} catch { process.exitCode = 1; }
