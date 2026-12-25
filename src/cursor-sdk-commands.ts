import { z } from "zod";
import { cursorHostToParent, type CursorHostToParent, type CursorParentToHost } from "./cursor-host-protocol.js";
import { attempt, within } from "./cursor-sdk-bounded.js";
import { createCursorChats } from "./cursor-sdk-chats.js";
import { classifyOperationFault } from "./cursor-sdk-errors.js";
import type { CursorSdk } from "./cursor-sdk-loader.js";
import { readCursorSignIn, signInToCursor, type CursorSignInFault } from "./cursor-sdk-sign-in.js";
import { ok, type Result } from "./result.js";

const MODEL_LIST_MS = 30_000;
const MAX_MODELS = 512;

type Hello = Extract<CursorParentToHost, { kind: "hello" }>;
type Command = Exclude<CursorParentToHost, { kind: "hello" | "heartbeat" | "shutdown" }>;
type ModelListMessage = Extract<CursorHostToParent, { kind: "model_list" }>;

interface CommandDeps {
  readonly sdk: CursorSdk;
  readonly hello: Hello;
  readonly home: string;
  readonly cwd: string;
  readonly write: (message: CursorHostToParent) => boolean;
  readonly cancelLost: () => void;
}

const modelSchema = z.object({ id: z.string(), displayName: z.string() });

/** Give the key of hello, or read the private sign-in again. With no key, the caller makes no SDK call. */
const keyReader = ({ hello: { auth }, sdk, home }: CommandDeps) => async (): Promise<Result<string, CursorSignInFault>> => {
  if (auth.source === "env") return ok(auth.key);
  const stored = await readCursorSignIn(sdk, home);
  return stored.ok ? ok(stored.value.key) : stored;
};

/** The operations of a started host. */
export const createCursorCommands = (deps: CommandDeps) => {
  const { sdk, home, write, hello } = deps;
  const readKey = keyReader(deps);
  const chats = createCursorChats({
    sdk, readKey, write, cwd: deps.cwd, store: hello.store, cancelLost: deps.cancelLost,
  });
  const stopLogin = new AbortController();
  let loginActive = false;

  const modelList = async (header: Pick<Command, "generation" | "operationId">): Promise<void> => {
    const refuse = (code: Extract<CursorHostToParent, { kind: "operation_fault" }>["code"]) =>
      void write({ ...header, kind: "operation_fault", code });
    const key = await readKey();
    if (!key.ok) return refuse(key.error);
    const listed = await within(attempt(() => sdk.Cursor.models.list({ apiKey: key.value })), MODEL_LIST_MS);
    if (!listed.ok) return refuse("network_error");
    if (!listed.value.ok) return refuse(classifyOperationFault(sdk, listed.value.error));
    if (!Array.isArray(listed.value.value)) return refuse("run_failed");
    const models: ModelListMessage["models"] = [];
    for (const item of listed.value.value.slice(0, MAX_MODELS)) {
      const model = modelSchema.safeParse(item);
      if (!model.success) continue;
      const row = { id: model.data.id, name: model.data.displayName };
      // Leave out a row that the channel can not carry.
      if (cursorHostToParent.encode({ ...header, kind: "model_list", models: [row] }).ok) models.push(row);
    }
    write({ ...header, kind: "model_list", models });
  };

  const signInState = async (header: Pick<Command, "generation" | "operationId">): Promise<void> => {
    if (hello.auth.source === "env") return void write({ ...header, kind: "sign_in_state", state: { source: "env" } });
    const stored = await readCursorSignIn(sdk, home);
    if (stored.ok) {
      write({ ...header, kind: "sign_in_state", state: { source: "stored", expiresAtMs: stored.value.expiresAtMs } });
    } else if (stored.error === "signed_out") {
      write({ ...header, kind: "sign_in_state", state: { source: "signed_out" } });
    } else {
      write({ ...header, kind: "operation_fault", code: stored.error });
    }
  };

  const login = async (header: Pick<Command, "generation" | "operationId">): Promise<void> => {
    if (loginActive) return void write({ ...header, kind: "login_end", status: "login_failed" });
    loginActive = true;
    const status = await signInToCursor(sdk, home, (url) => write({ ...header, kind: "login_url", url }), stopLogin.signal);
    loginActive = false;
    write({ ...header, kind: "login_end", status });
  };

  return {
    run(command: Command): Promise<void> {
      const { generation, operationId } = command;
      const header = { generation, operationId };
      switch (command.kind) {
        case "create": return chats.create(command);
        case "check": return chats.check(command);
        case "send": return chats.send(command);
        case "answer": return chats.answer(command);
        case "cancel": return chats.cancel(command);
        case "close": return chats.close(command);
        case "model_list": return modelList(header);
        case "sign_in_state": return signInState(header);
        case "login": return login(header);
        default: {
          const unreachable: never = command;
          return unreachable;
        }
      }
    },
    /** Cancel, settle and close. Then close the stores of the SDK. */
    async close(): Promise<void> {
      stopLogin.abort();
      await chats.closeAll();
      await attempt(() => sdk.Agent.disposeLocalStores());
    },
  };
};
export type CursorCommands = ReturnType<typeof createCursorCommands>;
