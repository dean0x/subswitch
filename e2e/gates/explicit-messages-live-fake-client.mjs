import { readFile, readdir, realpath } from "node:fs/promises";
import { readBoundedBody } from "../../src/provider-transport.ts";

const [model, prompt, scenario] = process.argv.slice(2);
const base = process.env.ANTHROPIC_BASE_URL;
const auth = process.env.ANTHROPIC_AUTH_TOKEN;
const files = await readdir(".");
if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(base ?? "") || !auth || files.length !== 1 || files[0] !== "package.json") process.exit(2);
const filePath = await realpath("package.json");
const read = async () => (await readFile(filePath, "utf8")).trimEnd();
const settings = { model, max_tokens: Number(process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS), stream: true,
  thinking: { type: "adaptive" }, tools: [{ name: "Read", input_schema: { type: "object" } }] };
const user = content => ({ role: "user", content });
const history = [user([{ type: "text", text: "<system-reminder>Dry client context.</system-reminder>" },
  { type: "text", text: scenario === "extra-prompt-text" ? `${prompt} Extra text.` : prompt }]),
{ role: "system", content: "Dry later instruction." }];
const continuation = (call, value) => [...history, { role: "assistant", content: [call] },
  user([{ type: "tool_result", tool_use_id: call.id, content: [{ type: "text", text: value }] }])];

const request = async messages => {
  const signal = AbortSignal.timeout(5000);
  const response = await fetch(`${base}/v1/messages`, { method: "POST", signal, redirect: "error",
    headers: { "content-type": "application/json", authorization: `Bearer ${auth}`, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ ...settings, messages }) });
  const body = await readBoundedBody(response.body, 64 * 1024, signal);
  if (!body.complete || body.truncated || response.status !== 200) return { status: response.status };
  let start;
  let input = "";
  let text = "";
  for (const line of body.text.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const event = JSON.parse(line.slice(6));
    if (event.type === "content_block_start") start = event.content_block;
    if (event.delta?.type === "input_json_delta") input += event.delta.partial_json;
    if (event.delta?.type === "text_delta") text += event.delta.text;
  }
  const call = start?.type === "tool_use" ? { ...start, input: input === "" ? start.input : JSON.parse(input) } : undefined;
  return { status: response.status, call, text };
};

const report = (is_error, result) => process.stdout.write(JSON.stringify({ is_error, result }));
try {
  if (scenario === "cap") {
    for (let index = 0; index < 5; index += 1) {
      if ((await request(history)).status !== (index < 4 ? 200 : 429)) process.exit(1);
    }
    report(true, "Probe request cap.");
  } else if (scenario === "wrong-path" || scenario === "wrong-value" || scenario === "oversize-result") {
    const call = { type: "tool_use", id: "toolu_probe", name: "Read",
      input: { file_path: scenario === "wrong-path" ? `${filePath}.wrong` : filePath } };
    const file = await read();
    let value = file;
    if (scenario === "oversize-result") value += "x".repeat(2048);
    if (scenario === "wrong-value") value = "wrong value";
    if ((await request(continuation(call, value))).status !== 502) process.exit(1);
    report(true, "Probe request refused.");
  } else {
    const first = await request(scenario === "shape" ? [...history, ...Array.from({ length: 5 }, () => ({ role: "system", content: "Dry extra entry." }))]
      : history);
    if (first.status !== 200) report(true, `API error ${first.status}`);
    else if (first.call?.name !== "Read" || first.call.input?.file_path !== filePath) process.exitCode = 1;
    else {
      const final = await request(continuation(first.call, `     1\t${await read()}`));
      report(final.status !== 200, final.status === 200 ? final.text : `API error ${final.status}`);
    }
  }
} catch { process.exitCode = 1; }
