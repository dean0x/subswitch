import type { CursorAuthFault } from "./cursor-auth.js";
import { CURSOR_START_RETRY_DELAY_MS } from "./cursor-errors.js";
import {
  createCursorConnection, type CursorChatOptions, type CursorConnection, type CursorHello, type CursorHostClock,
  type CursorHostProcess, type CursorLoginStatus, type CursorModelList, type CursorOperationFault, type CursorRunLimits, type CursorSignInState,
} from "./cursor-host-connection.js";
import type { CursorFolderFault, CursorHostFolders } from "./cursor-host-folders.js";
import type { CursorHostRun } from "./cursor-host-run.js";
import type { CursorParentToHost } from "./cursor-host-protocol.js";
import { err, ok, type Result } from "./result.js";

export type CursorHostFault = CursorOperationFault | CursorAuthFault | CursorFolderFault;
type Answer<T> = Promise<Result<T, CursorHostFault>>;
type ToolResult = Extract<CursorParentToHost, { kind: "answer" }>["result"];

/**
 * One SDK host for all chats. The first request that needs the host starts it, and a stopped host starts again
 * with the next one. Each chat ends with its host. A chat number is never used again.
 */
export interface CursorHost {
  create(options: CursorChatOptions): Answer<number>;
  /** Tell if the chat still has a local host connection. This does not check the sign-in. */
  has?(chat: number): boolean;
  /** Check before a new turn that the sign-in of the chat is still there. The answer is a fault after a sign-out or a new sign-in. */
  check(chat: number): Answer<void>;
  /** Start a run. Read its events with next(). A chat has one run at a time. */
  send(chat: number, prompt: string, limits: CursorRunLimits): Answer<CursorHostRun>;
  answer(chat: number, call: number, result: ToolResult): Answer<void>;
  /** The promise ends when the run is stopped. Its end can come later. */
  cancel(chat: number): Promise<void>;
  /** Cancel the run and remove the chat. */
  close(chat: number): Promise<void>;
  signInState(): Answer<CursorSignInState>;
  modelList(): Answer<CursorModelList>;
  /** Sign in without the present key or sign-in, because a bad one must not stop the new one. */
  login(showUrl: (url: string) => void): Answer<CursorLoginStatus>;
  /** Stop the host, and refuse each later request. */
  stop(): Promise<void>;
}

export interface CursorHostPlace {
  readonly folders: CursorHostFolders;
  readonly roots: CursorHello["roots"];
}

export interface CursorHostDeps {
  /** Find the SDK, and make the folders of a new host. */
  readonly prepare: () => Promise<Result<CursorHostPlace, CursorHostFault>>;
  readonly auth: () => Result<CursorHello["auth"], CursorAuthFault>;
  readonly spawn: (folders: CursorHostFolders) => CursorHostProcess;
  /** Remove the store of a host that is gone. */
  readonly release: (folders: CursorHostFolders) => void;
  readonly clock: CursorHostClock;
}

const shuttingDown = err("relay_shutting_down" as const);
const chatEnded = err("chat_ended" as const);

export const createCursorHost = (deps: CursorHostDeps): CursorHost => {
  const { clock } = deps;
  let generation = 0;
  let lastChat = 0;
  let connection: CursorConnection | undefined;
  /** The last host, also after its end, because its process and its store can still be there. */
  let last: CursorConnection | undefined;
  let starting: Answer<CursorConnection> | undefined;
  let refused: { readonly fault: CursorHostFault; readonly until: number } | undefined;
  let stopping: Promise<void> | undefined;

  const launch = async (auth: CursorHello["auth"]): Answer<CursorConnection> => {
    const place = await deps.prepare();
    if (!place.ok) return place;
    const { folders, roots } = place.value;
    const release = (): void => deps.release(folders);
    if (stopping !== undefined) {
      release();
      return shuttingDown;
    }
    let child: CursorHostProcess;
    try { child = deps.spawn(folders); } catch {
      release();
      return err("host_start_failed");
    }
    const opened = createCursorConnection({
      child, clock, generation: ++generation, currentGeneration: () => generation, onExit: release,
      onEnd: () => { connection = undefined; },
    });
    connection = last = opened;
    const started = await opened.start({ roots, store: folders.store, auth });
    return started.ok ? ok(opened) : started;
  };

  /** Requests at the same time share one start. A start fault is the answer to each request until the retry time. */
  const connect = async (auth: CursorHello["auth"]): Answer<CursorConnection> => {
    if (stopping !== undefined) return shuttingDown;
    if (starting !== undefined) return starting;
    if (connection !== undefined) return ok(connection);
    if (refused !== undefined && clock.now() < refused.until) return err(refused.fault);
    starting = launch(auth).then((started) => {
      starting = undefined;
      if (!started.ok) refused = { fault: started.error, until: clock.now() + CURSOR_START_RETRY_DELAY_MS };
      return started;
    });
    return starting;
  };
  const withHost = async <T>(auth: CursorHello["auth"], use: (host: CursorConnection) => Answer<T>): Answer<T> => {
    const host = await connect(auth);
    return host.ok ? use(host.value) : host;
  };
  /** Check the sign-in for each request. With no key, no host starts. */
  const withSignIn = async <T>(use: (host: CursorConnection) => Answer<T>): Answer<T> => {
    const auth = deps.auth();
    return auth.ok ? withHost(auth.value, use) : auth;
  };

  return {
    create: (options) => withSignIn((host) => host.create(++lastChat, options)),
    has: (chat) => connection?.has(chat) === true,
    async check(chat) {
      const auth = deps.auth();
      return auth.ok ? connection?.check(chat) ?? chatEnded : auth;
    },
    send: async (chat, prompt, limits) => connection?.send(chat, prompt, limits) ?? chatEnded,
    answer: async (chat, call, result) => connection?.answer(chat, call, result) ?? chatEnded,
    cancel: async (chat) => connection?.cancel(chat),
    close: async (chat) => connection?.close(chat),
    modelList: () => withSignIn((host) => host.modelList()),
    async signInState() {
      const auth = deps.auth();
      if (!auth.ok) return auth.error === "signed_out" ? ok({ source: "signed_out" }) : auth;
      return withHost(auth.value, (host) => host.signInState());
    },
    login: (showUrl) => withHost({ source: "none" }, (host) => host.login(showUrl)),
    stop: () => stopping ??= last?.stop() ?? Promise.resolve(),
  };
};
