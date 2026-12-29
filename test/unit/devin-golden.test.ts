import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { devinGolden } from "../fixtures/devin-golden.js";
import { devinRelay, toolRequest } from "../helpers/devin-relay-fixture.js";
import { mask, pin } from "../helpers/golden.js";
import { until } from "../helpers/relay-handover-process.js";

const pinDevin = (name: keyof typeof devinGolden, actual: string) => pin(name, actual, devinGolden[name]);
const bridgeSuffix = /(?<="name":"ss)[a-z2-7]{16}(?=")/;
const hello = { role: "user", content: "hello" };
const tools = [...toolRequest.tools, { name: "Write", input_schema: { type: "object" } }];

const maskFrames = (frames: string, state: string, port: number): string => {
  const secret = mask(frames, /(?<="name":"x-subswitch-capability","value":")[A-Za-z0-9_-]{43}(?=")/,
    "<secret>", "bridge capability");
  const version = mask(secret, /(?<="clientInfo":\{"name":"Subswitch","version":")\d+\.\d+\.\d+(?:[-+][\w.-]+)?(?=")/,
    "<version>", "client version");
  const suffix = bridgeSuffix.exec(version)?.[0];
  assert.ok(suffix, "Missing bridge name");
  const bridge = mask(version, new RegExp(`(?<=ss)${suffix}`, "g"), "<bridge>", "bridge name");
  const folder = mask(bridge, `"cwd":${JSON.stringify(state).slice(0, -1)}`, '"cwd":"<state>', "state folder");
  const workspace = mask(folder, /(?<=\/devin\/\d{1,5}\/)[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?=\/cwd")/,
    "<id>", "workspace id");
  const local = mask(workspace, `/devin/${port}/`, "/devin/<port>/", "workspace port");
  return mask(local, `127.0.0.1:${port}/`, "127.0.0.1:<port>/", "bridge port");
};

/** Keep each byte that the relay writes to the Devin program and each reply of its bridge to that program. */
const capture = async (t: TestContext, scenario: string) => {
  const processes: string[][] = [];
  const replies: string[] = [];
  const relay = await devinRelay(t, {
    scenario,
    onChild: (child, args) => {
      if (!args.includes("acp")) return;
      const chunks: string[] = [];
      processes.push(chunks);
      t.mock.method(child.stdin, "write", new Proxy(child.stdin.write, { apply(write, receiver, values: unknown[]) {
        const [chunk] = values;
        assert.ok(typeof chunk === "string" || Buffer.isBuffer(chunk));
        chunks.push(chunk.toString());
        return Reflect.apply(write, receiver, values);
      } }));
    },
    onServer: (server) => server.prependListener("request", (req, res) => {
      if (req.url !== "/__subswitch/devin/mcp") return;
      t.mock.method(res, "end", new Proxy(res.end, { apply(end, receiver, values: unknown[]) {
        const [body] = values;
        if (typeof body === "string") replies.push(body);
        return Reflect.apply(end, receiver, values);
      } }));
    }),
  });
  const raw = () => processes.map((chunks) => chunks.join("")).join("");
  return {
    relay, raw,
    frames: () => {
      assert.equal(processes.length, 1, "Expected one Devin process");
      return maskFrames(raw(), relay.state, relay.port);
    },
    bridge: () => {
      const suffix = bridgeSuffix.exec(raw())?.[0];
      assert.ok(suffix, "Missing bridge name");
      const lines = replies.join("\n") + "\n";
      const named = mask(lines, new RegExp(`(?<=ss)${suffix}`, "g"), "<bridge>", "bridge name");
      return mask(named, /(?<="serverInfo":\{"name":"ss<bridge>","version":")\d+\.\d+\.\d+(?:[-+][\w.-]+)?(?=")/,
        "<version>", "server version");
    },
  };
};

const toolReply = async (response: Response) => {
  assert.equal(response.status, 200);
  const message = await response.json() as { content: { type: string; id: string; name: string }[]; stop_reason: string };
  assert.equal(message.stop_reason, "tool_use");
  return message.content;
};

test("pins the messages to the Devin program for a text turn", async (t) => {
  const run = await capture(t, "plain");
  const response = await run.relay.post();
  assert.equal(response.status, 200);
  await response.text();
  await run.relay.shutdown();
  pinDevin("textFrames", run.frames());
});

test("pins the messages to the Devin program for tool calls and their results", async (t) => {
  const run = await capture(t, "cycles");
  const answer = (content: readonly { id: string; name: string }[]) => [{ role: "assistant", content },
    { role: "user", content: content.map(({ id, name }) => ({ type: "tool_result", tool_use_id: id, content: name })) }];
  const first = await toolReply(await run.relay.post({ tools }));
  const messages = [hello, ...answer(first)];
  const second = await toolReply(await run.relay.post({ tools, messages }));
  const last = await run.relay.post({ tools, messages: [...messages, ...answer(second)] });
  assert.equal(last.status, 200);
  await last.text();
  await run.relay.shutdown();
  pinDevin("toolFrames", run.frames());
  pinDevin("toolBridgeReplies", run.bridge());
});

test("pins the messages to the Devin program for a cancel", async (t) => {
  const run = await capture(t, "wait");
  const abort = new AbortController();
  const stopped = assert.rejects(run.relay.post({}, { signal: abort.signal }));
  await until(() => run.raw().includes('"method":"session/prompt"'), "The relay sent no prompt");
  abort.abort();
  await stopped;
  await until(() => run.raw().includes('"method":"session/cancel"'), "The relay sent no cancel");
  await run.relay.shutdown();
  pinDevin("cancelFrames", run.frames());
});
