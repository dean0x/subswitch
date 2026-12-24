import assert from "node:assert/strict";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { loadConfig } from "../../src/config.js";
import { createCursorLegCore } from "../../src/cursor-cli-leg.js";
import { CursorRegistry, registeredRunner } from "../../src/cursor-registry.js";
import type { CursorProcess, WorkspaceDir } from "../../src/cursor-runner.js";
import { err, ok } from "../../src/result.js";
import { createCursorHandlerView } from "../../src/cursor-cli-provider.js";
import { signedInProcess } from "../helpers/cursor-fake-agent.js";

const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const delayedProcess = (events: string[]): CursorProcess => {
  let finish = (): void => {};
  const exited: CursorProcess["exited"] = new Promise((resolve) => { finish = () => resolve(err("run_failed")); });
  let stopped = false;
  return {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: Promise.resolve(ok(Buffer.alloc(0))), exited,
    killGroup: () => {
      if (stopped) return;
      stopped = true;
      events.push("stop");
      setTimeout(() => { events.push("exit"); finish(); }, 2_400);
    },
  };
};

test("waits for a late stopped process exit before it records usage or removes the workspace", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const config = loadConfig({ configPath: "inline-test-config.json", globalConfigPath: false, env: {},
    readFile: () => JSON.stringify({ providers: { cursor: { requestTimeoutMs: 800 } } }) });
  assert.ok(config.ok);
  const events: string[] = [];
  const workspace = { cwd: "/state/workspace", configDir: "/state/config" } as WorkspaceDir;
  const registry = new CursorRegistry({ maxConcurrentRuns: 1, removeWorkspace: ({ cwd }) => { events.push(cwd); },
    conversations: { closeAll: () => {} }, usage: { flush: () => {} } });
  const provider = config.value.config.providers.cursor;
  const logger = { log: () => {} };
  const core = createCursorLegCore({
    provider, registry,
    runner: registeredRunner({ start: ({ kind }) => {
      if (kind === "status") return ok(signedInProcess());
      assert.equal(kind, "run");
      return ok(delayedProcess(events));
    } }, registry),
    workspaces: {
      create: async () => {
        assert.ok(registry.registerWorkspace(workspace).ok);
        return ok(workspace);
      },
      writeRunFiles: async () => ok(undefined), enable: async () => ok(undefined),
    },
    conversations: { acquire: () => err("history_mismatch"), insert: async () => false },
    preflight: { check: async () => ok(undefined) },
    usage: { record: ({ source, outcome }) => { events.push(`${source}:${outcome}`); } },
    logger,
  });
  const ready = Promise.resolve(ok(core));
  const leg = createCursorHandlerView({ startup: () => ready, isClosing: () => false, close: async () => {} }, provider, logger);
  const req = new IncomingMessage(new Socket());
  const res = new ServerResponse(req);
  const input = { model: "cursor:composer-2.5", max_tokens: 1024, messages: [{ role: "user", content: "fixture" }] };
  const handled = leg.handleMessages(req, res, Buffer.from(JSON.stringify(input)), input, "composer-2.5");
  await nextTurn();
  t.mock.timers.tick(800);
  await nextTurn();
  t.mock.timers.tick(2_399);
  await nextTurn();
  assert.deepEqual(events, ["stop"]);

  t.mock.timers.tick(1);
  await handled;
  assert.deepEqual(events, ["stop", "exit", "estimate:error", workspace.cwd]);
  assert.equal(res.statusCode, 504);
});
