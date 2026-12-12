import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import type { CursorProcess } from "../../src/cursor-runner.js";
import { ok } from "../../src/result.js";

export const signedInProcess = (): CursorProcess => ({
  stdin: new PassThrough(), stdout: Readable.from([Buffer.from("Logged in\n")]),
  stderr: Promise.resolve(ok(Buffer.alloc(0))), exited: Promise.resolve(ok({ code: 0, signal: null })),
  killGroup: () => {},
});

interface FakeRun {
  readonly events?: readonly unknown[];
  readonly onTerm?: readonly unknown[];
  readonly stdout?: string;
  readonly stderr?: string;
  readonly termStdout?: string;
  readonly traceTermStdout?: boolean;
  readonly exit?: number;
  readonly hold?: boolean;
  /** Stay open with no stop handler, so only the stop signal ends the run early. hold instead ends the run itself on the stop. */
  readonly untilStop?: boolean;
  readonly orphanPort?: number;
  readonly workspaceSession?: boolean;
  readonly sessionId?: string;
}

export interface FakeCursorScenario {
  readonly list?: FakeRun;
  readonly enable?: FakeRun;
  readonly "--version"?: FakeRun;
  readonly status?: FakeRun;
  readonly neutralStatus?: FakeRun;
  readonly models?: FakeRun;
  readonly runs?: Readonly<Record<string, FakeRun>>;
}

/** A private executable fixture. Its only child is another copy of the fixture. */
export const writeFakeCursorAgent = async (dir: string, scenario?: FakeCursorScenario): Promise<string> => {
  if (scenario !== undefined) await writeFile(join(dir, "scenario.json"), JSON.stringify(scenario), { flag: "wx", mode: 0o600 });
  const path = join(dir, "fake-cursor-agent");
  await writeFile(path, `#!${process.execPath}
// FAKE-CURSOR
const { appendFileSync, existsSync, readFileSync } = require('node:fs');
const { basename, join } = require('node:path');
const args = process.argv.slice(2);
const scenarioPath = join(__dirname, 'scenario.json');
if (args[0] === 'fixture-orphan') {
  const { createConnection } = require('node:net');
  process.on('SIGTERM', () => {});
  const socket = createConnection(Number(args[1]), '127.0.0.1');
  socket.on('error', () => socket.destroy());
  socket.setTimeout(12000, () => socket.destroy());
} else if (existsSync(scenarioPath)) {
  const scenario = JSON.parse(readFileSync(scenarioPath, 'utf8'));
  const stdin = readFileSync(0, 'utf8');
  const kind = args[0] === 'mcp' ? args[1] : args[0];
  const trace = (record) => appendFileSync(join(__dirname, 'trace.jsonl'), JSON.stringify(record) + '\\n');
  const run = kind === '-p' ? scenario.runs?.[stdin.slice(-128).split('\\n').at(-1)]
    : kind === 'status' ? (basename(process.env.CURSOR_CONFIG_DIR) === 'cli' ? scenario.neutralStatus : undefined)
      ?? scenario.status ?? { stdout: 'Logged in\\n' }
    : scenario[kind];
  const sessionId = run?.workspaceSession ? basename(process.cwd()) : run?.sessionId;
  // Write each event batch in one write. For a small batch, a stop signal then can not end the run in the middle of the batch.
  const send = (events) => {
    const lines = (events ?? []).map((event) => JSON.stringify(
      sessionId !== undefined && Object.hasOwn(event, 'session_id') ? { ...event, session_id: sessionId } : event) + '\\n');
    if (lines.length > 0) process.stdout.write(lines.join(''));
  };
  if (run?.hold) {
    const timer = setTimeout(() => { process.exitCode = 2; }, kind === 'list' || kind === 'status' ? 12000 : 5000);
    process.once('SIGTERM', () => {
      clearTimeout(timer);
      trace({ kind: 'term', cwd: process.cwd() });
      send(run.onTerm);
      if (run.termStdout) process.stdout.write(run.termStdout, (error) => {
        if (!error && run.traceTermStdout) trace({ kind: 'term-stdout', cwd: process.cwd() });
      });
    });
  }
  if (run?.untilStop) setTimeout(() => { process.exitCode = 2; }, 5000);
  if (run?.orphanPort !== undefined) {
    const { spawn } = require('node:child_process');
    spawn(process.execPath, [__filename, 'fixture-orphan', String(run.orphanPort)], { stdio: 'ignore' }).unref();
  }
  trace({ kind, pid: process.pid, argv: args, cwd: process.cwd(), configDir: process.env.CURSOR_CONFIG_DIR, stdin,
    hasAgents: existsSync(join(process.cwd(), 'AGENTS.md')) });
  send(run?.events);
  if (run?.stdout) process.stdout.write(run.stdout);
  if (run?.stderr) process.stderr.write(run.stderr);
  process.exitCode = run?.exit ?? 0;
} else if (args[0] === 'fixture-descendant') {
  process.on('SIGTERM', () => process.exit(0));
  console.log('descendant ready');
  process.stdin.resume();
} else if (args[0] === 'fixture-survivor') {
  process.on('SIGTERM', () => {
    appendFileSync(join(__dirname, 'survivor-term'), 'stopped');
    process.exit(0);
  });
  setTimeout(() => process.exit(2), 10000);
  process.send('ready');
} else {
  const stdin = readFileSync(0, 'utf8');
  if (stdin === 'fixture-group') {
    process.on('SIGTERM', () => {});
    setTimeout(() => process.exit(2), 7000);
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, [__filename, 'fixture-descendant'], { stdio: ['pipe', 'inherit', 'ignore'] });
    child.on('exit', (code, signal) => console.log(JSON.stringify({ code, signal })));
  } else if (stdin === 'fixture-held-pipe' || stdin === 'fixture-normal-close') {
    const detached = stdin === 'fixture-held-pipe';
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, [__filename, 'fixture-survivor'], {
      detached, stdio: ['ignore', 'ignore', detached ? 'inherit' : 'ignore', 'ipc'],
    });
    if (detached) {
      process.on('SIGTERM', () => {});
      setTimeout(() => process.exit(2), 9000);
    }
    child.once('message', () => {
      console.log(child.pid);
      child.disconnect();
      child.unref();
    });
  } else {
    const env = { ...process.env };
    // Node on macOS adds this value after exec, even when spawn passes an empty env.
    if (process.platform === 'darwin' && /^0x[0-9a-f]+:0x[0-9a-f]+:0x[0-9a-f]+$/i.test(env.__CF_USER_TEXT_ENCODING ?? '')) {
      delete env.__CF_USER_TEXT_ENCODING;
    }
    console.log(JSON.stringify({ argv: args, cwd: process.cwd(), env, stdin }));
  }
}
`, { flag: "wx", mode: 0o700 });
  await chmod(path, 0o700);
  return path;
};
