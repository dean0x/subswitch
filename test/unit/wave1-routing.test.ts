import { nativeCredential } from "../fixtures/native-profile.js";
/** SYNTHETIC fixtures: authored envelopes and provider responses, no live inference. */
import { describe, it } from "node:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { loadConfig } from "../../src/config.js";
import { SharedRouting } from "../../src/routing/shared-routing.js";
import { QuotaStore } from "../../src/routing/quota-store.js";
import { classifyFailure } from "../../src/routing/provider-failure.js";
import { readBoundedBody } from "../../src/provider-transport.js";
import { routeChain } from "../../src/routing/routing-config.js";
import { AttemptFailure } from "../../src/routing/attempt-failure.js";
import { RoutingError } from "../../src/routing/routing-types.js";
import {
  allowanceScope,
  type AccessProfile,
  type Item,
  type RoutePolicy,
} from "../../src/routing/routing-types.js";
import { noopLogger } from "../../src/logger.js";
import { ProfileAuth } from "../../src/routing/profile-auth.js";
import { UsageCoordinator } from "../../src/routing/usage-coordinator.js";
import { ActionStore } from "../../src/routing/action-store.js";

async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of source) items.push(item);
  return items;
}
const code: AccessProfile = {
  provider: "codex",
  product: "chatgpt-codex",

  billing: "subscription",
  account: "one",
  credential: nativeCredential("codex", "synthetic-code"),
};
const api: AccessProfile = {
  provider: "codex",
  product: "chatgpt-codex",
  billing: "subscription",
  account: "two",
  credential: nativeCredential("codex", "synthetic-api"),
};
const messagesBody = {
  model: "work", max_tokens: 128, messages: [{ role: "user", content: "synthetic" }],
};
const policy: RoutePolicy = {
  clients: ["claude-code"],
  primary: { profile: "code", model: "gpt-6-sol", effort: "high" },
  fallbacks: [{ profile: "api", model: "gpt-6-sol", effort: "high" }],
  affinity: "native-or-explicit",
  transientTriggers: [],
};
const envelope = (text: string, complete = true) => ({
  text,
  complete,
  truncated: !complete,
});
const quota = () =>
  classifyFailure(
    code,
    429,
    envelope('{"error":{"code":"insufficient_quota"}}'),
    1000,
  );
const response = (events: Item[]) =>
  new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
const result = (id: string, output: Item[] = []) => [
  {
    type: "response.created",
    response: { id, status: "in_progress", output: [] },
  },
  ...output.flatMap((item, index) => [
    { type: "response.output_item.added", item, output_index: index },
    ...(item.type === "message" ? [{ type: "response.output_text.delta",
      output_index: index, delta: (item.content as Item[])[0]?.text }] : []),
    { type: "response.output_item.done", item, output_index: index },
  ]),
  { type: "response.completed", response: { id, status: "completed", output } },
];
const text = (value: string): Item => ({
  type: "message",
  role: "assistant",
  content: [{ type: "output_text", text: value }],
});
const full = (
  routes: Record<string, RoutePolicy> = { work: policy },
  accessProfiles: Record<string, AccessProfile> = { code, api },
) => {
  const loaded = loadConfig({
    configPath: "/synthetic/config.json",
    env: {},
    readFile: () =>
      JSON.stringify({
        configVersion: 2,
        accessProfiles,
        routes,
      }),
  });
  if (!loaded.ok) throw new Error(loaded.error.message);
  return loaded.value.config;
};
describe("Wave 1 configuration and failures (synthetic)", () => {
  it("rejects product mismatches, unsafe endpoints, extra regions and alias chains", () => {
    const invalid = [
      [{ ...code, product: "claude-code" }, /invalid_product/],
      [{ ...code, region: "global" }, /Unrecognized key: "region"/],
      [
        {
          ...code, provider: "claude",
          credential: { kind: "native-oauth", authFile: "/synthetic/auth.json" },
        },
        /credential_product_mismatch/,
      ],
      [{ ...code, baseUrl: "http://example.invalid" }, /unsafe_endpoint/],
      [
        { ...code, baseUrl: "https://example.invalid" },
        /endpoint_host_opt_in_required/,
      ],
    ] as const;
    for (const [profile, expected] of invalid) {
      const loaded = loadConfig({
        configPath: "/synthetic/config.json",
        env: {},
        readFile: () =>
          JSON.stringify({
            configVersion: 2,
            accessProfiles: { code: profile },
          }),
      });
      assert.equal(loaded.ok, false);
      if (!loaded.ok) assert.match(loaded.error.message, expected);
    }
    const chain = loadConfig({
      configPath: "/synthetic/config.json",
      env: {},
      readFile: () =>
        JSON.stringify({
          configVersion: 2,
          accessProfiles: { api },
          providers: { codex: { aliases: { a: "b", b: "gpt-6-sol" } } },
          routes: {
            work: {
              ...policy,
              primary: { profile: "api", model: "a", effort: "high" },
              fallbacks: [],
            },
          },
        }),
    });
    assert.equal(chain.ok, false);
    if (!chain.ok) assert.match(chain.error.message, /alias chains/);
  });
  it("preserves first unique target and distinct access profiles", () => {
    assert.equal(
      routeChain({
        ...policy,
        fallbacks: [policy.primary, ...policy.fallbacks, ...policy.fallbacks],
      }).length,
      2,
    );
  });
  it("requires exact product/status signatures and complete envelopes", () => {
    assert.equal(quota().kind, "quota");
    assert.equal(
      classifyFailure(
        code,
        429,
        envelope('{"error":{"message":"quota"}}'),
        1000,
      ).kind,
      "unknown",
    );
    assert.equal(
      classifyFailure(
        code,
        429,
        envelope('{"error":{"code":"insufficient_quota"}}', false),
        1000,
      ).kind,
      "unknown",
    );
    assert.equal(
      classifyFailure(
        code,
        403,
        envelope('{"error":{"code":"insufficient_quota"}}'),
        1000,
      ).kind,
      "unknown",
    );
    assert.equal(
      classifyFailure(
        code,
        403,
        envelope('{"error":{"code":"permission_error"}}'),
        1000,
      ).kind,
      "permission",
    );
  });
  it("enforces the byte cap and distinguishes exact EOF from truncation", async () => {
    const bounded = await readBoundedBody(
      new Response("é".repeat(500)).body,
      64,
    );
    assert.equal(Buffer.byteLength(bounded.text), 64);
    assert.equal(bounded.truncated, true);
    assert.equal(bounded.complete, false);
    const exact = await readBoundedBody(new Response("abcd").body, 4);
    assert.deepEqual(exact, { text: "abcd", complete: true, truncated: false });
  });
});
describe("commitment, cancellation and ownership (synthetic)", () => {
  it("falls back on a recognized first-event error and exposes only the selected reply", async () => {
    let attempts = 0;
    const router = new SharedRouting(
      full(),
      noopLogger,
      undefined,
      async () => {
        if (++attempts === 1)
          return response([
            {
              type: "error",
              error: {
                status: 429,
                code: "insufficient_quota",
                message: "abandoned",
              },
            },
          ]);
        return response(result("fallback", [text("ready")]));
      });
    const a = router.actions.create("claude-code", "thread");
    const events = await collect(
      router.events(
        { ...messagesBody, stream: true },
        "claude-code",
        "work",
        new AbortController().signal,
        router.actions.context(a.id, "claude-code"),
      ),
    );
    assert.equal(attempts, 2);
    assert.equal(events.filter((e) => e.type === "message_start").length, 1);
    assert.deepEqual(events.filter(e => e.type === "message_start").map(e => (e.message as Item).id), ["fallback"]);
    assert.doesNotMatch(JSON.stringify(events), /abandoned/);

    router.close();
  });
  it("holds a non-streaming attempt through completion and may replace its pre-output quota failure", async () => {
    let attempts = 0;
    const router = new SharedRouting(
      full(),
      noopLogger,
      undefined,
      async () => {
        if (++attempts === 1)
          return response([
            {
              type: "response.created",
              response: { id: "abandoned", status: "in_progress", output: [] },
            },
            {
              type: "error",
              error: {
                status: 429,
                code: "insufficient_quota",
              },
            },
          ]);
        return response(result("fallback", [text("ready")]));
      });
    const a = router.actions.create("claude-code", "thread");
    const events = await collect(
      router.events(
        { ...messagesBody, stream: false },
        "claude-code",
        "work",
        new AbortController().signal,
        router.actions.context(a.id, "claude-code"),
      ),
    );
    assert.equal(attempts, 2);
    assert.equal(events.filter((e) => e.type === "message_start").length, 1);
    assert.doesNotMatch(JSON.stringify(events), /abandoned/);
    router.close();
  });
  it("never routes unknown or auth/permission errors into subscription fallback", async t => {
    for (const [status, body, kind] of [
      [429, "<html>quota</html>", "unknown"],
      [401, '{"error":{"message":"bad key"}}', "unknown"],
      [
        403,
        '{"error":{"type":"permission_error"}}',
        "permission",
      ],
    ] as const) {
      let attempts = 0;
      const router = new SharedRouting(
        full(),
        noopLogger,
        undefined,
        async () => {
          attempts++;
          return new Response(body, { status });
        });
      if (status === 401)
        t.mock.method(router.attempts.auth, "refresh", () =>
          Promise.reject(new RoutingError("profile_auth_unavailable", 503)));
      const a = router.actions.create("claude-code", "thread");
      await assert.rejects(
        collect(
          router.events(
            messagesBody,
            "claude-code",
            "work",
            new AbortController().signal,
            router.actions.context(a.id, "claude-code"),
          ),
        ),
        (error: unknown) => status === 401
          ? error instanceof RoutingError && error.code === "profile_auth_unavailable" && error.status === 503
          : error instanceof AttemptFailure && error.failure.kind === kind && error.failure.status === status,
      );
      assert.equal(attempts, 1);
      router.close();
    }
  });
  it("enforces the shared total deadline with an injected monotonic clock", async () => {
    let elapsed = 0,
      calls = 0;
    let started!: () => void;
    const fetchStarted = new Promise<void>(resolve => { started = resolve; });
    const callbacks = new Map<number, () => void>();
    const router = new SharedRouting(
      full(),
      noopLogger,
      {
        now: () => 1000 + elapsed,
        monotonic: () => elapsed,
        random: () => 0.5,
        schedule: (callback, delay) => {
          callbacks.set(delay, callback);
          return () => {
            callbacks.delete(delay);
          };
        },
      },
      async (_url, init) => {
        calls++;
        started();
        return new Promise<Response>((_resolve, reject) =>
          init?.signal?.addEventListener(
            "abort",
            () => reject(init.signal?.reason),
            { once: true },
          ),
        );
      });
    const action = router.actions.create("claude-code", "thread");
    const pending = collect(
      router.events(
        messagesBody,
        "claude-code",
        "work",
        new AbortController().signal,
        router.actions.context(action.id, "claude-code"),
      ),
    );
    await fetchStarted;
    elapsed = 600000;
    callbacks.get(600000)!();
    await assert.rejects(pending, /request_timeout/);
    assert.equal(calls, 1);
    assert.equal(callbacks.size, 0);
    router.close();
  });
  it("does not start fallback after cancellation during fetch", async () => {
    const controller = new AbortController();
    let attempts = 0;
    const router = new SharedRouting(
      full(),
      noopLogger,
      undefined,
      async () => {
        attempts++;
        controller.abort();
        throw new Error("synthetic_disconnect");
      });
    const a = router.actions.create("claude-code", "thread");
    await assert.rejects(
      collect(
        router.events(
          messagesBody,
          "claude-code",
          "work",
          controller.signal,
          router.actions.context(a.id, "claude-code"),
        ),
      ),
      (error: unknown) =>
        error instanceof RoutingError &&
        error.code === "request_cancelled" &&
        error.status === 499,
    );
    assert.equal(attempts, 1);
    router.close();
  });
  it("releases a recovery probe when the consumer stops before the terminal", async () => {
    let now = 1000;
    const router = new SharedRouting(
      full({ work: { ...policy, primary: policy.fallbacks[0]!, fallbacks: [] } }),
      noopLogger,
      { now: () => now, monotonic: () => now, random: () => 0.5 },
      async () => response(result("synthetic", [text("complete")])));
    try {
      const credential = await router.attempts.auth.get(
        "api", new AbortController().signal,
      );
      const scope = router.attempts.auth.scope(credential);
      router.quota.fail({ ...quota(), scope });
      now = 62000;
      assert.equal(router.quota.readiness(scope), "eligible-for-retry");
      const events = router.events(
        { ...messagesBody, stream: true }, "claude-code", "work",
        new AbortController().signal,
      );
      assert.equal((await events.next()).value?.["type"], "message_start");
      assert.equal(router.quota.readiness(scope), "probing");
      await events.return(undefined);
      assert.equal(router.quota.readiness(scope), "eligible-for-retry");
    } finally {
      router.close();
    }
  });
  it("keeps later requests queued when a waiting request is cancelled", async () => {
    let release!: () => void,
      started!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const firstStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const calls: string[] = [];
    const router = new SharedRouting(
      full(),
      noopLogger,
      undefined,
      async (_url, init) => {
        calls.push(new Headers(init?.headers).get("chatgpt-account-id")!);
        if (calls.length === 1) {
          started();
          await gate;
          return new Response(
            JSON.stringify({
              error: {
                code: "insufficient_quota",
              },
            }),
            { status: 429 },
          );
        }
        return response(result("synthetic", [text("fallback")]));
      });
    const action = router.actions.create("claude-code", "thread");
    const context = router.actions.context(action.id, "claude-code");
    const run = (signal: AbortSignal) => collect(
      router.events(
        { ...messagesBody, stream: true }, "claude-code", "work", signal, context,
      ),
    );
    const pending: Promise<Item[]>[] = [];
    try {
      const first = run(new AbortController().signal);
      pending.push(first);
      await firstStarted;
      const cancellation = new AbortController();
      const waiting = run(cancellation.signal);
      pending.push(waiting);
      await new Promise<void>((resolve) => setImmediate(resolve));
      cancellation.abort(new Error("synthetic_waiter_cancelled"));
      await assert.rejects(waiting, /synthetic_waiter_cancelled/);
      const later = run(new AbortController().signal);
      pending.push(later);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(calls.length, 1);
      release();
      await Promise.all([first, later]);
      assert.equal(calls.length, 3);
      assert.equal(calls[0], "synthetic-code");
      assert.ok(calls.slice(1).every(account => account === "synthetic-api"));
    } finally {
      release();
      router.close();
      await Promise.allSettled(pending);
    }
  });
  it("rejects excessive comments and oversized single-chunk SSE events before commitment", async () => {
    for (const [raw, expected] of [
      [": comment\n\n".repeat(17), { code: "provider_prefix_limit", status: 502 }],
      [
        `data: ${"x".repeat(4 * 1024 * 1024 + 1)}\n\n`,
        { name: "Error", message: "sse_event_too_large" },
      ],
    ] as const) {
      let attempts = 0;
      const router = new SharedRouting(
        full(),
        noopLogger,
        undefined,
        async () => {
          attempts++;
          return new Response(raw, {
            headers: { "content-type": "text/event-stream" },
          });
        });
      const a = router.actions.create("claude-code", "thread");
      let events = 0;
      await assert.rejects(
        (async () => {
          for await (const _ of router.events(
            messagesBody,
            "claude-code",
            "work",
            new AbortController().signal,
            router.actions.context(a.id, "claude-code"),
          ))
            events++;
        })(),
        expected,
      );
      assert.equal(events, 0);
      assert.equal(attempts, 1);
      router.close();
    }
  });
  it("delivers the first valid event while the upstream completion is paused", async () => {
    const encoder = new TextEncoder();
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        source = c;
        c.enqueue(
          encoder.encode(
            'data: {"type":"response.created","response":{"id":"same","status":"in_progress","output":[]}}\n\n',
          ),
        );
      },
    });
    const router = new SharedRouting(
      full(),
      noopLogger,
      undefined,
      async () =>
        new Response(stream, {
          headers: { "content-type": "text/event-stream" },
        }));
    const a = router.actions.create("claude-code", "thread"),
      iterator = router.events(
        { ...messagesBody, stream: true },
        "claude-code",
        "work",
        new AbortController().signal,
        router.actions.context(a.id, "claude-code"),
      );
    const first = await iterator.next();
    assert.equal(first.value?.type, "message_start");
    source.enqueue(
      encoder.encode(
        'data: {"type":"response.completed","response":{"id":"same","status":"completed","output":[]}}\n\n',
      ),
    );
    source.close();
    await collect(iterator);
    router.close();
  });
  it("withholds executable tools on an incomplete terminal", async () => {
    const tool = {
      type: "function_call",
      id: "fc",
      call_id: "once",
      name: "Read",
      arguments: "{}",
      status: "completed",
    };
    const router = new SharedRouting(
      full(),
      noopLogger,
      undefined,
      async () =>
        response([
          {
            type: "response.created",
            response: { id: "same", status: "in_progress", output: [] },
          },
          { type: "response.output_item.added", item: tool, output_index: 0 },
          { type: "response.output_item.done", item: tool, output_index: 0 },
          {
            type: "response.incomplete",
            response: {
              id: "same",
              status: "incomplete",
              output: [tool],
              incomplete_details: { reason: "max_output_tokens" },
            },
          },
        ]));
    const a = router.actions.create("claude-code", "thread"),
      seen: Item[] = [];
    await assert.rejects(
      (async () => {
        for await (const e of router.events(
          { ...messagesBody, stream: true },
          "claude-code",
          "work",
          new AbortController().signal,
          router.actions.context(a.id, "claude-code"),
        ))
          seen.push(e);
      })(),
      (error: unknown) =>
        error instanceof RoutingError &&
        error.code === "incomplete_provider_tools" &&
        error.status === 502,
    );
    assert.equal(
      seen.filter((e) => e.type === "content_block_stop").length,
      0,
    );
    router.close();
  });
  it("reloads a native account replacement and isolates its allowance scope", async () => {
    const temp = await mkdtemp(join(tmpdir(), "subswitch-owned-auth-")),
      path = join(temp, "auth.json");
    const profile: AccessProfile = {
      provider: "codex",
      product: "chatgpt-codex",
      billing: "subscription",
      account: "slot",
      credential: { kind: "native-oauth", authFile: path },
    };
    const token = (account: string) =>
      `e30.${Buffer.from(JSON.stringify({ exp: Date.now() / 1000 + 3600, "https://api.openai.com/auth": { chatgpt_account_id: account } })).toString("base64url")}.synthetic`;
    const save = (account: string) =>
      writeFile(
        path,
        JSON.stringify({
          tokens: {
            access_token: token(account),
            account_id: account,
            refresh_token: "",
          },
        }),
        { mode: 0o600 },
      );
    try {
      await save("synthetic-account-one");
      const auth = new ProfileAuth({ native: profile }, noopLogger);
      const one = await auth.get("native", new AbortController().signal),
        firstScope = auth.scope(one);
      await save("synthetic-account-two");
      const two = await auth.get("native", new AbortController().signal);
      assert.notEqual(one.generation, two.generation);
      assert.notDeepEqual(firstScope, auth.scope(two));
      assert.equal(
        two.authHeaders["chatgpt-account-id"],
        "synthetic-account-two",
      );
      assert.throws(() => auth.validate(one), /credential_binding_mismatch/);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });

});
describe("metadata and action admission (synthetic)", () => {
  it("retains a newer inference blocker when an earlier metadata query returns", async () => {
    let now = 1000;
    const quotaStore = new QuotaStore({
      now: () => now,
      monotonic: () => now,
      random: () => 0.5,
    });
    let resolve!: (snapshot: {
      windows: {
        id: string;
        exhausted: false;
        observedAt: number;
        source: "usage";
      }[];
      complete: boolean;
      serviceableCredits: boolean;
    }) => void;
    const coordinator = new UsageCoordinator(
      quotaStore,
      async () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    const pending = coordinator.refresh(allowanceScope(code));
    now = 2000;
    quotaStore.fail(quota());
    now = 3000;
    resolve({
      windows: [
        { id: "quota", exhausted: false, observedAt: now, source: "usage" },
      ],
      complete: true,
      serviceableCredits: true,
    });
    assert.equal(await pending, false);
    assert.equal(quotaStore.readiness(allowanceScope(code)), "exhausted");
  });
  it("closes admission while existing requests settle and cancels only its own action", () => {
    const store = new ActionStore(),
      first = store.create("claude-code", "thread"),
      second = store.create("claude-code", "thread");
    const a = new AbortController(),
      b = new AbortController();
    const finishA = store.admit(store.context(first.id, "claude-code"), a),
      finishB = store.admit(store.context(second.id, "claude-code"), b);
    store.complete(first.id);
    assert.throws(
      () => store.context(first.id, "claude-code"),
      /action_admission_closed/,
    );
    store.cancel(second.id);
    assert.equal(b.signal.aborted, true);
    assert.equal(a.signal.aborted, false);
    finishA();
    finishB();
    assert.throws(() => store.context(first.id, "claude-code"), /action_state_lost/);
  });
});
describe("quota recovery and action affinity (synthetic)", () => {
  it("keeps a pinned fallback usable after the primary native credentials disappear", async () => {
    const directory = await mkdtemp(join(tmpdir(), "subswitch-primary-auth-"));
    const authFile = join(directory, "auth.json");
    const primary: AccessProfile = {
      provider: "codex",
      product: "chatgpt-codex",
      billing: "subscription",
      account: "synthetic",
      credential: { kind: "native-oauth", authFile },
    };
    const calls: string[] = [];
    const router = new SharedRouting(
      full({
        work: {
          ...policy,
          primary: {
            ...policy.primary,
            model: "gpt-6-sol",
          },
        },
      }, { code: primary, api }),
      noopLogger,
      undefined,
      async (_url, init) => {
        calls.push(new Headers(init?.headers).get("chatgpt-account-id")!);
        if (calls.length === 1)
          return new Response(
            JSON.stringify({
              error: { code: "insufficient_quota" },
            }),
            { status: 429 },
          );
        return response(result("synthetic", [text("fallback")]));
      });
    try {
      const token = `e30.${Buffer.from(JSON.stringify({
        exp: Date.now() / 1000 + 3600,
        "https://api.openai.com/auth": { chatgpt_account_id: "synthetic" },
      })).toString("base64url")}.synthetic`;
      await writeFile(authFile, JSON.stringify({
        tokens: {
          access_token: token, account_id: "synthetic", refresh_token: "",
        },
      }), { mode: 0o600 });
      const action = router.actions.create("claude-code", "thread");
      const context = router.actions.context(action.id, "claude-code");
      const run = (activeContext = context) => collect(
        router.events(
          { ...messagesBody, stream: true }, "claude-code", "work",
          new AbortController().signal, activeContext,
        ),
      );
      await run();
      assert.equal(router.actions.affinity(context, "work").chainIndex, 1);
      await rm(authFile);
      const resumed = await run();
      assert.equal(resumed.at(-1)?.type, "message_stop");
      assert.equal(calls.length, 3);
      assert.ok(calls.slice(1).every(account => account === "synthetic-api"));
      const unpinned = router.actions.create("claude-code", "thread");
      await assert.rejects(
        run(router.actions.context(unpinned.id, "claude-code")),
        /profile_credentials_missing/,
      );
      assert.equal(calls.length, 3);
    } finally {
      router.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
  it("fails on missing pinned credentials but skips unused fallback credentials", async () => {
    const pinned = nativeCredential("codex", "synthetic-pinned");
    const last = nativeCredential("codex", "synthetic-last");
    const calls: string[] = [];
    const router = new SharedRouting(
      full({
        work: {
          ...policy,
          fallbacks: [
            ...policy.fallbacks,
            { profile: "unused", model: "gpt-6-sol", effort: "high" },
            { profile: "last", model: "gpt-6-sol", effort: "high" },
          ],
        },
      }, {
        code, api: { ...api, credential: pinned },
        unused: {
          ...api, account: "unused",
          credential: { kind: "native-oauth", authFile: "/synthetic/missing-unused.json" },
        },
        last: {
          ...api, account: "last",
          credential: last,
        },
      }),
      noopLogger,
      undefined,
      async (_url, init) => {
        const key = new Headers(init?.headers).get("authorization")!;
        calls.push(key);
        if (key === "Bearer synthetic-code")
          return new Response(JSON.stringify({
            error: {
              code: "insufficient_quota",
            },
          }), { status: 429 });
        return response(result("synthetic", [text("ready")]));
      },
    );
    try {
      const action = router.actions.create("claude-code", "thread");
      const context = router.actions.context(action.id, "claude-code");
      const run = (activeContext = context) => collect(
        router.events(
          { ...messagesBody, stream: true }, "claude-code", "work",
          new AbortController().signal, activeContext,
        ),
      );
      await run();
      assert.equal(router.actions.affinity(context, "work").chainIndex, 1);
      await rm(pinned.authFile);
      await assert.rejects(run(), /profile_credentials_missing/);
      assert.deepEqual(calls, ["Bearer synthetic-code", "Bearer synthetic-pinned"]);
      const next = router.actions.create("claude-code", "thread");
      await run(router.actions.context(next.id, "claude-code"));
      assert.equal(calls.at(-1), "Bearer synthetic-last");
    } finally {
      router.close();
    }
  });
  it("backs off a failed recovery probe without erasing overlapping window facts", () => {
    let now = 1000;
    const store = new QuotaStore({
      now: () => now,
      monotonic: () => now,
      random: () => 0.5,
    });
    store.fail(quota());
    now = 62000;
    assert.equal(store.reserve(allowanceScope(code)), true);
    store.recoveryFailure(allowanceScope(code));
    assert.equal(store.readiness(allowanceScope(code)), "exhausted");
    assert.equal(store.observations(allowanceScope(code))[0]?.exhausted, true);
    now = 181000;
    assert.equal(store.reserve(allowanceScope(code)), false);
    now = 183000;
    assert.equal(store.reserve(allowanceScope(code)), true);
  });
  it("reserves one half-open probe and preserves independent blockers and stale observations", () => {
    let now = 1000;
    const store = new QuotaStore({
      now: () => now,
      monotonic: () => now,
      random: () => 0.5,
    });
    const failure = quota();
    failure.windows = [
      {
        id: "five-hour",
        exhausted: true,
        resetAt: 61000,
        observedAt: now,
        source: "inference",
      },
      {
        id: "weekly",
        exhausted: true,
        resetAt: 900000,
        observedAt: now,
        source: "inference",
      },
    ];
    store.fail(failure);
    assert.equal(
      store.observe(
        allowanceScope(code),
        [
          {
            id: "five-hour",
            exhausted: false,
            observedAt: 1000,
            source: "usage",
          },
        ],
        999,
      ),
      false,
    );
    now = 62000;
    assert.equal(store.reserve(allowanceScope(code)), true);
    assert.equal(store.reserve(allowanceScope(code)), false);
    store.success(allowanceScope(code));
    assert.equal(store.readiness(allowanceScope(code)), "available");
    assert.equal(
      store
        .observations(allowanceScope(code))
        .filter((w) => w.exhausted === true).length,
      2,
    );
  });
  it("keeps action A on fallback while restored primary serves same-thread action B", async () => {
    let now = 1000,
      codeAttempts = 0;
    const calls: { account: string | null; body: Item }[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      calls.push({ account: new Headers(init?.headers).get("chatgpt-account-id"), body });
      if (new Headers(init?.headers).get("chatgpt-account-id") === "synthetic-code") {
        if (++codeAttempts === 1)
          return new Response(
            JSON.stringify({
              error: {
                code: "insufficient_quota",
              },
            }),
            { status: 429 },
          );
        return response(result("collision", [text("primary-B")]));
      }
      if (
        Array.isArray(body.input) &&
        body.input.some((i: Item) => i.type === "function_call_output")
      )
        return response(result("collision", [text("fallback-A-completed")]));
      return response(
        result("collision", [
          {
            type: "function_call",
            id: "tool",
            call_id: "read-once",
            name: "read",
            arguments: "{}",
            status: "completed",
          },
        ]),
      );
    };
    const router = new SharedRouting(
      full(),
      noopLogger,
      { now: () => now, monotonic: () => now, random: () => 0.5 },
      fetchImpl);
    const a = router.actions.create("claude-code", "thread");
    const ac = router.actions.context(a.id, "claude-code");
    const initial = {
      model: "work",
      stream: true,
      max_tokens: 128,
      tools: [{ name: "read", input_schema: { type: "object", properties: {} } }],
      messages: [{ role: "user", content: "Read once." }],
    };
    const aEvents = await collect(
      router.events(initial, "claude-code", "work", new AbortController().signal, ac),
    );
    const call = aEvents.find(event => event.type === "content_block_start")?.content_block;
    assert.deepEqual(call, { type: "tool_use", id: "read-once", name: "read", input: {} });
    assert.equal(router.actions.affinity(ac, "work").chainIndex, 1);
    now += 61000;
    const b = router.actions.create("claude-code", "thread");
    const bc = router.actions.context(b.id, "claude-code");
    await collect(
      router.events(initial, "claude-code", "work", new AbortController().signal, bc),
    );
    const resumed = await collect(
      router.events(
        {
          ...initial,
          messages: [...initial.messages, { role: "assistant", content: [call] },
            { role: "user", content: [{ type: "tool_result", tool_use_id: "read-once",
              content: "unpredictable-read-result" }] }],
        },
        "claude-code",
        "work",
        new AbortController().signal,
        ac,
      ),
    );
    assert.equal(calls.length, 4);
    assert.equal(calls[2]!.account, "synthetic-code");
    assert.equal(calls[3]!.account, "synthetic-api");
    assert.equal(calls[3]!.body.previous_response_id, undefined);
    const input = calls[3]!.body.input as Item[];
    assert.deepEqual(input.filter(item => item.type === "function_call" || item.type === "function_call_output"), [
      { type: "function_call", call_id: "read-once", name: "read", arguments: "{}" },
      { type: "function_call_output", call_id: "read-once", output: "unpredictable-read-result" },
    ]);
    const delta = resumed.find(event => event.type === "content_block_delta")?.delta;
    assert.deepEqual(delta, { type: "text_delta", text: "fallback-A-completed" });
    router.close();
  });
  it("requires action identity before a route with fallback can start", async t => {
    const fetchImpl = t.mock.fn<typeof fetch>(() => assert.fail("unexpected dispatch"));
    const router = new SharedRouting(full(), noopLogger, undefined, fetchImpl);
    t.after(() => router.close());
    await assert.rejects(collect(router.events(messagesBody, "claude-code", "work", new AbortController().signal)),
      { code: "action_identity_required", status: 409 });
    assert.equal(fetchImpl.mock.callCount(), 0);
  });

  it("stops on a committed quota failure and never starts another attempt", async () => {
    let attempts = 0;
    const router = new SharedRouting(
      full(),
      noopLogger,
      undefined,
      async () => {
        attempts++;
        return response([
          {
            type: "response.created",
            response: { id: "x", status: "in_progress", output: [] },
          },
          {
            type: "error",
            error: {
              status: 429,
              code: "insufficient_quota",
            },
          },
        ]);
      });
    const a = router.actions.create("claude-code", "thread");
    await assert.rejects(
      collect(
        router.events(
          { ...messagesBody, stream: true },
          "claude-code",
          "work",
          new AbortController().signal,
          router.actions.context(a.id, "claude-code"),
        ),
      ),
      /quota/,
    );
    assert.equal(attempts, 1);
    router.close();
  });
  it("delivers text that arrives together with the failure, then stops", async () => {
    let attempts = 0;
    const router = new SharedRouting(full(), noopLogger, undefined, async () => {
      attempts++;
      return response([
        { type: "response.created", response: { id: "x", status: "in_progress", output: [] } },
        { type: "response.output_item.added", item: text(""), output_index: 0 },
        { type: "response.output_text.delta", output_index: 0, delta: "first " },
        { type: "response.output_text.delta", output_index: 0, delta: "second" },
        { type: "error", error: { status: 429, code: "insufficient_quota" } },
      ]);
    });
    const a = router.actions.create("claude-code", "thread");
    const seen: Item[] = [];
    await assert.rejects(
      (async () => {
        for await (const event of router.events(
          { ...messagesBody, stream: true }, "claude-code", "work",
          new AbortController().signal, router.actions.context(a.id, "claude-code"),
        )) seen.push(event);
      })(),
      /quota/,
    );
    assert.deepEqual(seen.map(event => event.type),
      ["message_start", "content_block_start", "content_block_delta", "content_block_delta"]);
    assert.deepEqual(seen.slice(2).map(event => (event.delta as Item).text), ["first ", "second"]);
    assert.equal(attempts, 1);
    router.close();
  });
});
