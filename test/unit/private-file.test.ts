import assert from "node:assert/strict";
import { chmod, link, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { it, type TestContext } from "node:test";
import { recordLimitFailure } from "../../src/limit-observation.js";
import { LimitRecorder, readLimitObservations, withLimitRecorder } from "../../src/limit-recorder.js";
import { noopLogger } from "../../src/logger.js";
import { appendPrivateLineSync, appendRotatingPrivateFile, type PrivateFileRotation } from "../../src/private-file.js";
import { sampleLimitKey } from "../fixtures/limit-context.js";

const MIB = 1024 * 1024;
const relay = { stem: "relay", extension: "log", maxBytes: 4 * MIB, fileCount: 4 };
const limits = { stem: "events", extension: "jsonl", maxBytes: 2 * MIB, fileCount: 4 };
const rootedLog = { stem: "sample", extension: "log", maxBytes: 16, fileCount: 3 };

async function tempDir(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "subswitch-private-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function recordLimit(directory: string): Promise<void> {
  const recorder = new LimitRecorder(directory, noopLogger);
  recordLimitFailure(withLimitRecorder(noopLogger, recorder), sampleLimitKey, {
    transport: "http", status: 429, committed: false,
  });
  await recorder.flush();
}

it("rotates a limit file one byte over the cap and keeps the read cap", async (t) => {
  const directory = await tempDir(t);
  const active = join(directory, "events.jsonl");
  await writeFile(active, "old\n", { mode: 0o600 });
  await truncate(active, 2 * MIB + 1);

  await recordLimit(directory);

  assert.deepEqual((await readdir(directory)).sort(), ["events.1.jsonl", "events.jsonl"]);
  assert.equal((await stat(join(directory, "events.1.jsonl"))).size, 2 * MIB + 1);
  assert.match(await readFile(active, "utf8"), /"status":429/);
  await assert.rejects(readLimitObservations(directory), /unsafe_limit_file/);
});

it("rotates a relay file one byte over the cap", async (t) => {
  const directory = await tempDir(t);
  const active = join(directory, "relay.log");
  await writeFile(active, "old\n", { mode: 0o600 });
  await truncate(active, 4 * MIB + 1);

  await appendRotatingPrivateFile({ ...relay, directory }, "new\n");

  assert.equal(await readFile(active, "utf8"), "new\n");
  assert.equal((await stat(join(directory, "relay.1.log"))).size, 4 * MIB + 1);
});

it("keeps the newest four files under the relay and limit caps", async (t) => {
  const root = await tempDir(t);
  for (const [config, filename, maxBytes] of [
    [relay, "relay", 4 * MIB], [limits, "events", 2 * MIB],
  ] as const) {
    const directory = join(root, filename);
    const extension = config.extension;
    const active = join(directory, `${filename}.${extension}`);
    await mkdir(directory, { mode: 0o700 });
    for (const suffix of ["", ".1", ".2", ".3"]) {
      await writeFile(join(directory, `${filename}${suffix}.${extension}`), `old${suffix}`, { mode: 0o600 });
    }
    await truncate(active, maxBytes);

    if (filename === "relay") await appendRotatingPrivateFile({ ...config, directory }, "next\n");
    else await recordLimit(directory);

    assert.deepEqual((await readdir(directory)).sort(), [".1", ".2", ".3", ""].map((suffix) => `${filename}${suffix}.${extension}`));
    assert.equal((await stat(join(directory, `${filename}.1.${extension}`))).size, maxBytes);
    assert.equal(await readFile(join(directory, `${filename}.3.${extension}`), "utf8"), "old.2");
    assert.equal((await stat(active)).mode & 0o777, 0o600);
    assert.ok((await stat(active)).size < maxBytes);
  }
});

it("refuses unsafe files for both log names and for the synchronous append", async (t) => {
  const root = await tempDir(t);
  const target = join(root, "target");
  await writeFile(target, "keep", { mode: 0o600 });
  const cases = [
    { name: "symlink", setUp: (path: string) => symlink(target, path) },
    { name: "hard link", setUp: (path: string) => link(target, path) },
    { name: "loose mode", setUp: async (path: string) => { await writeFile(path, "keep"); await chmod(path, 0o644); } },
    { name: "non-regular file", setUp: (path: string) => mkdir(path, { mode: 0o700 }) },
  ];
  for (const config of [relay, limits]) {
    for (const { name, setUp } of cases) {
      const directory = join(root, `${config.stem}-${name}`);
      await mkdir(directory, { mode: 0o700 });
      const active = join(directory, `${config.stem}.${config.extension}`);
      await setUp(active);

      const file = { ...config, directory };
      await assert.rejects(appendRotatingPrivateFile(file, "new\n"), name);
      assert.equal(appendPrivateLineSync(file, "exit\n").ok, false, name);
      if (name === "loose mode") assert.equal(await readFile(active, "utf8"), "keep");
    }
  }
  assert.equal(await readFile(target, "utf8"), "keep");
});

it("refuses a non-private folder and a folder symlink", async (t) => {
  const root = await tempDir(t);
  const loose = join(root, "loose");
  const linked = join(root, "linked");
  const target = join(root, "private");
  await mkdir(loose, { mode: 0o700 });
  await chmod(loose, 0o755);
  await mkdir(target, { mode: 0o700 });
  await symlink(target, linked);

  for (const config of [relay, limits]) {
    for (const directory of [loose, linked]) {
      const file = { ...config, directory };
      await assert.rejects(appendRotatingPrivateFile(file, "new\n"));
      assert.equal(appendPrivateLineSync(file, "exit\n").ok, false);
      assert.deepEqual(await readdir(directory), []);
    }
  }
});

it("refuses an unsafe rotation slot before it moves any file", async (t) => {
  const directory = await tempDir(t);
  const active = join(directory, "relay.log");
  await writeFile(active, "keep", { mode: 0o600 });
  await truncate(active, 4 * MIB);
  await symlink(active, join(directory, "relay.1.log"));

  await assert.rejects(appendRotatingPrivateFile({ ...relay, directory }, "new\n"));

  assert.deepEqual((await readdir(directory)).sort(), ["relay.1.log", "relay.log"]);
  assert.equal((await stat(active)).size, 4 * MIB);
});

async function seedLog(directory: string): Promise<string> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const active = join(directory, "sample.log");
  await writeFile(active, "keep\n", { mode: 0o600 });
  return active;
}

async function assertRefusedWithoutChanges(target: PrivateFileRotation, message: string, directory = target.directory) {
  const snapshot = async () => {
    const names = (await readdir(directory)).sort();
    assert.ok(names.length <= rootedLog.fileCount);
    return Promise.all(names.map(async (name) => {
      const path = join(directory, name);
      return { name, mode: (await lstat(path)).mode, contents: await readFile(path, "utf8") };
    }));
  };
  const before = await snapshot();
  await assert.rejects(appendRotatingPrivateFile(target, "new\n"), { message });
  assert.deepEqual(await snapshot(), before);
}

it("creates a private folder chain and an exact-mode file under privateRoot", async (t) => {
  const privateRoot = await tempDir(t);
  const parent = join(privateRoot, "logs");
  const directory = join(parent, "current");

  await appendRotatingPrivateFile({ ...rootedLog, privateRoot, directory }, "new\n");

  assert.equal((await lstat(parent)).mode & 0o7777, 0o700);
  assert.equal((await lstat(directory)).mode & 0o7777, 0o700);
  assert.equal((await lstat(join(directory, "sample.log"))).mode & 0o7777, 0o600);
});

it("fits an exact byte cap and keeps eight files under privateRoot", async (t) => {
  const privateRoot = await tempDir(t);
  const directory = join(privateRoot, "logs");
  const active = await seedLog(directory);
  const maxBytes = 2 * MIB;
  const target = { ...rootedLog, privateRoot, directory, maxBytes, fileCount: 8 };
  await truncate(active, maxBytes - 4);
  for (let slot = 1; slot <= 7; slot++) {
    await writeFile(join(directory, `sample.${slot}.log`), `slot ${slot}`, { mode: 0o600 });
  }

  await appendRotatingPrivateFile(target, "new\n");
  assert.equal((await stat(active)).size, maxBytes);
  await appendRotatingPrivateFile(target, "new\n");

  assert.equal((await readdir(directory)).length, 8);
  assert.equal((await stat(join(directory, "sample.1.log"))).size, maxBytes);
  assert.equal(await readFile(join(directory, "sample.7.log"), "utf8"), "slot 6");
  assert.equal(await readFile(active, "utf8"), "new\n");
});

it("refuses a symlink inside the private folder chain", async (t) => {
  const privateRoot = await tempDir(t);
  const alternate = join(privateRoot, "alternate");
  const linked = join(privateRoot, "linked");
  const directory = join(alternate, "logs");
  await seedLog(directory);
  await symlink(alternate, linked);

  await assertRefusedWithoutChanges({ ...rootedLog, privateRoot, directory: join(linked, "logs") },
    "unsafe_private_directory", directory);
  assert.equal(await readlink(linked), alternate);
});

it("refuses a non-private privateRoot even if the destination is private", async (t) => {
  const privateRoot = await tempDir(t);
  const directory = join(privateRoot, "logs");
  await seedLog(directory);
  await chmod(privateRoot, 0o755);

  await assertRefusedWithoutChanges({ ...rootedLog, privateRoot, directory }, "unsafe_private_directory");
});

it("refuses a relative privateRoot", async (t) => {
  const privateRoot = relative(process.cwd(), await tempDir(t));
  const directory = join(privateRoot, "logs");
  await seedLog(directory);

  await assertRefusedWithoutChanges({ ...rootedLog, privateRoot, directory }, "invalid_private_directory");
});

it("refuses to use privateRoot as the destination itself", async (t) => {
  const privateRoot = await tempDir(t);
  await seedLog(privateRoot);

  await assertRefusedWithoutChanges({ ...rootedLog, privateRoot, directory: privateRoot }, "invalid_private_directory");
});

it("refuses a destination whose relative path starts with a parent segment", async (t) => {
  const root = await tempDir(t);
  const privateRoot = join(root, "state");
  const directory = join(root, "logs");
  await mkdir(privateRoot, { mode: 0o700 });
  await seedLog(directory);

  await assertRefusedWithoutChanges({ ...rootedLog, privateRoot, directory }, "invalid_private_directory");
});

it("refuses a destination nine folders below privateRoot", async (t) => {
  const privateRoot = await tempDir(t);
  const directory = join(privateRoot, ...Array.from({ length: 9 }, () => "logs"));
  await seedLog(directory);

  await assertRefusedWithoutChanges({ ...rootedLog, privateRoot, directory }, "invalid_private_directory");
});

it("refuses a destination that does not match its joined path", async (t) => {
  const privateRoot = await tempDir(t);
  const directory = join(privateRoot, "logs");
  await seedLog(directory);

  await assertRefusedWithoutChanges({ ...rootedLog, privateRoot, directory: `${directory}/` },
    "invalid_private_directory", directory);
});

it("refuses an active file with mode 0700 under privateRoot", async (t) => {
  const privateRoot = await tempDir(t);
  const directory = join(privateRoot, "logs");
  await chmod(await seedLog(directory), 0o700);

  await assertRefusedWithoutChanges({ ...rootedLog, privateRoot, directory }, "unsafe_private_file");
});

for (const mode of [0o400, 0o700]) {
  it(`refuses a rotation when the oldest slot has mode 0${mode.toString(8)} under privateRoot`, async (t) => {
    const privateRoot = await tempDir(t);
    const directory = join(privateRoot, "logs");
    await truncate(await seedLog(directory), rootedLog.maxBytes);
    await writeFile(join(directory, "sample.1.log"), "previous\n", { mode: 0o600 });
    const oldest = join(directory, "sample.2.log");
    await writeFile(oldest, "oldest\n", { mode: 0o600 });
    await chmod(oldest, mode);

    await assertRefusedWithoutChanges({ ...rootedLog, privateRoot, directory }, "unsafe_private_file");
  });
}

it("appends a stop line synchronously to a private file", async (t) => {
  const directory = await tempDir(t);
  const file = { ...relay, directory };

  assert.equal(appendPrivateLineSync(file, "first\n").ok, true);
  assert.equal(appendPrivateLineSync(file, "second\n").ok, true);

  const active = join(directory, "relay.log");
  assert.equal(await readFile(active, "utf8"), "first\nsecond\n");
  assert.equal((await stat(active)).mode & 0o777, 0o600);
});
