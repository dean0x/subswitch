import { nativeCredential } from "../fixtures/native-profile.js";
/** SYNTHETIC production wiring gates. Every upstream response and credential is fabricated. */
import { describe, it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { WebSocket } from "ws";
import { loadConfig } from "../../src/config.js";
import {
  createProxyServer,
  listenServer,
} from "../../src/server.js";
import { buildTestDeps } from "../helpers/server-deps.js";
import { SharedRouting } from "../../src/routing/shared-routing.js";
import { noopLogger, type Logger } from "../../src/logger.js";
import type { LimitObservation } from "../../src/limit-observation.js";
import { object } from "../../src/plain-object.js";
import type { Item } from "../../src/routing/routing-types.js";

async function collect(source: AsyncIterable<Item>) {
  const result: Item[] = [];
  for await (const value of source) result.push(value);
  return result;
}
function sse(events: Item[]): Response {
  return new Response(
    events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}
const message = (content = "ready") => [
  {
    type: "message_start",
    message: {
      id: "same",
      type: "message",
      role: "assistant",
      content: [],
      model: "gpt-6-sol",
      usage: { input_tokens: 1, output_tokens: 0 },
    },
  },
  {
    type: "content_block_start",
    index: 0,
    content_block: { type: "text", text: "" },
  },
  {
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text: content },
  },
  { type: "content_block_stop", index: 0 },
  {
    type: "message_delta",
    delta: { stop_reason: "end_turn" },
    usage: { output_tokens: 1 },
  },
  { type: "message_stop" },
];
const completed = (tool = false) => {
  const item: Item = tool
    ? {
        type: "function_call",
        id: "fc_same",
        call_id: "read-once",
        name: "Read",
        arguments: '{"path":"check.txt"}',
        status: "completed",
      }
    : {
        type: "message",
        id: "msg_same",
        role: "assistant",
        content: [
          { type: "output_text", text: "fallback-complete", annotations: [] },
        ],
        status: "completed",
      };
  return [
    {
      type: "response.created",
      response: { id: "same", status: "in_progress", output: [] },
    },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...item, status: "in_progress" },
    },
    ...(tool
      ? [
          {
            type: "response.function_call_arguments.delta",
            output_index: 0,
            item_id: item.id,
            delta: item.arguments,
          },
        ]
      : [
          {
            type: "response.output_text.delta",
            output_index: 0,
            item_id: item.id,
            content_index: 0,
            delta: "fallback-complete",
          },
        ]),
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "same",
        status: "completed",
        output: [item],
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    },
  ];
};
function config() {
  const result = loadConfig({
    configPath: "/synthetic/config.json",
    env: {},
    readFile: () =>
      JSON.stringify({
        configVersion: 2,
        codexIngress: {
          enabled: true,
          subscriptionBaseUrl: "http://127.0.0.1:1",
          apiBaseUrl: "http://127.0.0.1:1",
        },
        accessProfiles: {
          code: {
            provider: "codex",
            product: "chatgpt-codex",

            billing: "subscription",
            account: "one",
            credential: nativeCredential("codex", "synthetic-code"),
          },
          api: {
            provider: "codex",
            product: "chatgpt-codex",
            billing: "subscription",
            account: "two",
            credential: nativeCredential("codex", "synthetic-api"),
          },
        },
        routes: {
          work: {
            clients: ["codex", "claude-code"],
            primary: { profile: "code", model: "gpt-6-sol", effort: "high" },
            fallbacks: [{ profile: "api", model: "gpt-6-sol", effort: "high" }],
          },
        },
      }),
  });
  if (!result.ok) throw new Error(result.error.message);
  return result.value.config;
}
function messagesConfig() {
  const result = config();
  return { ...result, accessProfiles: Object.fromEntries(Object.entries(result.accessProfiles!).map(([id, profile]) => [id, {
    ...profile, provider: "claude" as const, product: "claude-code" as const,
    credential: nativeCredential("claude", `messages-${id}`),
  }])), routes: { work: { ...result.routes!.work!, primary: { profile: "code", model: "claude-sonnet-5", effort: "high" },
    fallbacks: [{ profile: "api", model: "claude-opus-5", effort: "high" }] } } };
}

async function startMessagesIngress(t: TestContext, fetchImpl: typeof fetch, logger: Logger = noopLogger) {
  const deps = buildTestDeps(messagesConfig(), logger, { fetchImpl });
  assert.ok(deps.ok, deps.ok ? undefined : deps.error);
  const server = createProxyServer(deps.value);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  await listenServer(server, 0, "127.0.0.1");
  const address = server.address();
  const routing = deps.value.sharedRouting;
  assert.ok(address && typeof address !== "string" && routing);
  return (body: Item, caller = "unknown-client") => {
    const action = routing.actions.create("claude-code", "messages-fixture");
    return fetch(`http://127.0.0.1:${address.port}${action.ingressPrefix}/v1/messages`, {
      method: "POST", headers: { "content-type": "application/json", "user-agent": caller },
      body: JSON.stringify({ model: "work", stream: false, ...body }),
    });
  };
}

function outboundBody(init: RequestInit | undefined) {
  assert.equal(typeof init?.body, "string");
  const body = object(JSON.parse(String(init?.body)));
  assert.ok(body);
  return body;
}

describe("Later system entries on explicit Messages routes (synthetic)", () => {
  const user = { role: "user", content: "Read once" };
  const later = { role: "system", content: "Later instruction" };
  const tool = { name: "Read", input_schema: { type: "object" } };
  const read = { type: "tool_use", id: "read-1", name: "Read", input: {} };
  const result = { type: "tool_result", tool_use_id: "read-1", content: "Result" };

  it("sends the same Messages history once per request for both clients and response modes", async (t) => {
    const calls: Item[] = [], logs: unknown[] = [];
    const send = await startMessagesIngress(t, async (_url, init) => {
      calls.push(outboundBody(init));
      return sse(message());
    }, { log: (_level, event, fields) => { logs.push({ event, fields }); } });
    const marker = "fabricated-caller-prose-and-tool-secret";
    const system = marker;
    const tools = [{ ...tool, description: marker }];
    const messages = [{ ...user, content: marker }, { ...later, content: marker }];
    const leading = { role: "system", content: `${marker}-leading` };
    for (const stream of [false, true]) for (const caller of ["claude-cli/2.1.332", "unknown-client"]) {
      const before = calls.length;
      const response = await send({ stream, system, tools, messages: [leading, ...messages] }, caller);
      assert.equal(response.status, 200);
      if (stream) {
        assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
        assert.match(await response.text(), /event: message_stop\n/);
      } else {
        assert.match(response.headers.get("content-type") ?? "", /application\/json/);
        assert.deepEqual(object(await response.json())?.content, [{ type: "text", text: "ready" }]);
      }
      assert.equal(calls.length, before + 1);
      assert.equal(calls[before]?.model, "claude-sonnet-5");
      assert.deepEqual(calls[before]?.system, [
        { type: "text", text: system },
        { type: "text", text: leading.content },
      ]);
      assert.deepEqual(calls[before]?.messages, messages);
      assert.deepEqual(calls[before]?.tools, tools);
    }
    assert.ok(logs.length > 0);
    assert.doesNotMatch(JSON.stringify(logs), new RegExp(marker));
  });

  for (const [name, messages] of Object.entries({
    tool_result: [user, { role: "assistant", content: [read] }, {
      role: "system", content: [{ type: "text", text: later.content }, result],
    }],
    tool_use: [user, { role: "system", content: [read] }, { role: "user", content: [result] }],
    thinking: [user, { role: "system", content: [{ type: "thinking", thinking: "fabricated", signature: "fabricated" }] }],
    developer: [user, { role: "developer", content: later.content }],
  })) {
    it(`refuses ${name} in place of a text-only system entry before any upstream call`, async (t) => {
      let calls = 0;
      const send = await startMessagesIngress(t, async () => { calls++; return sse(message()); });
      const response = await send({ messages, tools: [tool] });
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), {
        type: "error", error: { type: "api_error", message: "unsupported_routed_content" },
      });
      assert.equal(calls, 0);
    });
  }

  it("returns a fixed 400 for a primary refusal with no fallback or upstream text", async (t) => {
    const marker = "fabricated-upstream-refusal-secret";
    const logs: unknown[] = [], limits: LimitObservation[] = [], models: unknown[] = [];
    const send = await startMessagesIngress(t, async (_url, init) => {
      models.push(outboundBody(init).model);
      return Response.json({ error: { type: "invalid_request_error", message: marker } }, { status: 400 });
    }, {
      log: (_level, event, fields) => { logs.push({ event, fields }); },
      recordLimit: observation => { limits.push(observation); },
    });
    const response = await send({ messages: [user, later] });
    assert.equal(response.status, 400);
    const text = await response.text();
    assert.doesNotMatch(text, new RegExp(marker));
    assert.deepEqual(JSON.parse(text), {
      type: "error", error: { type: "invalid_request_error", message: "route_invalid_request" },
    });
    assert.deepEqual(models, ["claude-sonnet-5"]);
    assert.doesNotMatch(JSON.stringify(logs), new RegExp(marker));
    assert.deepEqual(limits.map(record => record.status), [400]);
    assert.doesNotMatch(JSON.stringify(limits), new RegExp(marker));
  });

  it("keeps the later system entry on fallback after a primary 429", async (t) => {
    const calls: Item[] = [];
    const send = await startMessagesIngress(t, async (_url, init) => {
      const body = outboundBody(init);
      calls.push(body);
      if (body.model === "claude-sonnet-5") {
        return Response.json({ error: { type: "rate_limit_error" } }, { status: 429 });
      }
      return sse(message());
    });
    const messages = [user, later];
    const response = await send({ messages });
    assert.equal(response.status, 200);
    await response.json();
    assert.deepEqual(calls.map(call => call.model), ["claude-sonnet-5", "claude-opus-5"]);
    assert.deepEqual(calls.map(call => call.messages), [messages, messages]);
  });

  it("keeps the order and result of a tool continuation with a later system entry", async (t) => {
    const calls: Item[] = [];
    const send = await startMessagesIngress(t, async (_url, init) => {
      calls.push(outboundBody(init));
      return sse(message());
    });
    const messages = [user, later, { role: "assistant", content: [read] }, { role: "user", content: [result] }];
    const response = await send({ messages, tools: [tool] });
    assert.equal(response.status, 200);
    await response.json();
    assert.deepEqual(calls.map(call => call.messages), [messages]);
  });

  it("keeps mixed unowned thinking and later system history at 409 without primary or fallback dispatch", async () => {
    let calls = 0;
    const deps = buildTestDeps(messagesConfig(), noopLogger, {
      fetchImpl: async () => { calls++; return sse(message()); },
    });
    if (!deps.ok) throw new Error(deps.error);
    const server = createProxyServer(deps.value);
    await listenServer(server, 0, "127.0.0.1");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    try {
      for (const stream of [false, true]) for (const block of [
        { type: "thinking", thinking: "fabricated", signature: "fabricated" },
        { type: "redacted_thinking", data: "fabricated" },
      ]) {
        const action = deps.value.sharedRouting!.actions.create("claude-code", "mixed-capability-fixture");
        const response = await fetch(`http://127.0.0.1:${address.port}${action.ingressPrefix}/v1/messages`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "work", stream, messages: [
            { role: "assistant", content: [block] }, { role: "user", content: "continue" },
            { role: "system", content: "Later instruction" },
          ] }),
        });
        assert.equal(response.status, 409);
        assert.deepEqual(await response.json(), {
          type: "error", error: { type: "api_error", message: "foreign_opaque_state" },
        });
        assert.equal(calls, 0, "mixed invalid history must not reach either provider");
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it("provider text never negotiates a capability", async (t) => {
    let calls = 0;
    const send = await startMessagesIngress(t, async () => {
      calls++;
      return Response.json({ error: {
        type: "invalid_request_error", message: "capability_rejected: mid_conv_system",
      } }, { status: 400 });
    });
    const response = await send({ messages: [user, later] });
    assert.equal(response.status, 400);
    assert.doesNotMatch(await response.text(), /capability_rejected/);
    assert.equal(calls, 1);
  });
});
describe("Wave 1 production ingress (synthetic)", () => {
  it("routes HTTP for both clients, strips the action prefix and isolates outbound credentials", async () => {
    const calls: { url: string; headers: Headers; body: Item }[] = [];
    const deps = buildTestDeps(config(), noopLogger, {
      fetchImpl: async (url, init) => {
        calls.push({
          url: String(url),
          headers: new Headers(init?.headers),
          body: JSON.parse(String(init?.body)),
        });
        return sse(String(url).endsWith("/messages") ? message() : completed());
      },
    });
    if (!deps.ok) throw new Error(deps.error);
    const server = createProxyServer(deps.value);
    let observedBytes = 0;
    // The native compatibility harness observes uploads before the relay. Body
    // readers must attach synchronously on ordinary paths even with that observer.
    server.prependListener("request", (req) =>
      req.on("data", (chunk) => {
        observedBytes += chunk.length;
      }),
    );
    await listenServer(server, 0, "127.0.0.1");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error();
    const base = `http://127.0.0.1:${address.port}`;
    try {
      for (const client of ["claude-code", "codex"] as const) {
        const action = deps.value.sharedRouting!.actions.create(
          client,
          "thread",
        );
        const path =
          client === "codex" ? "/codex/v1/responses" : "/v1/messages";
        const response = await fetch(`${base}${action.ingressPrefix}${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer unrelated-client-secret",
          },
          body: JSON.stringify({
            model: "work",
            stream: false,
            ...(client === "codex"
              ? { input: [{ role: "user", content: "ready" }] }
              : { messages: [{ role: "user", content: "ready" }] }),
          }),
        });
        assert.equal(response.status, 200);
        assert.ok(await response.json());
      }
      assert.equal(calls.length, 2);
      assert.ok(observedBytes > 0);
      for (const call of calls) {
        assert.equal(
          call.headers.get("authorization"),
          "Bearer synthetic-code",
        );
        assert.equal(call.headers.get("chatgpt-account-id"), "synthetic-code");
        assert.equal(call.headers.get("x-subswitch-capability"), null);
        assert.equal(call.headers.get("anthropic-beta"), null);
        assert.doesNotMatch(call.url, /__subswitch/);
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  it("bridges routed WS to HTTP without an OpenAI connection or incoming key", async () => {
    let calls = 0;
    const deps = buildTestDeps(config(), noopLogger, {
      fetchImpl: async () => {
        calls++;
        return sse(completed());
      },
    });
    if (!deps.ok) throw new Error(deps.error);
    const server = createProxyServer(deps.value);
    await listenServer(server, 0, "127.0.0.1");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error();
    const action = deps.value.sharedRouting!.actions.create("codex", "thread");
    const ws = new WebSocket(
      `ws://127.0.0.1:${address.port}${action.ingressPrefix}/codex/v1/responses`,
    );
    try {
      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });
      const complete = new Promise<Item>((resolve, reject) => {
        ws.on("message", (data) => {
          const event = JSON.parse(data.toString());
          if (event.type === "response.completed") resolve(event);
          if (event.type === "error") reject(new Error("routed_ws_error"));
        });
      });
      ws.send(
        JSON.stringify({
          type: "response.create",
          model: "work",
          input: [{ role: "user", content: "ready" }],
          stream: true,
        }),
      );
      const event = await complete;
      assert.match(
        String((event.response as Item).id),
        /^resp_subswitch_route_/,
      );
      assert.equal(calls, 1);
    } finally {
      ws.terminate();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  it("preserves the final classified failure over routed WebSocket", async () => {
    let calls = 0;
    const deps = buildTestDeps(config(), noopLogger, {
      fetchImpl: async () => {
        calls++;
        return new Response(
          JSON.stringify({ error: { type: "invalid_request_error" } }),
          { status: 400 },
        );
      },
    });
    if (!deps.ok) throw new Error(deps.error);
    const server = createProxyServer(deps.value);
    await listenServer(server, 0, "127.0.0.1");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error();
    const action = deps.value.sharedRouting!.actions.create("codex", "thread");
    const ws = new WebSocket(
      `ws://127.0.0.1:${address.port}${action.ingressPrefix}/codex/v1/responses`,
    );
    try {
      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });
      const failed = new Promise<Item>((resolve, reject) => {
        ws.on("message", (data) => {
          const event = JSON.parse(data.toString());
          if (event.type === "error") resolve(event);
        });
        ws.once("error", reject);
      });
      ws.send(
        JSON.stringify({
          type: "response.create",
          model: "work",
          input: [{ role: "user", content: "ready" }],
        }),
      );
      const event = await failed;
      assert.equal(event.code, "route_invalid_request");
      assert.equal(event.status, 400);
      assert.equal(calls, 1);
    } finally {
      ws.terminate();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  it("parks a Messages tool continuation on fallback while a same-thread subsequent action re-enters primary", async () => {
    let now = 1000,
      primary = 0,
      fallback = 0;
    const calls: Item[] = [];
    const router = new SharedRouting(
      config(),
      noopLogger,
      { now: () => now, monotonic: () => now, random: () => 0.5 },
      async (_url, init) => {
        calls.push(JSON.parse(String(init?.body)));
        if (new Headers(init?.headers).get("chatgpt-account-id") === "synthetic-code") {
          if (++primary === 1)
            return new Response(
              JSON.stringify({
                error: {
                  code: "insufficient_quota", message: "private",
                },
              }),
              { status: 429 },
            );
          return sse(completed());
        }
        return sse(completed(++fallback === 1));
      });
    const a = router.actions.create("claude-code", "thread"),
      ac = router.actions.context(a.id, "claude-code");
    const initial = {
      model: "work",
      stream: true,
      messages: [{ role: "user", content: "Read check.txt exactly once." }],
      tools: [
        {
          name: "Read",
          input_schema: {
            type: "object",
            properties: { path: { type: "string" } },
          },
        },
      ],
    };
    const first = await collect(
      router.events(
        initial,
        "claude-code",
        "work",
        new AbortController().signal,
        ac,
      ),
    );
    assert.ok(
      first.some(
        (e) => (e.content_block as Item | undefined)?.type === "tool_use",
      ),
    );
    now += 61000;
    const b = router.actions.create("claude-code", "thread");
    await collect(
      router.events(
        initial,
        "claude-code",
        "work",
        new AbortController().signal,
        router.actions.context(b.id, "claude-code"),
      ),
    );
    const resumed = await collect(
      router.events(
        {
          ...initial,
          messages: [
            ...initial.messages,
            {
              role: "assistant",
              content: [
                {
                  type: "tool_use",
                  id: "read-once",
                  name: "Read",
                  input: { path: "check.txt" },
                },
              ],
            },
            {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "read-once",
                  content: "unpredictable-result",
                  is_error: true,
                },
              ],
            },
          ],
        },
        "claude-code",
        "work",
        new AbortController().signal,
        ac,
      ),
    );
    assert.equal(primary, 2);
    assert.equal(fallback, 2);
    assert.equal(resumed.at(-1)?.type, "message_stop");
    assert.equal(
      (calls[3]!.input as Item[]).filter((i) => i.type === "function_call")
        .length,
      1,
    );
    assert.match(
      String(
        (calls[3]!.input as Item[]).find(
          (i) => i.type === "function_call_output",
        )?.output,
      ),
      /Tool execution failed/,
    );
    assert.equal(router.actions.affinity(ac, "work").chainIndex, 1);
    router.close();
  });
  it("rejects unauthenticated control calls and closes admission with a valid capability", async () => {
    const deps = buildTestDeps(config(), noopLogger);
    if (!deps.ok) throw new Error(deps.error);
    const server = createProxyServer(deps.value);
    await listenServer(server, 0, "127.0.0.1");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error();
    const base = `http://127.0.0.1:${address.port}/__subswitch/actions`;
    try {
      const denied = await fetch(base, { method: "POST", body: "{}" });
      assert.equal(denied.status, 403);
      await denied.text();
      const created = await fetch(base, {
        method: "POST",
        headers: {
          "x-subswitch-capability":
            deps.value.sharedRouting!.actions.capability,
        },
        body: JSON.stringify({ client: "codex", conversationId: "thread" }),
      });
      assert.equal(created.status, 201);
      const action = (await created.json()) as { id: string };
      const completed = await fetch(`${base}/${action.id}/complete`, {
        method: "POST",
        headers: {
          "x-subswitch-capability":
            deps.value.sharedRouting!.actions.capability,
        },
      });
      assert.equal(completed.status, 200);
      await completed.text();
      assert.throws(
        () => deps.value.sharedRouting!.actions.context(action.id, "codex"),
        /action_state_lost/,
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
