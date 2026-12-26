import assert from "node:assert/strict";
import { chmod, link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { findGrok, PHRASE, runGrokGate } from "../../e2e/gates/grok-live-check.js";
import { checkGo, GO_FILE, takeGo } from "../../e2e/gates/grok-live-go.js";
import { cleanUp } from "../helpers/clean-up.js";

const HOUR = 60 * 60 * 1000;
const folder = async (t: TestContext) => {
  const path = await mkdtemp(join(await realpath(tmpdir()), "grok-go-"));
  cleanUp(t, () => rm(path, { recursive: true, force: true }));
  return path;
};
const writeGo = (scratch: string, text = `${PHRASE}\n`, mode = 0o600) => writeFile(join(scratch, GO_FILE), text, { mode, flag: "wx" });
const age = (scratch: string, ms: number) => { const at = new Date(Date.now() - ms); return utimes(join(scratch, GO_FILE), at, at); };

const refusedGo: Readonly<Record<string, readonly [string, (scratch: string) => Promise<unknown>]>> = {
  "is missing": ["go_missing", async () => {}],
  "has a different phrase": ["phrase_mismatch", scratch => writeGo(scratch, "start the Grok live check\n")],
  "has text after the phrase": ["phrase_mismatch", scratch => writeGo(scratch, `${PHRASE}\nmore\n`)],
  "is open for other users": ["go_invalid", async scratch => { await writeGo(scratch); await chmod(join(scratch, GO_FILE), 0o644); }],
  "is older than 24 hours": ["go_age", async scratch => { await writeGo(scratch); await age(scratch, 25 * HOUR); }],
  "has a time in the future": ["go_age", async scratch => { await writeGo(scratch); await age(scratch, -HOUR); }],
  "is a symbolic link": ["go_invalid", async scratch => {
    await writeFile(join(scratch, "other"), `${PHRASE}\n`, { mode: 0o600 });
    await symlink(join(scratch, "other"), join(scratch, GO_FILE));
  }],
  "has a second name": ["go_invalid", async scratch => { await writeGo(scratch); await link(join(scratch, GO_FILE), join(scratch, "other")); }],
  "is a folder": ["go_invalid", scratch => mkdir(join(scratch, GO_FILE), { mode: 0o700 })],
};
for (const [name, [error, prepare]] of Object.entries(refusedGo)) it(`refuses a go file that ${name}`, async t => {
  const scratch = await folder(t);
  await prepare(scratch);
  assert.deepEqual(checkGo(scratch, PHRASE), { ok: false, error });
});

it("uses up a go file with its first run", async t => {
  const scratch = await folder(t);
  await writeGo(scratch);
  const go = checkGo(scratch, PHRASE);
  assert.ok(go.ok);
  assert.equal(takeGo(scratch, PHRASE, go.value), true);
  assert.equal(takeGo(scratch, PHRASE, go.value), false);
  assert.deepEqual(checkGo(scratch, PHRASE), { ok: false, error: "go_missing" });
  const names = await readdir(scratch);
  assert.ok(names.length === 1 && names[0]?.startsWith(`${GO_FILE}.used-`));
});

it("does not take a go file that replaced the checked one", async t => {
  const scratch = await folder(t);
  await writeGo(scratch);
  const go = checkGo(scratch, PHRASE);
  assert.ok(go.ok);
  await rename(join(scratch, GO_FILE), join(scratch, "first"));
  await writeGo(scratch);
  assert.equal(takeGo(scratch, PHRASE, go.value), false);
  assert.equal(checkGo(scratch, PHRASE).ok, true);
});

// No case here has a valid go file, so no case can start a program.
const refusedLive: Readonly<Record<string, readonly [string, (scratch: string) => { readonly args: readonly string[]; readonly env?: NodeJS.ProcessEnv; readonly dry?: { readonly binary: string } }]>> = {
  "in CI": ["ci", scratch => ({ args: ["--live", "--scratch-root", scratch], env: { CI: "true" } })],
  "in a GitHub action": ["ci", scratch => ({ args: ["--live", "--scratch-root", scratch], env: { GITHUB_ACTIONS: "true" } })],
  "without a go file": ["go_missing", scratch => ({ args: ["--live", "--scratch-root", scratch] })],
  "without a scratch folder": ["invalid_input", () => ({ args: ["--live"] })],
  "with one more argument": ["invalid_input", scratch => ({ args: ["--live", "--scratch-root", scratch, "--yes"] })],
  "with a fake program": ["invalid_input", scratch => ({ args: ["--live", "--scratch-root", scratch], dry: { binary: join(scratch, "grok") } })],
  "with a relative scratch folder": ["scratch_root_invalid", () => ({ args: ["--live", "--scratch-root", "scratch"] })],
  "with a scratch folder that is not there": ["scratch_root_invalid", scratch => ({ args: ["--live", "--scratch-root", join(scratch, "none")] })],
  "with the home folder as scratch folder": ["scratch_root_invalid", () => ({ args: ["--live", "--scratch-root", homedir()] })],
  "with a folder above the home folder": ["scratch_root_invalid", () => ({ args: ["--live", "--scratch-root", "/"] })],
};
for (const [name, [code, input]] of Object.entries(refusedLive)) it(`refuses a live run ${name}`, async t => {
  const scratch = await folder(t), { args, env = {}, dry } = input(scratch), lines: string[] = [], told: string[] = [];
  assert.equal(await runGrokGate(args, { env, out: line => { lines.push(line); }, tell: line => { told.push(line); } }, dry), 2);
  assert.equal(told.length, 1);
  assert.ok(told[0]?.startsWith(`NOT STARTED: ${code}. Grok did not run.`));
  assert.deepEqual(lines.map(line => JSON.parse(line) as unknown), [{ success: false, code, liveCheck: "not run" }]);
  assert.deepEqual(await readdir(scratch), []);
});

it("refuses a live run with a scratch folder that other users can write", async t => {
  const scratch = await folder(t), lines: string[] = [];
  await chmod(scratch, 0o720);
  assert.equal(await runGrokGate(["--live", "--scratch-root", scratch], { env: {}, out: line => { lines.push(line); }, tell: () => {} }), 2);
  assert.match(lines[0] ?? "", /"scratch_root_invalid"/u);
});

it("looks for the name grok only", async t => {
  const home = await folder(t), bin = join(home, ".local", "bin");
  await mkdir(bin, { recursive: true, mode: 0o700 });
  for (const name of ["agent", "cursor-agent"]) await writeFile(join(bin, name), "", { mode: 0o700 });
  assert.deepEqual(findGrok(bin, home), { ok: false, error: "missing_path" });
});

it("prints the go line and both prompts without a run", async () => {
  const lines: string[] = [];
  assert.equal(await runGrokGate(["--print"], { env: {}, out: line => { lines.push(line); }, tell: () => {} }), 0);
  assert.equal(lines[0], "start the Grok live check, part 1: at most 3 starts, 4 prompts, 50 model calls");
  assert.equal(lines.length, 3);
  const { scripts } = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")) as { scripts: Record<string, string> };
  assert.equal(scripts["probe:grok"], "tsx e2e/gates/grok-live-check.ts");
});
