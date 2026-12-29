/** A relay on this machine with the fake `grok` program. It can start no other program than the fake and `/bin/sh`. */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import type { CliSpawn } from "../../src/cli-process.js";
import { resolveConfigCandidates } from "../../src/config.js";
import { prepareConfigReload } from "../../src/config-reload.js";
import { GROK_ERRORS } from "../../src/grok-errors.js";
import { grokGuardFiles } from "../../src/grok-guard.js";
import { createConsoleLogger } from "../../src/logger.js";
import { object } from "../../src/plain-object.js";
import { createProxyServer, listenServer } from "../../src/server.js";
import { cleanUp } from "./clean-up.js";
import { writeFakeGrok, type GrokFakeGate, type GrokFakeOptions, type GrokFakeRecord, type GrokFakeStep } from "./grok-fake-acp.js";
import { hideHostPrograms } from "./host-programs.js";
import { buildTestDeps } from "./server-deps.js";

const CHILD_LIMIT_MS = 15_000;
export const toolRequest = { tools: ["Read", "Bash"].map(name => ({ name, input_schema: { type: "object" } })) };
export const user = (content: string | readonly object[]) => ({ role: "user", content });
export const toolResult = (id: string, content: string | readonly object[] = "answer") =>
  ({ type: "tool_result", tool_use_id: id, content });

/** The folders of a relay are read-only in part. A failed test can leave them. */
const unlock = async (path: string, depth: number): Promise<void> => {
  if (depth > 8) return;
  await chmod(path, 0o700);
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (entry.isDirectory()) await unlock(join(path, entry.name), depth + 1);
  }
};

export interface Block { readonly type: string; readonly text?: string; readonly id?: string; readonly name?: string; readonly input?: unknown }
export interface Reply { readonly status: number; readonly content: readonly Block[]; readonly error: string | undefined; readonly stop: unknown;
  readonly retry: string | null; readonly wait: string | null }
const readReply = async (response: Response): Promise<Reply> => {
  const body = object(await response.json()), message = object(body?.error)?.message;
  return { status: response.status, content: (body?.content ?? []) as readonly Block[], stop: body?.stop_reason,
    retry: response.headers.get("x-should-retry"), wait: response.headers.get("retry-after"), error: typeof message === "string" ? message : undefined };
};
export const textOf = (reply: Reply): string => reply.content.flatMap(block => block.type === "text" ? [block.text] : []).join("");
export const callsOf = (reply: Reply): readonly Block[] => reply.content.filter(block => block.type === "tool_use");

/** The requests that the program got, by method. */
export const requestsOf = (records: readonly GrokFakeRecord[], method: string): readonly GrokFakeRecord[] =>
  records.filter(record => record.kind === "request" && record["method"] === method);
export const startsOf = (records: readonly GrokFakeRecord[]): readonly GrokFakeRecord[] =>
  records.filter(record => record.kind === "start" && (record["args"] as readonly string[])[0] !== "--version");

export interface RelayOptions {
  readonly fake?: GrokFakeOptions;
  /** More keys for the Grok block. */
  readonly settings?: object;
  /** The time between two signs of life on a held tool call. */
  readonly keepAliveMs?: number;
  /** Write a user config with no Grok block. */
  readonly noBlock?: true;
  readonly limits?: object;
  /** Runs before each start of a program or of a hook command. */
  readonly onSpawn?: (file: string, args: readonly string[]) => void;
}

/** Server deps for the program files below `dir`. A relay with them can start no program but those and `/bin/sh`. */
export const testGrokIo = (dir: string, bin: string) => ({
  home: dir, env: { PATH: bin, HOME: dir, XDG_CACHE_HOME: dir },
  spawn: ((file, args, { cwd, env }) => {
    assert.ok(file === "/bin/sh" || file.startsWith(`${dir}/`), `A test must not start ${file}`);
    return spawn(file, args, { cwd, env: { ...env, NODE_V8_COVERAGE: undefined }, detached: true, stdio: "pipe",
      timeout: CHILD_LIMIT_MS, killSignal: "SIGKILL" });
  }) satisfies CliSpawn,
});

export async function grokRelay(t: TestContext, options: RelayOptions = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "grok-relay-")));
  const bin = join(dir, "programs"), user = join(dir, "user.json"), project = join(dir, "subswitch.config.json");
  await mkdir(bin, { mode: 0o700 });
  cleanUp(t, async () => { await unlock(dir, 0); await rm(dir, { recursive: true, force: true }); });
  const program = await writeFakeGrok(bin, options.fake);
  cleanUp(t, () => assert.rejects(access(program.networkRefusals), { code: "ENOENT" },
    "The fake Grok program attempted a connection outside this machine"));
  t.after(hideHostPrograms());
  const children: ChildProcess[] = [];
  const programs: ChildProcess[] = [];
  cleanUp(t, () => { for (const child of children) if (child.pid !== undefined && !ended(child)) killGroup(child.pid); });
  const spawnChild: CliSpawn = (file, args, { cwd, env }) => {
    assert.ok(file === "/bin/sh" || file.startsWith(`${dir}/`), `A test must not start ${file}`);
    options.onSpawn?.(file, args);
    const child = spawn(file, args, { cwd, env: { ...env, NODE_V8_COVERAGE: undefined }, detached: true, stdio: "pipe",
      timeout: CHILD_LIMIT_MS, killSignal: "SIGKILL" });
    children.push(child);
    if (file !== "/bin/sh" && args[0] !== "--version") programs.push(child);
    return child;
  };
  const writeUser = (grok: object | undefined) => writeFile(user, JSON.stringify({ providers: { grok,
    codex: { authFile: join(dir, "absent.json") } }, ...(options.limits === undefined ? {} : { limits: options.limits }) }));
  await writeUser(options.noBlock ? undefined : { ...options.settings });
  await writeFile(project, '{"logLevel":"info"}');
  const load = { cwd: dir, globalConfigPath: user, env: {} };
  const prepared = prepareConfigReload({ paths: resolveConfigCandidates(load).paths, load: parse => parse(load) });
  assert.ok(prepared.ok);
  const { config } = prepared.value.initial;
  let now = 0;
  const logs: string[] = [];
  const logger = createConsoleLogger(config.logLevel, line => logs.push(line), false);
  const built = buildTestDeps(config, logger, { providerDeps: { grok: {
    now: () => now, io: { home: dir, env: { PATH: bin, HOME: dir, XDG_CACHE_HOME: dir }, spawn: spawnChild },
    ...(options.keepAliveMs === undefined ? {} : { keepAliveMs: options.keepAliveMs }),
  } } });
  assert.ok(built.ok);
  const deps = built.value, check = deps.watchConfig(prepared.value, { monotonic: () => now });
  const server = createProxyServer(deps, check);
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => closing ??= (async () => {
    await deps.shutdownProviders();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  })();
  cleanUp(t, close);
  assert.ok((await listenServer(server, 0, "127.0.0.1")).ok);
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const port = address.port;
  const fetchPath = (path: string, init?: RequestInit) =>
    fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(20_000), ...init });
  const post = async (extra: object = {}, { id = "grok:grok", count = false, signal }:
    { readonly id?: string; readonly count?: boolean; readonly signal?: AbortSignal } = {}): Promise<Reply> =>
    readReply(await fetchPath(`/v1/messages${count ? "/count_tokens" : ""}`, { method: "POST",
      ...(signal === undefined ? {} : { signal }),
      body: JSON.stringify({ model: id, stream: false, max_tokens: 64, messages: [{ role: "user", content: "hello" }], ...extra }) }));
  const advance = (ms: number) => { now += ms; };
  const chatDir = async (): Promise<string> => {
    const session = requestsOf(await program.records(), "session/new").at(-1);
    const cwd = object(session?.["params"])?.cwd;
    assert.ok(typeof cwd === "string" && cwd.startsWith(`${dir}/`), "The chat folder is outside the folder of the test");
    return dirname(cwd);
  };
  const release = async (gate: GrokFakeGate) => writeFile(join(await chatDir(), "tmp", gate), "");
  /** The two keys of the newest chat, as the files of its hooks hold them. */
  const guardKeys = async (): Promise<readonly string[]> => {
    const { curl, reply } = grokGuardFiles(join(await chatDir(), "plugin"));
    const secret = /^header = "[^:"]+: ([^"]+)"$/mu.exec(await readFile(curl, "utf8"))?.[1];
    assert.ok(secret !== undefined);
    return [secret, (await readFile(reply, "utf8")).trim()];
  };
  /** Put a program with a sign-in in the place of the first one. */
  const signIn = async () => { await writeFakeGrok(bin, { ...options.fake, signedOut: false }); };
  return { dir, state: join(dir, "subswitch"), port, server, deps, logs, post, fetch: fetchPath, writeUser, advance, close,
    records: program.records, programs, children, project, chatDir, release, guardKeys, signIn,
    /** Post after the time at which the relay reads the config files again. */
    later: (...args: Parameters<typeof post>) => { advance(1_000); return post(...args); },
  };
}

export type GrokRelay = Awaited<ReturnType<typeof grokRelay>>;
export const relay = (t: TestContext, turns: readonly (readonly GrokFakeStep[])[], fake: GrokFakeOptions = {}) =>
  grokRelay(t, { fake: { turns, ...fake } });
/** The history of the client after a reply, and then its next message. */
export const next = (history: readonly object[], reply: Reply, content: string | readonly object[]): object[] =>
  [...history, { role: "assistant", content: reply.content }, user(content)];
export const idOf = (reply: Reply): string => callsOf(reply)[0]?.id ?? "";
export const failedWith = (reply: Reply, code: keyof typeof GROK_ERRORS): void => {
  const { status, text, headers }: { status: number; text: string; headers: Readonly<Record<string, string>> } = GROK_ERRORS[code];
  assert.deepEqual([reply.status, reply.error, reply.retry, reply.wait],
    [status, text, headers["x-should-retry"] ?? null, headers["retry-after"] ?? null]);
};
export const results = (records: readonly GrokFakeRecord[]) => records.filter(record => record.kind === "result");
export const hooks = (records: readonly GrokFakeRecord[]) =>
  records.filter(record => record.kind === "hook" && record["event"] === "PreToolUse");
export const read = { do: "call", tool: "Read", input: { path: "a" } } as const;
export const run = { do: "call", tool: "Bash", input: { command: "b" } } as const;

export const ended = (child: ChildProcess): boolean => child.signalCode !== null || child.exitCode !== null;
const killGroup = (pid: number): void => {
  try { process.kill(-pid, "SIGKILL"); }
  catch { /* The group ended. */ }
};
