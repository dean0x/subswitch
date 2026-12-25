import { lstatSync, readdirSync } from "node:fs";
import { Socket } from "node:net";
import { homedir, userInfo } from "node:os";
import { isAbsolute } from "node:path";
import { blockPrograms } from "./cursor-program-block.js";
import {
  classifyCursorHostMessage, cursorHostToParent, cursorParentToHost, type CursorHostToParent, type CursorParentToHost,
} from "./cursor-host-protocol.js";
import { createCursorCommands, type CursorCommands } from "./cursor-sdk-commands.js";
import { loadCursorSdk } from "./cursor-sdk-loader.js";
import { readCursorSignIn } from "./cursor-sdk-sign-in.js";
import { sweepCursorStores } from "./cursor-sdk-stores.js";
import { isPrivateFolder } from "./routing/state-dir.js";

/** The entry of the child process that holds the SDK. The relay starts it with a private channel on this descriptor. */
const CHANNEL_FD = 3;
const MAX_QUEUED_BYTES = 16 * 1024 * 1024;
/** The relay kills a host that does not stop in 3 s. */
const SHUTDOWN_MS = 2_500;

type Hello = Extract<CursorParentToHost, { kind: "hello" }>;
type StartFault = Extract<CursorHostToParent, { kind: "start_fault" }>["code"];

/** SDK text can hold a key or an ID. No part of it goes to an output of this process. */
const silenceOutput = (): void => {
  const drop = (...args: readonly unknown[]): boolean => {
    const done = args.at(-1);
    if (typeof done === "function") process.nextTick(done);
    return true;
  };
  process.stdout.write = drop;
  process.stderr.write = drop;
};

/** Check the folders that the relay made: a private home that is not the home of the user, and a PATH with no program. */
const isPrivateStart = (): boolean => {
  try {
    const home = homedir();
    const path = process.env.PATH ?? "";
    return home !== userInfo().homedir && isAbsolute(path)
      && [home, process.cwd(), path].every((folder) => isPrivateFolder(lstatSync(folder))) && readdirSync(path).length === 0;
  } catch {
    return false;
  }
};

const runHost = (channel: Socket): void => {
  let commands: CursorCommands | undefined;
  let generation: number | undefined;
  let lastOperationId = 0;
  let stopped = false;

  const write = (message: CursorHostToParent): boolean => {
    const line = cursorHostToParent.encode(message);
    if (!line.ok || channel.destroyed) return false;
    if (channel.writableLength + line.value.length > MAX_QUEUED_BYTES) {
      stop(1);
      return false;
    }
    channel.write(line.value);
    return true;
  };

  /** Stop in the fixed order. A second reason to stop changes nothing. */
  const stop = (code: number, last?: CursorHostToParent): void => {
    if (stopped) return;
    stopped = true;
    setTimeout(() => process.exit(code || 1), SHUTDOWN_MS);
    void (async () => {
      await commands?.close();
      if (last !== undefined) write(last);
      channel.end(() => process.exit(code));
    })();
  };

  const start = async (hello: Hello): Promise<StartFault | undefined> => {
    if (!isPrivateStart() || !sweepCursorStores(hello.store)) return "host_start_failed";
    const sdk = await loadCursorSdk(hello.roots);
    if (!sdk.ok) return sdk.error;
    if (hello.auth.source === "stored") {
      const signIn = await readCursorSignIn(sdk.value, homedir());
      if (!signIn.ok) return signIn.error;
    }
    commands = createCursorCommands({
      sdk: sdk.value, hello, home: homedir(), cwd: process.cwd(), write, cancelLost: () => stop(1),
    });
    return undefined;
  };

  const accept = (message: CursorParentToHost): void => {
    if (stopped) return;
    const { kind, generation: given, operationId } = message;
    const header = { generation: given, operationId };
    // The first message is hello, and it gives the generation of this host.
    if ((kind === "hello") !== (generation === undefined)) return stop(1);
    generation ??= given;
    if (classifyCursorHostMessage(generation, generation, { kind: "commands", lastOperationId }, header) !== "accept") return stop(1);
    lastOperationId = operationId;
    if (kind === "heartbeat") return void write({ ...header, kind });
    if (kind === "shutdown") return stop(0, { ...header, kind: "ack" });
    if (kind === "hello") {
      void start(message).then((code) => {
        if (code === undefined) write({ ...header, kind: "ready" });
        else stop(1, { ...header, kind: "start_fault", code });
      });
      return;
    }
    // The relay waits for ready before it sends another command.
    if (commands === undefined) return stop(1);
    void commands.run(message);
  };

  const reader = cursorParentToHost.createReader();
  channel.on("data", (chunk: Buffer) => { if (!stopped && !reader.push(chunk, accept).ok) stop(1); });
  // The relay is gone. Nobody waits for an answer.
  for (const event of ["end", "close", "error"]) channel.on(event, () => stop(1));
};

blockPrograms();
silenceOutput();
// The default report of a fault can hold SDK text.
for (const event of ["uncaughtException", "unhandledRejection"]) process.on(event, () => process.exit(1));
// A terminal sends this signal to the whole group. The relay stops the host in order.
process.on("SIGINT", () => {});
runHost(new Socket({ fd: CHANNEL_FD, readable: true, writable: true }));
