import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { prepareAgyWorkspaces } from "../../src/agy-workspace.js";
import { loadConfig } from "../../src/config.js";
import { cursorModelLookups } from "../../src/cursor-models.js";
import { err, ok } from "../../src/result.js";
import { createCursorLeg, createCursorView } from "../../src/cursor-leg.js";
import { cursorRestartSettings } from "../../src/cursor-profile.js";
import { createProxyServer, listenServer } from "../../src/server.js";
import { fakeAgy } from "./agy-fake-acp.js";
import { buildTestDeps } from "./server-deps.js";

const readProfile = (agy: object | undefined) => {
  const loaded = loadConfig({ configPath: "/fixture/config.json", env: {}, globalConfigPath: false,
    readFile: () => JSON.stringify({ providers: { agy } }) });
  assert.ok(loaded.ok);
  return loaded.value;
};

export const agyRequest = (text = "hello", stream = true) => ({ model: "agy:neon", max_tokens: 100, stream,
  messages: [{ role: "user", content: text }] });

const workspaceOptions = (entryPath = "/mock/hook.js", nodePath = "/mock/node") => ({
  entryPath, nodePath,
  fileFs: { uid: 100, realpath: (path: string) => path, checkExecutable: () => {},
    lstat: (path: string) => ({ uid: 100, mode: 0o755, isFile: () => path === entryPath || path === nodePath,
      isDirectory: () => path !== entryPath && path !== nodePath }) },
});

export const agyRelayFixture = async (t: TestContext, scenario: Parameters<typeof fakeAgy>[1],
  { initial = {}, failFirstStart = false, env, prefix = "subswitch-agy-relay-", onCursorBilling }: {
    initial?: object | false; failFirstStart?: boolean; env?: NodeJS.ProcessEnv; prefix?: string; onCursorBilling?: () => void;
  } = {}) => {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const fake = fakeAgy(dir, scenario, env);
  let file = readProfile(initial === false ? undefined : initial);
  let now = 0;
  let starts = 0;
  const prepares: string[] = [];
  const events: string[] = [];
  const logs: string[] = [];
  const refusedStoreCalls: string[] = [];
  const built = buildTestDeps(file.config, { log: (level, event, fields) => {
    events.push(event);
    logs.push(JSON.stringify({ level, event, fields }));
  } }, { refusedStoreCalls, providerDeps: { agy: {
    now: () => now,
    prepare: async (port: number, binaryPath?: string, sweep?: () => boolean) => {
      prepares.push(binaryPath ?? "default");
      const files = scenario?.hookEntry === undefined ? workspaceOptions() : workspaceOptions(scenario.hookEntry, realpathSync(process.execPath));
      const ready = await prepareAgyWorkspaces(dir, port, { ...files, ...(sweep === undefined ? {} : { sweep }) });
      if (!ready.ok) return err(ready.error.code);
      return ok({ stateDir: dir, workspaces: ready.value, runner: { start: async (...args: Parameters<typeof fake.runner.start>) => {
        if (++starts === 1 && failFirstStart) return err("start_failed" as const);
        return fake.runner.start(...args);
      } } });
    },
  } } });
  assert.ok(built.ok);
  const deps = built.value;
  let current = deps.initialSnapshot;
  if (onCursorBilling !== undefined) {
    const settings = file.config.providers.cursor;
    const logger = { log: () => {} };
    const leg = createCursorLeg({ settings: cursorRestartSettings(settings), pingIntervalMs: 1_000, clock: { now: () => 0, after: () => () => {} },
      logger, host: () => err("host_start_failed"), onStart: () => {}, recordUsage: () => {} });
    const cursor = createCursorView({ leg: () => leg, isClosing: () => false, close: leg.close, logger, catalog: {
      ...cursorModelLookups, billing: (id) => {
        onCursorBilling();
        return cursorModelLookups.billing(id);
      },
    } }, settings);
    current = { ...current, providers: { ...current.providers, cursor } };
  }
  const server = createProxyServer(deps, () => current);
  t.after(async () => {
    await deps.shutdownProviders();
    fake.stop();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true });
  });
  const listen = await listenServer(server, 0, "127.0.0.1");
  assert.ok(listen.ok);
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const { port } = address;
  const url = `http://127.0.0.1:${port}`;
  return { dir, port, events, logs, prepares, refusedStoreCalls, get starts() { return starts; },
    advance: (ms: number) => { now += ms; },
    health: () => fetch(`${url}/__subswitch/health`, { signal: AbortSignal.timeout(3000) }),
    post: (body: object, suffix = "") => fetch(`${url}/v1/messages${suffix}`,
      { method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(5000) }),
    reload: (agy: object | undefined) => {
      const next = readProfile(agy);
      const result = deps.buildReloadSnapshot(next, file, current);
      assert.ok(result.ok);
      current = result.value;
      file = next;
    },
    disableSweep: deps.disableCursorSweep, shutdown: deps.shutdownProviders, trace: () => readFile(join(dir, "trace.jsonl"), "utf8"),
  };
};
