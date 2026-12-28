/**
 * The program takes a prompt that starts with "/" as its own command, so no model sees it. A user text must never
 * start a prompt.
 */
import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { callsOf, failedWith, grokRelay, idOf, next, relay, requestsOf, results, textOf, toolRequest, toolResult, user,
  read, type GrokRelay } from "../helpers/grok-relay-fixture.js";

const PREFACE = "The conversation continues with the text below:\n";
const seen = [{ do: "say", text: "seen" }] as const;
const block = (text: string) => ({ type: "text", text });
const context = block("<system-reminder>\nAttached context\n</system-reminder>");

/** The text of the newest prompt that the program got. */
const lastPrompt = async (f: GrokRelay): Promise<string> => {
  const params = requestsOf(await f.records(), "session/prompt").at(-1)?.["params"] as { prompt: { text: string }[] };
  assert.equal(params.prompt.length, 1);
  return params.prompt[0]?.text ?? "";
};

const later: readonly (readonly [string, string | readonly object[], string])[] = [
  ["a command name of the program", "/context", "/context"],
  ["a name that the program does not list", "/no-such-name with words", "/no-such-name with words"],
  ["a line break before the slash", "\n/compact", "\n/compact"],
  ["spaces and a tab before the slash", "  \t/context", "  \t/context"],
  ["a slash after a line break", "hello\n/context", "hello\n/context"],
  ["a context block after the text", [block("/context"), context], `/context\n${context.text}`],
  ["a context block before the text", [context, block("/context")], `${context.text}\n/context`],
  ["an empty context block before the text", [block(""), block("/context")], "\n/context"],
];
for (const [label, content, typed] of later) {
  it(`gives the model a later message with ${label}, as the user typed it`, async (t: TestContext) => {
    const f = await relay(t, [seen]);
    const first = await f.post();
    const reply = await f.post({ messages: next([user("hello")], first, content) });
    assert.deepEqual([reply.status, textOf(reply)], [200, "seen"]);
    assert.equal(await lastPrompt(f), `${PREFACE}${typed}`);
  });
}

it("gives the model each later message of a chat that starts with a slash", async t => {
  const f = await relay(t, [seen]);
  let history: object[] = [user("hello")];
  let reply = await f.post();
  for (const typed of ["/context", "/compact"]) {
    history = next(history, reply, typed);
    reply = await f.post({ messages: history });
    assert.deepEqual([reply.status, textOf(reply), await lastPrompt(f)], [200, "seen", `${PREFACE}${typed}`]);
  }
  assert.equal(requestsOf(await f.records(), "session/new").length, 1);
});

for (const [label, extra] of [["with tools", toolRequest], ["without tools", {}]] as const) {
  it(`gives the model the first message of a chat ${label} that starts with a slash`, async t => {
    const f = await relay(t, [seen]);
    const reply = await f.post({ ...extra, messages: [user("/context")] });
    assert.deepEqual([reply.status, textOf(reply)], [200, "seen"]);
    const prompt = await lastPrompt(f);
    assert.ok(!prompt.trimStart().startsWith("/"));
    assert.ok(prompt.endsWith(`\n${JSON.stringify({ role: "user", type: "text", text: "/context" })}`), prompt);
  });
}

it("gives the program a tool result and the text after it with their slashes", async t => {
  const f = await relay(t, [[read, { do: "say", text: " done" }]]);
  const first = await f.post(toolRequest);
  const reply = await f.post({ ...toolRequest,
    messages: next([user("hello")], first, [toolResult(idOf(first), "/context\n /compact"), block("/context")]) });
  assert.equal(textOf(reply), "/context\n /compact done");
  assert.equal(callsOf(reply).length, 0);
  assert.deepEqual((results(await f.records())[0]?.["result"] as { content: unknown }).content,
    [block("/context\n /compact"), block("Additional user text follows:\n/context")]);
});

it("counts the text before a later message in the prompt size limit", async t => {
  const limit = 4096;
  const f = await grokRelay(t, { fake: { turns: [seen] }, settings: { maxPromptBytes: limit } });
  const first = await f.post();
  const fits = "x".repeat(limit - Buffer.byteLength(PREFACE));
  failedWith(await f.post({ messages: next([user("hello")], first, `${fits}x`) }), "prompt_too_large");
  const reply = await f.post({ messages: next([user("hello")], first, fits) });
  assert.deepEqual([reply.status, textOf(reply)], [200, "seen"]);
  assert.equal(Buffer.byteLength(await lastPrompt(f)), limit);
});
