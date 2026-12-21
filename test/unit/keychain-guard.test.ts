import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const preload = new URL("../helpers/keychain-guard.mjs", import.meta.url);
const child = fileURLToPath(new URL("../fixtures/keychain-guard-child.ts", import.meta.url));

const run = async (t: TestContext, mode: string, program: "security" | "normal") => {
  const folder = await mkdtemp(join(tmpdir(), "subswitch-keychain-guard-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const target = join(folder, program);
  await writeFile(target, "#!/bin/sh\nprintf 'fixture program\\n'\nprintf 'fixture error stream\\n' >&2\n: > \"$0.started\"\n",
    { mode: 0o700, flag: "wx" });
  const result = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), "--import", preload.href, child, mode, target], {
    encoding: "utf8", env: { PATH: folder, TMPDIR: process.env["TMPDIR"] }, timeout: 5000,
  });
  return { ...result, marker: `${target}.started` };
};

for (const mode of ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork",
  "execFile:promise", "execFile:bare promise", "exec:promise", "spawn:shell", "execFileSync:shell", "execSync:shell path"]) {
  it(`fails the run after the caller swallows a ${mode} refusal`, async (t) => {
    const { status, error, stdout, stderr, marker } = await run(t, mode, "security");
    assert.equal(error, undefined);
    assert.equal(stdout, "continued\n", stderr);
    assert.equal(status, 1);
    assert.equal(stderr, `Keychain call refused: ${mode.split(":")[0]}\n`);
    await assert.rejects(access(marker), { code: "ENOENT" });
  });
}

it("passes normal programs through with the native promise result", async (t) => {
  const { status, error, stdout, stderr } = await run(t, "normal", "normal");
  assert.equal(error, undefined);
  assert.equal(status, 0, stderr);
  assert.equal(stderr, "");
  assert.deepEqual(JSON.parse(stdout), {
    file: { stdout: "fixture program\n", stderr: "fixture error stream\n" },
    shell: { stdout: "/fixture/security", stderr: "" },
  });
});
