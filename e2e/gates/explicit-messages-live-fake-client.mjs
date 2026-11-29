import { readFile, readdir, realpath } from "node:fs/promises";
import { readBoundedBody } from "../../src/provider-transport.ts";

const [model, prompt, scenario, port, outputLimit] = process.argv.slice(2);
const auth = process.env.PROBE_RELAY_TOKEN;
const files = await readdir(".");
if (!/^[1-9]\d{0,4}$/.test(port ?? "") || Number(port) > 65535 || port === "4141" ||
    !auth || files.length !== 1 || files[0] !== "package.json") process.exit(2);
const base = `http://127.0.0.1:${port}`;
const filePath = await realpath("package.json");
const read = async () => (await readFile(filePath, "utf8")).trimEnd();
const settings = { model, max_tokens: Number(outputLimit) + (scenario === "oversize-output" ? 1 : 0), stream: true,
  thinking: { type: "adaptive" }, tools: [{ name: "Read", input_schema: { type: "object" } }] };
const user = content => ({ role: "user", content });
const reminder = scenario === "oversize-user" ? "x".repeat(64 * 1024) : "Dry client context.";
const history = [user([{ type: "text", text: `<system-reminder>${reminder}</system-reminder>` },
  { type: "text", text: scenario === "extra-prompt-text" ? `${prompt} Extra text.` : prompt }]),
{ role: "system", content: scenario === "oversize-system" ? "x".repeat(32 * 1024 + 1) : "Dry later instruction." }];
const continuation = (call, value) => [...(scenario === "missing-later-system" ? history.slice(0, 1) : history),
  { role: "assistant", content: [call] },
  user([{ type: "tool_result", tool_use_id: call.id, content: [{ type: "text", text: value }] }])];

const request = async messages => {
  const signal = AbortSignal.timeout(5000);
  const response = await fetch(`${base}/v1/messages`, { method: "POST", signal, redirect: "error",
    headers: { "content-type": "application/json", ...(scenario === "relay-auth" ? {} : { authorization: `Bearer ${auth}` }),
      "anthropic-version": "2023-06-01" },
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
    const value = scenario === "wrong-value" ? "wrong value" : await read();
    if ((await request(continuation(call, value))).status !== 502) process.exit(1);
    report(true, "Probe request refused.");
  } else {
    const first = await request(scenario === "shape" ? [...history, ...Array.from({ length: 5 }, () => ({ role: "system", content: "Dry extra entry." }))]
      : history);
    if (scenario === "repeat-after-refusal") {
      if (first.status !== 502 || (await request(history)).status !== 502) process.exit(1);
      report(true, `API error ${first.status}`);
    } else if (first.status !== 200) report(true, `API error ${first.status}`);
    else if (first.call?.name !== "Read" || first.call.input?.file_path !== filePath) process.exitCode = 1;
    else {
      const final = await request(continuation(first.call, `     1\t${await read()}`));
      report(final.status !== 200, final.status === 200 ? final.text : `API error ${final.status}`);
    }
  }
} catch { process.exitCode = 1; }
