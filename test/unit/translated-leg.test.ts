import assert from "node:assert/strict";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { PassThrough, Transform } from "node:stream";
import { it } from "node:test";
import type { AnthropicErrorType, ProxyError } from "../../src/errors.js";
import type { LimitObservation } from "../../src/limit-observation.js";
import type { Logger } from "../../src/logger.js";
import { err, ok } from "../../src/result.js";
import type { ClassifiedFailure } from "../../src/routing/routing-types.js";
import { runTranslatedLeg, type TranslatedLegOptions } from "../../src/translated-leg.js";
import { sampleLimitKey } from "../fixtures/limit-context.js";

const requiresExplicitRedirectPolicy = (
  res: ServerResponse,
  options: Omit<TranslatedLegOptions<string>, "redirect">,
): void => {
  // @ts-expect-error Callers must select a redirect policy.
  void runTranslatedLeg(res, options);
};
void requiresExplicitRedirectPolicy;

const options = (overrides: Partial<TranslatedLegOptions<string>> = {}): TranslatedLegOptions<string> => ({
  url: "https://upstream.invalid/stream",
  model: "fixture-model",
  name: "fixture",
  body: { input: "hello" },
  wantStream: false,
  requestTimeoutMs: 5_000,
  streamIdleTimeoutMs: 5_000,
  maxAggregateBytes: 1024,
  logger: { log() {} },
  events: {
    upstream401Refreshing: "fixture_upstream_401_refreshing",
    retryBoundViolated: "fixture_retry_bound_violated",
    upstreamError: "fixture_upstream_error",
    streamInterrupted: "fixture_stream_interrupted",
    credentialLoadFailed: "fixture_credential_load_failed",
  },
  auth: {
    refreshable: false,
    getCredentials: async () => ok("initial"),
    forceRefresh: async () => assert.fail("Unexpected refresh"),
  },
  buildHeaders: (credential) => ({ "x-fixture-auth": credential }),
  fetchImpl: async () => new Response("frame"),
  redirect: "error",
  createTranslator: () => ({ parser: new PassThrough(), translator: new PassThrough() }),
  aggregateFrames: (frames) => ok({ kind: "message", message: { text: frames.join("") } }),
  renderUpstreamError: (status) => ({ status, type: "api_error", message: "upstream rejected request" }),
  ...overrides,
});

const response = (): ServerResponse => {
  const res = new ServerResponse(new IncomingMessage(new Socket()));
  res.setHeader("x-test", "1");
  return res;
};

const note = "The switch to Claude did not run because the conversation holds thinking blocks.";
const take = { mode: "take" } as const;
const report = { mode: "report", note } as const;

for (const cause of ["credential_missing", "credential_expired"] as const) {
  for (const step of ["getCredentials", "forceRefresh"] as const) {
    it(`keeps ${cause} from ${step} local even with a hand-off`, async (t) => {
      const res = response();
      const error = { kind: "auth", cause, message: "sign in again" } as const;
      const fetchImpl = t.mock.fn(async () => new Response(null, { status: 401 }));
      const refreshable = step === "forceRefresh";
      const outcome = await runTranslatedLeg(res, options({ handOff: take, fetchImpl,
        auth: { ...options().auth, refreshable, [step]: async () => err(error) },
      }));

      assert.equal(outcome, undefined);
      assert.equal(res.statusCode, 401);
      assert.equal(res.writableEnded, true);
      assert.equal(fetchImpl.mock.callCount(), refreshable ? 1 : 0);
      assert.equal(res.listenerCount("close"), 0);
    });
  }
}

it("does not return a hand-off after the response head is sent", async (t) => {
  const res = response();
  const end = t.mock.method(res, "end");
  const outcome = await runTranslatedLeg(res, options({ handOff: take, auth: {
    ...options().auth, getCredentials: async () => {
      res.writeHead(200);
      return err({ kind: "auth", cause: "credential_refused", message: "sign in again" });
    },
  } }));

  assert.equal(outcome, undefined);
  assert.equal(res.statusCode, 200);
  assert.equal(end.mock.callCount(), 0);
});

for (const source of ["initial read", "prepare", "inference"] as const) {
  it(`only takes a caller refusal from inference, not from ${source === "inference" ? "another source" : source}`, async (t) => {
    const res = response();
    const end = t.mock.method(res, "end");
    const error = { kind: "auth", cause: "credential_refused", message: "sign in again" } as const;
    const fetchImpl = t.mock.fn(async () => new Response(null, { status: 401 }));
    const outcome = await runTranslatedLeg(res, options({ handOff: take, fetchImpl,
      ...(source === "prepare" ? { prepareBody: async () => err({ kind: "unauthorized" as const }) } : {}),
      auth: { refreshable: true, getCredentials: async () => source === "initial read" ? err(error) : ok("initial"),
        forceRefresh: async () => err(error) },
    }));

    assert.equal(fetchImpl.mock.callCount(), source === "inference" ? 1 : 0);
    if (source === "inference") {
      assert.deepEqual(outcome, { kind: "sign_in_failed", reason: "upstream_auth", error });
      assert.equal(res.headersSent, false);
    } else {
      assert.equal(outcome, undefined);
      assert.equal(res.statusCode, 401);
      assert.equal(end.mock.calls[0]?.arguments[0], '{"type":"error","error":{"type":"authentication_error","message":"sign in again"}}');
    }
  });
}

for (const error of [
  { kind: "auth", message: "reauthorization_required" },
  { kind: "upstream", status: 500, message: "credential load failed" },
  { kind: "timeout", message: "credential load timed out" },
] as const satisfies readonly ProxyError[]) {
  it(`keeps the original ${error.kind} reply after a 401 when no cause maps`, async (t) => {
    const baseline = response();
    const res = response();
    const before = t.mock.method(baseline, "end");
    const after = t.mock.method(res, "end");
    const inputs = options({ fetchImpl: async () => new Response(null, { status: 401 }),
      auth: { ...options().auth, refreshable: true, forceRefresh: async () => err(error) },
    });
    await runTranslatedLeg(baseline, inputs);
    const outcome = await runTranslatedLeg(res, { ...inputs, handOff: report });

    assert.equal(outcome, undefined);
    assert.equal(res.statusCode, baseline.statusCode);
    assert.equal(after.mock.calls[0]?.arguments[0], before.mock.calls[0]?.arguments[0]);
  });
}

for (const handOff of [undefined, report]) {
  it(`writes the local sign-in error ${handOff === undefined ? "without an option" : "without a report note even when requested"}`, async (t) => {
    const res = response();
    const end = t.mock.method(res, "end");
    const error = { kind: "auth", cause: "credential_missing", message: "sign in again" } as const;
    const outcome = await runTranslatedLeg(res, options({ handOff, auth: {
      ...options().auth, getCredentials: async () => err(error),
    } }));

    assert.equal(res.statusCode, 401);
    assert.equal(end.mock.calls[0]?.arguments[0], '{"type":"error","error":{"type":"authentication_error","message":"sign in again"}}');
    assert.equal(outcome, undefined);
  });
}

it("takes the final inference 401, cancels its body and keeps the warning", async (t) => {
  const res = response();
  const cancel = t.mock.fn();
  const pull = t.mock.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
    controller.enqueue(new Uint8Array(4096));
  });
  const log = t.mock.fn<Logger["log"]>();
  const final = new Response(new ReadableStream({ pull, cancel }, { highWaterMark: 0 }), { status: 401 });
  const fetchImpl = t.mock.fn(async () => final);
  fetchImpl.mock.mockImplementationOnce(async () => new Response(null, { status: 401 }));
  const outcome = await runTranslatedLeg(res, options({ handOff: take, logger: { log }, fetchImpl,
    auth: { ...options().auth, refreshable: true, forceRefresh: async () => ok("renewed") },
  }));

  assert.equal(fetchImpl.mock.callCount(), 2);
  assert.equal(cancel.mock.callCount(), 1);
  assert.equal(pull.mock.callCount(), 0);
  assert.equal(res.headersSent, false);
  assert.equal(res.writableEnded, false);
  assert.equal(outcome?.reason, "upstream_auth");
  assert.deepEqual(log.mock.calls.map(({ arguments: args }) => args), [
    ["warn", "fixture_upstream_401_refreshing", { model: "fixture-model" }],
    ["warn", "fixture_upstream_error", { model: "fixture-model", status: 401 }],
  ]);
});

for (const retryAfter of ["25", "PRIVATE-RETRY-MARKER"]) {
  it(`reports a fixed 401 and keeps only safe headers (${retryAfter === "25" ? "valid" : "invalid"} retry-after)`, async (t) => {
    const res = response();
    const writeHead = t.mock.method(res, "writeHead");
    const end = t.mock.method(res, "end");
    const log = t.mock.fn<Logger["log"]>();
    const outcome = await runTranslatedLeg(res, options({ handOff: report, logger: { log },
      fetchImpl: async () => new Response("PRIVATE-BODY-MARKER", { status: 401,
        headers: { "retry-after": retryAfter, "x-private": "PRIVATE-HEADER-MARKER" } }),
      renderUpstreamError: (status, detail, headers, body) => ({ status, type: "authentication_error",
        message: body?.complete === false && detail === "" ? "fixed provider text" : "unexpected body state",
        headers: Object.fromEntries(headers),
      }),
    }));

    assert.equal(res.statusCode, 401);
    const body = end.mock.calls[0]?.arguments[0];
    assert.equal(body, `{"type":"error","error":{"type":"authentication_error","message":"fixed provider text ${note}"}}`);
    const head = writeHead.mock.calls[0]?.arguments[1];
    assert.deepEqual(head, { "content-type": "application/json", "x-subswitch-synthesized": "1",
      ...(retryAfter === "25" ? { "retry-after": "25" } : {}) });
    assert.equal(JSON.stringify({ head, body, logs: log.mock.calls.map(({ arguments: args }) => args), outcome }).includes("PRIVATE-"), false);
    assert.equal(outcome?.reason, "upstream_auth");
  });
}

for (const status of [400, 403, 408, 429, 500, 503, 529]) {
  it(`does not map HTTP ${status} even if the upstream body says authentication_error`, async (t) => {
    const res = response();
    const end = t.mock.method(res, "end");
    const outcome = await runTranslatedLeg(res, options({ handOff: report, fetchImpl: async () =>
      Response.json({ error: { type: "authentication_error" } }, { status }) }));

    assert.equal(outcome, undefined);
    assert.equal(res.statusCode, status);
    assert.equal(end.mock.calls[0]?.arguments[0], '{"type":"error","error":{"type":"api_error","message":"upstream rejected request"}}');
  });
}

// The whole JSON envelope fits exactly in the runner's 2 KiB error peek.
const exactEnvelope = '{"error":{"code":1308}}'.padEnd(2048, " ");
const interruptedEnvelope = () => {
  let sent = false;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent) controller.error(new Error("fixture read interrupted"));
      else {
        controller.enqueue(Buffer.from(exactEnvelope));
        sent = true;
      }
    },
  });
};

for (const status of [429, 200]) {
  for (const [label, makeBody, expected] of [
    ["a clean end at the peek limit", () => exactEnvelope, "Plan limit reached."],
    ["an overflow after a valid JSON prefix", () => `${exactEnvelope}extra`, "Upstream refused the request."],
    ["an interrupted read", interruptedEnvelope, "Upstream refused the request."],
  ] as const) {
    it(`uses the body completeness for ${label} on HTTP ${status}`, async (t) => {
      const res = response();
      const end = t.mock.method(res, "end");
      const render = (detail: string, body?: { readonly complete: boolean }) => {
        let message = "Missing body state.";
        if (body?.complete === false) message = "Upstream refused the request.";
        if (body?.complete === true) {
          assert.deepEqual(JSON.parse(detail), { error: { code: 1308 } });
          message = "Plan limit reached.";
        }
        return { status: 429, type: "rate_limit_error" as const, message };
      };
      await runTranslatedLeg(res, options({
        abortOnResponseTimeout: true,
        fetchImpl: async () => new Response(makeBody(), {
          status, headers: { "content-type": "application/json", "retry-after": "25" },
        }),
        renderUpstreamError: (_status, detail, _headers, body) => render(detail, body),
        renderJsonResponse: render,
      }));

      assert.equal(res.statusCode, 429);
      assert.equal(end.mock.calls[0]?.arguments[0], JSON.stringify({
        type: "error", error: { type: "rate_limit_error", message: expected },
      }));
      assert.equal(res.getHeader("retry-after"), undefined);
    });
  }
}

it("limits aggregate frames by UTF-8 bytes when selected", async () => {
  const res = response();
  await runTranslatedLeg(res, options({ maxAggregateBytes: 3, countAggregateUtf8Bytes: true, fetchImpl: async () => new Response("éé"),
    aggregateFrames: () => assert.fail("An incomplete response must not reach the aggregator"),
  }));
  assert.equal(res.statusCode, 502);
});

it("accepts multibyte aggregate frames within the default string length limit", async () => {
  const res = response();
  await runTranslatedLeg(res, options({ maxAggregateBytes: 3, fetchImpl: async () => new Response("éé") }));
  assert.equal(res.statusCode, 200);
});

it("sets the close listener before credential load", async () => {
  const res = response();
  const { auth } = options();
  let aborted = false;
  let fetchCalls = 0;
  await runTranslatedLeg(res, options({
    auth: {
      ...auth,
      getCredentials: async (signal) => {
        res.emit("close");
        aborted = signal.aborted;
        return err({ kind: "auth", message: "cancelled" });
      },
    },
    fetchImpl: async () => {
      fetchCalls += 1;
      return new Response("frame");
    },
  }));

  assert.equal(aborted, true);
  assert.equal(fetchCalls, 0);
  assert.equal(res.listenerCount("close"), 0);
});

it("ends a pending credential wait on client close without a fetch", async (t) => {
  const res = response();
  const { auth } = options();
  const fetchImpl = t.mock.fn(async () => new Response("frame"));
  const logs: unknown[] = [];
  const run = runTranslatedLeg(res, options({
    auth: { ...auth, getCredentials: () => new Promise(() => {}) },
    logger: { log: (level, event, fields) => logs.push({ level, event, fields }) },
    fetchImpl,
  }));
  res.destroy();
  res.emit("close");
  const settled = await Promise.race([run.then(() => true), new Promise<boolean>((resolve) => setImmediate(resolve, false))]);

  assert.equal(settled, true, "the runner must settle after close");
  assert.equal(fetchImpl.mock.callCount(), 0);
  assert.equal(res.listenerCount("close"), 0);
  assert.deepEqual(logs, [], "a cancelled credential wait is not a fault");
});

it("logs the cause name and returns a 500 without a fetch when the credential source throws", async (t) => {
  const res = response();
  const end = t.mock.method(res, "end");
  const fetchImpl = t.mock.fn(async () => new Response("frame"));
  const logs: unknown[] = [];
  const outcome = await runTranslatedLeg(res, options({
    auth: {
      ...options().auth,
      getCredentials: async () => {
        throw Object.assign(new Error("fixture credential source detail"), { name: "FixtureLoadError" });
      },
    },
    logger: { log: (level, event, fields) => logs.push({ level, event, fields }) },
    fetchImpl,
  }));

  assert.equal(outcome, undefined);
  assert.equal(res.statusCode, 500);
  assert.equal(end.mock.calls[0]?.arguments[0],
    '{"type":"error","error":{"type":"api_error","message":"fixture credential load failed"}}');
  assert.equal(fetchImpl.mock.callCount(), 0);
  assert.deepEqual(logs, [
    { level: "error", event: "fixture_credential_load_failed", fields: { model: "fixture-model", errorCode: "FixtureLoadError" } },
  ]);
});

for (const step of ["getCredentials", "forceRefresh"] as const) {
  it(`logs unknown and returns a fixed 500 when ${step} rejects with text`, async (t) => {
    const rejectedText = "FAKE-CREDENTIAL-TEXT";
    const res = response();
    const end = t.mock.method(res, "end");
    const log = t.mock.fn<Logger["log"]>();
    const fetchImpl = t.mock.fn(async () => new Response("denied", { status: 401 }));
    const refreshable = step === "forceRefresh";
    await runTranslatedLeg(res, options({
      auth: { ...options().auth, refreshable, [step]: () => Promise.reject(rejectedText) },
      logger: { log }, fetchImpl,
    }));

    assert.equal(res.statusCode, 500);
    assert.equal(end.mock.calls[0]?.arguments[0],
      '{"type":"error","error":{"type":"api_error","message":"fixture credential load failed"}}');
    assert.equal(fetchImpl.mock.callCount(), refreshable ? 1 : 0);
    const logs = log.mock.calls.map(({ arguments: args }) => args);
    assert.equal(JSON.stringify(logs).includes(rejectedText), false, "log fields must not contain the rejection text");
    const failures = logs.filter(([level, event]) => level !== "warn" || event !== "fixture_upstream_401_refreshing");
    assert.deepEqual(failures, [
      ["error", "fixture_credential_load_failed", { model: "fixture-model", errorCode: "unknown" }],
    ]);
  });
}

for (const rejectedBy of ["prepareBody", "upstream"] as const) {
  it(`prepares the body again with the refreshed credential after a 401 from ${rejectedBy}`, async (t) => {
    const res = response();
    const getCredentials = t.mock.fn(async (_signal: AbortSignal) => ok("initial"));
    const forceRefresh = t.mock.fn(async (_signal: AbortSignal, _failed: string) => ok("renewed"));
    const prepareBody = t.mock.fn(async (credential: string, _signal: AbortSignal) =>
      rejectedBy === "prepareBody" && credential === "initial"
        ? err({ kind: "unauthorized" as const })
        : ok({ input: `prepared with ${credential}` }));
    const fetchImpl = t.mock.fn<typeof fetch>(async (_url, init) =>
      rejectedBy === "upstream" && init?.body === '{"input":"prepared with initial"}'
        ? new Response("denied", { status: 401 })
        : new Response("frame"));

    await runTranslatedLeg(res, options({
      auth: { refreshable: true, getCredentials, forceRefresh }, prepareBody, fetchImpl,
    }));

    assert.equal(forceRefresh.mock.callCount(), 1);
    const signal = getCredentials.mock.calls[0]?.arguments[0];
    assert.ok(signal instanceof AbortSignal);
    assert.deepEqual(forceRefresh.mock.calls[0]?.arguments, [signal, "initial"]);
    assert.deepEqual(prepareBody.mock.calls.map(({ arguments: args }) => args), [["initial", signal], ["renewed", signal]]);
    assert.deepEqual(fetchImpl.mock.calls.map(({ arguments: [, init] }) => [init?.headers, init?.body]), [
      ...(rejectedBy === "upstream" ? [[{ "x-fixture-auth": "initial" }, '{"input":"prepared with initial"}']] : []),
      [{ "x-fixture-auth": "renewed" }, '{"input":"prepared with renewed"}'],
    ]);
    assert.equal(res.statusCode, 200);
  });
}

for (const [refreshable, rejects] of [
  [false, ["prepareBody"]],
  [true, ["prepareBody", "prepareBody"]],
  [true, ["prepareBody", "upstream"]],
  [true, ["upstream", "prepareBody"]],
] as const) {
  it(`stops after ${rejects.join(" then ")} rejects the credential (refreshable: ${refreshable})`, async (t) => {
    const res = response();
    const end = t.mock.method(res, "end");
    const forceRefresh = t.mock.fn(async () => ok("renewed"));
    const prepareBody = t.mock.fn(async (credential: string) =>
      rejects[credential === "initial" ? 0 : 1] === "prepareBody"
        ? err({ kind: "unauthorized" as const })
        : ok({ input: "prepared" }));
    const fetchImpl = t.mock.fn(async () => new Response("denied", { status: 401 }));
    const logs: string[] = [];

    const outcome = await runTranslatedLeg(res, options({ handOff: report,
      auth: { ...options().auth, refreshable, forceRefresh }, prepareBody, fetchImpl,
      logger: { log: (_level, event) => logs.push(event) },
    }));

    assert.equal(outcome?.reason, rejects.at(-1) === "upstream" ? "upstream_auth" : undefined);

    assert.equal(forceRefresh.mock.callCount(), refreshable ? 1 : 0);
    assert.equal(prepareBody.mock.callCount(), rejects.length);
    assert.equal(fetchImpl.mock.callCount(), rejects.some((source) => source === "upstream") ? 1 : 0);
    assert.equal(res.statusCode, 401);
    assert.equal(end.mock.calls[0]?.arguments[0], rejects.at(-1) === "prepareBody"
      ? '{"type":"error","error":{"type":"authentication_error","message":"fixture request unauthorized"}}'
      : `{"type":"error","error":{"type":"api_error","message":"upstream rejected request ${note}"}}`);
    assert.deepEqual(logs, [
      ...(refreshable ? ["fixture_upstream_401_refreshing"] : []),
      ...(rejects.at(-1) === "upstream" ? ["fixture_upstream_error"] : []),
    ]);
  });
}

for (const hasCodeSet of [false, true]) {
  it(`logs unknown and returns a 500 for an undeclared prepareBody code (code set: ${hasCodeSet})`, async (t) => {
    const res = response();
    const log = t.mock.fn<Logger["log"]>();
    const prepareErrorCodes = new Set(["fixture_failed"]);

    await runTranslatedLeg(res, options({
      prepareBody: async () => err({ kind: "failed", errorCode: "fixture_undeclared" }),
      ...(hasCodeSet ? { prepareErrorCodes } : {}),
      logger: { log },
    }));

    assert.equal(res.statusCode, 500);
    assert.deepEqual(log.mock.calls.map(({ arguments: args }) => args), [
      ["error", "fixture_credential_load_failed", { model: "fixture-model", errorCode: "unknown" }],
    ]);
  });
}

for (const failure of ["result", "rejection", "throw"] as const) {
  it(`logs only the error code for a prepareBody ${failure} and returns a 500 without a fetch`, async (t) => {
    const res = response();
    const end = t.mock.method(res, "end");
    const fetchImpl = t.mock.fn(async () => new Response("frame"));
    const logs: unknown[] = [];
    const prepareBody = () => {
      const cause = new Error("fake fixture detail");
      if (failure === "throw") throw cause;
      if (failure === "rejection") return Promise.reject(cause);
      return Promise.resolve(err({ kind: "failed" as const, errorCode: "fixture_failed", detail: cause.message }));
    };

    await runTranslatedLeg(res, options({
      auth: { ...options().auth, refreshable: true }, prepareBody, prepareErrorCodes: new Set(["fixture_failed"]), fetchImpl,
      logger: { log: (level, event, fields) => logs.push({ level, event, fields }) },
    }));

    assert.equal(res.statusCode, 500);
    assert.equal(end.mock.calls[0]?.arguments[0],
      '{"type":"error","error":{"type":"api_error","message":"fixture credential load failed"}}');
    assert.equal(fetchImpl.mock.callCount(), 0);
    assert.deepEqual(logs, [{
      level: "error", event: "fixture_credential_load_failed",
      fields: { model: "fixture-model", errorCode: failure === "result" ? "fixture_failed" : "Error" },
    }]);
  });
}

for (const source of ["result", "exception"] as const) {
  it(`does not report undeclared text from a preparation ${source}`, async () => {
    const res = response();
    const codes: unknown[] = [];
    const prepareBody = async () => {
      const detail = "FAKE-PREPARE-DETAIL";
      if (source === "exception") throw Object.assign(new Error(detail), { name: detail });
      return err({ kind: "failed" as const, errorCode: detail });
    };
    await runTranslatedLeg(res, options({
      prepareBody, logger: { log: (_level, _event, fields) => codes.push(fields?.errorCode) },
    }));
    assert.equal(res.statusCode, 500);
    assert.equal(codes.length, 1);
    assert.equal(codes[0] === "unknown", true);
  });
}

it("does not start another credential step after close while it discards a 401", { timeout: 1000 }, async (t) => {
  const res = response();
  const prepareBody = t.mock.fn(async () => ok({ input: "prepared" }));
  const forceRefresh = t.mock.fn(async () => ok("renewed"));
  const fetchImpl = t.mock.fn(async () => new Response(new ReadableStream({
    cancel: () => { res.emit("close"); return new Promise<void>(() => {}); },
  }), { status: 401 }));
  await runTranslatedLeg(res, options({
    auth: { ...options().auth, refreshable: true, forceRefresh }, prepareBody, fetchImpl,
  }));
  assert.equal(res.statusCode, 504);
  assert.equal(forceRefresh.mock.callCount(), 0);
  assert.equal(prepareBody.mock.callCount(), 1);
  assert.equal(fetchImpl.mock.callCount(), 1);
});

it("ends a pending prepareBody wait on close with a timeout and no log or fetch", { timeout: 1000 }, async (t) => {
  const res = response();
  const end = t.mock.method(res, "end");
  const fetchImpl = t.mock.fn(async () => new Response("frame"));
  const log = t.mock.fn();
  let cancelWait: (cause: Error) => void = () => assert.fail("Preparation did not start");
  const run = runTranslatedLeg(res, options({
    prepareBody: () => new Promise((_resolve, reject) => { cancelWait = reject; }),
    logger: { log }, fetchImpl,
  }));
  await new Promise<void>((resolve) => setImmediate(resolve));
  res.emit("close");
  const settled = await Promise.race([run.then(() => true), new Promise<boolean>((resolve) => setImmediate(resolve, false))]);

  assert.equal(res.statusCode, 504);
  assert.equal(settled, true, "the runner must not wait for preparation after close");
  assert.equal(end.mock.calls[0]?.arguments[0],
    '{"type":"error","error":{"type":"api_error","message":"fixture request timed out"}}');
  cancelWait(new Error("fake fixture detail"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(log.mock.callCount(), 0);
  assert.equal(fetchImpl.mock.callCount(), 0);
  assert.equal(res.listenerCount("close"), 0);
});

it("does not log or fetch after prepareBody fails on an already aborted signal", async (t) => {
  const res = response();
  const fetchImpl = t.mock.fn(async () => new Response("frame"));
  const log = t.mock.fn();

  await runTranslatedLeg(res, options({
    prepareBody: async () => {
      res.emit("close");
      return err({ kind: "failed", errorCode: "fixture_failed" });
    },
    logger: { log }, fetchImpl,
  }));

  assert.equal(res.statusCode, 504);
  assert.equal(log.mock.callCount(), 0);
  assert.equal(fetchImpl.mock.callCount(), 0);
});

it("sets redirect on the injected POST without replacing its headers or signal", async () => {
  const requests: { url: string; init?: RequestInit }[] = [];
  const { auth } = options();
  let credentialSignal: AbortSignal | undefined;
  const res = response();
  await runTranslatedLeg(res, options({
    auth: {
      ...auth,
      getCredentials: async (signal) => {
        credentialSignal = signal;
        return ok("initial");
      },
    },
    redirect: "error",
    fetchImpl: async (url, init) => {
      requests.push({ url: String(url), ...(init ? { init } : {}) });
      return new Response("frame");
    },
  }));

  assert.equal(res.statusCode, 200);
  assert.equal(requests.length, 1);
  const request = requests[0];
  assert.equal(request?.url, "https://upstream.invalid/stream");
  assert.ok(credentialSignal instanceof AbortSignal);
  assert.deepEqual(request?.init, {
    method: "POST", headers: { "x-fixture-auth": "initial" }, body: '{"input":"hello"}',
    redirect: "error", signal: credentialSignal,
  });
  assert.equal(request?.init?.signal, credentialSignal);
});

it("aborts a request before headers at the total bound and adds the timeout headers", { timeout: 1000 }, async (t) => {
  const res = response();
  const keepAlive = setTimeout(() => undefined, 1000);
  t.after(() => clearTimeout(keepAlive));
  const outcome = await runTranslatedLeg(res, options({
    handOff: report,
    requestTimeoutMs: 20,
    proxyErrorHeaders: (kind) => kind === "timeout" ? { "x-should-retry": "false" } : undefined,
    fetchImpl: async (_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    }),
  }));

  assert.equal(outcome, undefined);
  assert.equal(res.statusCode, 504);
  assert.equal(res.getHeader("x-should-retry"), "false");
  assert.equal(res.listenerCount("close"), 0);
});

it("does not take a 401 that arrives after the request deadline", { timeout: 1000 }, async (t) => {
  const res = response();
  const keepAlive = setTimeout(() => undefined, 1000);
  t.after(() => clearTimeout(keepAlive));
  const outcome = await runTranslatedLeg(res, options({ handOff: take, requestTimeoutMs: 20,
    fetchImpl: async (_url, init) => new Promise((resolve) => {
      init?.signal?.addEventListener("abort", () => resolve(new Response(null, { status: 401 })), { once: true });
    }),
  }));

  assert.equal(outcome, undefined);
  assert.equal(res.statusCode, 504);
});

it("aborts a stalled body at the idle bound", { timeout: 1000 }, async (t) => {
  const res = response();
  const keepAlive = setTimeout(() => undefined, 1000);
  t.after(() => clearTimeout(keepAlive));
  await runTranslatedLeg(res, options({
    streamIdleTimeoutMs: 20,
    fetchImpl: async (_url, init) => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("frame"));
        init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), { once: true });
      },
    })),
  }));

  assert.equal(res.statusCode, 502);
  assert.equal(res.listenerCount("close"), 0);
});

it("ends a failed stream with an SSE error event", async (t) => {
  const res = response();
  const write = t.mock.method(res, "write");
  await runTranslatedLeg(res, options({
    wantStream: true,
    createTranslator: () => ({
      parser: new PassThrough(),
      translator: new Transform({ transform: (_chunk, _encoding, done) => done(new Error("fixture stream failure")) }),
    }),
  }));

  assert.equal(res.statusCode, 200);
  assert.equal(res.writableEnded, true);
  assert.deepEqual(write.mock.calls.map(({ arguments: [frame] }) => frame), [
    'event: error\ndata: {"type":"error","error":{"type":"api_error","message":"fixture stream interrupted"}}\n\n',
  ]);
});

it("returns a 502 with the error from a completed aggregate", async (t) => {
  const res = response();
  const end = t.mock.method(res, "end");
  await runTranslatedLeg(res, options({
    aggregateFrames: () => ok({ kind: "error", errorType: "api_error", message: "fixture aggregate error" }),
  }));

  assert.equal(res.statusCode, 502);
  assert.equal(end.mock.calls[0]?.arguments[0],
    '{"type":"error","error":{"type":"api_error","message":"fixture aggregate error"}}');
});

it("uses the aggregate reply hook for both status and headers", async () => {
  const togetherReply = (type: AnthropicErrorType) => ({
    status: 502, ...(type === "invalid_request_error" ? { headers: { "x-should-retry": "false" } } : {}),
  });
  const cases: readonly [AnthropicErrorType, Partial<TranslatedLegOptions<string>>, number, string | undefined][] = [
    ["invalid_request_error", { aggregateErrorReply: togetherReply }, 502, "false"],
    ["api_error", { aggregateErrorReply: togetherReply }, 502, undefined],
    ["invalid_request_error", {}, 502, undefined],
    ["rate_limit_error", { aggregateErrorReply: () => ({ status: 429 }) }, 429, undefined],
  ];
  for (const [errorType, extra, status, header] of cases) {
    const res = response();
    await runTranslatedLeg(res, options({
      ...extra, aggregateFrames: () => ok({ kind: "error", errorType, message: "fixture aggregate error" }),
    }));
    assert.equal(res.statusCode, status, errorType);
    assert.equal(res.getHeader("x-should-retry"), header, errorType);
  }
});

it("returns an upstream unreachable 502 when fetch rejects without an abort", async (t) => {
  const res = response();
  const end = t.mock.method(res, "end");
  const outcome = await runTranslatedLeg(res, options({ handOff: report, fetchImpl: async () => { throw new Error("fixture network error"); } }));

  assert.equal(outcome, undefined);
  assert.equal(res.statusCode, 502);
  assert.equal(end.mock.calls[0]?.arguments[0],
    '{"type":"error","error":{"type":"api_error","message":"fixture upstream unreachable"}}');
});

it("sends the refresh error after an upstream 401 and makes no second request", async (t) => {
  const res = response();
  const end = t.mock.method(res, "end");
  const fetchImpl = t.mock.fn(async () => new Response("denied", { status: 401 }));
  await runTranslatedLeg(res, options({
    auth: { ...options().auth, refreshable: true, forceRefresh: async () => err({ kind: "auth", message: "fixture refresh failed" }) },
    fetchImpl,
  }));

  assert.equal(res.statusCode, 401);
  assert.equal(end.mock.calls[0]?.arguments[0],
    '{"type":"error","error":{"type":"authentication_error","message":"fixture refresh failed"}}');
  assert.equal(fetchImpl.mock.callCount(), 1);
});

it("ends a forced refresh wait on client close with the timeout reply", async (t) => {
  const res = response();
  const fetchImpl = t.mock.fn(async () => new Response("denied", { status: 401 }));
  const logs: unknown[] = [];
  let refreshArgs: { signal: AbortSignal; failed: string } | undefined;
  let refreshStarted = (): void => undefined;
  const started = new Promise<void>((resolve) => { refreshStarted = resolve; });
  const run = runTranslatedLeg(res, options({
    auth: {
      ...options().auth,
      refreshable: true,
      forceRefresh: (signal, failed) => {
        refreshArgs = { signal, failed };
        refreshStarted();
        return new Promise(() => {});
      },
    },
    logger: { log: (level, event, fields) => logs.push({ level, event, fields }) },
    fetchImpl,
  }));
  await started;
  res.emit("close");
  const settled = await Promise.race([run.then(() => true), new Promise<boolean>((resolve) => setImmediate(resolve, false))]);

  assert.equal(settled, true, "the runner must not wait for the refresh after close");
  assert.equal(res.statusCode, 504);
  assert.equal(fetchImpl.mock.callCount(), 1);
  assert.ok(refreshArgs?.signal instanceof AbortSignal, "the refresh gets the request signal");
  assert.equal(refreshArgs.signal.aborted, true);
  assert.equal(refreshArgs.failed, "initial", "the refresh gets the credential that the upstream refused");
  assert.deepEqual(logs, [
    { level: "warn", event: "fixture_upstream_401_refreshing", fields: { model: "fixture-model" } },
  ], "a cancelled refresh wait is not a fault");
});

it("logs the cause name and returns a 500 when the forced refresh throws", async (t) => {
  const res = response();
  const end = t.mock.method(res, "end");
  const fetchImpl = t.mock.fn(async () => new Response("denied", { status: 401 }));
  const logs: unknown[] = [];
  await runTranslatedLeg(res, options({
    auth: {
      ...options().auth,
      refreshable: true,
      forceRefresh: async () => {
        throw Object.assign(new Error("fixture refresh source detail"), { name: "FixtureRefreshError" });
      },
    },
    logger: { log: (level, event, fields) => logs.push({ level, event, fields }) },
    fetchImpl,
  }));

  assert.equal(res.statusCode, 500);
  assert.equal(end.mock.calls[0]?.arguments[0],
    '{"type":"error","error":{"type":"api_error","message":"fixture credential load failed"}}');
  assert.equal(fetchImpl.mock.callCount(), 1);
  assert.deepEqual(logs, [
    { level: "warn", event: "fixture_upstream_401_refreshing", fields: { model: "fixture-model" } },
    { level: "error", event: "fixture_credential_load_failed", fields: { model: "fixture-model", errorCode: "FixtureRefreshError" } },
  ]);
});

it("returns a 502 when the upstream sends a 200 with no body", async (t) => {
  const res = response();
  const end = t.mock.method(res, "end");
  await runTranslatedLeg(res, options({ fetchImpl: async () => new Response(null, { status: 200 }) }));

  assert.equal(res.statusCode, 502);
  assert.equal(end.mock.calls[0]?.arguments[0],
    '{"type":"error","error":{"type":"api_error","message":"fixture upstream returned an empty body"}}');
});

it("rejects an over-limit aggregate instead of sending partial content", async () => {
  const res = response();
  await runTranslatedLeg(res, options({
    maxAggregateBytes: 4,
    aggregateFrames: () => assert.fail("Unexpected aggregate"),
  }));

  assert.equal(res.statusCode, 502);
});

it("reports one upstream 401 and retries only with a renewable credential", async () => {
  for (const refreshable of [false, true]) {
    const attempts: (RequestInit | undefined)[] = [];
    const logs: unknown[] = [];
    const res = response();
    const { auth } = options();
    await runTranslatedLeg(res, options({
      auth: { ...auth, refreshable, forceRefresh: async () => ok("renewed") },
      logger: { log: (level, event, fields) => logs.push({ level, event, fields }) },
      fetchImpl: async (_url, init) => {
        attempts.push(init);
        return new Response("denied", { status: 401 });
      },
    }));

    assert.equal(res.statusCode, 401);
    assert.deepEqual(logs, [
      ...(refreshable ? [{ level: "warn", event: "fixture_upstream_401_refreshing", fields: { model: "fixture-model" } }] : []),
      { level: "warn", event: "fixture_upstream_error", fields: { model: "fixture-model", status: 401 } },
    ]);
    assert.deepEqual(attempts.map((init) => init?.redirect), refreshable ? ["error", "error"] : ["error"]);
    assert.deepEqual(attempts.map((init) => init?.headers), refreshable
      ? [{ "x-fixture-auth": "initial" }, { "x-fixture-auth": "renewed" }]
      : [{ "x-fixture-auth": "initial" }]);
  }
});

it("reports a fixed failure after the limit record and preserves the leg reply and logs", async (t) => {
  const trace: string[] = [];
  const logs: unknown[] = [];
  const failures: ClassifiedFailure[] = [];
  const marker = "fixture-body-marker";
  const detail = JSON.stringify({ error: { type: "usage_limit_reached", message: marker } });
  const init = {
    limitKey: { provider: "codex", product: "chatgpt-codex", protocol: "responses" } as const,
    fetchImpl: async () => new Response(detail, { status: 429, headers: { "retry-after": "60" } }),
    logger: {
      log: (level, event, fields) => { trace.push("log"); logs.push({ level, event, fields }); },
      recordLimit: () => { trace.push("record"); },
    } satisfies Logger,
    renderUpstreamError: (_status: number, text: string) => {
      trace.push("render");
      assert.equal(text, detail);
      return { status: 429, type: "rate_limit_error" as const, message: "rendered limit" };
    },
  };
  const run = async (overrides: Partial<TranslatedLegOptions<string>>) => {
    const res = response();
    const end = t.mock.method(res, "end");
    await runTranslatedLeg(res, options({ ...init, ...overrides }));
    return { status: res.statusCode, body: end.mock.calls[0]?.arguments, trace: trace.splice(0), logs: logs.splice(0) };
  };

  const withoutFeed = await run({});
  const withFeed = await run({ onUpstreamFailure: failure => {
    trace.push("feed");
    failures.push(failure);
    throw new Error(marker);
  } });

  assert.deepEqual(withFeed.trace, ["record", "feed", "log", "render"]);
  assert.equal(withFeed.status, 429);
  assert.deepEqual(withFeed.body, ['{"type":"error","error":{"type":"rate_limit_error","message":"rendered limit"}}']);
  assert.deepEqual({ ...withFeed, trace: withFeed.trace.filter(event => event !== "feed") }, withoutFeed);
  assert.equal(failures.length, 1);
  const [failure] = failures;
  assert.ok(failure);
  const now = failure.windows[0]?.observedAt;
  assert.equal(typeof now, "number");
  assert.ok(now !== undefined);
  assert.deepEqual(failure, {
    kind: "quota", status: 429, providerCode: "usage_limit_reached", evidence: "documented",
    scope: { provider: "codex", product: "chatgpt-codex", account: "translated", allowanceGroup: "chatgpt-codex" },
    windows: [{ id: "quota", exhausted: true, source: "inference", observedAt: now, resetAt: now + 60000 }],
    retryAt: now + 60000, bodyTruncated: false, responseCommitted: false,
  });
});

it("does not report a failure without a limit key", async (t) => {
  const observe = t.mock.fn();
  const res = response();
  await runTranslatedLeg(res, options({
    fetchImpl: async () => new Response(null, { status: 429 }), onUpstreamFailure: observe,
  }));
  assert.equal(res.statusCode, 429);
  assert.equal(observe.mock.callCount(), 0);
});

for (const scenario of ["truncated", "outside the classifier vocabulary"] as const) {
  it(`reports an unknown failure for an envelope ${scenario}`, async (t) => {
    const observe = t.mock.fn<(failure: ClassifiedFailure) => void>();
    const detail = scenario === "truncated"
      ? '{"error":{"type":"usage_limit_reached"}}'.padEnd(2049)
      : '{"error":{"type":"constructor"}}';
    await runTranslatedLeg(response(), options({
      limitKey: sampleLimitKey, fetchImpl: async () => new Response(detail, { status: 429 }), onUpstreamFailure: observe,
    }));
    assert.equal(observe.mock.callCount(), 1);
    const failure = observe.mock.calls[0]?.arguments[0];
    assert.equal(failure?.bodyTruncated, scenario === "truncated");
    assert.equal(failure?.kind, "unknown");
    assert.equal(failure?.providerCode, undefined);
  });
}

it("uses one optional limit key for HTTP and SSE observations", async () => {
  const records: LimitObservation[] = [];
  const logger = { log() {}, recordLimit: (record: LimitObservation) => records.push(record) };
  const body = '{"type":"error","error":{"code":"rate_limit_error","status":429}}';
  for (const limitKey of [{}, { limitKey: sampleLimitKey }]) {
    await runTranslatedLeg(response(), options({ ...limitKey, logger, fetchImpl: async () => new Response(body, { status: 429 }) }));
    await runTranslatedLeg(response(), options({ ...limitKey, logger, fetchImpl: async () => new Response(`data: ${body}\n\n`) }));
    if (!("limitKey" in limitKey)) assert.deepEqual(records, []);
  }

  assert.deepEqual(records.map(({ context, transport }) => ({ context, transport })), [
    { context: sampleLimitKey, transport: "http" },
    { context: sampleLimitKey, transport: "sse" },
  ]);
});
