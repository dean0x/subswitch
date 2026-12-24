import { nativeCredential } from "../fixtures/native-profile.js";
import { messageFrames, nativeContent, nativeEvents } from "../fixtures/native-messages.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../../src/config.js";
import { noopLogger } from "../../src/logger.js";
import { SharedRouting } from "../../src/routing/shared-routing.js";
import { RoutingError, type ActionContext, type Item } from "../../src/routing/routing-types.js";

function config() {
  const loaded = loadConfig({
    configPath: "/synthetic/review.json",
    env: {},
    readFile: () =>
      JSON.stringify({
        configVersion: 2,
        accessProfiles: {
          api: {
            provider: "codex",
            product: "chatgpt-codex",
            billing: "subscription",
            account: "review",
            credential: nativeCredential("codex", "synthetic-review"),
          },
        },
        routes: {
          work: {
            clients: ["claude-code"],
            primary: { profile: "api", model: "gpt-6-sol", effort: "high" },
          },
        },
      }),
  });
  if (!loaded.ok) throw new Error(loaded.error.message);
  return loaded.value.config;
}
const text = {
  type: "message",
  id: "message",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text: "synthetic answer" }],
};
function response(output: Item[] = [text]) {
  return new Response(
    [
      {
        type: "response.created",
        response: { id: "upstream", status: "in_progress", output: [] },
      },
      ...output
        .filter((item) => item.type === "function_call")
        .map((item) => ({ type: "response.output_item.done", item })),
      {
        type: "response.completed",
        response: { id: "upstream", status: "completed", output },
      },
    ]
      .map((event) => `data: ${JSON.stringify(event)}\n\n`)
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}
async function collect(source: AsyncIterable<Item>) {
  const values: Item[] = [];
  for await (const value of source) values.push(value);
  return values;
}

describe("reviewed local continuation isolation", () => {
  it("does not mistake inherited record properties for configured routes", async () => {
    const base = config();
    const router = new SharedRouting(
      base,
      noopLogger,
      undefined,
      async () => response());
    try {
      for (const model of [
        "constructor",
        "toString",
        "hasOwnProperty",
        "__proto__",
      ]) {
        assert.equal(router.match({ model }, "claude-code"), undefined);
        await assert.rejects(
          collect(
            router.events(
              { model, messages: [{ role: "user", content: "synthetic" }] },
              "claude-code",
              model,
              new AbortController().signal,
            ),
          ),
          /unknown_route/,
        );
      }
    } finally {
      router.close();
    }
    const declared = new SharedRouting(
      { ...base, routes: { constructor: base.routes!["work"]! } },
      noopLogger,
      undefined,
      async () => response());
    try {
      assert.equal(
        declared.match({ model: "constructor" }, "claude-code"),
        "constructor",
      );
    } finally {
      declared.close();
    }
  });

  it("keeps scoped Messages history with its thread and branch across actions", async () => {
    const base = config();
    const profile = {
      provider: "claude" as const, product: "claude-code" as const, billing: "subscription" as const,
      account: "review", baseUrl: "http://127.0.0.1:1", credential: nativeCredential("claude", "synthetic-review"),
    };
    const requests: Item[] = [];
    const thought = nativeContent.filter(block => block.type === "thinking");
    const router = new SharedRouting({
      ...base,
      accessProfiles: { fixture: profile },
      routes: { work: { ...base.routes!.work!, clients: ["claude-code"],
        primary: { profile: "fixture", model: "claude-sonnet-5", effort: "high" },
      } },
    }, noopLogger, undefined, async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return new Response(messageFrames(nativeEvents(thought)).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    });
    const action = (thread: string) => router.actions.context(router.actions.create("claude-code", thread).id, "claude-code");
    const start = { model: "work", stream: true, messages: [{ role: "user", content: "first" }] };
    const follow = { ...start, messages: [...start.messages,
      { role: "assistant", content: thought }, { role: "user", content: "second" },
    ] };
    const send = (body: Item, context?: ActionContext) => collect(
      router.events(body, "claude-code", "work", new AbortController().signal, context),
    );
    try {
      const root = action("thread");
      assert.equal((await send(start, root)).at(-1)?.type, "message_stop");
      for (const foreign of [undefined, action("another-thread"), { ...root, agentId: "a".repeat(64) }]) {
        await assert.rejects(send(follow, foreign), /foreign_opaque_state/);
        assert.equal(requests.length, 1);
      }
      assert.equal((await send(follow, action("thread"))).at(-1)?.type, "message_stop");
      assert.equal(requests.length, 2);
      assert.deepEqual(requests[1]?.messages, follow.messages);
    } finally {
      router.close();
    }
  });

  it("withholds executable Messages tools when state publication fails", async () => {
    const tool = {
      type: "function_call",
      id: "tool",
      call_id: "read",
      name: "Read",
      arguments: "{}",
      status: "completed",
    };
    const router = new SharedRouting(
      config(),
      noopLogger,
      undefined,
      async () => response([tool]));
    const prepare = router.attempts.prepare.bind(router.attempts);
    router.attempts.prepare = async (request) => {
      const prepared = await prepare(request);
      return {
        ...prepared,
        commit: () => {
          throw new RoutingError("continuation_store_full", 503);
        },
      };
    };
    const seen: Item[] = [];
    const body = { model: "work", messages: [{ role: "user", content: "Read" }], stream: true };
    try {
      await assert.rejects(
        (async () => {
          for await (const event of router.events(
            body,
            "claude-code",
            "work",
            new AbortController().signal,
          ))
            seen.push(event);
        })(),
        /continuation_store_full/,
      );
      assert.ok(seen.length > 0);
      assert.equal(
        seen.some(
          (event) =>
            event.type === "content_block_stop" ||
            event.type === "message_stop",
        ),
        false,
      );
    } finally {
      router.close();
    }
  });
});
