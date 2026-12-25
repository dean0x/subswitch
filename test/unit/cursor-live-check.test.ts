import assert from "node:assert/strict";
import { chmod, link, mkdir, mkdtemp, readdir, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { GO_FILE, preflightLive, takeGo, type CheckCode } from "../../e2e/gates/cursor-live-check.js";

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

it("refuses to consume consent after the file changes, even with the same phrase", async (t) => {
  const s = await fixture(t);
  await s.make(PHRASE);
  const ready = await preflightLive(s.folders, { env: {} });
  assert.ok(ready.ok);
  await utimes(s.go, at(0), at(-60));
  assert.equal(takeGo(s.folders.scratchRoot, ready.value), false);
  assert.ok((await readdir(s.folders.scratchRoot)).includes(GO_FILE));
});
