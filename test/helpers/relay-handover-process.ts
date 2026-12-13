import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { rm, writeFile } from "node:fs/promises";
import { request, type IncomingMessage } from "node:http";
import { Server } from "node:net";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { loadConfig } from "../../src/config.js";
import { createRelayHandover, HandoverChildMessageSchema, handoverNow, stageHandoverPublication, startRelayDrain,
  type HandoverChild } from "../../src/relay-handover.js";
import { createRelayNonce, publishRelayRecord, readHandoverRequest, readRelayRecordForOwner,
  writeHandoverRequest } from "../../src/relay-record.js";
import { actionControlPath, actionDirectory, publishActionControl } from "../../src/routing/action-control.js";
import { err, ok } from "../../src/result.js";
import { createProxyServer, listenServer, type ProviderDepsById } from "../../src/server.js";
import { SUBSWITCH_VERSION } from "../../src/version.js";
import { buildTestDeps } from "./server-deps.js";
import { CLI_ENTRY, cliChildCommand, cliChildFolders, cliChildFoldersAt } from "./cli-child.js";

export { CLI_ENTRY as cli };
export const WAIT_MS = 3500;
export const loopback = "127.0.0.1";

export function assertRelayUpstream(baseUrl: string): void {
  const upstream = URL.parse(baseUrl);
  assert.ok(upstream?.protocol === "http:" && upstream.hostname === loopback && Number(upstream.port) > 0 &&
    upstream.origin === baseUrl, "Relay tests require an HTTP loopback upstream");
}

export function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

export async function bounded<T>(promise: Promise<T>, label: string, ms = WAIT_MS): Promise<T> {
  const timer = new AbortController();
  try {
    return await Promise.race([promise, delay(ms, undefined, { signal: timer.signal }).then(() => assert.fail(label))]);
  } finally { timer.abort(); }
}

export async function until(predicate: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < WAIT_MS / 10; i++) {
    if (predicate()) return;
    await delay(10);
  }
  assert.fail(label);
}

export function launch(t: TestContext, home: string, entry: string, args: string[], ipc = true, shortDrain = false) {
  const preload = shortDrain ? ["--import", import.meta.resolve("./relay-handover-child-clock.ts")] : [];
  const command = cliChildCommand(cliChildFoldersAt(home), args, { env: {
    SUBSWITCH_CONFIG: join(home, "subswitch.config.json"), SUBSWITCH_LIMIT_RECORDING: "0", SUBSWITCH_MANAGED_BY: "detach",
  } });
  const entryIndex = command.args.indexOf(CLI_ENTRY);
  assert.ok(entryIndex !== -1);
  command.args.splice(entryIndex, 1, ...preload, entry);
  const child = spawn(command.file, command.args, { cwd: command.cwd, env: command.env,
    stdio: ["ignore", "ignore", "pipe", ipc ? "ipc" : "ignore"] });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-2048); });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
    child.once("error", reject);
  });
  void exited.catch(() => {});
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await bounded(exited, "relay process did not exit");
  });
  return { child, exited, stderr: () => stderr };
}

export async function scratchHome(t: TestContext) {
  const { home } = await cliChildFolders();
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 3 }));
  return home;
}

export function boundPort(server: Server): number {
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return address.port;
}

export async function freePort(): Promise<number> {
  const server = new Server();
  assert.ok((await listenServer(server, 0, loopback)).ok);
  const port = boundPort(server);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

export function get(port: number, path = "/__subswitch/health", signal = AbortSignal.timeout(WAIT_MS)): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    request({ host: loopback, port, path, agent: false, signal }, resolve)
      .on("error", reject).end();
  });
}

export async function bodyOf(response: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of response) chunks.push(Buffer.from(chunk));
  assert.equal(response.complete, true);
  return Buffer.concat(chunks).toString();
}

function asHandoverChild(child: ChildProcess, pid: number, onMessage: (raw: unknown) => boolean): HandoverChild {
  return {
    pid, isConnected: () => child.connected,
    observe(observer) {
      const receive = (value: unknown) => { if (onMessage(value)) observer.message(value); };
      child.on("message", receive).on("disconnect", observer.lost).on("exit", observer.exit);
      return () => { child.off("message", receive).off("disconnect", observer.lost).off("exit", observer.exit); };
    },
    send(message, handle) { child.send(message, handle, () => {}); },
    disconnect() { if (child.connected) child.disconnect(); },
    unref() {},
    kill() { child.kill("SIGKILL"); },
  };
}

// Only the fake Cursor binary and the loopback HTTP fixture can handle test traffic.
const FixtureConfig = z.strictObject({
  configVersion: z.literal(2).optional(),
  anthropic: z.strictObject({ baseUrl: z.string() }),
  providers: z.strictObject({ cursor: z.strictObject({ enabled: z.literal(true), binaryPath: z.string() }) }).optional(),
});

export async function handoverFixture(t: TestContext, options: {
  home: string;
  config: Record<string, unknown>;
  cursor?: ProviderDepsById["cursor"];
  childEntry?: string;
  invalidChildConfig?: boolean;
  dropListening?: boolean;
  listenMs?: number;
  holdCommit?: boolean;
}) {
  const { home } = options;
  const configPath = join(home, "subswitch.config.json");
  const config = FixtureConfig.parse(options.config);
  assertRelayUpstream(config.anthropic.baseUrl);
  const text = JSON.stringify(config);
  const parsed = loadConfig({ globalConfigPath: false, configPath, env: {}, readFile: () => text });
  assert.ok(parsed.ok);
  await writeFile(configPath, options.invalidChildConfig ? "not JSON" : text, { mode: 0o600 });
  const deps = buildTestDeps(parsed.value.config, undefined,
    options.cursor === undefined ? {} : { providerDeps: { cursor: options.cursor } });
  assert.ok(deps.ok);
  const nonce = createRelayNonce();
  const server = createProxyServer({ ...deps.value, identity: { pid: process.pid, nonce } });
  t.after(async () => {
    server.destroyConnections();
    server.close();
    await deps.value.shutdownProviders();
  });
  assert.ok((await listenServer(server, 0, loopback)).ok);
  const port = boundPort(server);
  const published = await publishRelayRecord(port, home, nonce);
  assert.ok(published.ok);
  const actionsDirectory = actionDirectory(home);
  const capability = deps.value.sharedRouting?.actions.capability;
  if (capability !== undefined) await publishActionControl(port, capability, actionsDirectory);

  const exited = deferred<number>();
  const ready = deferred<void>();
  const restored = deferred<void>();
  const timers = new Set<NodeJS.Timeout>();
  t.after(() => { for (const timer of timers) clearTimeout(timer); restored.resolve(); });
  const clock = {
    now: handoverNow,
    after(ms: number, run: () => void) {
      const timer = setTimeout(() => { timers.delete(timer); run(); }, ms === 8000 ? options.listenMs ?? ms : Math.min(ms, WAIT_MS));
      timers.add(timer);
      return () => { timers.delete(timer); clearTimeout(timer); };
    },
  };
  let launched: ReturnType<typeof launch> | undefined;
  const old = createRelayHandover({ owner: published.value, listener: server, clock,
    readRequest: () => readHandoverRequest(port, home, process.pid, nonce),
    spawn: (request) => {
      launched = launch(t, home, request.entry, ["serve", "--port", String(port), "--takeover"], true, options.holdCommit);
      const pid = launched.child.pid;
      assert.ok(pid !== undefined);
      return ok(asHandoverChild(launched.child, pid, (raw) => {
        const message = HandoverChildMessageSchema.safeParse(raw);
        if (message.success && message.data.type === "listening") { ready.resolve(); return options.dropListening !== true; }
        return true;
      }));
    },
    disableCursorSweep: deps.value.disableCursorSweep,
    stage: async (next, nextCapability) => {
      if (options.holdCommit) {
        // The stop test aborts before commit. Never stage a late write after the home is gone.
        await bounded(restored.promise, "the held handover did not abort").catch(() => undefined);
        return err("unsafe_path");
      }
      return stageHandoverPublication(home, published.value, next,
        capability === undefined ? undefined : { pid: process.pid, capability }, nextCapability, actionsDirectory);
    },
    drain: () => startRelayDrain({ clock, server,
      async finish() { server.closeUpstreamConnections(); await deps.value.shutdownProviders(); },
      logDeadline: () => assert.fail("old relay exceeded its test drain bound"), exit: exited.resolve }),
    log: (event) => { if (event === "handover_aborted" || event === "handover_child_exited") restored.resolve(); },
  });
  function record() {
    const current = readRelayRecordForOwner(port, home);
    assert.ok(current.ok && current.value !== undefined);
    return current.value;
  }
  return { home, port, old, exited: exited.promise, ready: ready.promise, restored: restored.promise, record, nonce,
    control: actionControlPath(port, actionsDirectory),
    stopOldAdmission: () => server.stopAccepting(() => {}),
    async start() {
      assert.ok((await writeHandoverRequest(port, home, { targetPid: process.pid, nonce, requesterPid: process.pid,
        requestedAt: new Date().toISOString(), expectedVersion: SUBSWITCH_VERSION, execPath: process.execPath,
        entry: options.childEntry ?? CLI_ENTRY })).ok);
      old.start();
      const next = launched;
      assert.ok(next !== undefined);
      return next;
    },
  };
}
