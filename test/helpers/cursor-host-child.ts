import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import type { Duplex } from "node:stream";
import { join } from "node:path";
import type { TestContext } from "node:test";
import {
  cursorHostToParent, cursorParentToHost, type CursorChannelAuth, type CursorHostToParent, type CursorParentToHost,
} from "../../src/cursor-host-protocol.js";
import { cleanUp } from "./clean-up.js";
import type { FakeSdkInstall } from "./cursor-fake-sdk.js";

export const HOST_KEY = "fixture-key-0123456789";
export const MODEL = { id: "grok-4.7", params: [{ id: "fast", value: "false" }] };
export const READ_TOOL = { name: "read", description: "Read a file", inputSchema: { type: "object" } };
const WAIT_MS = 2_000;
/** The host stops itself 2.5 s after a reason to stop. */
const EXIT_MS = 4_000;

type Kind = CursorHostToParent["kind"];
type Message<K extends Kind> = Extract<CursorHostToParent, { kind: K }>;
type Body<M> = M extends unknown ? Omit<M, "generation" | "operationId"> : never;
export type HostCommand = Body<Exclude<CursorParentToHost, { kind: "hello" }>>;

export interface HostOptions {
  readonly auth?: CursorChannelAuth;
  readonly roots?: readonly string[];
  /** Settings of the fake SDK. */
  readonly sdk?: Readonly<Record<string, unknown>>;
  readonly env?: Readonly<Record<string, string>>;
  /** Change the private folders before the host starts. */
  readonly prepare?: (folders: HostFolders) => void;
  /** Do not send hello. */
  readonly silent?: boolean;
}
export interface HostFolders {
  readonly home: string;
  readonly cwd: string;
  readonly store: string;
  readonly path: string;
}

/**
 * Start the host as the relay will: only the channel, an empty PATH and private folders. The test keeps the outputs.
 * The end of the test kills the host. A caller with no test context must kill it.
 */
export const startHost = (t: Pick<TestContext, "after"> | undefined, install: FakeSdkInstall, options: HostOptions = {}) => {
  const base = mkdtempSync(join(install.base, "state-"));
  const folders: HostFolders = { home: join(base, "home"), cwd: join(base, "cwd"), store: join(base, "store"), path: join(base, "path") };
  for (const folder of Object.values(folders)) mkdirSync(folder, { mode: 0o700 });
  options.prepare?.(folders);
  const child = spawn(process.execPath, [install.entry], {
    cwd: folders.cwd, stdio: ["ignore", "pipe", "pipe", "pipe"],
    env: {
      HOME: folders.home, PATH: folders.path, NODE_V8_COVERAGE: undefined,
      FAKE_CURSOR_SDK: JSON.stringify(options.sdk ?? {}), ...options.env,
    },
  });
  if (t !== undefined) cleanUp(t, () => { child.kill("SIGKILL"); });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream?.on("data", (chunk: Buffer) => { output += chunk.toString().slice(0, 4096); });
  // The type of a fourth pipe has no write form.
  const channel = child.stdio[3] as Duplex;
  channel.on("error", () => {});

  const messages: CursorHostToParent[] = [];
  let raw = "";
  const waiters = new Set<() => void>();
  const wake = (): void => { for (const waiter of waiters) waiter(); };
  let exited = false;
  const reader = cursorHostToParent.createReader();
  channel.on("data", (chunk: Buffer) => {
    if (raw.length < 1024 * 1024) raw += chunk.toString();
    reader.push(chunk, (message) => { messages.push(message); });
    wake();
  });
  const closed = new Promise<number | null>((resolve) => {
    child.once("close", (code) => { exited = true; wake(); resolve(code); });
  });

  /** Wait for the end of the host. A host that goes on gives a short text. */
  const waitForExit = async (): Promise<number | null | "still running"> => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<"still running">((resolve) => { timer = setTimeout(() => resolve("still running"), EXIT_MS); });
    return Promise.race([closed, late]).finally(() => clearTimeout(timer));
  };

  /** Wait for the first message that fits. A wrong end of the wait gives a short text. */
  const find = async (label: string, fits: (message: CursorHostToParent) => boolean): Promise<CursorHostToParent> => {
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      const found = messages.find(fits);
      if (found !== undefined) return found;
      const left = deadline - Date.now();
      if (exited || left <= 0) {
        const seen = messages.slice(-8).map((message) => "code" in message ? `${message.kind}:${message.code}` : message.kind).join(" ");
        throw new Error(`The host ${exited ? "ended" : "did not answer"} before ${label}. Last messages: ${seen}`);
      }
      await new Promise<void>((resolve) => {
        const done = (): void => { clearTimeout(timer); waiters.delete(done); resolve(); };
        const timer = setTimeout(done, left);
        waiters.add(done);
      });
    }
  };

  let operationId = 0;
  const write = (message: CursorParentToHost): number => {
    const line = cursorParentToHost.encode(message);
    if (!line.ok) throw new Error(`The test message is not valid: ${line.error}`);
    channel.write(line.value);
    return message.operationId;
  };
  const send = (command: HostCommand): number => write({ generation: 1, operationId: ++operationId, ...command });
  /** Wait for an answer to an operation. A fault that the test does not expect ends the wait. */
  const wait = async <K extends Kind>(operation: number, ...kinds: readonly K[]): Promise<Message<K>> => {
    const isWanted = (message: CursorHostToParent): message is Message<K> => kinds.some((kind) => kind === message.kind);
    const label = kinds.join(" or ");
    const found = await find(label, (message) => message.operationId === operation && (isWanted(message) || message.kind.endsWith("_fault")));
    if (!isWanted(found)) throw new Error(`The host sent ${"code" in found ? found.code : found.kind} in place of ${label}`);
    return found;
  };
  if (options.silent !== true) {
    write({ generation: 1, operationId: ++operationId, kind: "hello", store: folders.store,
      roots: [...options.roots ?? install.roots], auth: options.auth ?? { source: "env", key: HOST_KEY } });
  }

  const rows = (): readonly { readonly kind: string; readonly value: unknown }[] => {
    const file = join(folders.cwd, "sdk-record.jsonl");
    return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
  };

  let chats = 0;
  return {
    folders, channel, messages, send, wait,
    get exit() { return waitForExit(); },
    kill: (signal: NodeJS.Signals) => child.kill(signal),
    output: () => output,
    raw: () => raw,
    ready: async () => { await wait(1, "ready"); },
    /** Create a chat, and return its handle. */
    chat: async (tools = [READ_TOOL], model = MODEL): Promise<number> => {
      const chat = ++chats;
      await wait(send({ kind: "create", chat, model, tools }), "ack");
      return chat;
    },
    /** Start a run of the fake SDK with a list of steps. */
    run: (chat: number, ...steps: readonly (readonly [string, ...unknown[]])[]): number =>
      send({ kind: "send", chat, prompt: JSON.stringify(steps), limits: { maxSteps: 256, maxOutputTokens: 1000 } }),
    end: (run: number) => wait(run, "run_end", "run_fault"),
    text: (run: number): string => messages.flatMap((message) =>
      message.kind === "text_delta" && message.operationId === run ? [message.text] : []).join(""),
    events: (run: number) => messages.filter((message) => message.operationId === run && "event" in message),
    /** Read what the fake SDK wrote in the working folder. */
    records: (kind: string): readonly unknown[] => rows().filter((row) => row.kind === kind).map((row) => row.value),
    order: (kinds: readonly string[]): readonly string[] => rows().map(({ kind }) => kind).filter((kind) => kinds.includes(kind)),
  };
};
export type HostChild = ReturnType<typeof startHost>;

export const STORED_KEY = randomBytes(16).toString("hex");

/** Write a stored sign-in in the form of SDK 1.6.1. */
export const storedSignIn = (fields: Readonly<Record<string, unknown>> = {}) => ({
  version: 1, backendUrl: "https://api2.cursor.sh", apiKey: STORED_KEY, apiKeyExpiresAtMs: Date.now() + 86_400_000,
  createdAtMs: 1, email: "person@example.test", ...fields,
});
export const writeSignIn = (home: string, fields: Readonly<Record<string, unknown>> = {}, mode = 0o600): string => {
  const folder = join(home, ".cursor/sdk");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = join(folder, "auth.json");
  writeFileSync(file, JSON.stringify(storedSignIn(fields)), { mode });
  return file;
};
