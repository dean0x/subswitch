import assert from "node:assert/strict";
import { lstat, readdir, readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { it } from "node:test";
import { GROK_GUARD_PATH } from "../../src/grok-contract.js";
import { GROK_ERRORS } from "../../src/grok-errors.js";
import { GROK_EVENT_HEADER, GROK_GUARD_HEADER, grokGuardFiles } from "../../src/grok-guard.js";
import { GROK_MCP_PATH } from "../../src/grok-leg.js";
import { grokRelay, requestsOf, startsOf, textOf, toolRequest, user } from "../helpers/grok-relay-fixture.js";

it("with enabled false, a message, a token count and an oversized body get the same local reply and no program starts", async t => {
  const f = await grokRelay(t, { settings: { enabled: false }, limits: { maxBufferedBodyBytes: 4_096 } });
  for (const [extra, count] of [[{}, false], [{}, true], [{ padding: "x".repeat(8_192) }, false]] as const) {
    const reply = await f.post(extra, { count });
    assert.deepEqual([reply.status, reply.error], [400, GROK_ERRORS.route_off.text]);
  }
  assert.deepEqual(await f.records(), []);
});

it("with no block, a grok: request reaches the program", async t => {
  const f = await grokRelay(t, { noBlock: true });
  const reply = await f.post();
  assert.deepEqual([reply.status, textOf(reply)], [200, "Sample reply"]);
  assert.equal(requestsOf(await f.records(), "session/prompt").length, 1);
});

it("gives a turn with no block the start arguments, environment and control files of a turn with a block", async t => {
  const without = await startShape(await grokRelay(t, { noBlock: true }));
  const withBlock = await startShape(await grokRelay(t));
  assert.ok(without.starts.length > 1 && without.files.length > 1, "The turn gave no start or no file");
  assert.deepEqual(without.starts, withBlock.starts);
  assert.ok(JSON.stringify(without.files) === JSON.stringify(withBlock.files), "The control files differ");
});

it("refuses a name of another form after grok: with no start", async t => {
  const f = await grokRelay(t);
  for (const id of ["grok:claude-opus-5-5", "grok:gpt-6.2-sol", "grok:Grok-4.7", "grok:", `grok:grok-4${"a".repeat(300)}`]) {
    const reply = await f.post({}, { id });
    assert.equal(reply.status, 400, id);
  }
  assert.deepEqual(await f.records(), []);
});

it("answers a signed-out program with the sign-in text, repeats it with no start, and then recovers", async t => {
  const f = await grokRelay(t, { fake: { signedOut: true } });
  const first = await f.post();
  assert.deepEqual([first.status, first.error], [401, GROK_ERRORS.grok_not_signed_in.text]);
  const starts = startsOf(await f.records()).length;
  assert.equal(requestsOf(await f.records(), "session/new").length, 0);
  f.advance(29_000);
  assert.deepEqual([(await f.post()).status, startsOf(await f.records()).length], [401, starts]);
  await f.signIn();
  f.advance(2_000);
  const after = await f.post();
  assert.deepEqual([after.status, textOf(after)], [200, "Sample reply"]);
});

/**
 * The starts of one turn and the files of its chat folder. The folder of the test, the port, the name of
 * the chat folder and the secrets differ between two relays, so each gets a fixed name.
 */
const startShape = async (f: Awaited<ReturnType<typeof grokRelay>>) => {
  assert.equal((await f.post()).status, 200);
  const records = await f.records();
  const session = requestsOf(records, "session/new").at(-1);
  const chat = dirname((session?.["params"] as { cwd: string }).cwd);
  const secrets: string[] = [];
  const files: (readonly [string, number, string])[] = [];
  for (const name of (await readdir(chat, { recursive: true })).sort()) {
    const path = join(chat, name), stat = await lstat(path);
    // The owner record holds the process number and the start time of its program.
    const content = stat.isFile() && name !== "acp-owner" ? await readFile(path, "utf8") : "";
    secrets.push(...[...content.matchAll(/^header = "[^:"]+: ([^"]+)"$/gmu)].map(match => match[1] ?? ""));
    if (name.endsWith(grokGuardFiles("").reply)) secrets.push(content.trim());
    files.push([relative(chat, path), stat.mode & 0o777, content]);
  }
  const fixed = (value: string): string => secrets.filter(secret => secret !== "")
    .reduce((text, secret) => text.replaceAll(secret, "<secret>"), value)
    .replaceAll(chat, "<chat>").replaceAll(f.dir, "<dir>").replaceAll(`127.0.0.1:${f.port}`, "127.0.0.1:<port>")
    .replaceAll(`/${f.port}/`, "/<port>/");
  return {
    starts: records.filter(record => record.kind === "start")
      .map(record => fixed(JSON.stringify([record["args"], record["env"], record["cwd"]])))
      // Each command folder has a new name.
      .map(text => text.replace(/commands\/[^/"]+/gu, "commands/<folder>")),
    files: files.map(([name, mode, content]) => [name, mode, fixed(content)] as const),
  };
};

/** The form of a token and of a path below a home folder. Neither is a real value. */
const SECRET_TEXT = `${"xai"}-${"A1b2".repeat(8)} at /Users/someone/.grok/auth.json`;

it("keeps the text of a program error out of the reply and the log", async t => {
  const f = await grokRelay(t, { fake: { turns: [[{ do: "fail", code: -32_603, message: SECRET_TEXT }]] } });
  const reply = await f.post();
  assert.deepEqual([reply.status, reply.error], [GROK_ERRORS.grok_error.status, GROK_ERRORS.grok_error.text]);
  assert.ok(!f.logs.join("\n").includes("A1b2") && !f.logs.join("\n").includes("/Users/someone"));
});

it("keeps keys, tool input and unproven tool names out of the log and out of a refused hook reply", async t => {
  const input = { path: "private-input-marker" };
  const f = await grokRelay(t, { fake: { turns: [[{ do: "own", name: "private_tool_marker", input },
    { do: "call", tool: "Read", input }]] } });
  const first = await f.post(toolRequest);
  assert.equal(first.stop, "tool_use");
  const keys = await f.guardKeys();
  const refused = await f.fetch(GROK_GUARD_PATH, { method: "POST",
    headers: { [GROK_GUARD_HEADER]: keys[0] ?? "", [GROK_EVENT_HEADER]: "PreToolUse" },
    body: JSON.stringify({ toolName: "private_tool_marker", toolInput: input }) });
  const shown = `${await refused.text()}\n${f.logs.join("\n")}`;
  assert.ok(shown.startsWith("refused\n"), "The guard gave no refusal");
  for (const text of [...keys, "private-input-marker", "private_tool_marker"]) assert.ok(!shown.includes(text), "A private value is shown");
});

it("gives no answer to a guard or bridge request that no chat owns", async t => {
  const f = await grokRelay(t);
  for (const path of [GROK_GUARD_PATH, GROK_MCP_PATH]) {
    const response = await f.fetch(path, { method: "POST", body: "{}" });
    assert.equal(response.status, 404, path);
    await response.arrayBuffer();
  }
  assert.deepEqual(await f.records(), []);
  assert.ok(f.logs.some(line => line.includes("route=grok_guard")) && f.logs.some(line => line.includes("route=grok_mcp")));
});

it("asks for a restart for a new limit of a started route, and not for a turn off and on", async t => {
  const f = await grokRelay(t, { fake: { turns: [[{ do: "say", text: "one" }]] } });
  const asked = () => f.logs.filter(line => line.includes("config_restart_required")).length;
  const again = () => f.later({ messages: [user("again")] });
  assert.equal((await f.post()).status, 200);
  await f.writeUser({ maxPromptBytes: 65_536 });
  assert.equal((await again()).status, 200);
  assert.equal(asked(), 1);
  await f.writeUser({ enabled: false });
  assert.equal((await again()).status, 400);
  await f.writeUser({ maxPromptBytes: 65_536 });
  const on = await f.later({ messages: [user("new chat")] });
  assert.deepEqual([on.status, textOf(on)], [200, "one"]);
  assert.equal(asked(), 1);
});

it("stops the live processes on a reload with enabled false, and turns the route off", async t => {
  const f = await grokRelay(t, { fake: { turns: [[{ do: "say", text: "one" }]] } });
  assert.equal((await f.post()).status, 200);
  await f.writeUser({ enabled: false });
  const off = await f.later({ messages: [user("again")] });
  assert.deepEqual([off.status, off.error], [400, GROK_ERRORS.route_off.text]);
  for (let i = 0; i < 200 && f.programs.some(child => child.exitCode === null && child.signalCode === null); i++) await wait(25);
  assert.deepEqual(f.programs.map(child => child.exitCode !== null || child.signalCode !== null), [true]);
});
