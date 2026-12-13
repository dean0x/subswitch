import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { it } from "node:test";
import { loadConfig } from "../../src/config.js";
import { createGeminiAuth, createGeminiProcessState, type GeminiAuthDeps } from "../../src/gemini-auth.js";
import { renderGeminiUpstreamError } from "../../src/gemini-errors.js";
import { redactCredentials, registerExactCredential } from "../../src/errors.js";
import { createKeychainReader, type KeychainReaderDeps } from "../../src/keychain-read.js";
import { noopLogger } from "../../src/logger.js";
import type { ProviderCredential } from "../../src/provider-auth.js";
import type { ProviderHandler } from "../../src/provider-handler.js";
import { err, ok } from "../../src/result.js";
import { buildTestDeps } from "../helpers/server-deps.js";

const access = `FAKE-GEMINI-ACCESS-ONE-${randomUUID()}`;
const refresh = `FAKE-GEMINI-REFRESH-ONE-${randomUUID()}`;
const rotated = `FAKE-GEMINI-ACCESS-TWO-${randomUUID()}`;
const now = Date.UTC(2031, 0, 1);
const expiry = "2031-01-01T00:05:00Z";
const prefix = "go-keyring-base64:";
const path = "/fake-home/Library/Keychains/login.keychain-db";
const wrap = (json: string | Buffer) => prefix + Buffer.from(json).toString("base64");
const record = (token: object = {}) => wrap(JSON.stringify({
  token: { access_token: access, refresh_token: refresh, token_type: "Bearer", expiry, expires_in: 0, ...token },
  auth_method: "FAKE-AUTH-METHOD", id_token_email: "FAKE-ACCOUNT@example.invalid",
}));
const credential = (token = access) => ({
  ok: true, value: { provider: "gemini", authHeaders: { authorization: `Bearer ${token}` } },
});
const failed: ProviderCredential<"gemini"> = { provider: "gemini", authHeaders: { authorization: `Bearer ${access}` } };
const signInAgain = {
  ok: false, error: { kind: "auth", message: "The Gemini sign-in is not usable. Sign in again with `agy` in your own Terminal." },
};
const refusedSignIn = {
  ...signInAgain, error: { ...signInAgain.error, cause: "credential_refused" },
};
const expiredSignIn = { ok: false, error: {
  kind: "auth", message: "The Gemini sign-in expired. Sign in again with `agy` in your own Terminal.",
  cause: "credential_expired",
} };
const missingSignIn = { ok: false, error: {
  kind: "auth", message: "Subswitch did not find the Gemini sign-in in Keychain. Sign in again with `agy` in your own Terminal.",
  cause: "credential_missing",
} };
const invalid = {
  ok: false, error: { kind: "auth", message: "The Gemini sign-in record is not valid. Sign in again with `agy` in your own Terminal." },
};
const blocked = {
  ok: false, error: { kind: "upstream", status: 403, message: "Gemini account access is blocked. Check your account, then restart Subswitch." },
};
const mdat = (date: string) => `"mdat"<timedate>=0x${Buffer.from(`${date}\0`).toString("hex")}  "${date}\\000"\n`;
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
};

const harness = (platform: NodeJS.Platform = "darwin", register: GeminiAuthDeps["register"] = registerExactCredential) => {
  const processState = createGeminiProcessState();
  const calls: Parameters<KeychainReaderDeps["exec"]>[] = [];
  const logs: unknown[] = [];
  const state = {
    now, secret: record(), modified: "20310101000000Z", failure: undefined as { code: number } | undefined,
    probeFailure: undefined as { code: number } | undefined,
    timeout: false, onRead: (): void => {}, onProbe: (): void | Promise<void> => {}, expire: (): void => {},
    wait: undefined as Promise<void> | undefined,
  };
  const reader = createKeychainReader({
    platform, env: {}, loginKeychainPath: path,
    setTimer: (expire) => { state.expire = expire; return () => {}; },
    exec: async (...args) => {
      calls.push(args);
      const reveal = args[1].includes("-w");
      if (!reveal) {
        await state.onProbe();
        if (state.probeFailure !== undefined) throw state.probeFailure;
        return { stdout: mdat(state.modified) };
      }
      state.onRead();
      if (state.timeout) state.expire();
      if (state.failure !== undefined) throw state.failure;
      await state.wait;
      return { stdout: state.secret };
    },
  });
  const createReader = () => createGeminiAuth({ reader, now: () => state.now, register, processState,
    logger: { log: (level, event, fields) => logs.push({ level, event, fields }) },
  });
  const ops = () => calls.map(([, args]) => args.includes("-w") ? "read" : "probe");
  return { auth: createReader(), createReader, calls, logs, latch: processState.accountBlock, state, ops };
};

it("reads the fixed item and returns only the bearer header from a strict record", async () => {
  const { auth, calls, state } = harness();
  state.secret = record({ access_token: `FAKE${"X".repeat(8188)}` });
  assert.equal(auth.refreshable, true);
  assert.deepEqual(await auth.getCredentials(), credential(`FAKE${"X".repeat(8188)}`));
  assert.deepEqual(calls.map(([file, args, { env }]) => [file, args, env]), [
    ["/usr/bin/security", ["find-generic-password", "-s", "gemini", "-a", "antigravity", path], {}],
    ["/usr/bin/security", ["find-generic-password", "-s", "gemini", "-a", "antigravity", "-w", path], {}],
  ]);
});

it("refuses malformed envelopes, bad token fields and oversized access tokens", async () => {
  for (const secret of [
    record().slice(prefix.length), `${record()}=`, `${record()}!`, record().replace("64:", "64: "),
    `${prefix}Zh==`, wrap("null"), wrap('["FAKE"]'), wrap('{"token":{}}'), wrap('{"token": "FAKE"}'),
    wrap(Buffer.from([0xff])), record({ refresh_token: null }), record({ access_token: `${access}\r\nFAKE` }),
    record({ access_token: `FAKE${"X".repeat(8189)}` }),
  ]) {
    const { auth, state } = harness("darwin", () => true);
    state.secret = secret;
    assert.deepEqual(await auth.getCredentials(), invalid);
  }
});

it("uses the offset and fraction in the expiry and ignores expires_in", async () => {
  const { auth, state, ops } = harness();
  state.secret = record({ expiry: "2031-01-01T02:30:01.123456789+02:30", expires_in: "FAKE" });
  state.now += 1123;
  assert.deepEqual(await auth.getCredentials(), credential());
  state.now += 1;
  assert.deepEqual(await auth.getCredentials(), expiredSignIn);
  assert.deepEqual(ops(), ["probe", "read", "probe", "read"]);
  state.secret = record({ expiry: "2030-12-31T23:02:00.5-01:00" });
  assert.deepEqual(await auth.getCredentials(), credential());
  assert.deepEqual(ops(), ["probe", "read", "probe", "read", "probe", "read"]);
});

it("uses the next clock tick for a sub-millisecond expiry", async () => {
  const { auth, state } = harness();
  state.secret = record({ expiry: "2031-01-01T00:00:00.000000001Z" });
  assert.deepEqual(await auth.getCredentials(), credential());
  state.now++;
  assert.deepEqual(await auth.getCredentials(), expiredSignIn);
});

it("rejects non-RFC 3339 fields and impossible dates instead of normalizing them", async () => {
  for (const value of ["2031-02-29T00:00:00-01:00", "2031-04-31T00:00:00Z", "2031-01-01T24:00:00Z",
    "2031-01-01 00:00:00Z", "2031-01-01T00:00:00", "2031-01-01T00:00:00+0230",
    "2031-01-01T00:00:00.1234567890Z", "2031-01-01T00:00:00+24:00", "2031-01-01T00:00:00+00:60", 1]) {
    const { auth, state } = harness();
    state.secret = record({ expiry: value });
    assert.deepEqual(await auth.getCredentials(), invalid);
  }
});

it("keeps both tokens from the current and previous sign-in after rotation and re-read", async () => {
  const { auth, state } = harness();
  const nextRefresh = `FAKE-GEMINI-REFRESH-TWO-${randomUUID()}`;
  assert.deepEqual(await auth.getCredentials(), credential());
  state.secret = record({ access_token: rotated, refresh_token: nextRefresh });
  for (let read = 0; read < 2; read++) {
    assert.deepEqual(await auth.forceRefresh(undefined, failed), credential(rotated));
    assert.equal(redactCredentials(`${access} ${refresh} ${rotated} ${nextRefresh}`), "<redacted> <redacted> <redacted> <redacted>");
  }
  for (const badToken of [{ access_token: "FAKE-short" }, { refresh_token: "FAKE-short" }]) {
    state.secret = record({ access_token: `FAKE-NEW-${randomUUID()}`, refresh_token: `FAKE-NEW-${randomUUID()}`, ...badToken });
    assert.deepEqual(await auth.forceRefresh(undefined, failed), invalid);
    assert.equal(redactCredentials(`${access} ${refresh} ${rotated} ${nextRefresh}`), "<redacted> <redacted> <redacted> <redacted>");
  }
});

it("reports a malformed record with only a fixed error and log code", async (t) => {
  const { auth, logs, state } = harness();
  state.secret = wrap('{"token": "FAKE-RECORD-MARKER"!}');
  const stdout = t.mock.method(process.stdout, "write", () => true);
  const stderr = t.mock.method(process.stderr, "write", () => true);
  assert.deepEqual(await auth.getCredentials(), invalid);
  assert.deepEqual(logs, [{ level: "warn", event: "gemini_credential_load_failed", fields: { errorCode: "invalid_record" } }]);
  assert.equal(stdout.mock.callCount() + stderr.mock.callCount(), 0);
});

it("keeps each latched Keychain failure for new readers until restart", async () => {
  for (const [cause, errorCode] of [[51, "denied"], [null, "timeout"], [1, "exec_failed"]] as const) {
    const { auth, createReader, ops, logs, state, latch } = harness();
    if (cause === null) state.timeout = true;
    else state.failure = { code: cause };
    const first = await auth.getCredentials();
    assert.equal(first.ok, false);
    assert.equal(Object.hasOwn(first.error, "cause"), false, errorCode);
    assert.deepEqual(ops(), ["probe", "read"]);
    assert.match(JSON.stringify(logs), new RegExp(`"errorCode":"${errorCode}"`));
    state.timeout = false;
    state.failure = undefined;
    state.now += 60_000;
    assert.deepEqual(await auth.getCredentials(), first);
    assert.deepEqual(await auth.forceRefresh(undefined, failed), first);
    const next = createReader();
    assert.deepEqual(await next.getCredentials(), first);
    assert.deepEqual(await next.forceRefresh(undefined, failed), first);
    latch.block();
    assert.deepEqual(await next.getCredentials(), blocked);
    assert.deepEqual(ops(), ["probe", "read"]);
    assert.deepEqual(await harness().auth.getCredentials(), credential());
  }
});

it("does not read a secret or probe again after a denied attribute probe", async () => {
  const { auth, state, ops } = harness();
  assert.deepEqual(await auth.getCredentials(), credential());
  state.probeFailure = { code: 51 };
  state.now += 60_000;
  const denied = await auth.getCredentials();
  assert.equal(denied.ok, false);
  assert.equal(Object.hasOwn(denied.error, "cause"), false);
  state.probeFailure = undefined;
  assert.deepEqual(await auth.forceRefresh(undefined, failed), denied);
  assert.deepEqual(ops(), ["probe", "read", "probe"]);
});

for (const key of ["probeFailure", "failure"] as const) {
  it(`recovers at the same time and shares one read after an absent ${key}`, async () => {
    const { auth, state, logs, ops } = harness();
    state[key] = { code: 44 };
    assert.deepEqual(await auth.getCredentials(), missingSignIn);
    assert.match(JSON.stringify(logs), /"errorCode":"missing"/);
    state[key] = undefined;
    assert.deepEqual(await Promise.all([auth.getCredentials(), auth.getCredentials()]), [credential(), credential()]);
    assert.deepEqual(ops(), key === "failure" ? ["probe", "read", "probe", "read"] : ["probe", "probe", "read"]);
  });
}

it("rechecks an invalid record at the same modification time", async () => {
  const { auth, state, ops } = harness();
  state.secret = wrap("null");
  assert.deepEqual(await auth.getCredentials(), invalid);
  state.secret = record({ access_token: rotated });
  assert.deepEqual(await auth.getCredentials(), credential(rotated));
  assert.deepEqual(ops(), ["probe", "read", "probe", "read"]);
});

it("reports a missing item from the probe without reading the secret", async () => {
  const { auth, state, ops } = harness();
  state.probeFailure = { code: 44 };
  assert.deepEqual(await auth.getCredentials(), missingSignIn);
  assert.deepEqual(ops(), ["probe"]);
});

it("shares first use and due probes, and reads only when modification data changes", async () => {
  const { auth, state, ops } = harness();
  const parallel = () => Promise.all([auth.getCredentials(), auth.getCredentials(), auth.getCredentials()]);
  assert.deepEqual(await parallel(), Array.from({ length: 3 }, () => credential()));
  state.secret = record({ access_token: rotated });
  state.now += 59_999;
  assert.deepEqual(await auth.getCredentials(), credential());
  assert.deepEqual(ops(), ["probe", "read"]);
  state.now += 1;
  assert.deepEqual(await parallel(), Array.from({ length: 3 }, () => credential()));
  assert.deepEqual(ops(), ["probe", "read", "probe"]);
  state.now += 60_000;
  state.modified = "20310101000100Z";
  assert.deepEqual(await parallel(), Array.from({ length: 3 }, () => credential(rotated)));
  assert.deepEqual(ops(), ["probe", "read", "probe", "probe", "read"]);
});

it("shares the forced read but gives the refusal cause only to callers with the same failed bearer", async () => {
  const { auth, state, logs, ops } = harness();
  assert.deepEqual(await auth.getCredentials(), credential());
  assert.deepEqual(await Promise.all([
    auth.forceRefresh(undefined, failed), auth.forceRefresh(undefined, failed), auth.forceRefresh(),
  ]), [refusedSignIn, refusedSignIn, signInAgain]);
  state.secret = record({ access_token: rotated });
  assert.deepEqual(await auth.getCredentials(), credential(rotated));
  assert.deepEqual(ops(), ["probe", "read", "probe", "read", "probe", "read"]);
  assert.deepEqual(logs, Array.from({ length: 3 }, () => ({
    level: "warn", event: "gemini_token_refresh_failed", fields: { errorCode: "sign_in_again" },
  })));
});

it("gives the expiry cause even if this caller refused the bearer", async () => {
  const { auth, state } = harness();
  assert.deepEqual(await auth.getCredentials(), credential());
  state.now += 5 * 60_000;
  assert.deepEqual(await auth.forceRefresh(undefined, failed), expiredSignIn);
});

it("accepts a replacement after a refusal unless it was already refused", async () => {
  const { auth, state } = harness();
  assert.deepEqual(await auth.getCredentials(), credential());
  state.secret = record({ access_token: rotated });
  assert.deepEqual(await auth.forceRefresh(undefined, failed), credential(rotated));
  const nextFailed: ProviderCredential<"gemini"> = { provider: "gemini", authHeaders: { authorization: `Bearer ${rotated}` } };
  assert.deepEqual(await auth.forceRefresh(undefined, nextFailed), refusedSignIn);
  // A late 401 for the first token must not make the second token usable again.
  assert.deepEqual(await auth.forceRefresh(undefined, failed), signInAgain);
});

it("refuses the same digest in both a warm and a new reader", async () => {
  const { auth, createReader, ops } = harness();
  const warm = createReader();
  assert.deepEqual(await warm.getCredentials(), credential());
  assert.deepEqual(await auth.forceRefresh(undefined, failed), refusedSignIn);
  assert.deepEqual(await warm.getCredentials(), signInAgain);
  assert.deepEqual(await createReader().getCredentials(), signInAgain);
  assert.deepEqual(ops(), ["probe", "read", "probe", "read", "probe", "read", "probe", "read"]);
});

it("queues the forced probe and read behind a held ordinary read", async () => {
  const { auth, state, ops } = harness();
  const began = deferred();
  const release = deferred();
  const next = `FAKE-GEMINI-ACCESS-THREE-${randomUUID()}`;
  state.secret = record({ access_token: rotated });
  state.wait = release.promise;
  state.onRead = began.resolve;
  const ordinary = auth.getCredentials();
  await began.promise;
  state.onProbe = () => { state.secret = record({ access_token: next }); };
  const forced = auth.forceRefresh(undefined, failed);
  await new Promise<void>(done => setImmediate(done));
  const beforeRelease = ops();
  release.resolve();
  assert.deepEqual(await Promise.all([ordinary, forced]), [credential(rotated), credential(next)]);
  assert.deepEqual(beforeRelease, ["probe", "read"]);
  assert.deepEqual(ops(), ["probe", "read", "probe", "read"]);
});

it("drops only the oldest digest at the set limit without reusing a stopped cached bearer", async () => {
  const { auth, createReader, state } = harness("darwin", () => true);
  const stopped = createReader();
  const bearers = Array.from({ length: 17 }, () => `FAKE-GEMINI-ACCESS-${randomUUID()}`);
  const use = (token: string) => { state.secret = record({ access_token: token, expiry: "2031-01-02T00:00:00Z" }); };
  for (const [index, token] of bearers.entries()) {
    use(token);
    assert.deepEqual(await auth.forceRefresh(undefined, { provider: "gemini", authHeaders: { authorization: `Bearer ${token}` } }), refusedSignIn);
    if (index === 0) assert.deepEqual(await stopped.getCredentials(), signInAgain);
  }
  assert.deepEqual(await stopped.getCredentials(), signInAgain);
  for (const [index, token] of bearers.entries()) {
    use(token);
    state.now += 60_000;
    state.modified = `2031010100${String(index + 1).padStart(2, "0")}00Z`;
    assert.deepEqual(await auth.getCredentials(), index === 0 ? credential(token) : signInAgain, `refusal at index ${index}`);
  }
});

it("uses the same account block in the error mapper and auth, even if auth has a cached token", async () => {
  const { auth, latch, ops, state } = harness();
  assert.deepEqual(await auth.getCredentials(), credential());
  renderGeminiUpstreamError(403, undefined, new Headers(), latch);
  state.now += 60_000;
  assert.deepEqual(await auth.getCredentials(), blocked);
  assert.deepEqual(await auth.forceRefresh(undefined, failed), blocked);
  assert.deepEqual(ops(), ["probe", "read"]);
});

const geminiConfig = (gemini?: object) => {
  const result = loadConfig({ configPath: "fixture.json", env: {},
    readFile: () => JSON.stringify(gemini === undefined ? {} : { providers: { gemini } }) });
  assert.equal(result.ok, true);
  return result.value;
};

const geminiReply = async (handler: ProviderHandler) => {
  const req = new IncomingMessage(new Socket());
  const res = new ServerResponse(req);
  let reply: unknown;
  res.end = (body?: unknown) => { reply = body; return res; };
  const model = "gemini-fixture";
  const body = { model, messages: [{ role: "user", content: "hello" }] };
  await handler.handleMessages(req, res, Buffer.from(JSON.stringify(body)), body, model);
  assert.equal(typeof reply, "string");
  return { status: res.statusCode, body: String(reply) };
};

for (const { stop, status, text, firstCalls, freshCalls } of [
  { stop: "account block", status: 403, text: "Gemini account access is blocked.",
    firstCalls: ["probe", "read", "bootstrap", "generate"], freshCalls: [] },
  { stop: "Keychain denial", status: 401, text: "Keychain did not permit access to the Gemini sign-in.",
    firstCalls: ["probe", "read"], freshCalls: [] },
  { stop: "refused digest", status: 401, text: "The Gemini sign-in is not usable.",
    firstCalls: ["probe", "read", "bootstrap", "generate", "probe", "read"], freshCalls: ["probe", "read"] },
]) {
  it(`keeps the Gemini ${stop} across edits and off/on snapshots`, async () => {
    const calls: string[] = [];
    let deny = stop === "Keychain denial";
    const start = geminiConfig({});
    const built = buildTestDeps(start.config, noopLogger, { providerDeps: { gemini: {
      reader: {
        probe: async () => { calls.push("probe"); return ok({ modifiedAtMs: 1 }); },
        readSecret: async () => {
          calls.push("read");
          return deny ? err("denied") : ok(record({ expiry: "9999-01-01T00:00:00Z" }));
        },
      },
      fetch: async (input) => {
        if (String(input).endsWith(":loadCodeAssist")) {
          calls.push("bootstrap");
          return Response.json({ cloudaicompanionProject: "fixture-project" });
        }
        calls.push("generate");
        return new Response(null, { status });
      },
    } } });
    assert.equal(built.ok, true);
    let previous = start;
    let snapshot = built.value.initialSnapshot;
    const apply = (candidate: typeof start) => {
      const result = built.value.buildReloadSnapshot(candidate, previous, snapshot);
      assert.equal(result.ok, true);
      previous = candidate;
      snapshot = result.value;
      return geminiReply(snapshot.providers.gemini);
    };
    const first = await geminiReply(snapshot.providers.gemini);
    assert.equal(first.status, status);
    assert.ok(first.body.includes(text));
    assert.deepEqual(calls.splice(0), firstCalls);
    deny = false;

    assert.deepEqual(await apply(geminiConfig({ requestTimeoutMs: 1234 })), first);
    assert.deepEqual(calls.splice(0), freshCalls);
    const off = await apply(geminiConfig({ enabled: false }));
    assert.equal(off.status, 400);
    assert.ok(off.body.includes("Gemini is not turned on."));
    assert.deepEqual(calls, []);
    assert.deepEqual(await apply(start), first);
    assert.deepEqual(calls, freshCalls);
  });
}

it("does not reveal the item when an account block arrives during a probe", async () => {
  const { auth, latch, ops, state } = harness();
  state.onProbe = latch.block;
  assert.deepEqual(await auth.getCredentials(), blocked);
  assert.deepEqual(ops(), ["probe"]);
});

it("does not read a secret if another reader latches denial during a probe", async () => {
  const { auth, createReader, ops, state } = harness();
  const began = deferred();
  const release = deferred();
  state.onProbe = () => {
    state.onProbe = () => {};
    began.resolve();
    return release.promise;
  };
  const pending = auth.getCredentials();
  await began.promise;
  state.failure = { code: 51 };
  const denied = await createReader().getCredentials();
  state.failure = undefined;
  release.resolve();
  assert.equal(denied.ok, false);
  assert.deepEqual(await pending, denied);
  assert.deepEqual(ops(), ["probe", "probe", "read"]);
});

it("does not register a sign-in if another reader latches denial during a read", async (t) => {
  const register = t.mock.fn(() => true);
  const { auth, createReader, state } = harness("darwin", register);
  const began = deferred();
  const release = deferred();
  state.wait = release.promise;
  state.onRead = began.resolve;
  const pending = auth.getCredentials();
  await began.promise;
  state.failure = { code: 51 };
  const denied = await createReader().getCredentials();
  release.resolve();
  assert.equal(denied.ok, false);
  assert.deepEqual(await pending, denied);
  assert.equal(register.mock.callCount(), 0);
});

it("stops one caller wait on abort and lets the shared read or re-read finish", async () => {
  for (const force of [false, true]) {
    const { auth, state, ops } = harness();
    const controller = new AbortController();
    const began = deferred();
    const release = deferred();
    state.secret = record({ access_token: rotated });
    state.wait = release.promise;
    state.onRead = began.resolve;
    const request = force ? auth.forceRefresh(controller.signal, failed) : auth.getCredentials(controller.signal);
    await began.promise;
    const other = auth.getCredentials();
    controller.abort(new Error("FAKE-ABORT-DETAIL"));
    const cancelled = { ok: false, error: { kind: "timeout", message: "The Gemini sign-in wait ended. Retry the request." } };
    const waited = await Promise.race([request, new Promise<string>((resolve) => setImmediate(() => resolve("still waiting")))]);
    assert.deepEqual(waited, cancelled);
    assert.deepEqual(await auth.forceRefresh(controller.signal, failed), cancelled);
    release.resolve();
    assert.deepEqual(await other, credential(rotated));
    assert.deepEqual(ops(), ["probe", "read"]);
  }
});

it("refuses other platforms with a fixed code and no exec", async () => {
  const other = harness("linux");
  assert.deepEqual(await other.auth.getCredentials(), { ok: false, error: {
    kind: "auth", message: "Gemini sign-in is not available on this platform. Use the Gemini route on macOS.",
  } });
  assert.deepEqual(other.ops(), []);
  const darwin = harness();
  assert.deepEqual(await darwin.auth.getCredentials(), credential());
  assert.deepEqual(darwin.ops(), ["probe", "read"]);
});
