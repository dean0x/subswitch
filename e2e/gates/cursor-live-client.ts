import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { CURSOR_ERRORS } from "../../src/cursor-errors.js";
import { toAnthropicErrorBody } from "../../src/errors.js";
import { readCapped } from "./live-gate.js";

export const STEPS = ["plain_stream", "tool_round_trip", "paid_refusal"] as const;
export type Step = (typeof STEPS)[number];
export const RUN_TIMEOUT_MS = 90_000;
const REPLY_LIMIT = 256 * 1024;
const POOL_ID = "composer-2.5";
export const PAID_MODEL = "cursor:grok-4.7-high";
export const PLAIN_ASK = "Reply with the single word ready.";
export const TOOL_ASK = "Call Read with path ./package.json. Then reply with the exact tool result.";
export const RESUME_ASK = "Reply with the exact tool result and nothing else.";
const FILE = "./package.json";
const READ_TOOL = { name: "Read", description: "Return the name field from ./package.json only.",
  input_schema: { type: "object", properties: { path: { const: FILE } }, required: ["path"], additionalProperties: false } };
const use = z.looseObject({ type: z.literal("tool_use"), id: z.string().regex(/^toolu_[a-f0-9]{32}$/),
  name: z.literal("Read"), input: z.strictObject({ path: z.literal(FILE) }) });
const text = z.looseObject({ type: z.literal("text"), text: z.string() });
const message = z.looseObject({ id: z.string().regex(/^msg_cursor_[a-f0-9]{32}$/), type: z.literal("message"), model: z.literal(POOL_ID) });
const toolReply = message.extend({ content: z.tuple([use]), stop_reason: z.literal("tool_use") });
const textReply = message.extend({ content: z.tuple([text]), stop_reason: z.literal("end_turn") });
const packageName = z.object({ name: z.string().min(1).max(128).regex(/^[a-z0-9-]+$/) });
const end = z.looseObject({ type: z.literal("message_delta"), delta: z.looseObject({ stop_reason: z.literal("end_turn") }) });
const textDelta = z.looseObject({ type: z.literal("content_block_delta"), delta: text.extend({ type: z.literal("text_delta") }) });
const start = z.looseObject({ type: z.literal("message_start"), message });
const stop = z.looseObject({ type: z.literal("message_stop") });
const blockBoundary = z.looseObject({ type: z.enum(["content_block_start", "content_block_stop"]) });
const user = (content: unknown) => ({ role: "user", content });
const request = (content: string) => ({ model: `cursor:${POOL_ID}`, max_tokens: 128, messages: [user(content)] });

const parse = (value: string): unknown => JSON.parse(value);
const plainPassed = (type: string | null, body: string): boolean => {
  if (!type?.startsWith("text/event-stream")) return false;
  const events = body.split("\n").filter((line) => line.startsWith("data: ")).map((line) => parse(line.slice(6)));
  if (!start.safeParse(events[0]).success || !stop.safeParse(events.at(-1)).success || !end.safeParse(events.at(-2)).success) return false;
  const words: string[] = [];
  for (const event of events.slice(1, -2)) {
    const delta = textDelta.safeParse(event);
    if (delta.success) words.push(delta.data.delta.text);
    else if (!blockBoundary.safeParse(event).success) return false;
  }
  return words.join("").trim() === "ready";
};

type Send = (body: object) => Promise<Response>;
const roundTrip = async (send: Send): Promise<boolean> => {
  const payload = { ...request(TOOL_ASK), tools: [READ_TOOL] };
  const response = await send(payload);
  const raw = await readCapped(response, REPLY_LIMIT);
  if (!response.ok) return false;
  const first = toolReply.safeParse(parse(raw));
  if (!first.success) return false;
  // The allow rule validates the call above. Read only the fixed file in the isolated cwd.
  const pkg = packageName.safeParse(parse(await readFile(FILE, "utf8")));
  if (!pkg.success) return false;
  const [call] = first.data.content;
  const resumed = await send({ ...payload, messages: [...payload.messages,
    { role: "assistant", content: [call] }, user([{ type: "tool_result", tool_use_id: call.id, content: pkg.data.name },
      { type: "text", text: RESUME_ASK }])], });
  const reply = await readCapped(resumed, REPLY_LIMIT);
  if (!resumed.ok) return false;
  const final = textReply.safeParse(parse(reply));
  return final.success && final.data.content[0].text.trim() === pkg.data.name;
};

const runStep = async (step: Step, send: Send): Promise<boolean> => {
  switch (step) {
    case "plain_stream": {
      const response = await send({ ...request(PLAIN_ASK), stream: true });
      return response.ok && plainPassed(response.headers.get("content-type"), await readCapped(response, REPLY_LIMIT));
    }
    case "tool_round_trip": return roundTrip(send);
    case "paid_refusal": {
      const response = await send({ ...request(PLAIN_ASK), model: PAID_MODEL });
      const failure = CURSOR_ERRORS.not_in_pool;
      return response.status === failure.status && response.headers.get("x-should-retry") === "false" &&
        await readCapped(response, REPLY_LIMIT) === toAnthropicErrorBody(failure.type, failure.text);
    }
    default: {
      const invalid: never = step;
      void invalid;
      return false;
    }
  }
};

/** This client implements the Claude Messages calls in a fixed order, without native client retries. */
async function main(args: readonly string[]): Promise<number> {
  const port = Number(args[0]);
  const step = STEPS.find((value) => value === args[1]);
  const admission = process.env["SUBSWITCH_PROBE_ADMISSION"];
  if (args.length !== 2 || !Number.isInteger(port) || port < 1 || port > 65_535 || step === undefined || admission === undefined) return 1;
  try {
    const passed = await runStep(step, (body) => fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(RUN_TIMEOUT_MS + 5_000),
      headers: { "content-type": "application/json", "x-subswitch-probe": admission }, body: JSON.stringify(body),
    }));
    return passed ? 0 : 1;
  } catch {
    return 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
