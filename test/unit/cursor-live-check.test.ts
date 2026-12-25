import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, link, mkdir, mkdtemp, readdir, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { GO_FILE, preflightLive, runCheck, takeGo, type CheckCode } from "../../e2e/gates/cursor-live-check.js";

const PHRASE = "start the Cursor live check: 8 sends, 40 model calls, cursor:grok-4.7, low effort";
const DAY = 24 * 60 * 60;

async function fixture(t: TestContext) {
  const scratchRoot = await mkdtemp(join(await realpath(tmpdir()), "cursor-go-"));
  t.after(() => rm(scratchRoot, { recursive: true, force: true }));
  const root = join(scratchRoot, "npm-cache/_npx/0123456789abcdef/node_modules/subswitch");
  const load = join(root, "dist");
  await mkdir(load, { recursive: true, mode: 0o700 });
  await writeFile(join(load, "cursor-sdk-loader.js"), "exports.locateCursorSdk = () => ({ ok: true });\n");
  const go = join(scratchRoot, GO_FILE);
  const folders = { root, scratchRoot, evidenceRoot: scratchRoot };
  return { go, folders, make: (text = `${PHRASE}\n`) => writeFile(go, text, { mode: 0o600, flag: "wx" }) };
}

type Site = Awaited<ReturnType<typeof fixture>>;
const at = (seconds: number) => new Date(Date.now() + seconds * 1_000);
const refusals: readonly [string, CheckCode, (s: Site) => Promise<void>][] = [
  ["absent", "go_missing", async () => {}],
  ["a symbolic link", "go_invalid", async (s) => {
    const target = join(s.folders.scratchRoot, "other");
    await writeFile(target, PHRASE, { mode: 0o600 });
    await symlink(target, s.go);
  }],
  ["a second hard link", "go_invalid", async (s) => { await s.make(); await link(s.go, `${s.go}.link`); }],
  ["not private", "go_invalid", async (s) => { await s.make(); await chmod(s.go, 0o640); }],
  ["other text", "phrase_mismatch", async (s) => { await s.make("different consent"); }],
  ["too old", "go_age", async (s) => { await s.make(); await utimes(s.go, at(0), at(-DAY - 60)); }],
  ["from the future", "go_age", async (s) => { await s.make(); await utimes(s.go, at(0), at(60)); }],
];
for (const [name, error, arrange] of refusals) {
  it(`refuses a go file that is ${name}`, async (t) => {
    const s = await fixture(t);
    await arrange(s);
    assert.deepEqual(await preflightLive(s.folders, { env: {} }), { ok: false, error });
  });
}

for (const env of [{ CI: "" }, { GITHUB_ACTIONS: "true" }]) {
  it(`refuses ${Object.keys(env)[0]} before any file check`, async () => {
    assert.deepEqual(await preflightLive({ root: "", scratchRoot: "", evidenceRoot: "" }, { env }), { ok: false, error: "ci" });
  });
}

it("refuses a checkout root and a local install outside the npx tree", async (t) => {
  const s = await fixture(t);
  await s.make();
  const local = join(s.folders.scratchRoot, "node_modules/subswitch");
  await mkdir(local, { recursive: true, mode: 0o700 });
  assert.deepEqual(await preflightLive({ ...s.folders, root: process.cwd() }, { env: {} }), { ok: false, error: "root_in_checkout" });
  assert.deepEqual(await preflightLive({ ...s.folders, root: local }, { env: {} }), { ok: false, error: "root_invalid" });
});

it("consumes an exact go only once", async (t) => {
  const s = await fixture(t);
  await s.make();
  const ready = await preflightLive(s.folders, { env: {} });
  assert.ok(ready.ok);
  assert.equal(takeGo(s.folders.scratchRoot, ready.value), true);
  assert.equal(takeGo(s.folders.scratchRoot, ready.value), false);
  assert.equal((await readdir(s.folders.scratchRoot)).filter((name) => name.startsWith(`${GO_FILE}.used-`)).length, 1);
  assert.deepEqual(await preflightLive(s.folders, { env: {} }), { ok: false, error: "go_missing" });
});

const PHRASE_2 = "start the Cursor live check part 2: 18 sends, 110 model calls, cursor models, low effort";
it("starts each part only with the file and the phrase of that part", async (t) => {
  const s = await fixture(t);
  const go2 = join(s.folders.scratchRoot, "cursor-live-part2.go");
  const start = (part: 1 | 2) => preflightLive({ ...s.folders, part }, { env: {} });
  await s.make();
  assert.deepEqual(await start(2), { ok: false, error: "go_missing" });
  await writeFile(go2, PHRASE, { mode: 0o600 });
  assert.deepEqual(await start(2), { ok: false, error: "phrase_mismatch" });
  await rm(s.go);
  await writeFile(go2, `${PHRASE_2}\n`, { mode: 0o600 });
  assert.deepEqual(await start(1), { ok: false, error: "go_missing" });
  await s.make(PHRASE_2);
  assert.deepEqual(await start(1), { ok: false, error: "go_invalid" });
  const ready = await start(2);
  assert.ok(ready.ok);
  assert.equal(takeGo(s.folders.scratchRoot, ready.value, 1), false);
  assert.equal(takeGo(s.folders.scratchRoot, ready.value, 2), true);
  assert.deepEqual(await start(2), { ok: false, error: "go_missing" });
});

it("refuses to consume consent after the file changes, even with the same phrase", async (t) => {
  const s = await fixture(t);
  await s.make(PHRASE);
  const ready = await preflightLive(s.folders, { env: {} });
  assert.ok(ready.ok);
  await utimes(s.go, at(0), at(-60));
  assert.equal(takeGo(s.folders.scratchRoot, ready.value), false);
  assert.ok((await readdir(s.folders.scratchRoot)).includes(GO_FILE));
});

it("refuses a scratch folder that other users can access", async (t) => {
  const s = await fixture(t);
  await s.make();
  await chmod(s.folders.scratchRoot, 0o755);
  assert.deepEqual(await preflightLive(s.folders, { env: {} }), { ok: false, error: "scratch_root_invalid" });
});

it("refuses an evidence folder that is a symbolic link", async (t) => {
  const s = await fixture(t);
  await s.make();
  const evidenceRoot = join(s.folders.scratchRoot, "evidence-link");
  await symlink(s.folders.scratchRoot, evidenceRoot);
  assert.deepEqual(await preflightLive({ ...s.folders, evidenceRoot }, { env: {} }), { ok: false, error: "evidence_root_invalid" });
});

it("refuses an install under the current folder", async (t) => {
  const s = await fixture(t);
  await s.make();
  assert.deepEqual(await preflightLive(s.folders, { env: {}, cwd: s.folders.scratchRoot }), { ok: false, error: "cwd_contains_install" });
});

it("refuses a missing SDK before it consumes the go file", async (t) => {
  const s = await fixture(t);
  await s.make();
  await rm(join(s.folders.root, "dist/cursor-sdk-loader.js"));
  assert.deepEqual(await preflightLive(s.folders, { env: {} }), { ok: false, error: "sdk_missing" });
  assert.ok((await readdir(s.folders.scratchRoot)).includes(GO_FILE));
});

it("refuses a dry run when the located SDK does not match the fixture", async (t) => {
  const { folders } = await fixture(t);
  const root = join(folders.scratchRoot, "lib/node_modules/subswitch");
  await mkdir(join(root, "dist"), { recursive: true, mode: 0o700 });
  await writeFile(join(root, "dist/other.js"), "throw new Error('Do not load this SDK');\n");
  await writeFile(join(root, "dist/cursor-sdk-loader.js"), `const { pathToFileURL } = require('node:url');
exports.locateCursorSdk = () => ({ ok: true, value: { entryUrl: new URL('other.js', pathToFileURL(__filename)) } });\n`);
  const report = await runCheck({ ...folders, root, mode: "dry-run", client: { command: process.execPath }, consumeGo: () => true });
  assert.deepEqual([report.code, report.success, report.scenarios], ["fake_sdk_required", false, []]);
  assert.deepEqual((await readdir(folders.scratchRoot)).sort(), ["lib", "npm-cache"]);
});

const entry = fileURLToPath(new URL("../../e2e/gates/cursor-live-check.ts", import.meta.url));
const execute = promisify(execFile);
it("refuses to start live mode if the go file is absent", async (t) => {
  const { folders: { root, scratchRoot, evidenceRoot } } = await fixture(t);
  await assert.rejects(execute(process.execPath, ["--import", import.meta.resolve("tsx"), "--import",
    import.meta.resolve("../helpers/network-guard.mjs"), entry, "--live", "--root", root, "--scratch-root", scratchRoot,
    "--evidence-root", evidenceRoot], { env: {}, timeout: 4_000, maxBuffer: 8_192, killSignal: "SIGKILL" }),
  { code: 1, stdout: '{"success":false,"code":"go_missing"}\n', stderr: "" });
  assert.deepEqual(await readdir(scratchRoot), ["npm-cache"]);
});

for (const mode of ["no mode", "double option", "relative path", "an unknown part", "two parts"]) {
  it(`returns exit 2 and starts no run for ${mode}`, async (t) => {
    const { folders } = await fixture(t);
    const { root, scratchRoot, evidenceRoot } = folders;
    const args = ["--dry-run", "--root", root, "--scratch-root", scratchRoot, "--evidence-root", evidenceRoot, "--client", process.execPath];
    if (mode === "no mode") args.shift();
    else if (mode === "double option") args[7] = "--evidence-root";
    else if (mode === "an unknown part") args.push("--part", "3");
    else if (mode === "two parts") args.push("--part", "2", "--part", "1");
    else args[2] = "relative";
    await assert.rejects(execute(process.execPath, ["--import", import.meta.resolve("tsx"), "--import",
      import.meta.resolve("../helpers/network-guard.mjs"), entry, ...args], {
        env: {}, timeout: 4_000, maxBuffer: 8_192, killSignal: "SIGKILL",
      }), { code: 2, stdout: '{"success":false,"code":"invalid_input"}\n', stderr: "" });
    assert.deepEqual(await readdir(scratchRoot), ["npm-cache"]);
  });
}
