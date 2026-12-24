import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { CursorHostToParent, CursorParentToHost } from "./cursor-host-protocol.js";
import { attempt, within } from "./cursor-sdk-bounded.js";
import { refusedToolResult } from "./cursor-sdk-calls.js";
import { classifyOperationFault, classifySdkFault, type CursorOperationFault } from "./cursor-sdk-errors.js";
import type { CursorSdk } from "./cursor-sdk-loader.js";
import { customTools, isSdkAgent, startCursorRun, type CursorRun, type CursorTool, type SdkAgent } from "./cursor-sdk-run.js";
import type { CursorSignInFault } from "./cursor-sdk-sign-in.js";
import { err, ok, type Result } from "./result.js";

const MAX_CHATS = 256;
const CREATE_MS = 60_000;

type Command<K extends CursorParentToHost["kind"]> = Extract<CursorParentToHost, { kind: K }>;
type CommandHeader = Pick<CursorParentToHost, "generation" | "operationId">;

interface Chat {
  readonly agent: SdkAgent;
  /** The agent keeps this key to its end. */
  readonly key: string;
  readonly tools: readonly CursorTool[];
  readonly fs: unknown;
  run?: { readonly operationId: number; readonly run: CursorRun };
}
interface ChatDeps {
  readonly sdk: CursorSdk;
  readonly cwd: string;
  /** The private folder for the stores of the SDK. This host is its only user. */
  readonly store: string;
  readonly readKey: () => Promise<Result<string, CursorSignInFault>>;
  readonly write: (message: CursorHostToParent) => boolean;
  readonly cancelLost: () => void;
}

const headerOf = ({ generation, operationId }: CommandHeader): CommandHeader => ({ generation, operationId });

/** All chats of this host. One chat has one SDK agent, one store folder and at most one run. */
export const createCursorChats = (deps: ChatDeps) => {
  const { sdk, write } = deps;
  const chats = new Map<number, Promise<Result<Chat, CursorOperationFault>>>();
  const closing = new Map<number, Promise<void>>();
  const storeOf = (chat: number): string => join(deps.store, String(chat));

  const closeAgent = (agent: SdkAgent): void => {
    // A fault here changes nothing: the host does not use this agent again.
    void attempt(() => agent.close());
  };

  const createChat = async ({ chat, model, tools }: Command<"create">): Promise<Result<Chat, CursorOperationFault>> => {
    const key = await deps.readKey();
    if (!key.ok) return key;
    const created = attempt(async () => {
      const fs = sdk.emptyFs();
      mkdirSync(storeOf(chat), { mode: 0o700 });
      const agent = await sdk.Agent.create({
        apiKey: key.value, model, tools: ["mcp"], mcpServers: {},
        local: {
          cwd: deps.cwd, settingSources: [], fs, store: new sdk.JsonlLocalAgentStore(storeOf(chat)), enableAgentRetries: false,
          // Each send gives its own tools. No call can use these.
          customTools: customTools(tools, async () => refusedToolResult()),
        },
      });
      return isSdkAgent(agent) ? { agent, key: key.value, tools, fs } : undefined;
    });
    const result = await within(created, CREATE_MS);
    if (!result.ok) {
      void created.then((late) => { if (late.ok && late.value) closeAgent(late.value.agent); });
      return err("network_error");
    }
    if (!result.value.ok) return err(classifyOperationFault(sdk, result.value.error));
    return result.value.value === undefined ? err("run_failed") : ok(result.value.value);
  };

  const find = async (chat: number): Promise<Chat | undefined> => {
    const found = await chats.get(chat);
    return found?.ok ? found.value : undefined;
  };
  const removeStore = (chat: number): void => {
    try { rmSync(storeOf(chat), { recursive: true }); } catch { /* The next host removes the rest. */ }
  };
  const finishChat = async (chat: number, creating: Promise<Result<Chat, CursorOperationFault>>): Promise<void> => {
    const found = await creating;
    if (found.ok) {
      const { agent, run: active } = found.value;
      await active?.run.stop();
      await active?.run.ended;
      closeAgent(agent);
    }
    removeStore(chat);
    closing.delete(chat);
  };
  /** Take the chat out of the map at once, so that no new run can start in it. */
  const closeChat = (chat: number): Promise<void> => {
    const creating = chats.get(chat);
    if (creating === undefined) return closing.get(chat) ?? Promise.resolve();
    chats.delete(chat);
    const closed = finishChat(chat, creating);
    closing.set(chat, closed);
    return closed;
  };
  const refused = (command: CommandHeader, code: CursorOperationFault = "run_failed"): void => {
    write({ ...headerOf(command), kind: "operation_fault", code });
  };
  const ack = (command: CommandHeader): void => { write({ ...headerOf(command), kind: "ack" }); };

  return {
    async create(command: Command<"create">): Promise<void> {
      if (chats.has(command.chat) || closing.has(command.chat) || chats.size >= MAX_CHATS) return refused(command);
      const creating = createChat(command);
      chats.set(command.chat, creating);
      const created = await creating;
      if (created.ok) return ack(command);
      removeStore(command.chat);
      chats.delete(command.chat);
      refused(command, created.error);
    },
    /** Tell if the key of the chat is still the present key. After a new sign-in, the old key gets no new turn. */
    async check(command: Command<"check">): Promise<void> {
      const key = await deps.readKey();
      if (!key.ok) return refused(command, key.error);
      write({ ...headerOf(command), kind: "chat_state", current: (await find(command.chat))?.key === key.value });
    },
    /** The ack comes before the first event. Each acknowledged send ends with one run_end or run_fault. */
    async send(command: Command<"send">): Promise<void> {
      const chat = await find(command.chat);
      if (chat === undefined || chat.run !== undefined) return refused(command);
      ack(command);
      const run = startCursorRun({
        agent: chat.agent, tools: chat.tools, fs: chat.fs, cancelLost: deps.cancelLost,
        classify: (fault) => classifySdkFault(sdk, fault),
        emit: (event, body) => write({ ...body, ...headerOf(command), chat: command.chat, event }),
      }, command.prompt, command.maxOutputTokens);
      chat.run = { operationId: command.operationId, run };
      await run.ended;
      delete chat.run;
    },
    async answer(command: Command<"answer">): Promise<void> {
      const chat = await find(command.chat);
      if (chat?.run?.run.answer(command.call, command.result) !== true) return refused(command);
      ack(command);
    },
    /** The ack confirms that the run is stopped. A run that is not there is stopped. */
    async cancel(command: Command<"cancel">): Promise<void> {
      const active = (await find(command.chat))?.run;
      if (active?.operationId === command.runOperationId) await active.run.stop();
      ack(command);
    },
    async close(command: Command<"close">): Promise<void> {
      await closeChat(command.chat);
      ack(command);
    },
    async closeAll(): Promise<void> {
      for (const chat of [...chats.keys()]) void closeChat(chat);
      await Promise.all(closing.values());
    },
  };
};
export type CursorChats = ReturnType<typeof createCursorChats>;
