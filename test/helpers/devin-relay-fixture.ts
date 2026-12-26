import assert from "node:assert/strict";
import type { ChildProcess, ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { resolveConfigCandidates } from "../../src/config.js";
import { prepareConfigReload } from "../../src/config-reload.js";
import { createConsoleLogger } from "../../src/logger.js";
import { object } from "../../src/plain-object.js";
import { createProxyServer, listenServer } from "../../src/server.js";
import { prepareDevinFake } from "./devin-fake-acp.js";
import { hideHostPrograms } from "./host-programs.js";
import { buildTestDeps } from "./server-deps.js";

export const model = "swe-1-6-slow";
export const toolRequest = { tools: [{ name: "Read", input_schema: { type: "object" } }] };
export const offText = "Devin is not turned on. Set `providers.devin.enabled` to `true`.";
export const offReply = async (response: Response) => {
  assert.equal(response.status, 400);
  assert.deepEqual(object(await response.json())?.error, { type: "invalid_request_error", message: offText });
};
export const ended = (child: ChildProcess) => child.signalCode !== null || child.exitCode !== null;

export interface DevinSpawn {
  readonly dir: string; readonly port: number; readonly file: string; readonly args: readonly string[];
  readonly cwd: string; readonly env: Readonly<NodeJS.ProcessEnv>;
}

/**
 * With `auto`, the user config has no Devin block. `settings` adds keys to the first Devin block.
 * `onChild` sees each process before the relay writes to it. `onServer` sees the server before its first request.
 */
export async function devinRelay(t: TestContext, opts: { auto?: boolean; enabled?: boolean; signIn?: boolean; scenario?: string;
  repository?: boolean; unbound?: boolean; missing?: boolean; settings?: object; onSpawn?: (spawn: DevinSpawn) => void;
  onChild?: (child: ChildProcessWithoutNullStreams, args: readonly string[]) => void; onServer?: (server: Server) => void } = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "devin-wiring-")));
  t.after(hideHostPrograms());
  const fake = await prepareDevinFake(dir, `leg:${opts.scenario ?? "plain"}`);
  const path = join(dir, "programs"), user = join(dir, "user.json"), project = join(dir, "subswitch.config.json");
  const cache = opts.repository ? join(dir, "repo") : dir;
  const state = join(cache, "subswitch");
  if (opts.repository) { await mkdir(cache); await writeFile(join(cache, ".git"), "gitdir: test\n"); }
  if (!opts.missing) await symlink(fake.path, path);
  const commands: { file: string; args: readonly string[]; cwd: string; sessions?: string; child: ChildProcess }[] = [];
  let close: (() => Promise<void>) | undefined;
  t.after(async () => {
    try { await close?.(); }
    finally {
      for (const { child } of commands) if (!ended(child)) child.kill("SIGTERM");
      await rm(dir, { recursive: true, force: true });
    }
  });
  const writeUser = (devin: object | undefined) => writeFile(user, JSON.stringify({ providers: { devin, agy: {},
    codex: { authFile: join(dir, "absent.json") } }, limits: { maxBufferedBodyBytes: 1024 } }));
  await writeUser(opts.auto ? undefined : { enabled: opts.enabled ?? true, ...opts.settings });
  await writeFile(project, '{"logLevel":"error"}');
  const load = { cwd: dir, globalConfigPath: user, env: {} };
  const prepared = prepareConfigReload({ paths: resolveConfigCandidates(load).paths, load: parse => parse(load) });
  assert.ok(prepared.ok);
  const { config } = prepared.value.initial;
  let now = 0, port = 0, signedIn = opts.signIn ?? true;
  const logs: string[] = [], order: string[] = [];
  const consoleLogger = createConsoleLogger(config.logLevel, line => logs.push(line), false);
  const logger: typeof consoleLogger = { log: (level, event, fields) => { order.push(event); consoleLogger.log(level, event, fields); } };
  const built = buildTestDeps(config, logger, { providerDeps: { devin: {
    now: () => now, io: { home: dir, env: { PATH: path, XDG_CACHE_HOME: cache, XDG_DATA_HOME: join(dir, "data") },
      spawn: (file, args, { cwd, env }) => {
        order.push("spawn");
        opts.onSpawn?.({ dir, port, file, args, cwd, env });
        const child = fake.spawn(file, args, { cwd, env: { ...env, ...(signedIn ? {} : { XDG_DATA_HOME: join(dir, "empty-data") }) } });
        opts.onChild?.(child, args);
        const sessions = env["DEVIN_SESSIONS_DIR"];
        commands.push({ file, args, cwd, child, ...(sessions === undefined ? {} : { sessions }) });
        return child;
      } },
  } } });
  assert.ok(built.ok);
  const deps = built.value, check = deps.watchConfig(prepared.value, { monotonic: () => now });
  const server = createProxyServer(opts.unbound ? { ...deps, recordBoundPort: () => {} } : deps, check);
  opts.onServer?.(server);
  close = async () => {
    await deps.shutdownProviders();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  };
  assert.ok((await listenServer(server, 0, "127.0.0.1")).ok);
  const address = server.address();
  assert.ok(address && typeof address === "object");
  port = address.port;
  const send = (suffix: string, init?: RequestInit) => fetch(`http://127.0.0.1:${port}${suffix}`,
    { signal: AbortSignal.timeout(4_000), ...init });
  const advance = (ms: number) => { now += ms; };
  const post = (extra: object = {}, { count = false, id = `devin:${model}`, signal }: { count?: boolean; id?: string; signal?: AbortSignal } = {}) =>
    send(`/v1/messages${count ? "/count_tokens" : ""}`, { method: "POST", ...(signal === undefined ? {} : { signal }),
      body: JSON.stringify({ model: id, stream: false, max_tokens: 64, messages: [{ role: "user", content: "hello" }], ...extra }) });
  return { state, port, commands, logs, order, send, writeUser, load, project, check,
    binary: join(fake.path, "devin"), link: () => symlink(fake.path, path), advance, post, signIn: () => { signedIn = true; },
    handover: deps.disableCursorSweep, shutdown: deps.shutdownProviders,
    health: () => send("/__subswitch/health"),
    /** Post after the time at which the relay reads the config files again. */
    later: (...args: Parameters<typeof post>) => { advance(1000); return post(...args); },
  };
}
