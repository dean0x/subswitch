import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { rm, writeFile } from "node:fs/promises";
import { request, type IncomingMessage } from "node:http";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { Server } from "node:net";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { loadConfig } from "../../src/config.js";
import { createRelayHandover, HandoverChildMessageSchema, HandoverParentMessageSchema, handoverNow, stageHandoverPublication, startRelayDrain,
  type HandoverChild } from "../../src/relay-handover.js";
import { createRelayNonce, publishRelayRecord, readHandoverRequest, readRelayRecordForOwner,
  writeHandoverRequest } from "../../src/relay-record.js";
import { actionControlPath, actionDirectory, publishActionControl } from "../../src/routing/action-control.js";
import { err, ok } from "../../src/result.js";
import { createProxyServer, listenServer, type ProviderDepsById } from "../../src/server.js";
import { SUBSWITCH_VERSION } from "../../src/version.js";
import { cleanUp } from "./clean-up.js";
import { buildTestDeps } from "./server-deps.js";
import { CLI_ENTRY, cliChildCommand, cliChildFolders, cliChildFoldersAt } from "./cli-child.js";
import type { FakeSdkServeInstall } from "./cursor-fake-sdk.js";
import { HOST_KEY } from "./cursor-host-child.js";
import { reserveTestPort } from "./test-port.js";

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

export function launch(t: TestContext, home: string, entry: string, args: string[], ipc = true, options: {
  readonly shortDrain?: boolean;
  readonly mode?: "foreground" | "detach" | "launchd";
  readonly pair?: "before commit" | "after commit";
  /** The entry is the program of this install. It can start its SDK host, with the fixture key. */
  readonly install?: FakeSdkServeInstall;
} = {}) {
  const preload = options.shortDrain === true ? ["--import", import.meta.resolve("./relay-handover-child-clock.ts")] : [];
  if (options.pair !== undefined) preload.push("--import", import.meta.url);
  const mode = options.mode ?? "detach";
  const env = { SUBSWITCH_CONFIG: join(home, "subswitch.config.json"), SUBSWITCH_LIMIT_RECORDING: "0",
    SUBSWITCH_MANAGED_BY: mode === "foreground" ? undefined : mode, SUBSWITCH_TEST_RELAY_PAIR: options.pair,
    ...(options.install === undefined ? {} : { CURSOR_API_KEY: HOST_KEY }) };
  const folders = cliChildFoldersAt(home);
  const command = cliChildCommand(folders, args, { env,
    ...(options.install === undefined ? {} : { allowNodeArgs: [options.install.entry] }) });
  const entryIndex = command.args.indexOf(CLI_ENTRY);
  assert.ok(entryIndex !== -1);
  command.args.splice(entryIndex, 1, ...preload, entry);
  const childEnv = options.pair === undefined ? command.env : cliChildCommand(folders, args, { env,
    allowNodeArgs: [...command.args.slice(0, entryIndex + preload.length + 1), ...args, "--takeover"],
  }).env;
  const child = spawn(command.file, command.args, { cwd: command.cwd, env: childEnv,
    stdio: ["ignore", "ignore", "pipe", ipc ? "ipc" : "ignore"] });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-8192); });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
    child.once("error", reject);
  });
  void exited.catch(() => {});
  const events = new Set<string>();
  const replacementExited = deferred<unknown>();
  child.on("message", (event: unknown) => {
    if (typeof event === "string") events.add(event);
    else replacementExited.resolve(event);
  });
  cleanUp(t, async () => {
    try {
      if (options.pair !== undefined && child.connected) {
        child.send("kill replacement", () => {});
        await bounded(replacementExited.promise, "old relay did not reap the replacement");
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await bounded(exited, "relay process did not exit");
    }
  });
  return { child, exited, stderr: () => stderr, events, replacementExited: replacementExited.promise };
}

// Preload the same fixture in the real relay processes. Gate only the IPC transport.
function controlPair(mode: string): void {
  if (process.argv.includes("--takeover")) {
    process.emit = new Proxy(process.emit, {
      apply(emit, self, args: unknown[]) {
        const handled = Reflect.apply(emit, self, args);
        // Observe the real handler without adding a signal listener to the replacement.
        if (args[0] === "SIGTERM" && handled) process.stderr.write("fixture: SIGTERM received\n");
        return handled;
      },
    });
    return;
  }
  const api: typeof import("node:child_process") = createRequire(import.meta.url)("node:child_process");
  let replacement: ChildProcess | undefined;
  let release: (() => void) | undefined;
  let reaped = false;
  const notify = (event: string | { code: number | null; signal: NodeJS.Signals | null }) =>
    process.send?.(event, () => {});
  const start = api.spawn;
  api.spawn = new Proxy(start, {
    apply(spawn, self, args: unknown[]) {
      const next: ChildProcess = Reflect.apply(spawn, self, args);
      replacement = next;
      next.once("exit", (code, signal) => { reaped = true; notify({ code, signal }); });
      next.once("error", () => { reaped = true; notify({ code: null, signal: null }); });
      if (mode !== "before commit") return next;
      next.emit = new Proxy(next.emit, {
        apply(emit, receiver, message: unknown[]) {
          const received = HandoverChildMessageSchema.safeParse(message[1]);
          if (message[0] === "message" && received.success && received.data.type === "listening") {
            release = () => { Reflect.apply(emit, receiver, message); };
            notify("replacement listening");
            return true;
          }
          return Reflect.apply(emit, receiver, message);
        },
      });
      next.send = new Proxy(next.send, {
        apply(send, receiver, message: unknown[]) {
          const sent = HandoverParentMessageSchema.safeParse(message[0]);
          if (sent.success && sent.data.type === "abort") {
            release = () => { Reflect.apply(send, receiver, message); };
            notify("replacement abort held");
            return true;
          }
          return Reflect.apply(send, receiver, message);
        },
      });
      return next;
    },
  });
  syncBuiltinESMExports();
  process.on("message", (command: unknown) => {
    if (command === "release") {
      const resume = release;
      release = undefined;
      resume?.();
    } else if (command === "stop replacement" && !reaped) replacement?.kill("SIGTERM");
    else if (command === "kill replacement") {
      if (replacement === undefined) notify({ code: null, signal: null });
      else if (!reaped) replacement.kill("SIGKILL");
    }
  });
  process.on("SIGTERM", () => setImmediate(() => notify("old SIGTERM received")));
  process.once("exit", () => { if (!reaped) replacement?.kill("SIGKILL"); });
}

const pairMode = process.env["SUBSWITCH_TEST_RELAY_PAIR"];
if (pairMode === "before commit" || pairMode === "after commit") controlPair(pairMode);

export async function scratchHome(t: TestContext) {
  const { home } = await cliChildFolders();
  cleanUp(t, () => rm(home, { recursive: true, force: true, maxRetries: 3 }));
  return home;
}

export async function liveRelayPair(t: TestContext, config: { anthropic: { baseUrl: string } },
  pair: "before commit" | "after commit") {
  const home = await scratchHome(t);
  const { port, release } = await reserveTestPort();
  assertRelayUpstream(config.anthropic.baseUrl);
  await writeFile(join(home, "subswitch.config.json"), JSON.stringify(config), { mode: 0o600 });
  const old = launch(t, home, CLI_ENTRY, ["serve", "--port", String(port)], true, { mode: "foreground", pair });
  cleanUp(t, release);
  await until(() => old.stderr().includes("subswitch ready"), "old relay did not start");
  const current = readRelayRecordForOwner(port, home);
  assert.ok(current.ok && current.value !== undefined && current.value.pid === old.child.pid);
  const owner = current.value;
  return { ...old, home, port, owner,
    async restart() {
      assert.ok((await writeHandoverRequest(port, home, { targetPid: owner.pid, nonce: owner.nonce,
        requesterPid: process.pid, requestedAt: new Date().toISOString(), expectedVersion: SUBSWITCH_VERSION,
        execPath: process.execPath, entry: CLI_ENTRY })).ok);
      assert.equal(old.child.kill("SIGUSR2"), true);
    },
    async waitFor(event: string) {
      await until(() => old.events.has(event), `old relay did not report ${event}`);
    },
    command(command: "release" | "stop replacement") {
      old.child.send(command, () => {});
    },
  };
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

// Only the fake Cursor SDK and the loopback HTTP fixture can handle test traffic.
const FixtureConfig = z.strictObject({
  configVersion: z.literal(2).optional(),
  anthropic: z.strictObject({ baseUrl: z.string() }),
  providers: z.strictObject({ cursor: z.strictObject({ enabled: z.literal(true) }).optional(),
    ollama: z.strictObject({ address: z.string() }).optional() }).optional(),
});

export async function handoverFixture(t: TestContext, options: {
  home: string;
  config: Record<string, unknown>;
  /** The Cursor deps of the old relay, and the install that serves the new one. */
  cursor?: { readonly deps: ProviderDepsById["cursor"]; readonly install: FakeSdkServeInstall };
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
    options.cursor === undefined ? {} : { providerDeps: { cursor: options.cursor.deps } });
  assert.ok(deps.ok);
  const nonce = createRelayNonce();
  const server = createProxyServer({ ...deps.value, identity: { pid: process.pid, nonce } });
  cleanUp(t, async () => {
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
  cleanUp(t, () => { for (const timer of timers) clearTimeout(timer); restored.resolve(); });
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
      launched = launch(t, home, request.entry, ["serve", "--port", String(port), "--takeover"], true, {
        ...(options.holdCommit === true ? { shortDrain: true } : {}),
        ...(options.cursor === undefined ? {} : { install: options.cursor.install }),
      });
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
        entry: options.childEntry ?? options.cursor?.install.cli ?? CLI_ENTRY })).ok);
      old.start();
      const next = launched;
      assert.ok(next !== undefined);
      return next;
    },
  };
}
