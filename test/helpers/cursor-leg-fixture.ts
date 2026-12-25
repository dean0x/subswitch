import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { loadConfig } from "../../src/config.js";
import { createCursorHost } from "../../src/cursor-host.js";
import type { CursorParentToHost } from "../../src/cursor-host-protocol.js";
import { cursorUsageRecordSchema } from "../../src/cursor-usage.js";
import { ok } from "../../src/result.js";
import { createProxyServer, listenServer, liveCursorHostDeps, type CursorSdkDeps } from "../../src/server.js";
import { startFakeUpstream } from "../integration/fake-upstreams.js";
import { cleanUp } from "./clean-up.js";
import { createFakeHost, settle } from "./cursor-fake-host.js";
import type { FakeSdkInstall } from "./cursor-fake-sdk.js";
import { HOST_KEY } from "./cursor-host-child.js";
import { buildTestDeps } from "./server-deps.js";

export const model = "cursor:composer-2.5";
export const system = "Respond with fixture data.";
export const tools = ["alpha", "beta", "late"].map((name) => ({ name, input_schema: { type: "object" } }));
export const user = (content: unknown) => ({ role: "user", content });
export const request = (prompt: string) => ({ model, max_tokens: 1024, system, tools, messages: [user(prompt)] as object[] });
export const textBlock = (text: string) => ({ type: "text", text });
export const errorBody = (type: string, message: string) => ({ type: "error", error: { type, message } });
export const issue = async (response: Response, status: number, type: string, message: string) => {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("x-should-retry"), "false");
  assert.deepEqual(await response.json(), errorBody(type, message));
};
const messageSchema = z.object({ id: z.string(), content: z.array(z.looseObject({ type: z.string(),
  name: z.string().optional(), id: z.string().optional() })), usage: z.unknown(), stop_reason: z.string() });
export const messageOf = async (response: Response) => messageSchema.parse(await response.json());
export type Message = z.infer<typeof messageSchema>;

/** Host events of one run, in the form of the private channel. */
export const say = (text: string) => ({ kind: "text_delta", text });
export const END = { kind: "run_end", outcome: "completed" };
export const fault = (code: string) => ({ kind: "run_fault", code });

/** The next request of a conversation. */
export const follow = <B extends { readonly messages: readonly object[] }>(body: B, { content }: Pick<Message, "content">, next: unknown) =>
  ({ ...body, messages: [...body.messages, { role: "assistant", content }, user(next)] });
export const resultFor = ({ id }: { readonly id?: string | undefined }, content: unknown, isError?: boolean) =>
  ({ type: "tool_result", tool_use_id: id, content, ...(isError === undefined ? {} : { is_error: isError }) });

/** Wait for a real event of the relay. The host clock of the test does not move. */
export const until = async (label: string, done: () => boolean): Promise<void> => {
  for (let i = 0; i < 1_500; i++) {
    if (done()) return;
    await delay(2);
  }
  throw new Error(`The test did not see ${label}`);
};

interface RelayOptions {
  /** The providers.cursor block. Give null for a config with no such block. */
  readonly cursor?: Record<string, unknown> | null;
  readonly providers?: Record<string, unknown>;
  readonly authFallbacks?: Readonly<Record<string, { readonly claudeModel: string }>>;
  readonly onSnapshot?: () => void;
  /** Change the scratch home before the relay starts. */
  readonly prepare?: (home: string) => Promise<unknown>;
}

/** The real relay with the given Cursor deps. Its other providers have a local address or no sign-in. */
const startRelay = async (t: TestContext, { cursor = {}, providers = {}, authFallbacks, onSnapshot, prepare }: RelayOptions,
  depsFor: (home: string) => CursorSdkDeps) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "cursor-leg-")));
  cleanUp(t, () => rm(home, { recursive: true, force: true, maxRetries: 3 }));
  const upstream = await startFakeUpstream((_req, res) => res.end("upstream"));
  cleanUp(t, () => upstream.close());
  await prepare?.(home);
  const { createHost, ...rest } = depsFor(home);
  await mkdir(rest.stateDir, { recursive: true, mode: 0o700 });
  const hosts: Parameters<CursorSdkDeps["createHost"]>[0][] = [];
  const logs: unknown[] = [];
  const parse = (block: Record<string, unknown> | null, notEnabled?: string) => {
    const parsed = loadConfig({ configPath: "inline-test-config.json", globalConfigPath: false, env: {},
      readFile: () => JSON.stringify({ anthropic: { baseUrl: upstream.url }, hints: { notEnabled }, authFallbacks,
        providers: { ...providers, ...(block === null ? {} : { cursor: block }), codex: { authFile: join(home, "absent.json") } } }) });
    if (!parsed.ok) throw new Error("The test config is not valid");
    return parsed.value;
  };
  let previousFile = parse(cursor);
  const deps = buildTestDeps(previousFile.config, { log: (_level, event, fields) => logs.push({ event, fields }) }, {
    providerDeps: { cursor: { ...rest, createHost: (options) => { hosts.push(options); return createHost(options); } } },
  });
  if (!deps.ok) throw new Error(deps.error);
  let snapshot = deps.value.initialSnapshot;
  const server = createProxyServer(deps.value, () => { onSnapshot?.(); return snapshot; });
  const listened = await listenServer(server, 0, "127.0.0.1");
  assert.ok(listened.ok);
  cleanUp(t, async () => {
    await deps.value.shutdownProviders();
    await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
  });
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const { port } = address;
  const handler = deps.value.providers.cursor;
  const post = (body: unknown, path = "/v1/messages", signal = AbortSignal.timeout(7000)) => fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal,
  });
  const reload = (block: Record<string, unknown> | null, notEnabled?: string) => {
    const candidate = parse(block, notEnabled);
    const next = deps.value.buildReloadSnapshot(candidate, previousFile, snapshot);
    if (!next.ok) throw new Error(next.error);
    snapshot = next.value;
    previousFile = candidate;
    return snapshot;
  };
  /** Close the route, and read the usage file. */
  const usage = async () => {
    await handler.close?.();
    const data = await readFile(join(rest.stateDir, "cursor-usage", String(port), "cursor-usage.jsonl"), "utf8");
    return data.trim().split("\n").map((line) => cursorUsageRecordSchema.parse(JSON.parse(line)));
  };
  const events = () => logs.map((row) => (row as { readonly event: string }).event);
  return { server, port, stateDir: rest.stateDir, upstream, logs, events, hosts, handler, post, reload, usage };
};

type Kind = CursorParentToHost["kind"];

/** The relay with a fake host process and fake time. Only the test moves the time and sends the events of a run. */
export const fixture = async (t: TestContext, options: RelayOptions = {}, fake = createFakeHost()) => {
  const relay = await startRelay(t, options, (home) => ({
    createHost: () => fake.host, stateDir: join(home, "subswitch"), clock: fake.clock,
  }));
  const commands = <K extends Kind>(kind: K) => fake.children.flatMap((child) =>
    child.commands.filter((command): command is Extract<CursorParentToHost, { kind: K }> => command.kind === kind));
  const count = (kind: Kind): number => commands(kind).length;
  const emit = async (chat: number, ...events: readonly object[]): Promise<void> => {
    fake.child().emit(chat, ...events);
    await settle();
  };
  /** Send a request, wait until the host gets the command, and send these events of the run. */
  const after = async (kind: "send" | "answer", body: unknown, events: readonly object[], signal?: AbortSignal) => {
    const before = count(kind);
    let status: number | undefined;
    const reply = relay.post(body, undefined, signal);
    void reply.then((response) => { status = response.status; }, () => {});
    await until(`the command ${kind}`, () => count(kind) > before || status !== undefined);
    if (count(kind) === before) throw new Error(`The relay gave the status ${String(status)} with no ${kind}`);
    await settle();
    const chat = commands(kind).at(-1)?.chat ?? 0;
    if (events.length > 0) await emit(chat, ...events);
    return { reply, chat };
  };
  /** Start a run, or give tool results to a held run. The run can stay open. */
  const start = (body: unknown, ...events: readonly object[]) => after("send", body, events);
  const answer = (body: unknown, ...events: readonly object[]) => after("answer", body, events);
  /** Close the call window, and read the reply with the tool calls. */
  const held = async ({ reply, chat }: Awaited<ReturnType<typeof after>>) => {
    await fake.advance(150);
    const response = await reply;
    assert.equal(response.status, 200);
    const message = await messageOf(response);
    assert.equal(message.stop_reason, "tool_use");
    return { message, chat };
  };
  return {
    ...relay, fake, commands, count, emit, start, answer, after,
    run: async (body: unknown, ...events: readonly object[]) => (await start(body, ...events)).reply,
    resume: async (body: unknown, ...events: readonly object[]) => (await answer(body, ...events)).reply,
    hold: async (body: unknown, ...events: readonly object[]) => held(await start(body, ...events)),
    holdNext: async (body: unknown, ...events: readonly object[]) => held(await answer(body, ...events)),
    models: () => commands("create").map(({ model: { id, params } }) => [id, ...params.map((param) => `${param.id}=${param.value}`)].join(" ")),
    prompts: () => commands("send").map(({ prompt }) => prompt),
  };
};
export type CursorRelay = Awaited<ReturnType<typeof fixture>>;

/** The live deps with the host of this install, a key in the env and a private state folder. The end of the test kills each host. */
export const realHostDeps = (t: TestContext, install: FakeSdkInstall, home: string, cacheHome: string, key: string | null = HOST_KEY) => {
  const children: ChildProcess[] = [];
  cleanUp(t, () => { for (const child of children) child.kill("SIGKILL"); });
  const env = { ...process.env, XDG_CACHE_HOME: cacheHome, CURSOR_API_KEY: key ?? undefined };
  const deps: CursorSdkDeps = {
    clock: liveCursorHostDeps({ scope: "commands", sweep: () => false, modelCatalog: "[]" }).clock, stateDir: join(cacheHome, "subswitch"),
    createHost: (options) => {
      const live = liveCursorHostDeps({ ...options, env, home, hostEntry: install.entry,
        locate: () => ok({ root: install.roots[0] ?? "", entryUrl: pathToFileURL(install.entry), version: "1.6.1" }) });
      return createCursorHost({ ...live, spawn: (folders) => {
        const child = live.spawn(folders) as ChildProcess;
        children.push(child);
        return child;
      } });
    },
  };
  return { deps, children };
};

/** The relay with the real host process, the real client and the fake SDK. The text of the last message is the list of steps. */
export const realHostFixture = async (t: TestContext, install: FakeSdkInstall, options: RelayOptions & { readonly signedOut?: boolean } = {}) => {
  let children: readonly ChildProcess[] = [];
  const relay = await startRelay(t, options, (home) => {
    const host = realHostDeps(t, install, home, join(home, "cache"), options.signedOut ? null : HOST_KEY);
    children = host.children;
    return host.deps;
  });
  /** Read what the fake SDK got. */
  const records = async (kind: string): Promise<readonly unknown[]> => {
    const file = join(relay.stateDir, "cursor-sdk", String(relay.port), "cwd/sdk-record.jsonl");
    return (await readFile(file, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as { kind: string; value: unknown })
      .flatMap((row) => row.kind === kind ? [row.value] : []);
  };
  return { ...relay, children, records };
};
export const script = (...steps: readonly (readonly [string, ...unknown[]])[]): string => JSON.stringify(steps);
