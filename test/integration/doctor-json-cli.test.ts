import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { z } from "zod";
import { MAX_CONFIG_BYTES } from "../../src/config.js";
import { KIMI_REGION_TABLE } from "../../src/kimi-constants.js";
import { SUBSWITCH_VERSION } from "../../src/version.js";
import {
  cliChildFolders, offlineDoctorConfig, readExecLog, runCliChild, type CliChildResult,
} from "../helpers/cli-child.js";

const ISO = z.iso.datetime();
const reportSchema = z.strictObject({
  schema: z.literal(1), version: z.literal(SUBSWITCH_VERSION), checkedAt: ISO,
  providers: z.array(z.strictObject({
    id: z.string(), enabled: z.boolean(), state: z.enum(["signed_in", "signed_out", "expired", "unknown", "not_checked", "removed"]),
    expiresAt: ISO.nullable(), renewable: z.boolean(),
  })),
});
const report = (result: CliChildResult) => {
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /^\{[^\n]+\}\n$/);
  return reportSchema.parse(JSON.parse(result.stdout));
};
const row = (id: string, enabled: boolean, state: string, expiresAt: string | null = null, renewable = false) =>
  ({ id, enabled, state, expiresAt, renewable });
const args = ["doctor", "--json"];
const fixture = async (t: TestContext) => {
  const folders = await cliChildFolders();
  t.after(() => rm(folders.home, { recursive: true, force: true }));
  const base = await offlineDoctorConfig({ codexIngress: { enabled: true, claude: { enabled: true } } });
  const opts = { offlineDarwin: true, env: { SUBSWITCH_TEST_DOCTOR_JSON: "darwin", FORCE_COLOR: "1" } };
  const configure = (config: Record<string, unknown>) => writeFile(folders.configFile, JSON.stringify({ ...base, providers: {}, ...config }));
  return { folders, configure, opts };
};
const fakeAccess = randomUUID();
const fakeRefresh = randomUUID();
const fakeAccount = "fixture-account-marker";
const cursorService = "cursor-access-token";
const cursorAccount = "cursor-user";

// This child has a short time limit, so no other child runs at the same time.
it("reports unknown if a bounded Codex read does not finish", async (t) => {
  const { folders, configure, opts } = await fixture(t);
  const marker = join(folders.home, "fixture-stall-marker");
  const codex = join(marker, "codex.json");
  await mkdir(marker);
  await writeFile(codex, JSON.stringify({ tokens: { access_token: fakeAccess, account_id: fakeAccount } }));
  await configure({ providers: { codex: { authFile: codex } } });
  const result = await runCliChild(folders, args, { ...opts, recordFsUnder: marker, timeoutMs: 3_900,
    env: { ...opts.env, SUBSWITCH_TEST_STALL_READ: codex } });
  assert.deepEqual(report(result).providers[0], row("codex", true, "unknown"));
  const calls = await readExecLog(folders);
  assert.ok(calls.includes("read started off main"), "Start the stalled read off the CLI thread");
  assert.ok(calls.includes("stop worker"), "Stop the read at the deadline");
  assert.ok(!calls.includes("read completed"), "The stalled read does not complete");
});

describe("CLI doctor --json", { concurrency: 3 }, () => {
  for (const enabled of [false, true]) {
    it(`reports local presence without Cursor lookup and with only the Ollama probe (Cursor enabled: ${enabled})`, async (t) => {
      const { folders, configure, opts } = await fixture(t);
      const marker = join(folders.home, ".cursor");
      const pathDir = join(marker, "fixture-path-marker");
      const credentials = join(pathDir, "credentials");
      const kimi = join(credentials, KIMI_REGION_TABLE.global.credentialFile);
      const codex = join(pathDir, "codex.json");
      const cursor = join(marker, "auth.json");
      const binaryPath = join(pathDir, "cursor-agent");
      const expires_at = 2_000_000_000;
      await mkdir(credentials, { recursive: true, mode: 0o700 });
      await writeFile(kimi, JSON.stringify({ access_token: fakeAccess, refresh_token: fakeRefresh,
        expires_at, expires_in: 3600, token_type: "Bearer", scope: "kimi-code" }), { mode: 0o600 });
      await writeFile(codex, JSON.stringify({ tokens: { access_token: fakeAccess, refresh_token: fakeRefresh, account_id: fakeAccount } }));
      await writeFile(cursor, fakeAccess);
      await writeFile(binaryPath, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
      await symlink(binaryPath, join(pathDir, "agent"));
      await configure({ providers: {
        codex: { authFile: codex }, kimi: { authFile: kimi }, ...(enabled ? { cursor: { binaryPath }, agy: {} } : {}),
      } });
      const result = await runCliChild(folders, args, { ...opts, recordFsUnder: marker, env: { ...opts.env, PATH: pathDir } });
      assert.deepEqual(report(result).providers, [
        row("codex", true, "signed_in", null, true), row("together", false, "not_checked"),
        row("kimi", true, "signed_in", new Date(expires_at * 1000).toISOString(), true), row("gemini", false, "removed"), row("cursor", enabled, "signed_in"),
        row("zai", false, "not_checked"),
        row("agy", enabled, "not_checked"), row("ollama", true, "signed_out"),
      ]);
      const calls = await readExecLog(folders);
      const login = join(folders.home, "Library", "Keychains", "login.keychain-db");
      const probe = (service: string, account: string) => `keychain ${JSON.stringify(["find-generic-password", "-s", service, "-a", account, login])}`;
      assert.deepEqual(calls.filter(line => line.startsWith("keychain ")).sort(),
        [probe(cursorService, cursorAccount)]);
      assert.deepEqual(calls.filter(line => /^(?:exec|spawn|fork)\w* |^(?:network |tls\.)/.test(line)).sort(),
        ["execFile /usr/bin/security", "network Ollama refused"]);
      assert.deepEqual(calls.filter(line => line.endsWith(` ${cursor}`)), [`fs/promises.lstat ${cursor}`]);
      assert.ok(calls.includes(`fs/promises.open ${kimi}`), "Record the Kimi read");
      assert.ok(!calls.some(line => line.includes(binaryPath) || line.endsWith(` ${join(pathDir, "agent")}`) || line.includes(".mkdir")));
      for (const text of [folders.home, "fixture-path-marker", fakeAccess, fakeRefresh, fakeAccount, cursorService, cursorAccount]) assert.ok(!(result.stdout + result.stderr).includes(text), `Do not print ${text}`);
    });
  }

  it("reads the default Kimi record with no provider blocks and makes no Keychain calls on Linux", async (t) => {
    const { folders, configure } = await fixture(t);
    const home = join(folders.home, ".kimi-code");
    const path = join(home, "credentials", KIMI_REGION_TABLE.global.credentialFile);
    const expires_at = 2_000_000_000;
    await mkdir(join(home, "credentials"), { recursive: true, mode: 0o700 });
    const credential = { access_token: fakeAccess, refresh_token: fakeRefresh, expires_at,
      expires_in: 3600, token_type: "Bearer", scope: "kimi-code" };
    await writeFile(path, JSON.stringify(credential), { mode: 0o600 });
    await configure({ codexIngress: {} });
    const check = { recordFsUnder: home, env: { SUBSWITCH_TEST_DOCTOR_JSON: "linux" } };
    // Exclude access times. A read can change them without a write.
    const storeState = async () => Promise.all(["", ...(await readdir(home, { recursive: true })).sort()].map(async (entry) => {
      const { ino, ctimeNs, mtimeNs } = await lstat(join(home, entry), { bigint: true });
      return { entry, ino, ctimeNs, mtimeNs };
    }));
    const before = await storeState();
    const result = await runCliChild(folders, args, check);
    assert.deepEqual(await storeState(), before, "The report must leave the Kimi store unchanged");
    assert.deepEqual(report(result).providers, [row("codex", true, "signed_out"), row("together", false, "not_checked"),
      row("kimi", false, "signed_in", new Date(expires_at * 1000).toISOString(), true),
      row("gemini", false, "removed"), row("cursor", false, "unknown"), row("zai", false, "not_checked"),
      row("agy", false, "not_checked"), row("ollama", true, "signed_out")]);
    const calls = await readExecLog(folders);
    assert.ok(calls.includes(`fs/promises.open ${path}`), "Record the Kimi read");
    assert.deepEqual(calls.filter(line => /^(network|execFile) /.test(line)), ["network Ollama refused"]);
    assert.ok(!calls.some(line => line.includes(".mkdir") || line.includes("/oauth/")));
    for (const text of [home, fakeAccess, fakeRefresh]) assert.ok(!(result.stdout + result.stderr).includes(text));
    await writeFile(path, JSON.stringify({ ...credential, access_token: "", refresh_token: "" }));
    const revoked = await storeState();
    assert.deepEqual(report(await runCliChild(folders, args, check)).providers[2], row("kimi", false, "expired"));
    assert.deepEqual(await storeState(), revoked);
    await rm(home, { recursive: true });
    assert.deepEqual(report(await runCliChild(folders, args, check)).providers[2], row("kimi", false, "signed_out"));
    await assert.rejects(lstat(home), { code: "ENOENT" });
  });

  it("reads a valid Codex file but does not read an oversized or nonregular file", async (t) => {
    const { folders, configure, opts } = await fixture(t);
    const marker = join(folders.home, "fixture-codex");
    const codex = join(marker, "auth.json");
    await mkdir(marker);
    await configure({ providers: { codex: { authFile: codex } } });
    const options = { ...opts, recordFsUnder: marker, env: { ...opts.env, SUBSWITCH_TEST_FS_SYNC_READS: "1" } };
    const record = JSON.stringify({ tokens: { access_token: fakeAccess, refresh_token: fakeRefresh, account_id: fakeAccount } });
    const open = `fs.openSync ${codex}`;
    const check = async (expectedRow: ReturnType<typeof row>, expectedCalls: string[]) => {
      await rm(folders.execLog, { force: true });
      const result = await runCliChild(folders, args, options);
      assert.deepEqual(report(result).providers[0], expectedRow);
      assert.deepEqual((await readExecLog(folders)).filter(line => line.endsWith(` ${codex}`)), expectedCalls);
    };
    const unknown = row("codex", true, "unknown");

    await writeFile(codex, record);
    await check(row("codex", true, "signed_in", null, true), [open, `fs.readSync.attempt ${codex}`, `fs.readSync ${codex}`]);

    await t.test("rejects a valid record over the cap before it reads bytes", async () => {
      await writeFile(codex, record.padEnd(MAX_CONFIG_BYTES + 1, " "));
      await check(unknown, [open]);
    });
    await t.test("rejects a directory before it attempts a read", async () => {
      await rm(codex);
      await mkdir(codex);
      await check(unknown, [open]);
    });
    await t.test("rejects a FIFO before it attempts a read", { skip: process.platform === "win32" }, async () => {
      await rm(codex, { recursive: true });
      execFileSync("mkfifo", ["-m", "600", codex], { timeout: 2_000 });
      await check(unknown, [open]);
    });
  });

  it("refuses --client with --json before it checks config", async (t) => {
    const { folders, opts } = await fixture(t);
    await writeFile(folders.configFile, "{");
    for (const client of ["codex", "all", "invalid-client"]) {
      assert.deepEqual(await runCliChild(folders, [...args, "--client", client], opts),
        { code: 1, stdout: "", stderr: "subswitch: doctor --json does not accept --client\n" });
    }
  });

  for (const entry of [
    { label: "a config parse error", reason: "parse" },
    { label: "a redirect to a provider that is off", reason: "schema", config: { modelRedirects: { sonnet: { target: "kimi:kimi-for-coding" } } } },
    { label: "a credential host mismatch", reason: "host", config: { providers: { codex: { baseUrl: "https://fixture-host.invalid" } } } },
    { label: "a Kimi loopback URL", reason: "host", config: { providers: { kimi: { baseUrl: "http://127.0.0.1:9" } } } },
    { label: "Codex to Claude without zstd", reason: "schema", config: {}, mode: "no-zstd" },
  ]) {
    it(`refuses ${entry.label} with a fixed config reason`, async (t) => {
      const { folders, configure, opts } = await fixture(t);
      if (entry.config === undefined) await writeFile(folders.configFile, "{");
      else await configure(entry.config);
      assert.deepEqual(await runCliChild(folders, args, { ...opts, env: { ...opts.env,
        SUBSWITCH_TEST_DOCTOR_JSON: entry.mode ?? "darwin" } }),
        { code: 2, stdout: "", stderr: `subswitch: config ${entry.reason}\n` });
      assert.deepEqual(await readExecLog(folders), ["preload"]);
    });
  }
});
