import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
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
    expiresAt: ISO.nullable(), renewable: z.boolean(), program: z.enum(["found", "not_found", "unknown"]).nullable().optional(),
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
const programRow = (id: "agy" | "devin" | "grok", enabled: boolean, state: string, program: string | null) =>
  ({ ...row(id, enabled, state), program });
const args = ["doctor", "--json"];
/** A PATH folder that does not exist: no test can find a program of this machine. */
const noPrograms = (home: string) => join(home, "no-programs");
const fixture = async (t: TestContext) => {
  const folders = await cliChildFolders();
  t.after(() => rm(folders.home, { recursive: true, force: true }));
  const base = await offlineDoctorConfig();
  const opts = { built: true, offlineDarwin: true,
    env: { SUBSWITCH_TEST_DOCTOR_JSON: "darwin", FORCE_COLOR: "1", PATH: noPrograms(folders.home) } };
  const configure = (config: Record<string, unknown>) => writeFile(folders.configFile, JSON.stringify({ ...base, providers: {}, ...config }));
  return { folders, configure, opts };
};
const fakeAccess = randomUUID();
const fakeRefresh = randomUUID();
const fakeAccount = "fixture-account-marker";
const cursorService = "cursor-access-token";
const cursorAccount = "cursor-user";
const zaiService = "Subswitch Z.ai Coding Plan key";
const keychainLookup = (...item: readonly string[]) => `keychain ${JSON.stringify(["find-generic-password", ...item])}`;
// Attribute lookups only: no `-w` and no `-g`.
const bothLookups = (home: string) => [
  keychainLookup("-s", cursorService, "-a", cursorAccount, join(home, "Library", "Keychains", "login.keychain-db")),
  keychainLookup("-s", zaiService, "-a", "subswitch"),
].sort();
const starts = /^(?:exec|spawn|fork)\w* |^(?:network |tls\.)/;

for (const [enabled, devinData, devinState] of [[false, undefined, "signed_out"], [true, undefined, "not_checked"],
  [false, "relative", "signed_in"], [false, "absolute", "signed_out"]] as const) {
  it(`${devinData === undefined ? "" : "TP-20 TP-35 TP-36: "}reports local presence without a CLI (Cursor: ${enabled}, Devin data: ${devinData})`, async (t) => {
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
    const dataHome = devinData === "absolute" ? pathDir : join(folders.home, ".local", "share");
    const devinFolder = join(dataHome, "devin"), devinFile = join(devinFolder, "credentials.toml");
    if (devinData !== undefined) await mkdir(devinFolder, { recursive: true, mode: 0o700 });
    if (devinState === "signed_in") await writeFile(devinFile, fakeAccess);
    const devin = { enabled: true, binaryPath: join(pathDir, "devin-bin") };
    await configure({ providers: {
      codex: { authFile: codex }, kimi: { authFile: kimi }, ...(enabled ? { cursor: { binaryPath }, agy: {}, ollama: {} } : {}),
      ...(devinData === undefined ? (enabled ? { devin: { enabled: false } } : {}) : { devin }),
    } });
    const result = await runCliChild(folders, args, { ...opts, recordFsUnder: devinData === "relative" ? dataHome : marker, env: { ...opts.env, PATH: pathDir,
      WINDSURF_API_KEY: fakeAccess, XDG_DATA_HOME: devinData === "absolute" ? pathDir : ".relative" } });
    assert.deepEqual(report(result).providers, [
      row("codex", true, "signed_in", null, true), row("together", false, "not_checked"),
      row("kimi", true, "signed_in", new Date(expires_at * 1000).toISOString(), true), row("gemini", false, "removed"), row("cursor", enabled, "signed_in"),
      row("zai", false, "unknown"),
      programRow("agy", enabled, "not_checked", "not_found"),
      row("ollama", enabled, enabled ? "signed_out" : "not_checked"),
      programRow("devin", devinData !== undefined, devinState, enabled && devinData === undefined ? null : "not_found"),
      programRow("grok", false, "not_checked", "not_found"),
    ]);
    const calls = await readExecLog(folders);
    assert.deepEqual(calls.filter(line => line.startsWith("keychain ")).sort(), bothLookups(folders.home));
    // No provider program starts. The Keychain lookups show that the recorder logs a start.
    assert.deepEqual(calls.filter(line => starts.test(line)).sort(),
      ["execFile /usr/bin/security", "execFile /usr/bin/security", ...(enabled ? ["network Ollama refused"] : [])]);
    if (devinData !== "relative") assert.deepEqual(calls.filter(line => line.endsWith(` ${cursor}`)), [`fs/promises.lstat ${cursor}`]);
    assert.deepEqual(calls.filter(line => line.endsWith(` ${devinFile}`)),
      devinData === undefined ? [] : [`fs/promises.lstat ${devinFile}`]);
    if (devinData !== "relative") assert.ok(calls.includes(`fs/promises.open ${kimi}`), "Record the Kimi read");
    assert.ok(!calls.some(line => line.includes(binaryPath) || line.endsWith(` ${join(pathDir, "agent")}`) || line.includes(".mkdir")));
    for (const text of [folders.home, "fixture-path-marker", fakeAccess, fakeRefresh, fakeAccount, cursorService, cursorAccount, zaiService]) assert.ok(!(result.stdout + result.stderr).includes(text), `Do not print ${text}`);
  });
}

it("reports installed agy, Devin and Grok programs from their files and starts none", async (t) => {
  const { folders, configure, opts } = await fixture(t);
  const install = join(folders.home, "programs");
  const bin = join(install, "bin"), libexec = join(install, "libexec");
  const agy = join(bin, "agy"), devin = join(bin, "devin"), grok = join(bin, "grok");
  // A native file header is all that the layout check reads. No test step can run these files.
  const header = Buffer.from([0xfe, 0xed, 0xfa, 0xcf, 0, 0, 0, 0]);
  for (const folder of [bin, libexec]) await mkdir(folder, { recursive: true, mode: 0o700 });
  for (const file of [agy, devin, grok, join(libexec, "devin-telemetry")]) await writeFile(file, header, { mode: 0o700 });
  await configure({ providers: { agy: {}, devin: { enabled: true } } });
  const options = { ...opts, recordFsUnder: install, env: { ...opts.env, PATH: bin } };
  const programStarts = async () => (await readExecLog(folders))
    .filter(line => /^(?:exec|spawn|fork)\w* /.test(line) && line.includes(install));

  const result = await runCliChild(folders, args, options);
  const rows = report(result).providers.filter(({ id }) => id === "agy" || id === "devin" || id === "grok");
  // Grok has no block.
  assert.deepEqual(rows, [programRow("agy", true, "not_checked", "found"), programRow("devin", true, "signed_out", "found"),
    programRow("grok", false, "not_checked", "found")]);
  const calls = await readExecLog(folders);
  for (const file of [agy, devin]) assert.ok(calls.includes(`fs.openSync ${file}`), `Record the layout check of ${file}`);
  assert.deepEqual(await programStarts(), []);
  assert.ok(!(result.stdout + result.stderr).includes(folders.home), "Do not print a path");

  // Positive control: the recorder logs the start of a program in this folder by the text doctor.
  // Devin must start. The agy start also needs trusted modes on the checkout and on the Node install.
  // If agy does not start, the doctor must give that reason.
  const text = await runCliChild(folders, ["doctor"], options);
  const started = await programStarts();
  assert.ok(started.includes(`spawn ${devin}`), text.stdout);
  assert.match(text.stdout, /grok auth:.*program found; sign-in not checked/);
  assert.ok(!started.includes(`spawn ${grok}`), "The text doctor starts no Grok program with no block");
  assert.ok(started.includes(`spawn ${agy}`) || text.stdout.includes("hook_path_unsafe"), text.stdout);
});

it("reads the default Kimi record with no provider blocks and makes no Keychain calls on Linux", async (t) => {
  const { folders, configure } = await fixture(t);
  const home = join(folders.home, ".kimi-code");
  const path = join(home, "credentials", KIMI_REGION_TABLE.global.credentialFile);
  const expires_at = 2_000_000_000;
  await mkdir(join(home, "credentials"), { recursive: true, mode: 0o700 });
  const credential = { access_token: fakeAccess, refresh_token: fakeRefresh, expires_at,
    expires_in: 3600, token_type: "Bearer", scope: "kimi-code" };
  await writeFile(path, JSON.stringify(credential), { mode: 0o600 });
  await configure({});
  const check = { built: true, recordFsUnder: home, env: { SUBSWITCH_TEST_DOCTOR_JSON: "linux", PATH: noPrograms(folders.home) } };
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
    row("gemini", false, "removed"), row("cursor", false, "unknown"), row("zai", false, "unknown"),
    programRow("agy", false, "not_checked", "not_found"), row("ollama", false, "not_checked"),
    programRow("devin", false, "signed_out", "not_found"), programRow("grok", false, "not_checked", "not_found")]);
  const calls = await readExecLog(folders);
  assert.ok(calls.includes(`fs/promises.open ${path}`), "Record the Kimi read");
  assert.deepEqual(calls.filter(line => /^(network|execFile) /.test(line)), []);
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

it("reports the Grok program from its files, starts no program and reads no file of its sign-in", async (t) => {
  const { folders, configure, opts } = await fixture(t);
  const grokHome = join(folders.home, ".grok"), bin = join(grokHome, "bin"), grok = join(bin, "grok");
  const signIn = join(grokHome, "auth.json");
  await mkdir(bin, { recursive: true, mode: 0o700 });
  await writeFile(signIn, fakeAccess, { mode: 0o600 });
  // No test step runs this file.
  await writeFile(grok, "", { mode: 0o700 });
  await configure({ providers: { grok: {} } });
  // With no program on PATH, the layout check looks for it in its two install folders.
  const grokRow = async () => {
    const result = await runCliChild(folders, args, { ...opts, recordFsUnder: grokHome });
    assert.ok(!(result.stdout + result.stderr).includes(folders.home), "Do not print a path");
    return report(result).providers.find(({ id }) => id === "grok");
  };

  assert.deepEqual(await grokRow(), programRow("grok", true, "not_checked", "found"));
  await rm(grok);
  assert.deepEqual(await grokRow(), programRow("grok", true, "not_checked", "not_found"));
  const calls = await readExecLog(folders);
  assert.deepEqual(calls.filter(line => /^(?:exec|spawn|fork)\w* /.test(line) && line.includes(grokHome)), []);
  const underGrokHome = calls.filter(line => line.includes(grokHome));
  assert.ok(underGrokHome.some(line => line.endsWith(` ${grok}`)), "Record the layout check");
  // Each call names the program or a folder above it.
  assert.deepEqual(underGrokHome.filter(line => ![grokHome, bin, grok].some(path => line.endsWith(` ${path}`))), []);
});
