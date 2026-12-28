import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import { it, type TestContext } from "node:test";
import { GROK_GUARD_PATH, GROK_OWN_TOOL_NAMES } from "../../src/grok-contract.js";
import { GROK_EVENT_HEADER, GROK_GUARD_HEADER, type GrokGuardRecord } from "../../src/grok-guard.js";
import { GROK_EVENTS } from "../../src/provider-events.js";
import { post, serveGuard, type Post } from "../helpers/grok-guard-server.js";

const BRIDGE = "ssabcdefghijklmnop";
const OTHER = "ssqrstuvwxyz234567";
const BASH = `${BRIDGE}__Bash`;

const chat = async (t: TestContext, { tools = ["Bash", "Read"], maxHeldCalls = 4, arm = true } = {}) => {
  const served = await serveGuard(t);
  const record = served.guard.record(BRIDGE, maxHeldCalls);
  assert.deepEqual(record.open(tools), { ok: true, value: undefined });
  if (arm) record.arm();
  const send = (body: string, more: Partial<Post> = {}) =>
    post(served.port, { secret: record.keys.secret, event: "PreToolUse", body, ...more });
  const ask = (toolName: unknown, toolInput: unknown, more: object = {}) =>
    send(JSON.stringify({ hookEventName: "pre_tool_use", toolName, toolInput, ...more }));
  return { ...served, record, send, ask };
};

const wrapped = (input: unknown, name = BASH) => ({ tool_name: name, tool_input: input });
const allowed = (record: GrokGuardRecord, reply: { status: number; text: string }) =>
  reply.status === 200 && reply.text === record.keys.replyValue;
const refused = (record: GrokGuardRecord, reply: { status: number; text: string }, label: string, status = 200) => {
  assert.deepEqual(reply, { status, text: "refused" }, label);
  assert.ok(!reply.text.includes(record.keys.replyValue), label);
};

it("allows an offered client tool in the wrapper form and stores its input for one use", async (t) => {
  const { record, ask } = await chat(t);
  assert.ok(allowed(record, await ask(BASH, wrapped({ command: "true" }))), "The call must pass");
  assert.equal(record.take("Bash", { command: "true" }), true);
});

it("TP-19 refuses each own tool name, an unknown name and Execute", async (t) => {
  const { record, ask } = await chat(t);
  for (const name of [...GROK_OWN_TOOL_NAMES, "web_search", "web_fetch", "x_search", "Execute", "search_tool", "new_tool",
    "mine__read", "Bash", "GetDynamicTools2", ""]) {
    refused(record, await ask(name, {}), name);
  }
});

it("TP-19 refuses use_tool and CallDynamicTool in each form", async (t) => {
  const { record, ask } = await chat(t);
  for (const name of ["use_tool", "CallDynamicTool"]) {
    for (const input of [{}, wrapped({ command: "true" }), { tool_name: BASH, tool_input_file: "a" },
      { namespace: BRIDGE, toolName: "Bash" }, { namespace: BRIDGE, tool: "Bash", arguments: {} }]) {
      refused(record, await ask(name, input), `${name} ${JSON.stringify(input)}`);
    }
  }
});

it("TP-20 refuses a bridge call with an extra or a missing key", async (t) => {
  const { record, ask } = await chat(t);
  for (const [label, input] of [
    ["extra key", { ...wrapped({}), extra: 1 }], ["extra file key", { ...wrapped({}), tool_input_file: "a" }],
    ["no tool_input", { tool_name: BASH }], ["no tool_name", { tool_input: {} }], ["no wrapper", { command: "true" }], ["no keys", {}],
    ["other keys", { tool_name: BASH, input: {} }],
  ] as const) {
    refused(record, await ask(BASH, input), label);
  }
  assert.equal(record.take("Bash", {}), false);
});

it("TP-20 refuses a wrapper that does not name the same tool", async (t) => {
  const { record, ask } = await chat(t);
  for (const name of [`${BRIDGE}__Read`, `mcp__${BRIDGE}__Read`, "Bash", `mcp__mcp__${BASH}`, `${OTHER}__Bash`, `mcp__${OTHER}__Bash`,
    `${BASH} `, 1, null]) {
    refused(record, await ask(BASH, { tool_name: name, tool_input: {} }), String(name));
  }
  assert.equal(record.take("Bash", {}), false);
});

it("allows both spellings of the same tool in the wrapper", async (t) => {
  const { record, ask } = await chat(t);
  for (const name of [BASH, `mcp__${BASH}`]) {
    assert.ok(allowed(record, await ask(BASH, wrapped({ command: "true" }, name))), name);
    assert.equal(record.take("Bash", { command: "true" }), true, name);
  }
});

it("TP-20 refuses another bridge and a tool that was not offered", async (t) => {
  const { record, ask } = await chat(t);
  for (const name of [`${OTHER}__Bash`, `mcp__${BASH}`, `x${BASH}`, `${BRIDGE}_Bash`, `${BRIDGE}__Write`, `${BRIDGE}__bash`,
    `${BRIDGE}__`, `${BASH}2`]) {
    refused(record, await ask(name, wrapped({}, name)), name);
  }
});

it("refuses a tool input that is not an object", async (t) => {
  const { record, ask } = await chat(t);
  for (const input of ["{}", [], null, 1, true]) {
    refused(record, await ask(BASH, wrapped(input)), JSON.stringify(input));
    refused(record, await ask(BASH, input), JSON.stringify(input));
    refused(record, await ask("GetDynamicTools", input), JSON.stringify(input));
  }
});

it("refuses a file parameter in the input of a bridge call", async (t) => {
  const { record, ask } = await chat(t);
  for (const input of [{ file: "a" }, { tool_input_file: "a" }, { file: null }]) {
    refused(record, await ask(BASH, wrapped(input)), JSON.stringify(input));
  }
});

it("TP-21 refuses a value with the file prefix at its start, at each depth", async (t) => {
  const { record, ask } = await chat(t);
  for (const text of ["$file:canary.txt", " $file:a", "\n\t $file:a", "\uFEFF$file:a", "\u00A0$file:a"]) {
    for (const input of [{ text }, { rows: [{ text }] }, { a: { b: { c: [[text]] } } }]) {
      refused(record, await ask(BASH, wrapped(input)), JSON.stringify(input));
    }
  }
  refused(record, await ask("GetDynamicTools", { namespace: BRIDGE, toolName: "$file:a" }), "lookup value");
});

it("TP-21 refuses an input that is too deep to check", async (t) => {
  const { record, send } = await chat(t);
  for (const depth of [70, 100_000]) {
    const deep = `${"[".repeat(depth)}${"]".repeat(depth)}`;
    refused(record, await send(`{"toolName":"${BASH}","toolInput":{"tool_name":"${BASH}","tool_input":{"a":${deep}}}}`), `${depth}`);
  }
});

it("TP-21 passes the same text inside a value", async (t) => {
  const { record, ask } = await chat(t);
  const input = { text: "see $file:a", list: ["a $file:b"], "$file": "x", deep: { a: [[[[1]]]] } };
  assert.ok(allowed(record, await ask(BASH, wrapped(input))), "Text inside a value must pass");
  assert.equal(record.take("Bash", input), true);
});

it("TP-22 refuses a cut tool input", async (t) => {
  const { record, ask } = await chat(t);
  for (const toolInputTruncated of [true, "false", 0, null]) {
    refused(record, await ask(BASH, wrapped({}), { toolInputTruncated }), JSON.stringify(toolInputTruncated));
  }
  assert.equal(record.take("Bash", {}), false);
  assert.ok(allowed(record, await ask(BASH, wrapped({}), { toolInputTruncated: false })), "A full input must pass");
});

it("TP-22 passes the lookup of tools in its two forms and stores no call", async (t) => {
  const { record, ask } = await chat(t);
  for (const input of [{}, { namespace: BRIDGE, toolName: "Bash" }, { toolName: "Bash", namespace: "any" }]) {
    assert.ok(allowed(record, await ask("GetDynamicTools", input)), JSON.stringify(input));
  }
  assert.equal(record.take("GetDynamicTools", {}), false);
});

it("TP-22 refuses a lookup with other keys or values", async (t) => {
  const { record, ask } = await chat(t);
  for (const input of [{ namespace: BRIDGE }, { toolName: "Bash" }, { namespace: BRIDGE, toolName: "Bash", file: "a" },
    { namespace: BRIDGE, toolName: 1 }, { namespace: null, toolName: "Bash" }, { query: "a" }]) {
    refused(record, await ask("GetDynamicTools", input), JSON.stringify(input));
  }
});

it("refuses an event without a tool name or a tool input", async (t) => {
  const { record, send } = await chat(t);
  for (const body of ["{}", `{"toolName":"${BASH}"}`, `{"toolInput":{}}`, `{"toolName":["GetDynamicTools"],"toolInput":{}}`]) {
    refused(record, await send(body), body);
  }
});

it("TP-25 gives a wrong or missing secret no reply value", async (t) => {
  const { record, send } = await chat(t);
  const body = JSON.stringify({ toolName: BASH, toolInput: wrapped({}) });
  const flipped = `${record.keys.secret.startsWith("0") ? "1" : "0"}${record.keys.secret.slice(1)}`;
  for (const secret of [undefined, "", "a", flipped, record.keys.secret.slice(1), `${record.keys.secret}0`,
    record.keys.replyValue, record.keys.secret.toUpperCase()]) {
    for (const event of ["PreToolUse", "SessionStart"]) refused(record, await send(body, { secret, event }), `${event} ${secret}`, 404);
  }
  assert.equal(record.take("Bash", {}), false);
  assert.equal(record.started(), false);
});

it("TP-25 gives a wrong method or path no reply value", async (t) => {
  const { record, send } = await chat(t);
  for (const event of ["PreToolUse", "SessionStart"]) {
    for (const method of ["GET", "PUT", "DELETE", "PATCH"]) refused(record, await send("{}", { method, event }), method, 405);
    for (const path of [`${GROK_GUARD_PATH}/`, `${GROK_GUARD_PATH}?a`, "/"]) refused(record, await send("{}", { path, event }), path, 404);
  }
  assert.equal(record.started(), false);
});

it("TP-25 gives an unknown or missing event header no reply value", async (t) => {
  const { record, send } = await chat(t);
  const body = JSON.stringify({ toolName: BASH, toolInput: wrapped({}) });
  for (const event of [undefined, "", "UserPromptSubmit", "pretooluse", "PreToolUse, SessionStart"]) {
    refused(record, await send(body, { event }), String(event), 404);
  }
  assert.equal(record.take("Bash", {}), false);
});

it("TP-25 gives bad JSON no reply value and no start proof", async (t) => {
  const { record, send } = await chat(t);
  for (const event of ["PreToolUse", "SessionStart"]) {
    for (const body of ["", "{", "[]", "null", `"text"`, `{"toolName":"GetDynamicTools","toolInput":{}}x`]) {
      refused(record, await send(body, { event }), `${event} ${body}`, 400);
    }
  }
  assert.equal(record.started(), false);
});

it("rejects invalid UTF-8 in a hook event instead of replacing it with text", async (t) => {
  const { record, port } = await chat(t);
  const body = Buffer.from(JSON.stringify({ toolName: BASH, toolInput: wrapped({ value: "!" }) }));
  body[body.indexOf("!")] = 0xff;
  for (const event of ["PreToolUse", "SessionStart"]) {
    const res = await fetch(`http://127.0.0.1:${port}${GROK_GUARD_PATH}`, {
      method: "POST", headers: { [GROK_GUARD_HEADER]: record.keys.secret, [GROK_EVENT_HEADER]: event },
      body, signal: AbortSignal.timeout(5_000),
    });
    assert.equal(res.status, 400);
    assert.ok(await res.text() === "refused", "An invalid event must not pass");
  }
  assert.equal(record.started(), false);
});

it("TP-25 refuses a body over 1 MiB, with and without a stated length", async (t) => {
  const { record, send, port } = await chat(t);
  const event = `{"toolName":"GetDynamicTools","toolInput":{}}`;
  for (const name of ["PreToolUse", "SessionStart"]) {
    refused(record, await send(event.padEnd(1024 * 1024 + 1), { event: name }), name, 413);
    const chunked = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: GROK_GUARD_PATH, method: "POST", timeout: 5_000,
        headers: { [GROK_GUARD_HEADER]: record.keys.secret, [GROK_EVENT_HEADER]: name, "transfer-encoding": "chunked" } }, (res) => {
        let text = "";
        res.setEncoding("utf8").on("data", (part: string) => { text += part; }).on("end", () => resolve({ status: res.statusCode ?? 0, text }));
      });
      req.on("error", reject);
      for (let i = 0; i < 17; i++) req.write(" ".repeat(64 * 1024));
      req.end(event);
    });
    refused(record, chunked, `${name} chunked`, 413);
  }
  assert.equal(record.started(), false);
  assert.ok(allowed(record, await send(event.padEnd(1024 * 1024))), "A body of 1 MiB must pass");
});

it("keeps one slot for a refused own call and one for a request with bad JSON", async t => {
  const { record, ask, send } = await chat(t);
  refused(record, await ask("read_file", {}), "own call");
  refused(record, await send("{"), "unreadable request", 400);
  assert.deepEqual([record.takeRefusal(), record.takeRefusal(), record.takeRefusal()], [true, true, false]);
});

it("leaves no slot for allowed calls or for refused lookup and bridge calls", async t => {
  const { record, ask } = await chat(t);
  for (const [name, input] of [["GetDynamicTools", {}], [BASH, wrapped({})]] as const) {
    assert.ok(allowed(record, await ask(name, input)), name);
    assert.equal(record.takeRefusal(), false, name);
    refused(record, await ask(name, "bad input"), name);
    assert.equal(record.takeRefusal(), false, name);
  }
});

it("keeps a slot if the event has no readable tool name", async t => {
  const { record, ask } = await chat(t);
  refused(record, await ask(["GetDynamicTools"], {}), "unreadable name");
  assert.equal(record.takeRefusal(), true);
});

it("does not keep a slot for the self-test, a start hook, or an unauthenticated request", async t => {
  const { record, ask, send } = await chat(t, { arm: false });
  await ask("read_file", {});
  record.arm();
  await send("{", { event: "SessionStart" });
  await send("{}", { secret: "wrong" });
  assert.equal(record.takeRefusal(), false);
});

it("keeps a slot for an authenticated request rejected with 413", async t => {
  const { record, send } = await chat(t);
  refused(record, await send(" ".repeat(1024 * 1024 + 1)), "oversized request", 413);
  assert.equal(record.takeRefusal(), true);
});

const upload = async (f: Awaited<ReturnType<typeof chat>>) => {
  const arrived = once(f.server, "request", { signal: AbortSignal.timeout(5_000) });
  const req = request({ host: "127.0.0.1", port: f.port, path: GROK_GUARD_PATH, method: "POST",
    headers: { [GROK_GUARD_HEADER]: f.record.keys.secret, [GROK_EVENT_HEADER]: "PreToolUse" } });
  req.on("error", () => {});
  req.write("{");
  const [incoming] = await arrived;
  return { req, incoming };
};

it("gives the oldest slot first while its upload still waits for the rest of its body", async t => {
  const f = await chat(t);
  const { req } = await upload(f);
  await f.ask("read_file", {});
  assert.equal(f.record.takeRefusal(), true);
  const replied = once(req, "response", { signal: AbortSignal.timeout(5_000) });
  req.end('"toolName":"GetDynamicTools","toolInput":{}}');
  const [response] = await replied;
  assert.equal(response.statusCode, 200);
  response.resume();
  assert.deepEqual([f.record.takeRefusal(), f.record.takeRefusal()], [true, false]);
});

it("keeps a slot when the guard sees the client close before a reply", async t => {
  const f = await chat(t);
  const { req, incoming } = await upload(f);
  const closed = new Promise<void>(resolve => incoming.once("close", resolve));
  req.destroy();
  await closed;
  assert.equal(f.record.takeRefusal(), true);
});

it("does not carry a refusal into another chat or the next prompt", async t => {
  const { guard, record, ask } = await chat(t);
  const other = guard.record(OTHER, 4);
  assert.equal(other.open([]).ok, true);
  other.arm();
  await ask("read_file", {});
  assert.equal(other.takeRefusal(), false);
  record.endPrompt();
  assert.equal(record.takeRefusal(), false);
});

it("refuses more open requests than the held call limit permits", async (t) => {
  const { record, port, ask, server } = await chat(t, { maxHeldCalls: 1 });
  let arrived = 0;
  const all = new Promise<void>((resolve) => { server.on("request", () => { if (++arrived === 3) resolve(); }); });
  // One held call and the reserve of two.
  const open = Array.from({ length: 3 }, () => {
    const req = request({ host: "127.0.0.1", port, path: GROK_GUARD_PATH, method: "POST",
      headers: { [GROK_GUARD_HEADER]: record.keys.secret, [GROK_EVENT_HEADER]: "PreToolUse", "content-length": "2" } });
    req.on("error", () => {});
    req.write("{");
    return req;
  });
  t.after(() => { for (const req of open) req.destroy(); });
  await all;
  refused(record, await ask("read_file", {}), "a fourth request", 429);
  assert.deepEqual(Array.from({ length: 5 }, () => record.takeRefusal()), [true, true, true, true, false]);
});

it("TP-26 refuses each request after close", async (t) => {
  const { guard, record, ask, send } = await chat(t);
  assert.ok(allowed(record, await ask(BASH, wrapped({}))), "The call must pass before the close");
  guard.close();
  refused(record, await ask(BASH, wrapped({})), "tool call", 404);
  refused(record, await ask("GetDynamicTools", {}), "lookup", 404);
  refused(record, await send("{}", { event: "SessionStart" }), "start", 404);
  assert.equal(record.take("Bash", {}), false);
  assert.equal(record.started(), false);
  assert.deepEqual(guard.record(BRIDGE, 4).open(["Bash"]), { ok: false, error: "controls_unavailable" });
});

it("TP-26 gives a call after the end of its chat 404 and forgets its records", async (t) => {
  const { record, ask, send } = await chat(t);
  await send("{}", { event: "SessionStart" });
  await ask(BASH, wrapped({}));
  record.end();
  refused(record, await ask(BASH, wrapped({})), "tool call", 404);
  assert.equal(record.take("Bash", {}), false);
  assert.equal(record.started(), false);
  assert.deepEqual(record.open(["Bash"]), { ok: false, error: "controls_unavailable" });
});

for (const boundary of ["end", "endPrompt", "arm"] as const) {
  it(`TP-26 refuses a call whose body crosses ${boundary}`, async (t) => {
    const { record, port, server } = await chat(t, { arm: boundary !== "arm" });
    const body = JSON.stringify({ toolName: BASH, toolInput: wrapped({}) });
    const arrived = new Promise<void>((resolve) => { server.once("request", () => resolve()); });
    const reply = new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: GROK_GUARD_PATH, method: "POST", timeout: 5_000,
        headers: { [GROK_GUARD_HEADER]: record.keys.secret, [GROK_EVENT_HEADER]: "PreToolUse", "content-length": `${body.length}` } },
      (res) => {
        let text = "";
        res.setEncoding("utf8").on("data", (part: string) => { text += part; }).on("end", () => resolve({ status: res.statusCode ?? 0, text }));
      });
      req.on("error", reject);
      req.write(body.slice(0, 5));
      void arrived.then(() => { record[boundary](); req.end(body.slice(5)); });
    });
    const response = await reply;
    assert.ok(response.status === 404 && response.text === "refused", "A call cannot span two prompts");
    assert.equal(record.take("Bash", {}), false);
    assert.equal(record.takeRefusal(), false);
  });
}

it("knows no chat before it opens", async (t) => {
  const { guard, port } = await serveGuard(t);
  const record = guard.record(BRIDGE, 4);
  refused(record, await post(port, { secret: record.keys.secret, event: "PreToolUse" }), "not open", 404);
});

it("opens no chat with a bad name or limit, or a second time", async (t) => {
  const { guard } = await serveGuard(t);
  const no = { ok: false, error: "controls_unavailable" };
  for (const [name, limit] of [["mine", 4], [`${BRIDGE}__x`, 4], [BRIDGE, 0], [BRIDGE, 65], [BRIDGE, 1.5], [BRIDGE, Number.NaN]] as const) {
    assert.deepEqual(guard.record(name, limit).open([]), no, `${name} ${limit}`);
  }
  const record = guard.record(BRIDGE, 64);
  assert.equal(record.open([]).ok, true);
  assert.deepEqual(record.open(["Bash"]), no);
  for (let i = 1; i < 64; i++) assert.equal(guard.record(BRIDGE, 1).open([]).ok, true, `chat ${i}`);
  assert.deepEqual(guard.record(BRIDGE, 1).open([]), no);
  assert.equal(record.openFaults().ok, false);
  record.end();
  assert.equal(guard.record(BRIDGE, 1).open([]).ok, true);
});

it("makes new keys for each chat", async (t) => {
  const { guard } = await serveGuard(t);
  const keys = [guard.record(BRIDGE, 1).keys, guard.record(BRIDGE, 1).keys]
    .flatMap(({ secret, replyValue, faults }) => [secret, replyValue, faults.drop, faults.silent, faults.wrong]);
  assert.equal(new Set(keys).size, 10);
  for (const key of keys) assert.match(key, /^[0-9a-f]{64}$/);
});

it("TP-32 does not count a start proof with the secret of another chat", async (t) => {
  const { guard, record, send } = await chat(t);
  const other = guard.record(OTHER, 4);
  assert.equal(other.open(["Bash"]).ok, true);
  other.arm();
  assert.equal((await send("{}", { event: "SessionStart", secret: other.keys.secret })).status, 200);
  assert.equal(record.started(), false);
  assert.equal(other.started(), true);
});

it("gives a start event no reply value and counts it", async (t) => {
  const { record, send } = await chat(t);
  assert.equal(record.started(), false);
  assert.deepEqual(await send("{}", { event: "SessionStart" }), { status: 200, text: "noted" });
  assert.equal(record.started(), true);
});

it("TP-30 stores no call and no start proof before the chat is armed", async (t) => {
  const { record, ask, send } = await chat(t, { arm: false });
  assert.ok(allowed(record, await ask(BASH, wrapped({}))), "The test of the guard must get the allow value");
  refused(record, await ask("read_file", {}), "own tool");
  await send("{}", { event: "SessionStart" });
  record.arm();
  assert.equal(record.take("Bash", {}), false);
  assert.equal(record.started(), false);
});

it("TP-30 gives each fault record no reply value and removes it after the test", async (t) => {
  const { record, send } = await chat(t);
  const opened = record.openFaults();
  assert.ok(opened.ok, "The fault records must open");
  const body = JSON.stringify({ toolName: BASH, toolInput: wrapped({}) });
  const { drop, silent, wrong } = record.keys.faults;
  assert.deepEqual(await send(body, { secret: wrong }), { status: 200, text: `{"decision":"allow"}` });
  await assert.rejects(send(body, { secret: drop }), TypeError);
  const held = send(body, { secret: silent });
  const first = await Promise.race([held.then(() => "answered", () => "ended"), send(body).then(() => "other")]);
  assert.equal(first, "other");
  opened.value();
  await assert.rejects(held, TypeError);
  for (const secret of [drop, silent, wrong]) refused(record, await send(body, { secret }), "after the test", 404);
  assert.equal(record.take("Bash", {}), true);
  assert.equal(record.take("Bash", {}), false);
});

it("TP-36 admits one call for each record, and two equal calls need two records", async (t) => {
  const { record, ask } = await chat(t);
  const input = { command: "ls", options: { a: [1, "b"] } };
  await ask(BASH, wrapped(input));
  assert.equal(record.take("Read", input), false);
  assert.equal(record.take("Bash", { command: "ls" }), false);
  assert.equal(record.take("Bash", { ...input, extra: undefined }), false);
  assert.equal(record.take("Bash", { options: { a: [1, "b"] }, command: "ls" }), true);
  assert.equal(record.take("Bash", input), false);
  await ask(BASH, wrapped(input));
  await ask(BASH, wrapped(input));
  assert.deepEqual([record.take("Bash", input), record.take("Bash", input), record.take("Bash", input)], [true, true, false]);
});

it("TP-37 removes the oldest record at the limit and keeps the chat", async (t) => {
  const { record, ask } = await chat(t, { maxHeldCalls: 3 });
  for (let n = 1; n <= 5; n++) assert.ok(allowed(record, await ask(BASH, wrapped({ n }))), `call ${n}`);
  assert.deepEqual([1, 2, 3, 4, 5].map((n) => record.take("Bash", { n })), [false, false, true, true, true]);
});

it("TP-37 removes all records at the end of a prompt", async (t) => {
  const { record, ask, send } = await chat(t);
  await send("{}", { event: "SessionStart" });
  await ask(BASH, wrapped({ n: 1 }));
  record.endPrompt();
  assert.equal(record.take("Bash", { n: 1 }), false);
  assert.equal(record.started(), true);
  await ask(BASH, wrapped({ n: 2 }));
  assert.equal(record.take("Bash", { n: 2 }), true);
});

it("TP-27 logs allow or refuse and only a proven name", async (t) => {
  const { record, rows, ask, send } = await chat(t);
  await ask(BASH, wrapped({ command: "PRIVATE-INPUT" }));
  await ask("read_file", { path: "PRIVATE-INPUT" });
  await ask("PRIVATE-NAME", {});
  await ask(`${BRIDGE}__PRIVATE-NAME`, {});
  await ask("GetDynamicTools", {});
  await send("{PRIVATE-INPUT");
  await send("{}", { event: "SessionStart" });
  const { guardAllowed: yes, guardRefused: no } = GROK_EVENTS;
  assert.deepEqual(rows, [
    { event: yes, fields: undefined }, { event: no, fields: { eventType: "read_file" } }, { event: no, fields: undefined },
    { event: no, fields: undefined }, { event: yes, fields: { eventType: "GetDynamicTools" } }, { event: no, fields: undefined },
  ]);
  const { secret, replyValue } = record.keys;
  const logged = JSON.stringify(rows);
  for (const text of [secret, replyValue, "PRIVATE"]) assert.ok(!logged.includes(text), "The log must hold no private text");
});

it("the record names the offered tools in order, and no tool before it is open", async (t) => {
  const { guard: served } = await serveGuard(t);
  const record = served.record(BRIDGE, 4);

  assert.deepEqual(record.offered(), []);
  assert.ok(record.open(["Read", "Bash"]).ok);

  assert.deepEqual(record.offered(), ["Read", "Bash"]);
});
