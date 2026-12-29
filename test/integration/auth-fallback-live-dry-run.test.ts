import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { isPlainObject } from "../../src/plain-object.js";
import { err } from "../../src/result.js";

const gate = new URL("../../e2e/gates/auth-fallback-live-check.ts", import.meta.url);

it("reports one fallback to fake Anthropic after a simulated inference refusal", async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "auth-fallback-evidence-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const result = await new Promise<{ code: number | string | null; stdout: string; stderr: string }>(resolve => {
    execFile(process.execPath, ["--import", import.meta.resolve("tsx"), "--import", import.meta.resolve("../helpers/network-guard.mjs"),
      fileURLToPath(gate), "--dry-run", "--evidence-root", root], {
      cwd: root, env: { HOME: root, PATH: root, CI: "true" }, timeout: 20_000, maxBuffer: 4096,
    }, (error, stdout, stderr) => resolve({ code: error === null ? 0 : (error.code ?? null), stdout, stderr }));
  });

  assert.equal(result.stderr.length, 0);
  assert.deepEqual(JSON.parse(result.stdout), { statusClass: "2xx", authFallback: true });
  assert.equal(result.code, 0);
  assert.deepEqual(await readdir(root), [], "Remove the scratch home and client folder after the check.");
});

const phrase = "start the sign-in fallback live check: 1 Anthropic request, 32 output tokens, no retries";
for (const [code, ci, tty, answer, prompts, lookups] of [
  ["ci", true, true, phrase, 0, 0],
  ["no_tty", false, false, phrase, 0, 0],
  ["phrase_mismatch", false, true, "", 1, 0],
  ["claude_subscription_missing", false, true, phrase, 1, 1],
] as const) {
  it(`reports not run for ${code} with fake gate I/O`, async t => {
    const probe = await import("../../e2e/gates/auth-fallback-live-check.js").catch(() => undefined);
    assert.ok(probe, "The probe must expose a gate that accepts fake I/O.");
    const ask = t.mock.fn(async () => answer);
    const subscription = t.mock.fn(async () => err("claude_subscription_missing"));
    const run = t.mock.fn(async () => true);
    const out: string[] = [];
    assert.equal(await probe.main(["--live", "--evidence-root", "/evidence"], {
      env: ci ? { CI: "true" } : {}, stdinIsTTY: tty, stdoutIsTTY: tty,
      ask, subscription, run, out: line => { out.push(line); },
    }), 2);
    assert.deepEqual(out, [`not run: ${JSON.stringify({ success: false, code })}`]);
    assert.equal(ask.mock.callCount(), prompts);
    assert.equal(subscription.mock.callCount(), lookups);
    assert.equal(run.mock.callCount(), 0);
  });
}

it("lists the sign-in fallback probe in the npm scripts", async () => {
  const manifest: unknown = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
  assert.ok(isPlainObject(manifest) && isPlainObject(manifest["scripts"]));
  assert.equal(manifest["scripts"]["probe:auth-fallback"], "tsx e2e/gates/auth-fallback-live-check.ts");
});
