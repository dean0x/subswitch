import { Duplex } from "node:stream";
import {
  classifyCursorHostMessage, cursorHostToParent, cursorParentToHost, type CursorHostToParent, type CursorParentToHost,
} from "./cursor-host-protocol.js";
import { createCursorRunQueue, type CursorHostLost, type CursorHostRun } from "./cursor-host-run.js";
import { PROVIDER_SHUTDOWN_MS } from "./provider-lifecycle.js";
import { err, ok, type Result } from "./result.js";

const CHANNEL_FD = 3;
const MAX_QUEUED_BYTES = 64 * 1024 * 1024;
const MINUTE_MS = 60_000;
const HEARTBEAT_MS = 5_000;
/** Kill the host before the relay stops its wait for the providers. */
const STOP_MS = PROVIDER_SHUTDOWN_MS - 250;
/** The relay limit for each operation. This includes the full wait for a cancel answer. */
export const CURSOR_HOST_DEADLINE_MS = {
  start: 30_000, create: 65_000, command: 10_000, cancel: 5_000, endAfterCancel: 10_000, close: 15_000,
  modelList: 35_000, login: 26 * MINUTE_MS, run: 24 * 60 * MINUTE_MS + 5 * MINUTE_MS, heartbeat: 15_000,
} as const;

export interface CursorHostClock {
  readonly now: () => number;
  readonly after: (ms: number, run: () => void) => () => void;
}

/** The parts of the child process that the client uses. A failed start can give a child with no pipes and no list of them. */
export interface CursorHostProcess {
  readonly stdio: readonly unknown[] | undefined;
  on(event: "error", run: () => void): unknown;
  once(event: "close", run: () => void): unknown;
  kill(signal: "SIGKILL"): boolean;
}

type Message<K extends CursorHostToParent["kind"]> = Extract<CursorHostToParent, { kind: K }>;
type Command<K extends CursorParentToHost["kind"]> = Extract<CursorParentToHost, { kind: K }>;
type Body<M> = M extends unknown ? Omit<M, "generation" | "operationId"> : never;
export type CursorHello = Pick<Command<"hello">, "auth" | "roots" | "store">;
export type CursorChatOptions = Pick<Command<"create">, "model" | "tools">;
export type CursorRunLimits = Command<"send">["limits"];
export type CursorSignInState = Message<"sign_in_state">["state"];
export type CursorModelList = Message<"model_list">["models"];
export type CursorLoginStatus = Message<"login_end">["status"];

/** Closed codes only. No text of the SDK is in a fault. */
export type CursorOperationFault =
  | Message<"start_fault">["code"] | Message<"operation_fault">["code"] | CursorHostLost
  /** The chat does not exist in the host in use. */
  | "chat_ended"
  /** The last run of the chat did not end yet. Wait for its end. */
  | "chat_busy"
  /** The channel can not carry the command. Nothing was sent. */
  | "message_refused";
type Answer<T> = Promise<Result<T, CursorOperationFault>>;

interface Operation {
  /** Return false if the message is not a valid answer to this operation. */
  accept(message: CursorHostToParent): boolean;
  lost(code: CursorHostLost): void;
}
interface ActiveRun {
  readonly operationId: number;
  readonly ended: Promise<unknown>;
  readonly limit: { set(ms: number): void };
  cancelled?: Promise<void>;
}
interface Chat { run: ActiveRun | undefined }

interface ConnectionDeps {
  readonly child: CursorHostProcess;
  readonly generation: number;
  /** The generation of the host in use. A reader of another generation discards its messages. */
  readonly currentGeneration: () => number;
  readonly clock: CursorHostClock;
  /** The host is of no use from now on. This call comes before the waiters settle. */
  readonly onEnd: () => void;
  /** The process is gone. */
  readonly onExit: () => void;
}

const ack = (message: CursorHostToParent): Result<void, never> | undefined => message.kind === "ack" ? ok(undefined) : undefined;

/** The channel to one host. Call this in the same turn as the start of the child, because its events do not wait. */
export const createCursorConnection = (deps: ConnectionDeps) => {
  const { child, generation, clock } = deps;
  const operations = new Map<number, Operation>();
  const chats = new Map<number, Chat>();
  let lastOperationId = 0;
  let ready = false;
  let over = false;
  let closing = false;
  let exited = (): void => {};
  const exit = new Promise<void>((resolve) => { exited = resolve; });
  const lostCode = (): CursorHostLost => closing ? "relay_shutting_down" : "host_stopped";

  /** End this host one time: forget it, settle each waiter, then kill it. */
  const end = (): void => {
    if (over) return;
    over = true;
    deps.onEnd();
    clearHeartbeat();
    beat.clear();
    for (const operation of [...operations.values()]) operation.lost(lostCode());
    operations.clear();
    chats.clear();
    channel?.destroy();
    child.kill("SIGKILL");
  };
  const timer = (expire: () => void) => {
    let stop = (): void => {};
    return { set(ms: number): void { stop(); stop = clock.after(ms, expire); }, clear(): void { stop(); } };
  };
  const expireBeat = timer(end);
  // Give the channel a turn to read an answer that was ready while the machine slept.
  const alive = timer(() => { expireBeat.set(0); });
  const clearHeartbeat = (): void => { alive.clear(); expireBeat.clear(); };

  // A failed start can have no pipes, so listen for its error first.
  child.on("error", () => { end(); deps.onExit(); exited(); });
  child.once("close", () => { end(); deps.onExit(); exited(); });
  const pipe = child.stdio?.[CHANNEL_FD];
  const channel = pipe instanceof Duplex ? pipe : undefined;

  const accept = (message: CursorHostToParent): void => {
    const verdict = classifyCursorHostMessage(
      deps.currentGeneration(), generation, { kind: "responses", lastOperationId, pending: operations }, message);
    if (verdict === "discard") return;
    if (verdict === "fault" || operations.get(message.operationId)?.accept(message) !== true) end();
  };
  const reader = cursorHostToParent.createReader();
  channel?.on("data", (chunk: Buffer) => { if (!over && !reader.push(chunk, accept).ok) end(); });
  // On shutdown the host closes the channel before it exits. Let it finish within the stop deadline.
  for (const event of ["end", "close"]) channel?.on(event, () => { if (!closing) end(); });
  channel?.on("error", end);

  /** Write one command. Each command has a higher operation ID than the last one. */
  const post = (body: Body<CursorParentToHost>, operation: Operation): Result<number, CursorHostLost | "message_refused"> => {
    if (over || channel === undefined || (closing && body.kind !== "shutdown")) return err(lostCode());
    const operationId = lastOperationId + 1;
    const line = cursorParentToHost.encode({ ...body, generation, operationId });
    if (!line.ok) return err("message_refused");
    if (channel.writableLength + line.value.length > MAX_QUEUED_BYTES) {
      end();
      return err(lostCode());
    }
    lastOperationId = operationId;
    operations.set(operationId, operation);
    channel.write(line.value);
    return ok(operationId);
  };

  /** Send one command and wait for its answer. The caller reads the answer, or gives "wait" for a message before it. */
  const request = <T>(
    body: Body<CursorParentToHost>, limitMs: number,
    read: (message: CursorHostToParent) => Result<T, CursorOperationFault> | "wait" | undefined,
  ): Answer<T> => new Promise((resolve) => {
    const limit = timer(end);
    limit.set(limitMs);
    const posted = post(body, {
      accept(message) {
        const answer = message.kind === "operation_fault" ? err(message.code) : read(message);
        if (answer === "wait") return true;
        if (answer === undefined) return false;
        limit.clear();
        operations.delete(message.operationId);
        resolve(answer);
        return true;
      },
      lost(code) { limit.clear(); resolve(err(code)); },
    });
    if (posted.ok) return;
    limit.clear();
    resolve(posted);
  });

  const beat = timer(() => {
    alive.set(CURSOR_HOST_DEADLINE_MS.heartbeat);
    const posted = post({ kind: "heartbeat" }, {
      accept({ kind, operationId }) {
        if (kind !== "heartbeat") return false;
        operations.delete(operationId);
        clearHeartbeat();
        if (!closing) beat.set(HEARTBEAT_MS);
        return true;
      },
      lost() {},
    });
    if (!posted.ok) end();
  });

  /** Cancel the run one time. The promise ends when the run is stopped. */
  const cancel = async (chat: number): Promise<void> => {
    const run = chats.get(chat)?.run;
    if (run === undefined) return;
    run.cancelled ??= (async () => {
      run.limit.set(CURSOR_HOST_DEADLINE_MS.endAfterCancel);
      const confirmed = await request({ kind: "cancel", chat, runOperationId: run.operationId }, CURSOR_HOST_DEADLINE_MS.cancel, ack);
      if (!confirmed.ok) await run.ended;
    })();
    return run.cancelled;
  };

  const send = (chat: number, prompt: string, limits: CursorRunLimits): Answer<CursorHostRun> => new Promise((resolve) => {
    const state = chats.get(chat);
    if (state === undefined) return resolve(err("chat_ended"));
    if (state.run !== undefined) return resolve(err("chat_busy"));
    const queue = createCursorRunQueue(() => { void cancel(chat); });
    const limit = timer(end);
    let started = false;
    const finish = (operationId: number): void => {
      limit.clear();
      operations.delete(operationId);
      state.run = undefined;
    };
    const posted = post({ kind: "send", chat, prompt, limits }, {
      accept(message) {
        const { kind, operationId } = message;
        if (started) {
          if (!("event" in message) || message.chat !== chat || !queue.accept(message)) return false;
          if (kind === "run_end" || kind === "run_fault") finish(operationId);
          return true;
        }
        if (kind === "ack") {
          started = true;
          // A cancel that came before this ack has a shorter limit.
          if (state.run?.cancelled === undefined) limit.set(CURSOR_HOST_DEADLINE_MS.run);
          resolve(ok(queue.run));
          return true;
        }
        if (kind !== "operation_fault") return false;
        finish(operationId);
        queue.finish({ kind: "run_fault", code: message.code });
        resolve(err(message.code));
        return true;
      },
      lost(code) {
        limit.clear();
        queue.finish({ kind: "run_fault", code });
        resolve(err(code));
      },
    });
    if (!posted.ok) return resolve(posted);
    state.run = { operationId: posted.value, ended: queue.run.ended, limit };
    limit.set(CURSOR_HOST_DEADLINE_MS.command);
  });

  return {
    /** Wait for ready. The key is only in this one command. */
    async start(hello: CursorHello): Answer<void> {
      const started = await request({ kind: "hello", ...hello }, CURSOR_HOST_DEADLINE_MS.start, (message) => {
        if (message.kind === "start_fault") return err(message.code);
        if (message.kind !== "ready") return undefined;
        ready = true;
        if (!closing) beat.set(HEARTBEAT_MS);
        return ok(undefined);
      });
      if (!started.ok) end();
      return !started.ok && started.error === "host_stopped" ? err("host_start_failed") : started;
    },
    async create(chat: number, { model, tools }: CursorChatOptions): Answer<number> {
      return request({ kind: "create", chat, model, tools }, CURSOR_HOST_DEADLINE_MS.create, (message) => {
        if (message.kind !== "ack") return undefined;
        chats.set(chat, { run: undefined });
        return ok(chat);
      });
    },
    has: (chat: number): boolean => !closing && chats.has(chat),
    async check(chat: number): Answer<void> {
      if (!chats.has(chat)) return err("chat_ended");
      return request({ kind: "check", chat }, CURSOR_HOST_DEADLINE_MS.command, (message) => {
        if (message.kind !== "chat_state") return undefined;
        return message.current ? ok(undefined) : err("chat_ended");
      });
    },
    send,
    async answer(chat: number, call: number, result: Command<"answer">["result"]): Answer<void> {
      if (!chats.has(chat)) return err("chat_ended");
      return request({ kind: "answer", chat, call, result }, CURSOR_HOST_DEADLINE_MS.command, ack);
    },
    cancel,
    /** The chat takes no new run from now on. The promise ends when the host removed it. */
    async close(chat: number): Promise<void> {
      if (!chats.has(chat)) return;
      const cancelled = cancel(chat);
      chats.delete(chat);
      await cancelled;
      await request({ kind: "close", chat }, CURSOR_HOST_DEADLINE_MS.close, ack);
    },
    signInState: (): Answer<CursorSignInState> => request({ kind: "sign_in_state" }, CURSOR_HOST_DEADLINE_MS.command,
      (message) => message.kind === "sign_in_state" ? ok(message.state) : undefined),
    modelList: (): Answer<CursorModelList> => request({ kind: "model_list" }, CURSOR_HOST_DEADLINE_MS.modelList,
      (message) => message.kind === "model_list" ? ok(message.models) : undefined),
    login: (showUrl: (url: string) => void): Answer<CursorLoginStatus> => request({ kind: "login" }, CURSOR_HOST_DEADLINE_MS.login, (message) => {
      if (message.kind === "login_end") return ok(message.status);
      if (message.kind !== "login_url") return undefined;
      showUrl(message.url);
      return "wait";
    }),
    /** Call this one time. The host cancels its runs and settles their waiters. A host that does not stop in time is killed. */
    stop(): Promise<void> {
      closing = true;
      clearHeartbeat();
      beat.clear();
      const limit = timer(() => { end(); exited(); });
      limit.set(STOP_MS);
      void exit.then(limit.clear);
      if (!ready || !post({ kind: "shutdown" }, { accept: ({ kind }) => kind === "ack", lost() {} }).ok) end();
      return exit;
    },
  };
};
export type CursorConnection = ReturnType<typeof createCursorConnection>;
