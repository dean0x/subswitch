import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { CodexRepairResult } from "../../src/codex-config-repair.js";

const childFile = fileURLToPath(new URL("./codex-config-repair-child.mjs", import.meta.url));
export const original = 'openai_base_url = "http://127.0.0.1:4321/codex/v1"\nmodel = "native"\n';
export const repaired = 'model = "native"\n';
export const backupName = (n: number) => `config.toml.subswitch-backup-${n}`;
const maxCasesPerSweep = 40;
const base = fs.realpathSync(tmpdir());

function scratch(t: TestContext): string {
  const folder = fs.mkdtempSync(join(base, "subswitch-repair-child-"));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  return folder;
}

export function fixture(t: TestContext, content = original) {
  return fixtureAt(scratch(t), content);
}

function fixtureAt(home: string, content = original) {
  const folder = join(home, ".codex");
  const file = join(folder, "config.toml");
  const settings = join(home, "settings.json");
  fs.mkdirSync(folder);
  fs.writeFileSync(file, content);
  return { home, folder, file, settings };
}

type Fixture = ReturnType<typeof fixture>;
interface Report {
  readonly results: readonly CodexRepairResult[];
  readonly recorded: readonly string[];
  readonly parserLoads: number;
  readonly projectReads: number;
  readonly metPeer: boolean;
}
type Child<T> = { readonly signal: "SIGKILL"; readonly stop: string } | { readonly signal: null; readonly report: T };

function runChild<T>(f: Fixture, action: string, parameter: string): Promise<Child<T>> {
  const env = { HOME: f.home, CODEX_HOME: f.folder, SUBSWITCH_CONFIG: f.settings, TMPDIR: process.env["TMPDIR"] };
  const loader = process.allowedNodeEnvironmentFlags.has("--experimental-transform-types")
    ? ["--experimental-transform-types", "--disable-warning=ExperimentalWarning"]
    : ["--import", import.meta.resolve("tsx")];
  const args = [...loader, childFile, action, parameter];
  return new Promise((resolve, reject) => {
    execFile(process.execPath, args, { env, cwd: f.home, timeout: 10000, killSignal: "SIGKILL" }, (error, stdout, stderr) => {
      if (error?.signal === "SIGKILL" && !error.killed && stderr === "") {
        resolve({ signal: "SIGKILL", stop: stdout.trim() });
      } else if (error || stderr) reject(error ?? new Error(stderr));
      else {
        try { resolve({ signal: null, report: JSON.parse(stdout) as T }); }
        catch (cause) { reject(cause); }
      }
    });
  });
}

export function launch(f: Fixture, action = "normal", parameter = ""): Promise<Child<Report>> {
  return runChild(f, action, parameter);
}

export async function normal(f: Fixture): Promise<Report> {
  const outcome = await launch(f);
  assert.equal(outcome.signal, null);
  return outcome.report;
}

function index(calls: readonly string[], call: string): number {
  const found = calls.indexOf(call);
  assert.ok(found >= 0, `No recorded ${call}`);
  return found;
}

function syncOrder(calls: readonly string[]) {
  const copy = index(calls, "fsyncSync:copy");
  const dir = index(calls, "fsyncSync:folder");
  const stage = index(calls, "openSync:stage");
  const stageSync = index(calls, "fsyncSync:stage");
  const rename = index(calls, "renameSync:stage");
  assert.ok(copy < dir && dir < stage && stage < stageSync && stageSync < rename);
  assert.ok(rename < calls.lastIndexOf("fsyncSync:folder"));
}

export function assertChanged(report: Report, f: Fixture, slot: number) {
  const [result] = report.results;
  assert.equal(result?.kind, "changed");
  assert.equal(result.copyNumber, slot);
  assert.equal(result.copy, join(f.folder, backupName(slot)));
  assert.equal(fs.readFileSync(result.copy, "utf8"), original);
  assert.equal(fs.statSync(result.copy).mode & 0o7777, 0o600);
  assert.equal(fs.readFileSync(f.file, "utf8"), repaired);
  syncOrder(report.recorded);
}

export function state(f: Fixture) {
  const names = fs.readdirSync(f.folder);
  const config = fs.readFileSync(f.file, "utf8");
  const copies = names.filter(name => name.includes("-backup-"));
  const stages = names.filter(name => name.endsWith(".tmp"));
  assert.equal(names.length, 1 + copies.length + stages.length);
  return { config, copies, stages };
}

async function stopAt(f: Fixture, calls: readonly string[], n: number, partial: boolean) {
  const outcome = await launch(f, partial ? "partial" : "sweep", String(n));
  const call = calls[n - 1];
  if (call === undefined) {
    assert.equal(n, calls.length + 1);
    assert.equal(outcome.signal, null);
    assert.deepEqual(outcome.report.recorded, calls);
    assertChanged(outcome.report, f, 1);
    return;
  }
  assert.equal(outcome.signal, "SIGKILL");
  assert.equal(outcome.stop, `${n}:${call}`);
  const slotCreated = index(calls, "fchmodSync:copy") - 1;
  assert.equal(calls[slotCreated], "openSync:copy");
  const copyWritten = index(calls, "writeSync:copy");
  const stageCreated = index(calls, "openSync:stage");
  const rename = index(calls, "renameSync:stage");
  const row = n - 1 < slotCreated ? 1 : partial || n - 1 < copyWritten ? 2 : n - 1 < stageCreated ? 3 : n - 1 < rename ? 4 : 5;
  const before = state(f);
  assert.equal(before.config, row === 5 ? repaired : original, `config at ${n}:${call}`);
  assert.deepEqual(before.copies, row === 1 ? [] : [backupName(1)]);
  assert.equal(before.stages.length, row === 4 ? 1 : 0);
  const copy = join(f.folder, backupName(1));
  const oldCopy = row === 1 ? undefined : fs.readFileSync(copy, "utf8");
  const oldInode = row === 1 ? undefined : fs.statSync(copy).ino;
  if (row === 2) assert.equal(oldCopy, partial ? original.slice(0, Math.floor(original.length / 2)) : "");
  if (row >= 3) assert.equal(oldCopy, original);
  if (row === 4) {
    const name = before.stages[0];
    assert.ok(name);
    assert.equal(fs.readFileSync(join(f.folder, name), "utf8"), n - 1 < index(calls, "writeSync:stage") ? "" : repaired);
  }
  return { f, row, before, copy, oldInode, oldCopy };
}

function assertRecovery(stopped: NonNullable<Awaited<ReturnType<typeof stopAt>>>, next: Report) {
  const { f, row, before, copy, oldInode, oldCopy } = stopped;
  if (row === 5) assert.deepEqual(next.results, [{ kind: "none" }]);
  else assertChanged(next, f, row === 2 ? 2 : 1);
  const after = state(f);
  assert.equal(after.config, repaired);
  assert.deepEqual(after.copies, row === 2 ? [backupName(1), backupName(2)] : [backupName(1)]);
  assert.deepEqual(after.stages, before.stages);
  if (oldInode !== undefined) assert.equal(fs.statSync(copy).ino, oldInode);
  if (oldCopy !== undefined) assert.equal(fs.readFileSync(copy, "utf8"), oldCopy);
  return row;
}

function sweepRanges(calls: readonly string[]) {
  const cuts = [
    { part: "look", last: index(calls, "fchmodSync:copy") - 8, rows: [1] },
    { part: "copy-write", last: index(calls, "fsyncSync:copy") + 1, rows: [1, 2, 3] },
    { part: "stage", last: index(calls, "openSync:stage") + 7, rows: [3, 4] },
    { part: "publish-checks", last: calls.lastIndexOf("lstatSync:parent") + 1, rows: [4] },
    { part: "publish", last: calls.length + 1, rows: [0, 4, 5] },
  ] as const;
  return cuts.map((cut, i) => {
    const first = (cuts[i - 1]?.last ?? 0) + 1;
    assert.ok(first <= cut.last, `Empty or out-of-order range for ${cut.part}`);
    return { ...cut, first };
  });
}

type SweepPart = ReturnType<typeof sweepRanges>[number]["part"];

export async function runCrashSweep(t: TestContext, part: SweepPart): Promise<void> {
  const root = scratch(t);
  function makeCase(number: number) {
    const home = join(root, `case-${number}`);
    fs.mkdirSync(home);
    return fixtureAt(home);
  }
  const control = makeCase(0);
  const report = await normal(control);
  assertChanged(report, control, 1);
  const calls = report.recorded;
  const range = sweepRanges(calls).find(range => range.part === part);
  assert.ok(range);
  const { first, last, rows: requiredRows } = range;
  const hasPartial = part === "copy-write";
  // Folder depth affects the total call count. Bound each test file, with its extra partial write.
  const cases = last - first + 1 + (hasPartial ? 1 : 0);
  assert.ok(cases <= maxCasesPerSweep, "Sweep did not fit its fixed bound");
  const stops: NonNullable<Awaited<ReturnType<typeof stopAt>>>[] = [];
  const rows = new Set<number>();
  for (let n = first; n <= last; n += 4) {
    const batch = Array.from({ length: Math.min(4, last + 1 - n) }, (_, i) =>
      stopAt(makeCase(n + i - first + 1), calls, n + i, false));
    for (const outcome of await Promise.allSettled(batch)) {
      if (outcome.status === "rejected") throw outcome.reason;
      if (outcome.value) stops.push(outcome.value);
      rows.add(outcome.value?.row ?? 0);
    }
  }
  assert.deepEqual([...rows].sort(), requiredRows);
  if (hasPartial) {
    const partialCall = index(calls, "writeSync:copy") + 1;
    assert.ok(first <= partialCall && partialCall <= last);
    const partial = await stopAt(makeCase(stops.length + 1), calls, partialCall, true);
    assert.equal(partial?.row, 2);
    stops.push(partial);
    t.diagnostic(`Extra partial write at call ${partialCall}.`);
  }
  const recovered = await runChild<readonly Report[]>(control, "recover", String(stops.length));
  assert.equal(recovered.signal, null);
  assert.equal(recovered.report.length, stops.length);
  for (const [i, stopped] of stops.entries()) {
    const next = recovered.report[i];
    assert.ok(next);
    assertRecovery(stopped, next);
  }
  t.diagnostic(`Call range ${first} to ${last}; normal run has ${calls.length} file calls.`);
}
