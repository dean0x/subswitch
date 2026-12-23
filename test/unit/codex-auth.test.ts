import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, open, mkdir, readdir, stat, access, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CodexAuthManager, codexRecordState, createFsAuthFileStore, inspectAuthFile, type AuthFileStore } from "../../src/codex-auth.js";
import { noopLogger } from "../../src/logger.js";
import type { ProviderAuth } from "../../src/provider-auth.js";
import { providerEvents } from "../../src/provider-events.js";
import { ok, err } from "../../src/result.js";
import { startFakeUpstream } from "../integration/fake-upstreams.js";

const NOW_MS = 1_800_000_000_000;

const makeJwt = (payload: Record<string, unknown>): string => {
  const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none", typ: "JWT" })}.${encode(payload)}.signature`;
};

const accessToken = (expiresInMs: number, accountId = "acct_1234567890"): string =>
  makeJwt({ exp: (NOW_MS + expiresInMs) / 1000, "https://api.openai.com/auth": { chatgpt_account_id: accountId } });

interface MemoryStore extends AuthFileStore {
  content: string;
  writes: string[];
}

const memoryStore = (initial: object): MemoryStore => {
  const store: MemoryStore = {
    content: JSON.stringify(initial),
    writes: [],
    async read() {
      return ok(store.content);
    },
    async writeAtomic(content: string) {
      store.content = content;
      store.writes.push(content);
      return ok(undefined);
    },
  };
  return store;
};

const authFile = (token: string, overrides: Record<string, unknown> = {}): object => ({
  OPENAI_API_KEY: null,
  tokens: { id_token: "id.old.x", access_token: token, refresh_token: "refresh-1", account_id: "acct_1234567890" },
  last_refresh: "2026-07-20T00:00:00.000Z",
  auth_mode: "chatgpt",
  some_future_key: { keep: "me" },
  ...overrides,
});

interface FakeTokenEndpoint {
  fetchImpl: typeof fetch;
  calls: { refresh_token: string }[];
}

const fakeTokenEndpoint = (
  respond: (call: { refresh_token: string }, callIndex: number) => Response | { beforeRespond?: () => void; response: Response },
): FakeTokenEndpoint => {
  const calls: { refresh_token: string }[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { refresh_token: string };
    calls.push(body);
    const outcome = respond(body, calls.length - 1);
    if (outcome instanceof Response) return outcome;
    outcome.beforeRespond?.();
    return outcome.response;
  }) as typeof fetch;
  return { fetchImpl, calls };
};

const tokenResponse = (token: string, refreshToken?: string): Response =>
  new Response(
    JSON.stringify({ access_token: token, id_token: "id.new.x", ...(refreshToken !== undefined ? { refresh_token: refreshToken } : {}) }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

const manager = (
  store: AuthFileStore,
  endpoint: FakeTokenEndpoint,
  now = () => NOW_MS,
): CodexAuthManager =>
  new CodexAuthManager({
    store,
    oauthTokenUrl: "http://oauth.test/token",
    logger: noopLogger,
    events: providerEvents("codex"),
    fetchImpl: endpoint.fetchImpl,
    now,
  });

const invalidGrantBody = JSON.stringify({ error: "invalid_grant" });
const expiredSignIn = err({
  kind: "auth",
  cause: "credential_expired",
  message: "The Codex sign-in expired. Run `codex login` in your own Terminal.",
});

const replaceRefreshToken = (store: MemoryStore, refreshToken: string, access = accessToken(60_000)): void => {
  store.content = JSON.stringify(authFile(access, { tokens: { access_token: access, refresh_token: refreshToken } }));
};

describe("CodexAuthManager", () => {
  it("The Codex sign-in renewal goes only to the sign-in address", async (t) => {
    const other = await startFakeUpstream((_req, res) => { res.end(JSON.stringify({ access_token: accessToken(3_600_000) })); });
    t.after(other.close);
    const signIn = await startFakeUpstream((_req, res) => { res.writeHead(307, { location: `${other.url}/token` }).end(); });
    t.after(signIn.close);
    const store = memoryStore(authFile(accessToken(60_000)));
    const fetchImpl: typeof fetch = (_url, init) => fetch(`${signIn.url}/token`, init);

    const result = await manager(store, { calls: [], fetchImpl }).getCredentials();

    assert.deepEqual(result, err({ kind: "auth", message: "codex token refresh failed (token endpoint unreachable) — run `codex login`" }));
    assert.deepEqual([signIn.requests.length, other.requests.length, store.writes.length], [1, 0, 0]);
  });

  it("serves a fresh token without touching the token endpoint", async () => {
    const store = memoryStore(authFile(accessToken(3_600_000)));
    const endpoint = fakeTokenEndpoint(() => tokenResponse(accessToken(3_600_000)));
    const result = await manager(store, endpoint).getCredentials();
    assert.ok(result.ok);
    // The manager's public contract is a branded credential carrying auth headers, not
    // the ChatGPT token pair: the pair stays private to codex-auth.ts. These are the two
    // headers the Codex leg has always sent, asserted at the boundary that now produces them.
    assert.equal(result.value.provider, "codex", "the brand must name the provider these headers belong to");
    assert.deepEqual(Object.keys(result.value.authHeaders).sort(), ["authorization", "chatgpt-account-id"]);
    assert.equal(result.value.authHeaders["chatgpt-account-id"], "acct_1234567890");
    assert.equal(endpoint.calls.length, 0);
    assert.equal(store.writes.length, 0);
  });

  it("proactively refreshes a token expiring within the margin and preserves unknown keys", async () => {
    const newToken = accessToken(3_600_000);
    const store = memoryStore(authFile(accessToken(60_000)));
    const endpoint = fakeTokenEndpoint(() => tokenResponse(newToken, "refresh-2"));
    const result = await manager(store, endpoint).getCredentials();
    assert.ok(result.ok);
    assert.equal(result.value.authHeaders["authorization"], `Bearer ${newToken}`);
    assert.equal(endpoint.calls.length, 1);
    assert.equal(endpoint.calls[0]!.refresh_token, "refresh-1");

    const written = JSON.parse(store.content) as Record<string, unknown>;
    assert.deepEqual(written["some_future_key"], { keep: "me" });
    assert.equal(written["OPENAI_API_KEY"], null);
    const tokens = written["tokens"] as Record<string, unknown>;
    assert.equal(tokens["access_token"], newToken);
    assert.equal(tokens["refresh_token"], "refresh-2");
    assert.equal(written["last_refresh"], new Date(NOW_MS).toISOString());
  });

  it("retries once with the file's token after invalid_grant from an external rotation", async () => {
    const newToken = accessToken(3_600_000);
    const store = memoryStore(authFile(accessToken(60_000)));
    const endpoint = fakeTokenEndpoint((call) => {
      if (call.refresh_token === "refresh-1") {
        // Simulate the Codex CLI rotating the token between our read and our call.
        store.content = JSON.stringify(authFile(accessToken(60_000), {}));
        const updated = JSON.parse(store.content) as { tokens: Record<string, unknown> };
        updated.tokens["refresh_token"] = "refresh-rotated";
        store.content = JSON.stringify(updated);
        return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
      }
      return tokenResponse(newToken);
    });
    const result = await manager(store, endpoint).getCredentials();
    assert.ok(result.ok);
    assert.equal(result.value.authHeaders["authorization"], `Bearer ${newToken}`);
    assert.deepEqual(
      endpoint.calls.map((call) => call.refresh_token),
      ["refresh-1", "refresh-rotated"],
    );
  });

  for (const status of [400, 401]) {
    it(`reports an expired sign-in after a final invalid_grant with HTTP ${status}`, async () => {
      const store = memoryStore(authFile(accessToken(-60_000)));
      const endpoint = fakeTokenEndpoint(() => new Response(invalidGrantBody, { status }));
      assert.deepEqual(await manager(store, endpoint).getCredentials(), expiredSignIn);
      assert.equal(endpoint.calls.length, 1);
    });
  }

  it("does not resend a refused grant before 60 seconds and shares the next renewal", async () => {
    let now = NOW_MS;
    const store = memoryStore(authFile(accessToken(60_000)));
    const endpoint = fakeTokenEndpoint(() => new Response(invalidGrantBody, { status: 400 }));
    const auth = manager(store, endpoint, () => now);
    await auth.getCredentials();

    now += 59_999;
    replaceRefreshToken(store, "refresh-1", accessToken(30_000));
    const cached = await auth.forceRefresh();
    assert.equal(endpoint.calls.length, 1);
    assert.deepEqual(cached, expiredSignIn);

    now += 1;
    const renewed = await Promise.all([auth.getCredentials(), auth.forceRefresh()]);
    assert.equal(endpoint.calls.length, 2);
    assert.deepEqual(renewed, [expiredSignIn, expiredSignIn]);
  });

  it("sends a replacement grant at once and drops the old refusal", async () => {
    const store = memoryStore(authFile(accessToken(60_000)));
    const endpoint = fakeTokenEndpoint((_call, index) => index === 0
      ? new Response(invalidGrantBody, { status: 400 })
      : new Response(null, { status: 503 }));
    const auth = manager(store, endpoint);
    await auth.getCredentials();

    replaceRefreshToken(store, "refresh-rotated");
    await auth.getCredentials();
    assert.equal(endpoint.calls.at(1)?.refresh_token, "refresh-rotated");

    replaceRefreshToken(store, "refresh-1");
    await auth.getCredentials();
    assert.equal(endpoint.calls.at(2)?.refresh_token, "refresh-1");
  });

  for (const changedGrant of [false, true]) {
    it(`a fresh access token ${changedGrant ? "clears" : "keeps"} the cached refusal when its grant ${changedGrant ? "changes" : "stays the same"}`, async () => {
      const store = memoryStore(authFile(accessToken(60_000)));
      const endpoint = fakeTokenEndpoint((_call, index) => index === 0
        ? new Response(invalidGrantBody, { status: 400 }) : tokenResponse(accessToken(3_600_000)));
      const auth = manager(store, endpoint);
      assert.deepEqual(await auth.getCredentials(), expiredSignIn);

      replaceRefreshToken(store, changedGrant ? "refresh-rotated" : "refresh-1", accessToken(3_600_000));
      assert.equal((await auth.getCredentials()).ok, true);
      assert.equal(endpoint.calls.length, 1);

      replaceRefreshToken(store, "refresh-1");
      assert.equal((await auth.forceRefresh()).ok, changedGrant);
      assert.equal(endpoint.calls.length, changedGrant ? 2 : 1);
    });
  }

  it("caches the final refused grant when the CLI rotates during renewal", async () => {
    const store = memoryStore(authFile(accessToken(60_000)));
    const endpoint = fakeTokenEndpoint((_call, index) => {
      if (index === 0) replaceRefreshToken(store, "refresh-rotated");
      return new Response(invalidGrantBody, { status: 400 });
    });
    const auth = manager(store, endpoint);
    const final = await auth.getCredentials();
    const cached = await auth.getCredentials();
    assert.deepEqual(endpoint.calls.map(call => call.refresh_token), ["refresh-1", "refresh-rotated"]);
    assert.deepEqual(final, expiredSignIn);
    assert.deepEqual(cached, expiredSignIn);
  });

  const endpointWithRotation = (store: MemoryStore, reply: () => Response): FakeTokenEndpoint =>
    fakeTokenEndpoint((_call, index) => {
      if (index !== 0) return tokenResponse(accessToken(3_600_000));
      replaceRefreshToken(store, "refresh-rotated");
      return reply();
    });

  for (const status of [302, 408, 429, 500]) {
    it(`does not read or retry an invalid_grant reply with HTTP ${status}`, async () => {
      const store = memoryStore(authFile(accessToken(60_000)));
      let pulls = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(source) {
          pulls++;
          source.enqueue(new TextEncoder().encode(invalidGrantBody));
          source.close();
        },
      }, { highWaterMark: 0 });
      const endpoint = endpointWithRotation(store, () => new Response(body, { status }));
      const auth = manager(store, endpoint);
      const result = await auth.getCredentials();
      assert.equal(endpoint.calls.length, 1, "must not retry after a non-refusal status");
      assert.equal(pulls, 0, "must decide from the status before it reads the body");
      assert.deepEqual(result, err({
        kind: "auth", message: `codex token refresh failed (token endpoint returned ${status}) — run \`codex login\``,
      }));
      replaceRefreshToken(store, "refresh-1");
      const renewed = await auth.getCredentials();
      assert.deepEqual(endpoint.calls.map(call => call.refresh_token), ["refresh-1", "refresh-1"]);
      assert.equal(renewed.ok, true);
    });
  }

  for (const { name, first, detail } of [
    { name: "a transport fault", first: () => { throw new TypeError("test transport fault"); }, detail: "token endpoint unreachable" },
    { name: "the token-call deadline", first: () => { throw new DOMException("test deadline", "TimeoutError"); }, detail: "token endpoint unreachable" },
    { name: "a 503 without a body", first: () => new Response(null, { status: 503 }), detail: "token endpoint returned 503" },
    { name: "a different 4xx error code", first: () => new Response('{"error":"invalid_request"}', { status: 400 }), detail: "token endpoint returned 400" },
    { name: "bad JSON in a 4xx reply", first: () => new Response("{", { status: 400 }), detail: "token endpoint returned 400" },
    { name: "bad JSON in a 2xx reply", first: () => new Response("{", { status: 200 }), detail: "token endpoint returned invalid JSON" },
    { name: "a 2xx reply without an access token", first: () => new Response("{}", { status: 200 }), detail: "token endpoint response missing access_token" },
  ]) {
    it(`reports ${name} without a cause and allows the next renewal`, async () => {
      const store = memoryStore(authFile(accessToken(60_000)));
      const endpoint = fakeTokenEndpoint((_call, index) => index === 0 ? first() : tokenResponse(accessToken(3_600_000)));
      const auth = manager(store, endpoint);
      assert.deepEqual(await auth.getCredentials(), err({
        kind: "auth", message: `codex token refresh failed (${detail}) — run \`codex login\``,
      }));
      assert.equal(endpoint.calls.length, 1);
      const renewed = await auth.getCredentials();
      assert.equal(endpoint.calls.length, 2);
      assert.equal(renewed.ok, true);
    });
  }

  it("does not retry when the body deadline ends a reply after a valid invalid_grant prefix", async (t) => {
    const deadline = new AbortController();
    const timeout = t.mock.method(AbortSignal, "timeout", () => deadline.signal);
    let sent = false;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(source) {
        if (!sent) {
          sent = true;
          source.enqueue(new TextEncoder().encode(invalidGrantBody));
          return;
        }
        deadline.abort(new DOMException("test deadline", "TimeoutError"));
        // Without body cancellation, simulate EOF at the same time as the deadline.
        if (!cancelled) source.close();
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    const store = memoryStore(authFile(accessToken(60_000)));
    const endpoint = endpointWithRotation(store, () => new Response(body, { status: 400 }));
    const auth = manager(store, endpoint);
    const result = await auth.getCredentials();
    assert.equal(endpoint.calls.length, 1, "an interrupted reply must not prove refusal");
    assert.equal(cancelled, true, "the token request deadline must cancel the body read");
    assert.deepEqual(result, err({
      kind: "auth", message: "codex token refresh failed (token endpoint returned 400) — run `codex login`",
    }));
    timeout.mock.restore();
    replaceRefreshToken(store, "refresh-1");
    const renewed = await auth.getCredentials();
    assert.deepEqual(endpoint.calls.map(call => call.refresh_token), ["refresh-1", "refresh-1"]);
    assert.equal(renewed.ok, true);
  });

  for (const { status, text, detail } of [
    { status: 400, text: invalidGrantBody, detail: "token endpoint returned 400" },
    { status: 200, text: JSON.stringify({ access_token: accessToken(3_600_000) }), detail: "token endpoint returned invalid JSON" },
  ]) {
    it(`cancels an oversized HTTP ${status} token reply even when its prefix is valid JSON`, async () => {
      const chunks = [text.padEnd(16 * 1024, " "), " "].map((chunk) => new TextEncoder().encode(chunk));
      let pulls = 0;
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        pull(source) {
          const chunk = chunks[pulls++];
          if (chunk === undefined) source.close();
          else source.enqueue(chunk);
        },
        cancel() { cancelled = true; },
      }, { highWaterMark: 0 });
      const store = memoryStore(authFile(accessToken(60_000)));
      const endpoint = status === 400
        ? endpointWithRotation(store, () => new Response(body, { status }))
        : fakeTokenEndpoint(() => new Response(body, { status }));
      const result = await manager(store, endpoint).getCredentials();
      assert.equal(cancelled, true, "must cancel at the byte cap before EOF");
      assert.equal(endpoint.calls.length, 1);
      assert.equal(store.writes.length, 0);
      assert.deepEqual(result, err({ kind: "auth", message: `codex token refresh failed (${detail}) — run \`codex login\`` }));
    });
  }

  it("single-flights concurrent refreshes", async () => {
    const store = memoryStore(authFile(accessToken(60_000)));
    const endpoint = fakeTokenEndpoint(() => tokenResponse(accessToken(3_600_000)));
    const auth = manager(store, endpoint);
    const [a, b, c] = await Promise.all([auth.getCredentials(), auth.getCredentials(), auth.getCredentials()]);
    assert.ok(a!.ok && b!.ok && c!.ok);
    assert.equal(endpoint.calls.length, 1);
  });

  describe("shared renewal of one sign-in file", () => {
    const OAUTH_URL = "http://oauth.test/token";
    const tokensFor = (changes: Record<string, string> = {}) => authFile("", {
      tokens: { access_token: accessToken(60_000), refresh_token: "refresh-1", account_id: "acct_1234567890", ...changes },
    });

    for (const { name, changes = {}, url = OAUTH_URL, requests } of [
      { name: "shares one renewal for the same sign-in", requests: 1 },
      { name: "keeps a renewal apart when the refresh token changes", changes: { refresh_token: "refresh-2" }, requests: 2 },
      { name: "keeps a renewal apart when the access token changes", changes: { access_token: accessToken(50_000) }, requests: 2 },
      { name: "keeps a renewal apart when the account changes", changes: { account_id: "acct_other" }, requests: 2 },
      { name: "keeps a renewal apart when the token address changes", url: "http://oauth.test/other", requests: 2 },
    ]) {
      it(name, async (t) => {
        const dir = await mkdtemp(join(tmpdir(), "subswitch-codex-renewal-"));
        t.after(() => rm(dir, { recursive: true, force: true }));
        const path = join(dir, "auth.json");
        await writeFile(path, JSON.stringify(tokensFor()));
        let markStarted = () => {};
        const started = new Promise<void>((resolve) => { markStarted = resolve; });
        let release = () => {};
        const released = new Promise<void>((resolve) => { release = resolve; });
        const urls: string[] = [];
        const fetchImpl = (async (input: unknown) => {
          urls.push(String(input));
          markStarted();
          await released;
          return tokenResponse(accessToken(3_600_000), `renewed-${urls.length}`);
        }) as typeof fetch;
        const renew = (oauthTokenUrl: string, afterRead = () => {}) => {
          const store = createFsAuthFileStore(path);
          const observed: AuthFileStore = { ...store, read: () => store.read().finally(afterRead) };
          return new CodexAuthManager({
            store: observed, oauthTokenUrl, logger: noopLogger,
            events: providerEvents("codex"), fetchImpl, now: () => NOW_MS,
          }).forceRefresh();
        };

        const first = renew(OAUTH_URL);
        await started;
        await writeFile(path, JSON.stringify(tokensFor(changes)));
        let markRead = () => {};
        const secondRead = new Promise<void>((resolve) => { markRead = resolve; });
        const second = renew(url, markRead);
        // After its first read, the second renewal joins or queues in the same turn.
        await secondRead;
        await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(urls, [OAUTH_URL]);
        assert.deepEqual(await readdir(dir), ["auth.json"], "a renewal keeps its state in memory only");
        release();

        const results = await Promise.all([first, second]);
        assert.ok(results.every((result) => result.ok));
        assert.deepEqual(urls, [OAUTH_URL, url].slice(0, requests));
        assert.deepEqual(await readdir(dir), ["auth.json"]);
      });
    }
  });

  it("lets a newer auth file win over its own refresh result", async () => {
    const cliToken = accessToken(3_600_000, "acct_1234567890");
    const store = memoryStore(authFile(accessToken(60_000)));
    const endpoint = fakeTokenEndpoint(() => ({
      beforeRespond: () => {
        // The CLI finished its own refresh while ours was in flight.
        store.content = JSON.stringify(
          authFile(cliToken, { last_refresh: new Date(NOW_MS + 5_000).toISOString() }, ),
        );
        const updated = JSON.parse(store.content) as { tokens: Record<string, unknown> };
        updated.tokens["refresh_token"] = "refresh-cli";
        store.content = JSON.stringify({ ...JSON.parse(store.content) as object, tokens: updated.tokens });
      },
      response: tokenResponse(accessToken(3_600_000)),
    }));
    const result = await manager(store, endpoint).getCredentials();
    assert.ok(result.ok);
    assert.equal(
      result.value.authHeaders["authorization"],
      `Bearer ${cliToken}`,
      "credentials should come from the newer file",
    );
    assert.equal(store.writes.length, 0, "the CLI's rotated refresh token must not be clobbered");
  });

  for (const { name, message } of [
    { name: "missing", message: "Subswitch did not find the Codex sign-in. Run `codex login` in your own Terminal." },
    { name: "unreadable", message: "Subswitch cannot read the Codex sign-in. Run `codex login` in your own Terminal." },
  ]) {
    it(`reports the ${name} sign-in without its path`, async (t) => {
      const dir = await mkdtemp(join(tmpdir(), "subswitch-codex-sign-in-"));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const path = join(dir, "auth.json");
      if (name === "unreadable") await mkdir(path);
      const endpoint = fakeTokenEndpoint(() => tokenResponse(accessToken(3_600_000)));
      const auth = manager(createFsAuthFileStore(path), endpoint);
      assert.deepEqual(await auth.getCredentials(), err(name === "missing"
        ? { kind: "auth", message, cause: "credential_missing" }
        : { kind: "auth", message }));
      if (name === "missing") {
        const token = accessToken(3_600_000);
        await writeFile(path, JSON.stringify(authFile(token)), { mode: 0o600 });
        const current = await auth.getCredentials();
        assert.ok(current.ok);
        assert.equal(current.value.authHeaders["authorization"], `Bearer ${token}`);
      }
      assert.equal(endpoint.calls.length, 0);
    });
  }

  for (const { raw, detail } of [
    { raw: "{", detail: "is not valid JSON" },
    { raw: "{}", detail: "has an unexpected shape" },
  ]) {
    it(`omits the cause when the sign-in file ${detail}`, async () => {
      const store = memoryStore({});
      store.content = raw;
      const endpoint = fakeTokenEndpoint(() => tokenResponse(accessToken(3_600_000)));
      assert.deepEqual(await manager(store, endpoint).getCredentials(), err({
        kind: "auth", message: `codex auth file ${detail} — run \`codex login\``,
      }));
      assert.equal(endpoint.calls.length, 0);
    });
  }

  /**
   * RELI-04: callTokenEndpoint must pass a timeout signal to the fetch implementation.
   *
   * Without AbortSignal.timeout(15_000), a hung OAuth server holds the single-flight
   * refreshInflight promise open indefinitely — every concurrent request that needs a token
   * shares the one hung promise, blocking until undici's ~300 s default fires.
   *
   * Mutation that MUST turn this RED: omit `signal` from the token request options.
   * The captured signal is undefined, so the assertion fails.
   *
   * PF-011: proven RED against the named mutation before trusting green.
   */
  it("RELI-04 — callTokenEndpoint passes a timeout signal to the fetch implementation", async () => {
    const store = memoryStore(authFile(accessToken(60_000))); // near-expiry → triggers refresh
    let capturedSignal: AbortSignal | undefined;

    const auth = new CodexAuthManager({
      store,
      oauthTokenUrl: "http://oauth.test/token",
      logger: noopLogger,
      events: providerEvents("codex"),
      fetchImpl: async (_url, init) => {
        capturedSignal = (init?.signal ?? undefined) as AbortSignal | undefined;
        // Return a valid token response so the refresh completes.
        return new Response(
          JSON.stringify({ access_token: accessToken(3_600_000) }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
      now: () => NOW_MS,
    });

    await auth.getCredentials();

    assert.ok(capturedSignal !== undefined, "callTokenEndpoint must pass a signal to fetch");
    assert.ok(!capturedSignal.aborted, "signal must not be pre-aborted when the request starts");
  });

  /**
   * RELI-05: forceRefresh() must honour a 30-second cooldown window.
   *
   * A persistent upstream 401 that survives a freshly-minted token cannot be resolved by
   * re-running the same OAuth cycle. Without this floor, each request in a 401 storm runs
   * its own token-endpoint call and fsync'd credential rewrite, flooding the token endpoint.
   *
   * Mutation that MUST turn this RED: remove the cooldown guard (always refresh).
   * Without it the second forceRefresh() within the window calls the token endpoint;
   * endpoint.calls.length increases → assert.equal(endpoint.calls.length, callsAfterFirst)
   * fails.
   *
   * PF-011: proven RED against the named mutation before trusting green.
   */
  it("RELI-05 — forceRefresh skips the token endpoint within the 30-second cooldown window", async () => {
    let nowMs = NOW_MS;
    const store = memoryStore(authFile(accessToken(60_000))); // near-expiry → triggers refresh
    const endpoint = fakeTokenEndpoint(() => tokenResponse(accessToken(3_600_000)));
    const auth = new CodexAuthManager({
      store,
      oauthTokenUrl: "http://oauth.test/token",
      logger: noopLogger,
      events: providerEvents("codex"),
      fetchImpl: endpoint.fetchImpl,
      now: () => nowMs,
    });

    // First forceRefresh: no prior lastForcedRefreshMs, so it runs a real refresh.
    const first = await auth.forceRefresh();
    assert.ok(first.ok, "first forceRefresh must succeed");
    const callsAfterFirst = endpoint.calls.length;
    assert.ok(callsAfterFirst >= 1, "first forceRefresh must have called the token endpoint");

    // Second forceRefresh within the cooldown window must NOT hit the token endpoint.
    nowMs += 10_000; // 10 seconds later — still within the 30-second window
    const second = await auth.forceRefresh();
    assert.ok(second.ok, "second forceRefresh (within cooldown) must return a credential");
    assert.equal(
      endpoint.calls.length,
      callsAfterFirst,
      "forceRefresh within the cooldown window must not call the token endpoint",
    );

    // After the cooldown expires, forceRefresh must run a real refresh again.
    nowMs += 25_000; // 35 seconds total — past the 30-second window
    const third = await auth.forceRefresh();
    assert.ok(third.ok, "third forceRefresh (after cooldown expiry) must succeed");
    assert.ok(
      endpoint.calls.length > callsAfterFirst,
      "forceRefresh after the cooldown window must call the token endpoint",
    );
  });

  /**
   * The runner stops its wait for a forced refresh when the client closes. A token request
   * that was already sent must still complete and be saved, because the token endpoint may
   * already have used the refresh grant.
   *
   * Mutation that MUST turn this RED: pass the caller signal into the token request.
   */
  it("completes and saves a forced refresh after the caller signal aborts", async () => {
    const store = memoryStore(authFile(accessToken(3_600_000)));
    const caller = new AbortController();
    const renewed = accessToken(7_200_000);
    const auth: ProviderAuth<"codex"> = manager(store, {
      calls: [],
      fetchImpl: async (_url, init) => {
        caller.abort(); // The client closes while the token request is in flight.
        init?.signal?.throwIfAborted();
        return tokenResponse(renewed, "refresh-2");
      },
    });
    const failed = await auth.getCredentials();
    assert.ok(failed.ok);

    const result = await auth.forceRefresh(caller.signal, failed.value);

    assert.ok(caller.signal.aborted, "the token request must start");
    assert.ok(result.ok, "the sent refresh must complete");
    assert.equal(result.value.authHeaders["authorization"], `Bearer ${renewed}`);
    assert.equal(store.writes.length, 1, "the renewed tokens must be saved");
    assert.equal((JSON.parse(store.content) as { tokens: { refresh_token: string } }).tokens.refresh_token, "refresh-2");
  });

  // -------------------------------------------------------------------------
  // Auth event names are table-derived (avoids ARCH-05 / CONS-01).
  //
  // These tests use a recording logger and assert the logged event name equals
  // the events record's field value.  Because the events record is built from
  // the closed ProviderId union via providerEvents(), a hardcoded string literal
  // that happened to match today would become a tsc error the moment it was
  // written inside a generic function — the type-level gate is the primary
  // control.  The tests here are the runtime half: they confirm the manager
  // actually READS from the events record it was handed, not from an internal
  // constant, so a future addition of a second provider id cannot silently emit
  // a misnamed event.
  //
  // PF-011 / PF-012: each control below has a named falsifier.
  // -------------------------------------------------------------------------

  /**
   * tokenRefreshed is emitted on a successful refresh cycle.
   *
   * Falsifier: replace `this.events.tokenRefreshed` in doRefresh() with a
   * hardcoded string that does not match the events record's value → the
   * `events.includes(events.tokenRefreshed)` assertion fails.
   */
  it("emits events.tokenRefreshed after a successful token-endpoint call", async () => {
    const loggedEvents: string[] = [];
    const recordingLogger = { log: (_level: string, event: string) => { loggedEvents.push(event); } };
    const events = providerEvents("codex");
    const store = memoryStore(authFile(accessToken(60_000))); // near-expiry → triggers refresh
    const endpoint = fakeTokenEndpoint(() => tokenResponse(accessToken(3_600_000)));

    const auth = new CodexAuthManager({
      store,
      oauthTokenUrl: "http://oauth.test/token",
      logger: recordingLogger,
      events,
      fetchImpl: endpoint.fetchImpl,
      now: () => NOW_MS,
    });

    const result = await auth.getCredentials();
    assert.ok(result.ok, "refresh must succeed");
    assert.ok(
      loggedEvents.includes(events.tokenRefreshed),
      `tokenRefreshed event must be logged via the events record; logged: ${loggedEvents.join(", ")}`,
    );
  });

  /**
   * tokenRefreshFailed is emitted when the token endpoint returns invalid_grant
   * with no external rotation available (single attempt, no continue).
   *
   * Falsifier: replace `this.events.tokenRefreshFailed` with a hardcoded string
   * → the includes() assertion fails.
   */
  it("emits events.tokenRefreshFailed when the token endpoint rejects the refresh", async () => {
    const loggedEvents: string[] = [];
    const recordingLogger = { log: (_level: string, event: string) => { loggedEvents.push(event); } };
    const events = providerEvents("codex");
    const store = memoryStore(authFile(accessToken(60_000)));
    const endpoint = fakeTokenEndpoint(() => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }));

    const auth = new CodexAuthManager({
      store,
      oauthTokenUrl: "http://oauth.test/token",
      logger: recordingLogger,
      events,
      fetchImpl: endpoint.fetchImpl,
      now: () => NOW_MS,
    });

    const result = await auth.getCredentials();
    assert.ok(!result.ok, "refresh must fail");
    assert.ok(
      loggedEvents.includes(events.tokenRefreshFailed),
      `tokenRefreshFailed event must be logged via the events record; logged: ${loggedEvents.join(", ")}`,
    );
  });

  /**
   * refreshTokenRotatedExternally is emitted when a concurrent process rotated
   * the refresh token between our read and our call, and we re-read and retry.
   *
   * Falsifier: replace `this.events.refreshTokenRotatedExternally` with a
   * hardcoded string → the includes() assertion fails.
   */
  it("emits events.refreshTokenRotatedExternally when a concurrent process rotated the token", async () => {
    const loggedEvents: string[] = [];
    const recordingLogger = { log: (_level: string, event: string) => { loggedEvents.push(event); } };
    const events = providerEvents("codex");
    const store = memoryStore(authFile(accessToken(60_000)));
    const newToken = accessToken(3_600_000);
    const endpoint = fakeTokenEndpoint((call) => {
      if (call.refresh_token === "refresh-1") {
        // Simulate external rotation — update store with a different refresh token.
        const updated = JSON.parse(store.content) as { tokens: Record<string, unknown> };
        updated.tokens["refresh_token"] = "refresh-rotated";
        store.content = JSON.stringify(updated);
        return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
      }
      return tokenResponse(newToken);
    });

    const auth = new CodexAuthManager({
      store,
      oauthTokenUrl: "http://oauth.test/token",
      logger: recordingLogger,
      events,
      fetchImpl: endpoint.fetchImpl,
      now: () => NOW_MS,
    });

    const result = await auth.getCredentials();
    assert.ok(result.ok, "refresh must succeed after using the rotated token");
    assert.ok(
      loggedEvents.includes(events.refreshTokenRotatedExternally),
      `refreshTokenRotatedExternally must be logged via the events record; logged: ${loggedEvents.join(", ")}`,
    );
  });

  /**
   * authFileWriteFailed is emitted when writeAtomic fails.
   *
   * Falsifier: replace `this.events.authFileWriteFailed` with a hardcoded string
   * → the includes() assertion fails.
   */
  // -------------------------------------------------------------------------
  // Concurrent-refresh guard: identity-check correctness
  //
  // These tests cover the cases where the previous string-lexicographic comparison
  // was insufficient. The guard must fire when the on-disk refresh_token differs from
  // the one we sent — independent of timestamp format differences or same-second writes.
  // -------------------------------------------------------------------------

  /**
   * Format divergence: the CLI writes last_refresh with a different precision (e.g.,
   * no milliseconds, or 6/9 fractional digits) but a genuinely rotated refresh_token.
   * The string `>` comparison would fail if the formats differ and the timestamp is not
   * lexicographically greater; the identity check is format-independent.
   *
   * Assert: guard fires (no write), file's material returned.
   */
  it("guard fires on format-diverged last_refresh when refresh_token differs (identity check)", async () => {
    const cliToken = accessToken(3_600_000, "acct_1234567890");
    // Falsifier: baseline is "2027-01-15T08:00:00.000Z" and the file writes epoch-millis
    // "1800000005000" (5 s later). Lexicographically "1..." < "2..." so the old string >
    // comparison returns false and the guard does NOT fire → the test fails on main, proving
    // the fixture exercises the identity-check path on the branch.
    const store = memoryStore(authFile(accessToken(60_000), { last_refresh: "2027-01-15T08:00:00.000Z" }));
    const endpoint = fakeTokenEndpoint(() => ({
      beforeRespond: () => {
        // CLI writes last_refresh as raw epoch-millis ("1800000005000"), which sorts
        // lexicographically before any ISO date starting with "2" — the old string >
        // comparison misses this; the identity check on refresh_token fires instead.
        store.content = JSON.stringify({
          ...authFile(cliToken),
          last_refresh: "1800000005000",
          tokens: {
            ...(JSON.parse(JSON.stringify(authFile(cliToken))) as { tokens: Record<string, unknown> }).tokens,
            access_token: cliToken,
            refresh_token: "refresh-cli-rotated",
          },
        });
      },
      response: tokenResponse(accessToken(3_600_000)),
    }));

    const result = await manager(store, endpoint).getCredentials();
    assert.ok(result.ok, "should succeed using the file's material");
    assert.equal(
      result.value.authHeaders["authorization"],
      `Bearer ${cliToken}`,
      "credentials should come from the newer file, not our response",
    );
    assert.equal(store.writes.length, 0, "the CLI's rotated refresh_token must not be clobbered");
  });

  /**
   * Same-second collision: the file has the SAME last_refresh timestamp as the baseline
   * (two writes landed in the same second) but a different refresh_token — the CLI rotated
   * it. The string `>` comparison returns false for equal timestamps; identity check fires.
   *
   * Assert: guard fires (no write), file's material returned.
   */
  it("guard fires in the same-second collision case via identity check", async () => {
    const cliToken = accessToken(3_600_000, "acct_1234567890");
    const baselineRefresh = "2026-07-20T00:00:00.000Z"; // matches authFile default
    const store = memoryStore(authFile(accessToken(60_000)));
    const endpoint = fakeTokenEndpoint(() => ({
      beforeRespond: () => {
        // Same last_refresh as the baseline — string `>` would be false, guard would miss.
        store.content = JSON.stringify({
          ...authFile(cliToken),
          last_refresh: baselineRefresh,
          tokens: {
            ...(JSON.parse(JSON.stringify(authFile(cliToken))) as { tokens: Record<string, unknown> }).tokens,
            access_token: cliToken,
            refresh_token: "refresh-cli-same-second",
          },
        });
      },
      response: tokenResponse(accessToken(3_600_000)),
    }));

    const result = await manager(store, endpoint).getCredentials();
    assert.ok(result.ok, "should succeed using the file's material");
    assert.equal(
      result.value.authHeaders["authorization"],
      `Bearer ${cliToken}`,
      "credentials should come from the file even on same-second collision",
    );
    assert.equal(store.writes.length, 0, "same-second collision must not clobber the file");
  });

  /**
   * Fix 2: fileIsNewer is true but materialFrom fails (malformed access_token in the
   * newer file). The guard fires — no write occurs. The branch serves our own valid
   * refresh result from memory so the request still succeeds.
   *
   * Assert: no write occurs, result is a success using our own refresh tokens.
   */
  it("does not write when fileIsNewer is true but materialFrom fails", async () => {
    const freshToken = accessToken(3_600_000);
    const store = memoryStore(authFile(accessToken(60_000)));
    const endpoint = fakeTokenEndpoint(() => ({
      beforeRespond: () => {
        // File has a different refresh_token (guard fires) but no account_id and a
        // non-JWT access_token, so materialFrom cannot extract an accountId and returns err.
        // account_id is deliberately absent here — materialFrom falls through to jwtAccountId,
        // which also fails on "not-a-valid-jwt", so the result is err.
        store.content = JSON.stringify({
          OPENAI_API_KEY: null,
          auth_mode: "chatgpt",
          last_refresh: new Date(NOW_MS + 5_000).toISOString(),
          tokens: {
            id_token: "id.old.x",
            access_token: "not-a-valid-jwt",
            // no account_id — forces materialFrom to try jwtAccountId, which also fails
            refresh_token: "refresh-cli-rotated",
          },
        });
      },
      response: tokenResponse(freshToken),
    }));

    const result = await manager(store, endpoint).getCredentials();
    assert.ok(result.ok, "should succeed serving our own valid refresh result from memory");
    assert.equal(
      result.value.authHeaders["authorization"],
      `Bearer ${freshToken}`,
      "credentials should come from our own refresh result, not the malformed file",
    );
    assert.equal(store.writes.length, 0, "must not write when materialFrom fails on the newer file");
  });

  /**
   * I-036: When fileIsNewer is true but materialFrom fails on the newer file, and the
   * token endpoint returned a rotated refresh_token, the rotated credential is served
   * from memory but never persisted. This outcome must be logged at ERROR (matching the
   * write-failure branch's escalation rule) so operators can diagnose invalid_grant on
   * the next OAuth cycle.
   *
   * Falsifier: remove the `if (tokens.refresh_token !== undefined)` error-log block
   * added in the materialFrom-failed fallback → the "error"-level assertion fails.
   */
  it("emits events.authFileWriteFailed at error when fileIsNewer+materialFrom-failed and refresh_token was rotated (I-036)", async () => {
    const loggedCalls: { level: string; event: string }[] = [];
    const recordingLogger = { log: (level: string, event: string) => { loggedCalls.push({ level, event }); } };
    const events = providerEvents("codex");
    const freshToken = accessToken(3_600_000);
    const store = memoryStore(authFile(accessToken(60_000)));

    const endpoint = fakeTokenEndpoint(() => ({
      beforeRespond: () => {
        // Disk file has a different refresh_token (guard fires) but a malformed
        // access_token and no account_id — materialFrom returns err on the disk file.
        store.content = JSON.stringify({
          OPENAI_API_KEY: null,
          auth_mode: "chatgpt",
          last_refresh: new Date(NOW_MS + 5_000).toISOString(),
          tokens: {
            id_token: "id.old.x",
            access_token: "not-a-valid-jwt",
            refresh_token: "refresh-cli-rotated",
            // no account_id — forces materialFrom to fail
          },
        });
      },
      // Token endpoint returned a rotated refresh_token — the credential that will be
      // silently lost unless the error is surfaced.
      response: tokenResponse(freshToken, "refresh-our-rotated"),
    }));

    const auth = new CodexAuthManager({
      store,
      oauthTokenUrl: "http://oauth.test/token",
      logger: recordingLogger,
      events,
      fetchImpl: endpoint.fetchImpl,
      now: () => NOW_MS,
    });

    const result = await auth.getCredentials();
    assert.ok(result.ok, "should succeed serving our own refresh result from memory");

    const errorCalls = loggedCalls.filter((c) => c.level === "error" && c.event === events.authFileWriteFailed);
    assert.equal(
      errorCalls.length,
      1,
      `authFileWriteFailed must be logged at error when a rotated refresh_token goes unpersisted; logged: ${JSON.stringify(loggedCalls)}`,
    );
  });

  it("emits events.authFileWriteFailed when writeAtomic fails during token persistence", async () => {
    const loggedEvents: string[] = [];
    const recordingLogger = { log: (_level: string, event: string) => { loggedEvents.push(event); } };
    const events = providerEvents("codex");
    // A store whose read succeeds but write always fails.
    const failingWriteStore: AuthFileStore = {
      async read() { return ok(JSON.stringify(authFile(accessToken(60_000)))); },
      async writeAtomic() { return err({ kind: "auth", message: "disk full" }); },
    };
    const endpoint = fakeTokenEndpoint(() => tokenResponse(accessToken(3_600_000)));

    const auth = new CodexAuthManager({
      store: failingWriteStore,
      oauthTokenUrl: "http://oauth.test/token",
      logger: recordingLogger,
      events,
      fetchImpl: endpoint.fetchImpl,
      now: () => NOW_MS,
    });

    // The refresh itself still serves the fresh token even though persistence failed.
    await auth.getCredentials();
    assert.ok(
      loggedEvents.includes(events.authFileWriteFailed),
      `authFileWriteFailed must be logged via the events record; logged: ${loggedEvents.join(", ")}`,
    );
  });
});

describe("codexRecordState", () => {
  it("reports only expiry and renewal for an effective account identity", () => {
    assert.deepEqual(codexRecordState(JSON.stringify(authFile(accessToken(60_000)))), {
      usable: true, expiresAtMs: NOW_MS + 60_000, renewable: true,
    });
    const access = makeJwt({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture-claim" } });
    assert.deepEqual(codexRecordState(JSON.stringify({ tokens: { access_token: access, refresh_token: " " } })), {
      usable: true, expiresAtMs: null, renewable: false,
    });
  });

  it("refuses empty access, absent or empty identity, and invalid expiry", () => {
    const invalid = { usable: false, expiresAtMs: null, renewable: false };
    for (const access of ["", " ", makeJwt({ exp: "123" }), makeJwt({ exp: 8.64e12 + 1 }), makeJwt({ exp: null }),
      `fixture.${Buffer.from('{"exp":1e999}').toString("base64url")}.fixture`]) {
      assert.deepEqual(codexRecordState(JSON.stringify(authFile(access))), invalid);
    }
    for (const account_id of [undefined, "", " "]) {
      assert.deepEqual(codexRecordState(JSON.stringify({ tokens: { access_token: "fixture", refresh_token: "fixture", account_id } })), invalid);
    }
  });
});

describe("inspectAuthFile", () => {
  it("summarizes without exposing token material", () => {
    const token = accessToken(3_600_000);
    const result = inspectAuthFile(JSON.stringify(authFile(token)));
    assert.ok(result.ok);
    assert.equal(result.value.authMode, "chatgpt");
    assert.equal(result.value.accountIdSuffix, "…567890");
    assert.equal(result.value.accessTokenExpiresAt, new Date(NOW_MS + 3_600_000).toISOString());
    assert.equal(JSON.stringify(result.value).includes(token), false);
  });

  it("rejects corrupt files", () => {
    assert.ok(!inspectAuthFile("not json").ok);
    assert.ok(!inspectAuthFile('{"tokens":{}}').ok);
  });
});

/**
 * createFsAuthFileStore — O_EXCL and cleanup tests.
 *
 * These test the REAL file-system implementation, not the in-memory stub, so they can
 * verify the security properties of the atomic write path.
 *
 * The temp path the store constructs is: `${path}.subswitch-${process.pid}.tmp`.
 * Tests derive this the same way so they can set up preconditions and inspect residue.
 */
describe("createFsAuthFileStore — O_EXCL and cleanup", () => {
  /** Returns authFilePath (auth.json inside a fresh temp dir) and the derived tmpPath. */
  const makePaths = async (prefix: string): Promise<{ authFilePath: string; tmpPath: string }> => {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    const authFilePath = join(dir, "auth.json");
    return { authFilePath, tmpPath: `${authFilePath}.subswitch-${process.pid}.tmp` };
  };

  /**
   * T4a: a stale temp file (EEXIST) must be detected, unlinked, and the open retried — so
   * a previous crash does not permanently block credential rotation.
   *
   * The "stale crash temp" scenario: process P crashed between open() and rename(), leaving
   * `auth.json.subswitch-<pid>.tmp` on disk. When we next call writeAtomic(), we get EEXIST
   * on the "wx" open. The fix: unlink the stale file and retry once (RELI-02).
   *
   * Mutation that MUST turn this RED: remove the EEXIST unlink-and-retry handler.
   * Without it, EEXIST propagates to the outer catch, returning err({ kind: "auth" });
   * the assertion assert.ok(result.ok) fails.
   *
   * PF-011: proven RED against the named mutation before trusting green.
   */
  it("T4a — stale temp (EEXIST) is unlinked and write retried; auth.json created, no .tmp survives", async () => {
    const { authFilePath, tmpPath } = await makePaths("croxy-t4a-");

    // Pre-create the temp file to simulate a stale crash artifact.
    const stale = await open(tmpPath, "w", 0o666);
    await stale.close();

    const store = createFsAuthFileStore(authFilePath);
    const result = await store.writeAtomic('{"replaced": true}');

    // The stale temp must be detected (EEXIST), unlinked, and the open retried — succeeding.
    assert.ok(result.ok, "writeAtomic must recover from a stale temp via EEXIST → unlink → retry");

    // auth.json must now exist (write succeeded and temp was renamed).
    await assert.doesNotReject(
      access(authFilePath),
      "auth.json must be created after self-healing from a stale temp",
    );

    // The temp file must not survive (renamed to auth.json on success).
    await assert.rejects(
      access(tmpPath),
      "no .tmp must survive after a successful writeAtomic",
    );
  });

  /**
   * T4b: when rename fails (auth path is a directory → EISDIR), no .tmp must survive.
   *
   * Mutation that MUST turn this red: delete the unlink(tmpPath) in the catch block.
   * Under the mutation, the temp file is left at tmpPath after the rename fails.
   *
   * PF-011: proven RED against the named mutation before trusting green.
   */
  it("T4b — rename failure (EISDIR) returns a fixed error and leaves no .tmp file behind", async () => {
    const { authFilePath, tmpPath } = await makePaths("croxy-t4b-");

    // Place a directory at the auth path so rename(tmpPath, authFilePath) fails with EISDIR.
    await mkdir(authFilePath);

    const store = createFsAuthFileStore(authFilePath);
    const result = await store.writeAtomic('{"data": "irrelevant"}');

    assert.deepEqual(result, err({ kind: "auth", message: "Subswitch cannot write the Codex sign-in." }));

    // The temp file must have been cleaned up by the catch block's unlink.
    await assert.rejects(
      access(tmpPath),
      "temp file must be removed even when rename fails",
    );
  });

  /**
   * T4c — mode pin: auth.json must be created with mode 0o600 (no group/other bits).
   *
   * NOTE — SCOPE LIMIT: this test pins the mode argument and does NOT prove the O_EXCL
   * behaviour. It is green on the pre-fix code (which already passed 0o600) and on the
   * fixed code. Its mutation target (dropping the mode argument) is orthogonal to T4a.
   * Do not read it as a security proof for O_EXCL.
   *
   * Mutation that MUST turn this red: drop the 0o600 argument from open().
   * Without an explicit mode the OS applies the default (0o666 masked by umask, typically
   * 0o644), which leaks read permission to the group — mode & 0o077 becomes non-zero.
   *
   * PF-011: proven RED against the named mutation before trusting green.
   */
  it("T4c [mode-only, does NOT prove O_EXCL] — auth.json is created with mode 0o600", async () => {
    const { authFilePath } = await makePaths("croxy-t4c-");

    const store = createFsAuthFileStore(authFilePath);
    const result = await store.writeAtomic('{"tokens": {"access_token": "tok"}}');
    assert.ok(result.ok, "writeAtomic must succeed on a fresh path");

    const fileStat = await stat(authFilePath);
    // S_IRWXG and S_IRWXO bits must be zero — no permissions for group or other.
    assert.equal(
      fileStat.mode & 0o077,
      0,
      `auth.json must have mode 0o600, got 0o${(fileStat.mode & 0o777).toString(8)}`,
    );
  });
});
