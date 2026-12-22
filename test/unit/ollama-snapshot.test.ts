import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs, { constants, writeFileSync, type Stats } from "node:fs";
import promises, { chmod, link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { it, type TestContext } from "node:test";
import { promisify } from "node:util";
import { parseOllamaTagsReply, projectOllamaShowEvidence } from "../../src/ollama-discovery.js";
import { readOllamaSnapshot, stageOllamaSnapshot } from "../../src/ollama-snapshot.js";
import { err, type Result } from "../../src/result.js";
import { SUBSWITCH_VERSION } from "../../src/version.js";
import { ollamaShowReply, ollamaTagsRow } from "../fixtures/ollama-replies.js";

const ADDRESS = "127.0.0.1:11434";
const VERSION = "0.40.25";
const CAP = 256 * 1024;
const ENDPOINT = createHash("sha256").update(ADDRESS).digest("hex");
const OLD = { serverVersion: VERSION, revision: 4, evidence: [] };
const allow = () => true;

function value<T>(result: Result<T, string>): T {
  assert.ok(result.ok, `Expected success, got ${result.ok ? "success" : result.error}`);
  return result.value;
}

async function fixture(t: TestContext) {
  const folder = await mkdtemp(join(tmpdir(), "subswitch-ollama-snapshot-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const file = join(folder, `ollama-${ENDPOINT}.json`);
  const read = (version?: string) => readOllamaSnapshot(folder, ADDRESS, version);
  const stage = (revision = 4) => stageOllamaSnapshot(folder, ADDRESS, { ...OLD, revision });
  return { folder, file, read, stage };
}

function wire(overrides: object = {}) {
  return { schemaVersion: 1, address: ADDRESS, endpointId: ENDPOINT, ...OLD, ...overrides };
}

function evidence(canonicalName = "llama3:latest") {
  return {
    key: { canonicalName, address: ADDRESS, serverVersion: VERSION, digest: "a".repeat(64) },
    locality: "local" as const, hasUnverifiedKeys: false, hasTools: true, runner: "llamacpp" as const,
    runnerKind: "llama-shift" as const, trainedContext: 131_072,
  };
}

type ReadArgs = [fd: number, buffer: Buffer, offset: number, length: number, position: number];

function refreshMocks(t: TestContext, restore: () => void) {
  syncBuiltinESMExports();
  t.after(() => { restore(); syncBuiltinESMExports(); });
}

it("reports absence without making a file or folder", async (t) => {
  const { read, folder } = await fixture(t);
  assert.deepEqual(read(), err("absent"));
  assert.deepEqual(readOllamaSnapshot(join(folder, "missing"), ADDRESS), err("absent"));
  assert.deepEqual(await readdir(folder), []);
});

it("does not replace the old file before publish and then renames the private stage", async (t) => {
  const { file, folder, stage, read } = await fixture(t);
  await writeFile(file, JSON.stringify(wire()), { mode: 0o600 });
  const staged = value(await stage(5));
  const candidate = (await readdir(folder)).find((name) => name !== basename(file));
  assert.ok(candidate);
  const candidateStat = await stat(join(folder, candidate));
  assert.equal(value(read()).revision, 4);
  value(await staged.publish(allow));
  const published = await stat(file);
  assert.equal(published.ino, candidateStat.ino);
  assert.equal(published.mode & 0o7777, 0o600);
  assert.equal(value(read()).revision, 5);
  assert.deepEqual(await readdir(folder), [basename(file)]);
});

it("drops a staged publish when the caller's epoch is no longer current", async (t) => {
  const { file, folder, stage } = await fixture(t);
  const old = JSON.stringify(wire());
  await writeFile(file, old, { mode: 0o600 });
  let epoch = 1;
  const staged = value(await stage(5));
  epoch = 2;
  assert.deepEqual(await staged.publish(() => epoch === 1), err("stale"));
  assert.equal(await readFile(file, "utf8"), old);
  assert.deepEqual(await readdir(folder), [basename(file)]);
});

it("keeps the newer revision when two publishes complete in reverse order", async (t) => {
  const { stage, read } = await fixture(t);
  const older = value(await stage(8));
  const newer = value(await stage(9));
  value(await newer.publish(allow));
  assert.deepEqual(await older.publish(allow), err("stale"));
  const same = value(await stage(9));
  assert.deepEqual(await same.publish(allow), err("stale"));
  assert.equal(value(read()).revision, 9);
});

it("leaves the old snapshot intact if the stage cannot sync", async (t) => {
  const { file, folder, stage } = await fixture(t);
  const old = JSON.stringify(wire());
  await writeFile(file, old, { mode: 0o600 });
  const original = promises.open;
  const mocked = t.mock.method(promises, "open", async (...args: Parameters<typeof original>) => {
    const handle = await original(...args);
    if (String(args[0]).endsWith(".tmp")) t.mock.method(handle, "sync", () => Promise.reject(new Error("stage sync failed")));
    return handle;
  });
  refreshMocks(t, () => mocked.mock.restore());
  assert.deepEqual(await stage(5), err("write_failed"));
  assert.equal(await readFile(file, "utf8"), old);
  assert.deepEqual(await readdir(folder), [basename(file)]);
});

it("keeps the last snapshot if another file replaces the staged candidate", async (t) => {
  const { file, folder, stage, read } = await fixture(t);
  value(await value(await stage(4)).publish(allow));
  const staged = value(await stage(5));
  const candidate = (await readdir(folder)).find((name) => name.endsWith(".tmp"));
  assert.ok(candidate);
  const replacement = join(folder, "other");
  await writeFile(replacement, JSON.stringify(wire({ revision: 6 })), { mode: 0o600 });
  fs.renameSync(replacement, join(folder, candidate));
  assert.deepEqual(await staged.publish(allow), err("write_failed"));
  assert.equal(value(read()).revision, 4);
  assert.deepEqual(await readdir(folder), [basename(file)]);
});

it("discards the stage if the publish guard fails", async (t) => {
  const { file, folder, stage, read } = await fixture(t);
  value(await value(await stage(4)).publish(allow));
  const staged = value(await stage(5));
  assert.deepEqual(await staged.publish(() => { throw new Error("guard failed"); }), err("write_failed"));
  assert.equal(value(read()).revision, 4);
  assert.deepEqual(await readdir(folder), [basename(file)]);
});

it("does not publish over an unsafe existing snapshot", async (t) => {
  const { file, folder, stage } = await fixture(t);
  await writeFile(file, "{}", { mode: 0o600 });
  await chmod(file, 0o644);
  const unsafe = value(await stage(5));
  assert.deepEqual(await unsafe.publish(allow), err("unsafe"));
  assert.equal(await readFile(file, "utf8"), "{}");
  assert.deepEqual(await readdir(folder), [basename(file)]);
});

it("uses one file per address and returns an opaque endpoint with its revision", async (t) => {
  const { folder, stage } = await fixture(t);
  const other = "[::1]:11435";
  value(await value(await stage()).publish(allow));
  assert.deepEqual(readOllamaSnapshot(folder, other), err("absent"));
  value(await value(await stageOllamaSnapshot(folder, other, { ...OLD, revision: 2 })).publish(allow));
  const first = value(readOllamaSnapshot(folder, ADDRESS));
  const second = value(readOllamaSnapshot(folder, other));
  assert.equal(first.endpointId, ENDPOINT);
  assert.match(second.endpointId, /^[0-9a-f]{64}$/);
  assert.notEqual(first.endpointId, second.endpointId);
  assert.deepEqual([first.revision, second.revision], [4, 2]);
  assert.equal((await readdir(folder)).length, 2);
});

it("refuses a non-loopback address before it reads or stages a file", async (t) => {
  const { folder } = await fixture(t);
  assert.deepEqual(readOllamaSnapshot(folder, "localhost:11434"), err("invalid"));
  assert.deepEqual(await stageOllamaSnapshot(folder, "localhost:11434", OLD), err("invalid"));
  assert.deepEqual(await readdir(folder), []);
});

it("refuses a shared or symlinked parent on read and stage", async (t) => {
  const { file, folder, read, stage } = await fixture(t);
  await writeFile(file, JSON.stringify(wire()), { mode: 0o600 });
  await chmod(folder, 0o750);
  assert.deepEqual(read(), err("unsafe"));
  assert.deepEqual(await stage(), err("unsafe"));
  await chmod(folder, 0o700);
  const alias = join(folder, "alias");
  await symlink(folder, alias);
  assert.deepEqual(readOllamaSnapshot(alias, ADDRESS), err("unsafe"));
  assert.deepEqual(await stageOllamaSnapshot(alias, ADDRESS, OLD), err("unsafe"));
});

it("refuses a publish when the parent changes after stage", async (t) => {
  const { file, folder, stage } = await fixture(t);
  const staged = value(await stage());
  await chmod(folder, 0o750);
  assert.deepEqual(await staged.publish(allow), err("unsafe"));
  assert.deepEqual(await readdir(folder), []);
  await assert.rejects(stat(file), { code: "ENOENT" });
});

it("opens a regular file once with no-follow and non-blocking flags, then reads up to cap plus one", async (t) => {
  const { file, read } = await fixture(t);
  const text = JSON.stringify(wire());
  await writeFile(file, text.padEnd(CAP), { mode: 0o600 });
  const readSync = fs.readSync;
  const opened = t.mock.method(fs, "openSync", fs.openSync);
  const reads = t.mock.method(fs, "readSync", (...args: ReadArgs) => readSync(...args));
  refreshMocks(t, () => { opened.mock.restore(); reads.mock.restore(); });
  assert.equal(value(read()).revision, 4);
  const calls = opened.mock.calls.filter((call) => call.arguments[0] === file);
  assert.equal(calls.length, 1);
  const flags = Number(calls[0]?.arguments[1]);
  assert.equal(flags & constants.O_NOFOLLOW, constants.O_NOFOLLOW);
  assert.equal(flags & constants.O_NONBLOCK, constants.O_NONBLOCK);
  assert.ok(reads.mock.calls.some(({ arguments: args }) => args[2] === 0 && args[3] === CAP + 1));
});

const wrongUid = (stat: Stats) => ({ uid: stat.uid + 1 });

for (const [description, patch] of [
  ["not regular", () => ({ isFile: () => false })], ["linked", () => ({ nlink: 2 })],
  ["the wrong mode", () => ({ mode: 0o100400 })], ["the wrong uid", wrongUid],
] as const) {
  it(`refuses an open descriptor with ${description}`, async (t) => {
    const { file, read } = await fixture(t);
    await writeFile(file, JSON.stringify(wire()), { mode: 0o600 });
    const fstatSync = fs.fstatSync;
    const mocked = t.mock.method(fs, "fstatSync", (fd: number) => {
      const actual = fstatSync(fd);
      return Object.assign(actual, patch(actual));
    });
    refreshMocks(t, () => mocked.mock.restore());
    assert.deepEqual(read(), err("unsafe"));
    assert.equal(mocked.mock.callCount(), 1);
  });
}

it("refuses a parent that belongs to another uid", async (t) => {
  const { folder, read, stage } = await fixture(t);
  const lstatSync = fs.lstatSync;
  const mocked = t.mock.method(fs, "lstatSync", (path: string, options?: { throwIfNoEntry: false }) => {
    const found = options === undefined ? lstatSync(path) : lstatSync(path, options);
    return path === folder && found !== undefined ? Object.assign(found, wrongUid(found)) : found;
  });
  refreshMocks(t, () => mocked.mock.restore());
  assert.deepEqual(read(), err("unsafe"));
  assert.deepEqual(await stage(), err("unsafe"));
});

for (const kind of ["symlink", "FIFO", "hard link", "directory", "shared file"] as const) {
  it(`refuses a ${kind} instead of a private regular file`, async (t) => {
    const { file, folder, read } = await fixture(t);
    const other = join(folder, "other");
    await writeFile(other, JSON.stringify(wire()), { mode: 0o600 });
    switch (kind) {
      case "symlink": await symlink(other, file); break;
      case "FIFO": await promisify(execFile)("mkfifo", ["-m", "600", file], { timeout: 3000 }); break;
      case "hard link": await link(other, file); break;
      case "directory": await mkdir(file, { mode: 0o700 }); break;
      case "shared file": await writeFile(file, JSON.stringify(wire()), { mode: 0o644 }); break;
    }
    const opened = t.mock.method(fs, "openSync", fs.openSync);
    refreshMocks(t, () => opened.mock.restore());
    assert.deepEqual(read(), err("unsafe"));
    assert.equal(opened.mock.calls.filter((call) => call.arguments[0] === file).length, 0);
  });
}

it("refuses a file replaced after the open", async (t) => {
  const { folder, file, read } = await fixture(t);
  const text = JSON.stringify(wire());
  await writeFile(file, text, { mode: 0o600 });
  const replacement = join(folder, "replacement");
  await writeFile(replacement, text, { mode: 0o600 });
  const readSync = fs.readSync;
  const mocked = t.mock.method(fs, "readSync", (...args: ReadArgs) => {
    const count = readSync(...args);
    if (args[2] === 0) fs.renameSync(replacement, file);
    return count;
  });
  refreshMocks(t, () => mocked.mock.restore());
  assert.deepEqual(read(), err("unsafe"));
});

it("refuses a file changed in place during the read", async (t) => {
  const { file, read } = await fixture(t);
  await writeFile(file, JSON.stringify(wire()), { mode: 0o600 });
  const readSync = fs.readSync;
  const mocked = t.mock.method(fs, "readSync", (...args: ReadArgs) => {
    const count = readSync(...args);
    if (args[2] === 0) {
      writeFileSync(file, JSON.stringify(wire({ revision: 5 })));
      fs.utimesSync(file, 1, 1);
    }
    return count;
  });
  refreshMocks(t, () => mocked.mock.restore());
  assert.deepEqual(read(), err("unsafe"));
});

it("refuses a replaced parent even if the same file is still in place", async (t) => {
  const { folder, file, read } = await fixture(t);
  await writeFile(file, JSON.stringify(wire()), { mode: 0o600 });
  const lstatSync = fs.lstatSync;
  let checks = 0;
  const mocked = t.mock.method(fs, "lstatSync", (path: string, options?: { throwIfNoEntry: false }) => {
    const actual = options === undefined ? lstatSync(path) : lstatSync(path, options);
    if (path === folder && actual !== undefined && ++checks === 2) return Object.assign(actual, { ino: actual.ino + 1 });
    return actual;
  });
  refreshMocks(t, () => mocked.mock.restore());
  assert.deepEqual(read(), err("unsafe"));
});

it("refuses a snapshot that grows past the byte cap after the descriptor check", async (t) => {
  const { file, read } = await fixture(t);
  await writeFile(file, JSON.stringify(wire()).padEnd(CAP), { mode: 0o600 });
  const readSync = fs.readSync;
  const mocked = t.mock.method(fs, "readSync", (...args: ReadArgs) => {
    const count = readSync(...args);
    if (args[2] === 0) fs.appendFileSync(file, " ");
    return count;
  });
  refreshMocks(t, () => mocked.mock.restore());
  assert.deepEqual(read(), err("unsafe"));
});

for (const [description, input] of [
  ["too many bytes", JSON.stringify(wire()).padEnd(CAP + 1)],
  ["a byte order mark", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(wire()))])],
  ["malformed JSON", "{"],
  ["the wrong schema", wire({ schemaVersion: 2 })],
  ["the wrong address", wire({ address: "127.0.0.1:8080" })],
  ["the wrong endpoint id", wire({ endpointId: "f".repeat(64) })],
  ["below the version floor", wire({ serverVersion: "0.40.22" })],
  ["an invalid server version", wire({ serverVersion: "latest" })],
  ["a non-positive revision", wire({ revision: 0 })],
  ["an imprecise revision", wire({ revision: Number.MAX_SAFE_INTEGER + 1 })],
  ["over the row cap", wire({ evidence: Array.from({ length: 257 }, (_, i) => evidence(`model${i}:latest`)) })],
  ["duplicate names", wire({ evidence: [evidence(), evidence()] })],
  ["ambiguous defaults and case", wire({ evidence: [evidence(), evidence("registry.ollama.ai/library/LLAMA3:latest")] })],
  ["an invalid model id", wire({ evidence: [evidence("./bad:latest")] })],
  ["a noncanonical model id", wire({ evidence: [evidence("llama3")] })],
  ["a misbound row address", wire({ evidence: [{ ...evidence(), key: { ...evidence().key, address: "[::1]:11434" } }] })],
  ["a misbound row version", wire({ evidence: [{ ...evidence(), key: { ...evidence().key, serverVersion: "0.40.24" } }] })],
  ["an invalid digest", wire({ evidence: [{ ...evidence(), key: { ...evidence().key, digest: "bad-digest" } }] })],
  ["a stored verdict", wire({ evidence: [{ ...evidence(), verdict: { routable: true } }] })],
  ["a remote marker outside the projection", wire({ evidence: [{ ...evidence(), remote_host: "" }] })],
] as const) {
  it(`refuses a snapshot with ${description}`, async (t) => {
    const { file, read } = await fixture(t);
    const bytes = typeof input === "string" || Buffer.isBuffer(input) ? input : JSON.stringify(input);
    await writeFile(file, bytes, { mode: 0o600 });
    assert.deepEqual(read(), err("invalid"));
  });
}

it("refuses malformed UTF-8 before it parses the JSON", async (t) => {
  const { file, read } = await fixture(t);
  // A lax decoder passes a replacement character to the JSON parser.
  const bytes = Buffer.concat([Buffer.from(JSON.stringify(wire())), Buffer.from([0xff])]);
  await writeFile(file, bytes, { mode: 0o600 });
  const parser = t.mock.method(JSON, "parse", JSON.parse);
  const result = read();
  const calls = parser.mock.callCount();
  parser.mock.restore();
  assert.deepEqual(result, err("invalid"));
  assert.equal(calls, 0);
});

it("refuses a snapshot for the wrong expected server version", async (t) => {
  const { file, read } = await fixture(t);
  await writeFile(file, JSON.stringify(wire()), { mode: 0o600 });
  assert.deepEqual(read("0.40.24"), err("invalid"));
});

it("replaces invalid private snapshots but not unsafe snapshots", async (t) => {
  const { file, stage, read } = await fixture(t);
  for (const invalid of ["{", " ".repeat(CAP + 1)]) {
    await writeFile(file, invalid, { mode: 0o600 });
    assert.deepEqual(read(), err("invalid"));
    value(await value(await stage(5)).publish(allow));
    assert.equal(value(read()).revision, 5);
  }
  await chmod(file, 0o644);
  assert.deepEqual(await value(await stage(6)).publish(allow), err("unsafe"));
});

it("does not create a stage after permission to write is revoked", async (t) => {
  const { folder } = await fixture(t);
  assert.deepEqual(await stageOllamaSnapshot(folder, ADDRESS, OLD, () => false), err("write_failed"));
  let checks = 0;
  assert.deepEqual(await stageOllamaSnapshot(folder, ADDRESS, OLD, () => ++checks === 1), err("write_failed"));
  assert.deepEqual(await readdir(folder), []);
});

it("keeps revisions monotonic when the server version changes", async (t) => {
  const { folder, stage, read } = await fixture(t);
  value(await value(await stage(4)).publish(allow));
  const old = value(await stageOllamaSnapshot(folder, ADDRESS, { ...OLD, serverVersion: "0.40.24" }));
  assert.deepEqual(await old.publish(allow), err("stale"));
  const next = value(await stageOllamaSnapshot(folder, ADDRESS, { ...OLD, serverVersion: "0.40.24", revision: 5 }));
  value(await next.publish(allow));
  assert.equal(value(read("0.40.24")).revision, 5);
});

it("accepts the full row limit without merging names with the same digest", async (t) => {
  const { file, read } = await fixture(t);
  const rows = Array.from({ length: 256 }, (_, i) => evidence(`model${i}:latest`));
  await writeFile(file, JSON.stringify(wire({ evidence: rows })), { mode: 0o600 });
  assert.deepEqual(value(read()).rows.map(({ evidence: facts }) => facts), rows);
});

it("does not stage an unbounded or misbound projection", async (t) => {
  const { folder } = await fixture(t);
  for (const facts of [Array.from({ length: 257 }, (_, i) => evidence(`model${i}:latest`)),
    [{ ...evidence(), key: { ...evidence().key, address: "[::1]:11434" } }]]) {
    assert.deepEqual(await stageOllamaSnapshot(folder, ADDRESS, { ...OLD, evidence: facts }), err("invalid"));
    assert.deepEqual(await readdir(folder), []);
  }
});

it("stores only the S5 evidence and computes positive and negative verdicts again on read", async (t) => {
  const { file, folder, read } = await fixture(t);
  const names = ["yes:latest", "no-tools:latest", "short:latest", "remote:latest", "forbidden:latest", "x:cloudy"];
  const tags = value(parseOllamaTagsReply(JSON.stringify({ models: names.map((name) => ({ ...ollamaTagsRow, name, model: name })) }), ADDRESS, VERSION));
  const [yes, noTools, short, remote, forbidden, cloud] = tags.rows;
  assert.ok(yes?.kind === "show" && noTools?.kind === "show" && short?.kind === "show" &&
    remote?.kind === "show" && forbidden?.kind === "show" && cloud?.kind === "checked");
  const facts = [
    projectOllamaShowEvidence(yes, 200, JSON.stringify({ ...ollamaShowReply, system: "do not save raw reply" })).evidence,
    projectOllamaShowEvidence(noTools, 200, JSON.stringify({ ...ollamaShowReply, capabilities: ["completion"] })).evidence,
    projectOllamaShowEvidence(short, 200, JSON.stringify({ ...ollamaShowReply,
      model_info: { "general.architecture": "llama", "llama.context_length": 4096 } })).evidence,
    projectOllamaShowEvidence(remote, 200, JSON.stringify({ ...ollamaShowReply, remote_model: "" })).evidence,
    projectOllamaShowEvidence(forbidden, 403, "").evidence,
    { ...cloud.evidence, locality: "local" as const, ...{ runner: "llamacpp" as const, runnerKind: "llama-shift" as const,
      hasTools: true, trainedContext: 65_536 } },
  ];
  const augmented = facts.map((row) => ({ ...row, raw: "do not save raw reply", verdict: { routable: true } }));
  const staged = value(await stageOllamaSnapshot(folder, ADDRESS, { ...OLD, evidence: augmented }));
  value(await staged.publish(allow));
  const raw: unknown = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(raw, JSON.parse(JSON.stringify(wire({ evidence: facts, subswitchVersion: SUBSWITCH_VERSION }))));
  const parsed = value(read());
  assert.equal(parsed.subswitchVersion, SUBSWITCH_VERSION);
  assert.deepEqual(parsed.rows.map((row) => row.verdict), [
    { routable: true, numCtx: 39_936 }, errVerdict("no_tools"), errVerdict("context_too_short"),
    errVerdict("cloud_refused"), errVerdict("model_unverified"), errVerdict("cloud_refused"),
  ]);
});

function errVerdict(reason: string) {
  return { routable: false, reason };
}

it("does not route a model under a server version without S3 rules", async (t) => {
  const { file, read } = await fixture(t);
  const serverVersion = "0.40.26";
  const row = evidence();
  await writeFile(file, JSON.stringify(wire({ serverVersion, evidence: [{ ...row, key: { ...row.key, serverVersion } }] })), { mode: 0o600 });
  assert.deepEqual(value(read()).rows[0]?.verdict, errVerdict("runner_unproven"));
});
