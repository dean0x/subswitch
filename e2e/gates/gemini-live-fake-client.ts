// Run the fake client only through a loopback action ingress.
import { readFile, readdir } from "node:fs/promises";
import { z } from "zod";
import { readBoundedBody } from "../../src/provider-transport.js";
import { MAX_MODELS, ModelSchema, PROBE_BYTES } from "./gemini-live-caps.js";

const ToolCall = z.object({ type: z.literal("tool_use"), id: z.string(), name: z.literal("Read"),
  input: z.strictObject({ file_path: z.literal("package.json") }) });
const Message = z.object({ model: ModelSchema, content: z.array(z.unknown()) });
const args = z.tuple([z.string().regex(/^\d{1,5}$/), z.string()]).rest(ModelSchema);

async function run(): Promise<number> {
  const files = await readdir(".");
  if (files.length !== 1 || files[0] !== "package.json") return 2;
  const parsed = args.safeParse(process.argv.slice(2));
  if (!parsed.success) return 2;
  const [port, expected, ...models] = parsed.data;
  if (models.length < 1 || models.length > MAX_MODELS) return 2;
  const base = URL.parse(process.env["ANTHROPIC_BASE_URL"] ?? "");
  if (base === null || base.origin !== `http://127.0.0.1:${port}` || base.username !== "" || base.password !== "" ||
    base.search !== "" || base.hash !== "" || !/^\/__subswitch\/action\/[a-f0-9-]{36}\/ingress$/.test(base.pathname)) return 2;
  const signal = AbortSignal.timeout(30_000);
  const contents = await readFile("package.json", "utf8");
  const file = z.object({ name: z.string() }).safeParse(JSON.parse(contents));
  if (!file.success) return 2;
  const send = async (model: string, messages: unknown[]) => {
    const response = await fetch(new URL(`${base.pathname}/v1/messages`, base), {
      method: "POST", redirect: "error", signal,
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model, max_tokens: 32, stream: false, messages: [...messages, {
        role: "system", content: [{ type: "text", text: "Test agent instructions.", cache_control: { type: "ephemeral" } }],
      }], tools: [{ name: "Read", input_schema: { type: "object", properties: { file_path: { type: "string" } } } }] }),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { kind: "error_reply" } as const;
    }
    const reply = await readBoundedBody(response.body, PROBE_BYTES, signal);
    const message = reply.complete ? Message.safeParse(JSON.parse(reply.text)).data : undefined;
    return { kind: "message", message: message?.model === model ? message : undefined } as const;
  };
  for (const model of models) {
    const ask = { role: "user", content: "Read package.json once and reply with its name field only." };
    const first = await send(model, [ask]);
    const call = ToolCall.safeParse(first.kind === "message" ? first.message?.content[0] : undefined);
    if (!call.success) return 1;
    const next = await send(model, [ask, { role: "assistant", content: [call.data] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: call.data.id,
        content: [{ type: "text", text: `1\t${contents}` }] }] }]);
    // Let the action complete so the check can record a model error as a model error.
    if (next.kind === "error_reply") continue;
    const text = z.object({ type: z.literal("text"), text: z.literal(expected) }).safeParse(next.message?.content[0]);
    if (!text.success) return 1;
  }
  return 0;
}

process.exit(await run().catch(() => 1));
