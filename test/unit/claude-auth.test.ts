import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ClaudeAuthManager, claudeCredentialLocation, createClaudeCredentialStore, type ClaudeCredentialStore } from "../../src/claude-auth.js";

const logger = { log() {} };
const record = (expiresAt: number, accessToken = "fixture-access", refreshToken = "fixture-refresh") => JSON.stringify({
  unrelated: { keep: true }, claudeAiOauth: { accessToken, refreshToken, expiresAt, scopes: ["user:inference"], extra: "preserve" },
});
describe("Claude subscription credentials", () => {
  it("respects explicit files and native configuration-directory stores", () => {
    assert.equal(claudeCredentialLocation({ authFile: "/tmp/fixture.json" }, {}, "darwin").kind, "file");
    assert.deepEqual(claudeCredentialLocation({}, {}, "darwin"), { kind: "keychain", service: "Claude Code-credentials" });
    assert.notDeepEqual(claudeCredentialLocation({ configDir: "/tmp/other" }, {}, "darwin"), claudeCredentialLocation({}, {}, "darwin"));
    assert.deepEqual(claudeCredentialLocation({ configDir: "/tmp/config" }, {}, "linux"), { kind: "file", path: "/tmp/config/.credentials.json" });
  });
  it("uses valid native credentials without refreshing or switching authentication modes", async () => {
    let requests = 0;
    const auth = new ClaudeAuthManager({ store: { read: async () => record(9999999), write: async () => assert.fail("unexpected write") },
      oauthTokenUrl: "http://localhost/token", logger, now: () => 1000, fetchImpl: async () => { requests++; throw new Error(); } });
    assert.deepEqual(await auth.getCredentials(), { ok: true, value: { provider: "claude", authHeaders: { authorization: "Bearer fixture-access" } } });
    assert.equal(requests, 0);
  });
  it("single-flights refresh and preserves unknown credential fields", async () => {
    let raw = record(0), requests = 0, writes = 0;
    const store: ClaudeCredentialStore = { read: async () => raw, write: async value => { writes++; raw = value; } };
    const auth = new ClaudeAuthManager({ store, oauthTokenUrl: "http://localhost/token", logger, now: () => 1000,
      fetchImpl: async () => { requests++; await new Promise(resolve => setTimeout(resolve, 10)); return new Response(JSON.stringify({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600 })); } });
    const results = await Promise.all(Array.from({ length: 12 }, () => auth.getCredentials()));
    assert.ok(results.every(result => result.ok)); assert.equal(requests, 1); assert.equal(writes, 1);
    const saved = JSON.parse(raw); assert.deepEqual(saved.unrelated, { keep: true }); assert.equal(saved.claudeAiOauth.extra, "preserve");
    assert.equal(saved.claudeAiOauth.refreshToken, "new-refresh");
  });
  it("adopts external rotation after rejection without overwriting native credentials", async () => {
    let raw = record(0), writes = 0;
    const auth = new ClaudeAuthManager({ store: { read: async () => raw, write: async () => { writes++; } }, oauthTokenUrl: "http://localhost/token", logger, now: () => 1000,
      fetchImpl: async () => { raw = record(9999999, "native-rotated", "native-refresh"); return new Response('{"error":"invalid_grant"}', { status: 400 }); } });
    const result = await auth.getCredentials(); assert.ok(result.ok);
    assert.equal(result.value.authHeaders["authorization"], "Bearer native-rotated"); assert.equal(writes, 0);
  });
  it("fails credential persistence without exposing the refreshed secret", async () => {
    const auth = new ClaudeAuthManager({ store: { read: async () => record(0), write: async () => { throw new Error("fixture-secret"); } },
      oauthTokenUrl: "http://localhost/token", logger, now: () => 1000,
      fetchImpl: async () => new Response('{"access_token":"fixture-secret","refresh_token":"new-refresh","expires_in":3600}') });
    const result = await auth.getCredentials(); assert.equal(result.ok, false); assert.ok(!JSON.stringify(result).includes("fixture-secret"));
  });
  it("adopts a native refresh between inference and the forced-refresh request", async () => {
    let raw = record(9999999), requests = 0;
    const auth = new ClaudeAuthManager({ store: { read: async () => raw, write: async () => assert.fail("unexpected write") },
      oauthTokenUrl: "http://localhost/token", logger, now: () => 1000, fetchImpl: async () => { requests++; throw new Error(); } });
    assert.ok((await auth.getCredentials()).ok);
    raw = record(9999999, "native-new", "native-refresh-new");
    const refreshed = await auth.forceRefresh(); assert.ok(refreshed.ok);
    assert.equal(refreshed.value.authHeaders["authorization"], "Bearer native-new"); assert.equal(requests, 0);
  });

  describe("shared renewal of one sign-in file", () => {
    const OAUTH_URL = "http://oauth.test/token";

    for (const { name, access, refresh, url = OAUTH_URL, requests } of [
      { name: "shares one renewal for the same sign-in", requests: 1 },
      { name: "keeps a renewal apart when the refresh token changes", refresh: "other-refresh", requests: 2 },
      { name: "keeps a renewal apart when the access token changes", access: "other-access", requests: 2 },
      { name: "keeps a renewal apart when the token address changes", url: "http://oauth.test/other", requests: 2 },
    ]) {
      it(name, async (t) => {
        const dir = await mkdtemp(join(tmpdir(), "subswitch-claude-renewal-"));
        t.after(() => rm(dir, { recursive: true, force: true }));
        const path = join(dir, "credentials.json");
        await writeFile(path, record(0));
        let markStarted = () => {};
        const started = new Promise<void>((resolve) => { markStarted = resolve; });
        let release = () => {};
        const released = new Promise<void>((resolve) => { release = resolve; });
        const urls: string[] = [];
        // The first answer is not valid. A caller that shares it fails too; a separate renewal succeeds.
        const fetchImpl = (async (input: unknown) => {
          const attempt = urls.push(String(input));
          markStarted();
          await released;
          return new Response(attempt === 1 ? "{}"
            : JSON.stringify({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600 }));
        }) as typeof fetch;
        const renew = (oauthTokenUrl: string, afterRead = () => {}) => {
          const store = createClaudeCredentialStore({ authFile: path });
          const observed: ClaudeCredentialStore = { ...store, read: () => store.read().finally(afterRead) };
          return new ClaudeAuthManager({ store: observed, oauthTokenUrl, logger, fetchImpl, now: () => 1000 }).forceRefresh();
        };

        const first = renew(OAUTH_URL);
        await started;
        await writeFile(path, record(0, access, refresh));
        let markRead = () => {};
        const secondRead = new Promise<void>((resolve) => { markRead = resolve; });
        const second = renew(url, markRead);
        // After its first read, the second renewal joins or queues in the same turn.
        await secondRead;
        await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(urls, [OAUTH_URL]);
        assert.deepEqual(await readdir(dir), ["credentials.json"], "a renewal keeps its state in memory only");
        release();

        const results = await Promise.all([first, second]);
        assert.deepEqual(results.map((result) => result.ok), [false, requests === 2]);
        assert.equal(results[0] === results[1], requests === 1, "only a shared renewal gives both callers one result");
        assert.deepEqual(urls, [OAUTH_URL, url].slice(0, requests));
        assert.deepEqual(await readdir(dir), ["credentials.json"]);
      });
    }
  });
});
