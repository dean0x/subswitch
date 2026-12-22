import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { z } from "zod";
import { loadConfig } from "../../src/config.js";
import type { CursorArgv } from "../../src/cursor-runner.js";
import { cursorUsageRecordSchema } from "../../src/cursor-usage.js";
import { err, ok } from "../../src/result.js";
import { createProxyServer, listenServer, liveCursorDeps } from "../../src/server.js";
import { assistant, CHAT_ID, init, result } from "../fixtures/cursor-events.js";
import { writeFakeCursorAgent, type FakeCursorScenario } from "./cursor-fake-agent.js";
import { buildTestDeps } from "./server-deps.js";
import { startFakeUpstream } from "../integration/fake-upstreams.js";

export const model = "cursor:composer-2.5";
export const system = "Respond with fixture data.";
export const tools = ["alpha", "beta", "late"].map((name) => ({ name, input_schema: { type: "object" } }));
export const user = (content: unknown) => ({ role: "user", content });
export const request = (prompt: string) => ({ model, max_tokens: 1024, system, tools, messages: [user(prompt)] });
export const textBlock = (text: string) => ({ type: "text", text });
export const success = (text: string, sessionId = CHAT_ID) => ({ sessionId, events: [init, assistant(text), result] });
export const errorBody = (type: string, message: string) => ({ type: "error", error: { type, message } });
export const issue = async (response: Response, status: number, type: string, message: string) => {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("x-should-retry"), "false");
  assert.deepEqual(await response.json(), errorBody(type, message));
};
export const runFailedText = "Cursor CLI run failed. Cursor can refuse a run, for example at a usage limit. Check your Cursor account.";
export const runFailed = (response: Response) => issue(response, 502, "api_error", runFailedText);
const messageSchema = z.object({ id: z.string(), content: z.array(z.looseObject({ type: z.string(),
  name: z.string().optional(), id: z.string().optional() })), usage: z.unknown(), stop_reason: z.string() });
export const messageOf = async (response: Response) => messageSchema.parse(await response.json());

export const fixture = async (t: TestContext, scenario: FakeCursorScenario, overrides: Record<string, unknown> = {},
  files: { readonly missingEntry?: boolean; readonly unsafeState?: boolean; readonly staleWorkspace?: boolean;
    readonly allowPrepare?: () => Promise<boolean>; readonly onSnapshot?: () => void;
    readonly kimi?: Readonly<{ enabled: boolean }>; readonly auto?: boolean; readonly gemini?: Readonly<{ enabled: boolean }>; readonly authFallbacks?: Readonly<Record<string, { readonly claudeModel: string }>> } = {}) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "cursor-leg-")));
  const cleanup: (() => Promise<void>)[] = [() => rm(home, { recursive: true, force: true, maxRetries: 3 })];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
  });
  const binary = await writeFakeCursorAgent(home, scenario);
  const cache = join(home, "cache");
  const stateDir = join(cache, "subswitch");
  const entryPath = join(home, "cursor-mcp.js");
  if (!files.missingEntry) await writeFile(entryPath, "// Mock entry for the fake agent.\n");
  if (files.unsafeState) await mkdir(stateDir, { recursive: true, mode: 0o755 });
  const upstream = await startFakeUpstream((_req, res) => res.end("upstream"));
  t.after(() => upstream.close());
  const forms: CursorArgv[] = [];
  const preparedPorts: number[] = [];
  const logs: unknown[] = [];
  const makeRelay = (port?: number) => {
    const parse = (cursor: Record<string, unknown> | undefined, notEnabled?: string) => {
      const parsed = loadConfig({ configPath: "inline-test-config.json", globalConfigPath: false, env: {},
        readFile: () => JSON.stringify({ port, anthropic: { baseUrl: upstream.url }, hints: { notEnabled },
          authFallbacks: files.authFallbacks, providers: { cursor, kimi: files.kimi, gemini: files.gemini, codex: { authFile: join(home, "absent.json") } } }) });
      assert.ok(parsed.ok);
      return parsed.value;
    };
    let previousFile = parse(files.auto ? undefined : overrides);
    const deps = buildTestDeps(previousFile.config, { log: (_level, event, fields) => logs.push({ event, fields }) }, {
      providerDeps: { cursor: { prepare: async (port: number) => {
        preparedPorts.push(port);
        if (files.allowPrepare !== undefined && !await files.allowPrepare()) return err("state_folder");
        const ready = await liveCursorDeps({ binaryPath: binary, port }, { XDG_CACHE_HOME: cache, HOME: home }, home);
        if (!ready.ok) return ready;
        if (files.staleWorkspace) {
          const stale = "00000000-0000-4000-8000-000000000099";
          for (const root of ["cursor", "cursor-config"]) {
            await mkdir(join(stateDir, root, String(port), stale), { recursive: true, mode: 0o700 });
            await mkdir(join(stateDir, root, String(port === 3131 ? 3132 : 3131), stale), { recursive: true, mode: 0o700 });
          }
        }
        return ok({ stateDir, entryPath, runnerFor: () => ({ start: (form: CursorArgv) => {
          forms.push(form);
          return ready.value.runner.start(form);
        } }) });
      } } },
    });
    assert.ok(deps.ok);
    let snapshot = deps.value.initialSnapshot;
    const server = createProxyServer(deps.value, () => { files.onSnapshot?.(); return snapshot; });
    const reload = (cursor: Record<string, unknown> | undefined, notEnabled?: string) => {
      const candidate = parse(cursor, notEnabled);
      const next = deps.value.buildReloadSnapshot(candidate, previousFile, snapshot);
      assert.ok(next.ok);
      snapshot = next.value;
      previousFile = candidate;
      return snapshot;
    };
    return { server, reload, handler: deps.value.providers.cursor };
  };
  const relay = makeRelay();
  const listened = await listenServer(relay.server, 0, "127.0.0.1");
  assert.ok(listened.ok);
  const address = relay.server.address();
  assert.ok(address !== null && typeof address === "object");
  const port = address.port;
  cleanup.push(async () => {
    await relay.handler.close?.();
    await new Promise<void>((resolve) => {
      relay.server.close(() => resolve());
      relay.server.closeAllConnections();
    });
  });
  const post = (body: unknown, path = "/v1/messages", signal = AbortSignal.timeout(7000)) => fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal,
  });
  const workspaces = () => readdir(join(stateDir, "cursor", String(port)));
  const siblingWorkspaces = () => readdir(join(stateDir, "cursor", port === 3131 ? "3132" : "3131"));
  const configs = () => readdir(join(stateDir, "cursor-config", String(port)));
  const trace = async (): Promise<readonly { readonly kind: string; readonly pid: number; readonly cwd: string; readonly stdin: string;
    readonly configDir: string; readonly hasAgents: boolean }[]> =>
    (await readFile(join(home, "trace.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  const setScenario = (next: FakeCursorScenario) => writeFile(join(home, "scenario.json"), JSON.stringify(next));
  const usage = async () => {
    await relay.handler.close?.();
    const data = await readFile(join(stateDir, "cursor-usage", String(port), "cursor-usage.jsonl"), "utf8");
    return data.trim().split("\n").map((line) => cursorUsageRecordSchema.parse(JSON.parse(line)));
  };
  return { ...relay, makeRelay, post, forms, preparedPorts, logs, workspaces, siblingWorkspaces, configs, upstream, trace,
    setScenario, usage, port };
};

export const signInStderr = "You are not logged in.\nFAKE-CURSOR-STDERR";
