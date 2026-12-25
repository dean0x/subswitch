import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { it } from "node:test";
import { z } from "zod";

const fixture = new URL("../fixtures/devin-client-forms.json", import.meta.url);
const reminder = "<system-reminder><masked></system-reminder>";
const interrupt = "[Request interrupted by user for tool use]";
const text = z.strictObject({ type: z.literal("text"), text: z.enum(["<masked>", reminder, interrupt]) });
const result = z.strictObject({ type: z.literal("tool_result"), content: z.array(z.strictObject({
  type: z.literal("text"), text: z.string().max(700).regex(/^(?:<masked>|The user doesn't want to proceed with this tool use\. [A-Za-z_',.(): ]+\n\n<system-reminder><masked><\/system-reminder>)$/u),
})) });
const block = z.union([text, z.strictObject({ type: z.literal("tool_use") }), result]);
const messages = z.array(z.strictObject({ role: z.enum(["user", "assistant", "system"]), content: z.array(block).min(1) })).min(1);
const schema = z.strictObject({ version: z.string().regex(/^\d+\.\d+\.\d+$/u),
  after409: z.strictObject({ lateOnly: messages, followUp: messages }),
  afterInterrupt: messages,
  afterSseError: z.strictObject({ first: messages, repeat: messages }) });

it("records only the version and masked message shapes from the three client runs", () => {
  assert.ok(existsSync(fixture), "The real client capture is absent");
  const value: unknown = JSON.parse(readFileSync(fixture, "utf8"));
  const parsed = schema.safeParse(value);
  assert.ok(parsed.success, "The capture does not match the allowed shape");
  const { after409, afterInterrupt, afterSseError } = parsed.data;
  for (const form of [after409.lateOnly, after409.followUp, afterInterrupt]) {
    assert.deepEqual(form.map(({ role }) => role), ["user", "assistant", "user"]);
    assert.deepEqual(form[1]?.content, [{ type: "tool_use" }]);
    assert.ok(form[0]?.content.some(part => part.type === "text" && part.text === reminder));
  }
  const masked = { type: "text", text: "<masked>" };
  const toolResult = { type: "tool_result", content: [masked] };
  assert.deepEqual(after409.lateOnly.at(-1)?.content, [toolResult]);
  assert.deepEqual(after409.followUp.at(-1)?.content, [toolResult, masked]);
  const [interruptedResult, ...tail] = afterInterrupt.at(-1)?.content ?? [];
  assert.ok(interruptedResult?.type === "tool_result");
  assert.equal(interruptedResult.content.length, 1);
  assert.match(interruptedResult.content[0]?.text ?? "", /this call was stopped while running, not refused before it ran\./u);
  assert.deepEqual(tail, [{ type: "text", text: interrupt }, masked]);
  assert.deepEqual(afterSseError.first.map(({ role }) => role), ["user"]);
  assert.ok(afterSseError.first[0]?.content.every(part => part.type === "text"));
  assert.deepEqual(afterSseError.repeat, afterSseError.first);
});
