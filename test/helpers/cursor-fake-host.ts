import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import { createCursorHost, type CursorHostDeps, type CursorHostFault } from "../../src/cursor-host.js";
import type { CursorHostClock } from "../../src/cursor-host-connection.js";
import { prepareCursorHostFolders, type CursorHostFolders } from "../../src/cursor-host-folders.js";
import { cursorHostToParent, cursorParentToHost, type CursorHostToParent, type CursorParentToHost } from "../../src/cursor-host-protocol.js";
import { err, ok, type Result } from "../../src/result.js";
import type { CursorSdkDeps } from "../../src/server.js";
import { MODEL, READ_TOOL } from "./cursor-host-child.js";

export const FIXTURE_KEY = randomBytes(16).toString("hex");
export const COUNTS = { input: 100, output: 10, cacheRead: 40, cacheWrite: 5 };
type Body<M> = M extends unknown ? Omit<M, "generation" | "operationId"> : never;
type Kind = CursorParentToHost["kind"];

/** Let the channel and all promises settle. */
export const settle = async (): Promise<void> => {
  for (let i = 0; i < 12; i++) await new Promise((resolve) => { setImmediate(resolve); });
};

const createClock = () => {
  let now = 1_000;
  let timers: { readonly at: number; readonly run: () => void }[] = [];
  const clock: CursorHostClock = {
    now: () => now,
    after: (ms, run) => {
      const timer = { at: now + ms, run };
      timers.push(timer);
      return () => { timers = timers.filter((other) => other !== timer); };
    },
  };
  return {
    clock, pending: () => timers.length,
    /** The time to the last timer. */
    longest: () => Math.max(0, ...timers.map(({ at }) => at - now)),
    /** Run all overdue timers before the channel reads its next message. */
    async jump(ms: number): Promise<void> {
      now += ms;
      const due = timers.filter(({ at }) => at <= now).sort((a, b) => a.at - b.at);
      for (const next of due) {
        if (!timers.includes(next)) continue;
        timers = timers.filter((other) => other !== next);
        next.run();
      }
      await settle();
    },
    /** Run each timer at its own time, and let its messages arrive before the next one. */
    async advance(ms: number): Promise<void> {
      const target = now + ms;
      for (let i = 0; i < 1_000; i++) {
        const next = timers.filter(({ at }) => at <= target).sort((a, b) => a.at - b.at)[0];
        if (next === undefined) break;
        now = next.at;
        timers = timers.filter((other) => other !== next);
        next.run();
        await settle();
      }
      now = target;
    },
  };
};

/** One fake child process. It answers each command as a good host does, unless the test mutes the command. */
const createChild = (folders: CursorHostFolders, muted: ReadonlySet<Kind>, play: () => readonly object[]) => {
  const [near, far] = duplexPair();
  const events = new EventEmitter();
  const commands: CursorParentToHost[] = [];
  const lastEvent = new Map<number, number>();
  let kills = 0;
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    far.end();
    events.emit("close");
  };
  const write = (...messages: readonly CursorHostToParent[]): void => {
    const lines = messages.map((message) => {
      const line = cursorHostToParent.encode(message);
      if (!line.ok) throw new Error(`The fake message is not valid: ${line.error}`);
      return line.value;
    });
    if (!far.writableEnded && !far.destroyed) far.write(Buffer.concat(lines));
  };
  const last = <K extends Kind>(kind: K): Extract<CursorParentToHost, { kind: K }> => {
    const found = commands.findLast((command): command is Extract<CursorParentToHost, { kind: K }> => command.kind === kind);
    if (found === undefined) throw new Error(`No ${kind} came`);
    return found;
  };
  const reply = (to: CursorParentToHost, body: Body<CursorHostToParent>): void =>
    write({ generation: to.generation, operationId: to.operationId, ...body });
  /** Send events of the last run of a chat. */
  const emit = (chat: number, ...bodies: readonly object[]): void => {
    const run = commands.findLast((command) => command.kind === "send" && command.chat === chat);
    if (run === undefined) throw new Error("No run came");
    write(...bodies.map((body) => {
      const event = (lastEvent.get(run.operationId) ?? 0) + 1;
      lastEvent.set(run.operationId, event);
      return { generation: run.generation, operationId: run.operationId, chat, event, ...body } as CursorHostToParent;
    }));
  };
  const respond = (command: CursorParentToHost): void => {
    if (muted.has(command.kind)) return;
    switch (command.kind) {
      case "hello": return reply(command, { kind: "ready" });
      case "heartbeat": return reply(command, { kind: "heartbeat" });
      case "model_list": return reply(command, { kind: "model_list", models: [{ id: "grok-4.7", name: "Grok 4.7" }] });
      case "sign_in_state": return reply(command, { kind: "sign_in_state", state: { source: "stored", expiresAtMs: 5 } });
      case "check": return reply(command, { kind: "chat_state", current: true });
      case "login":
        reply(command, { kind: "login_url", url: "https://sign-in.example.test/login" });
        return reply(command, { kind: "login_end", status: "success" });
      case "cancel":
        reply(command, { kind: "ack" });
        return emit(command.chat, { kind: "run_end", outcome: "cancelled", counts: COUNTS });
      case "shutdown":
        reply(command, { kind: "ack" });
        return close();
      case "send":
        reply(command, { kind: "ack" });
        return emit(command.chat, ...play());
      default: return reply(command, { kind: "ack" });
    }
  };
  const reader = cursorParentToHost.createReader();
  far.on("error", () => {});
  far.on("data", (chunk: Buffer) => {
    // A pipe never gives an answer in the turn of the command.
    setImmediate(() => { reader.push(chunk, (command) => { commands.push(command); respond(command); }); });
  });
  return {
    folders, commands, write, last, reply, emit, close,
    raw: (bytes: string) => { far.write(bytes); },
    /** End the channel, but not the process. */
    hangUp: () => { far.end(); },
    fail: () => events.emit("error"),
    kinds: () => commands.map(({ kind }) => kind).filter((kind) => kind !== "heartbeat"),
    kills: () => kills,
    process: Object.assign(events, {
      stdio: [null, null, null, near] as readonly unknown[],
      kill: () => {
        kills++;
        setImmediate(close);
        return true;
      },
    }),
  };
};
export type FakeHostChild = ReturnType<typeof createChild>;

interface FakeOptions extends Partial<Pick<CursorHostDeps, "auth" | "prepare" | "spawn">> {
  readonly mute?: readonly Kind[];
  /** Give the events of the next run. With no such function, the test sends them. */
  readonly play?: () => readonly object[];
}

/** The host client with fake children, folders and time. */
export const createFakeHost = (options: FakeOptions = {}) => {
  const time = createClock();
  const muted = new Set(options.mute);
  const children: FakeHostChild[] = [];
  const released: string[] = [];
  let places = 0;
  const host = createCursorHost({
    auth: () => ok({ source: "env", key: FIXTURE_KEY }),
    prepare: async () => ok({
      roots: ["/fixture/node_modules"],
      folders: { home: "/fixture/home", cwd: "/fixture/cwd", path: "/fixture/path", store: `/fixture/store/${++places}` },
    }),
    release: ({ store }) => { released.push(store); },
    clock: time.clock,
    ...options,
    spawn: (folders) => {
      const child = createChild(folders, muted, options.play ?? (() => []));
      children.push(child);
      return options.spawn?.(folders) ?? child.process;
    },
  });
  const child = (index = children.length - 1): FakeHostChild => {
    const found = children[index];
    if (found === undefined) throw new Error("No host started");
    return found;
  };
  return {
    ...time, host, children, child, muted, released, places: () => places,
    chat: async (): Promise<number> => valueOf(await host.create({ model: MODEL, tools: [READ_TOOL] })),
    run: async (chat: number) => valueOf(await host.send(chat, "prompt", { maxSteps: 256, maxOutputTokens: 1000 })),
  };
};

/** The provider deps of a relay with this host. A relay makes one host client, at its first start. */
export const fakeCursorDeps = ({ host, clock }: Pick<ReturnType<typeof createFakeHost>, "host" | "clock">, stateDir = "/unused-fixture"): CursorSdkDeps =>
  ({ createHost: () => host, stateDir, clock });
/** The provider deps of a relay that finds no SDK. */
export const missingCursorSdkDeps = (): CursorSdkDeps => fakeCursorDeps(createFakeHost({ prepare: async () => err("sdk_missing") }));
/** The provider deps of a relay that makes its real folders in the cache folder, and then finds no SDK. */
export const cursorFolderDeps = (cache: string, beforeFolders: () => Promise<void> | void = () => {}): CursorSdkDeps => ({
  createHost: ({ scope, sweep }) => createFakeHost({ prepare: async () => {
    await beforeFolders();
    const folders = await prepareCursorHostFolders({ XDG_CACHE_HOME: cache }, cache, { scope, sweep });
    return folders.ok ? err("sdk_missing") : folders;
  } }).host,
  stateDir: join(cache, "subswitch"), clock: createClock().clock,
});
/** One folder of an old run store and one of each earlier Cursor folder. Only a permitted sweep removes them. */
export const sweptCursorFolders = (cache: string, port: number): readonly string[] =>
  [["cursor-sdk", String(port), "store"], ["cursor", String(port)], ["cursor-config", String(port)]]
    .map((parts) => join(cache, "subswitch", ...parts, "11111111-1111-4111-8111-111111111111"));

export const valueOf = <T>(result: Result<T, CursorHostFault>): T => {
  if (!result.ok) throw new Error(`The host client gave ${result.error}`);
  return result.value;
};
/** A short code for a comparison. Never compare a full result, because it can hold a large text. */
export const codeOf = (result: Result<unknown, CursorHostFault>): string => result.ok ? "ok" : result.error;
