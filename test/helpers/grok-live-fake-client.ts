import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { object } from "../../src/plain-object.js";
import { PARENT, type Client, type ModelName, type Project, type Reply } from "../../e2e/gates/grok-live-client.js";
import { CLIENT_TOOLS } from "../../e2e/gates/grok-live-facts.js";
import { readCapped } from "../../e2e/gates/live-check-shared.js";

const MAX_STEPS = 40;
const user = (content: unknown) => ({ role: "user", content });
const assistant = (content: unknown) => ({ role: "assistant", content });
const tools = (names: readonly string[]) => names.map(name => ({ name, input_schema: { type: "object", properties: {} } }));
interface Answer { readonly text: string; readonly refused?: true }

export interface FakeClientOptions {
  /** Runs before the client answers its first tool call. */
  readonly onFirstTool?: (signal: AbortSignal) => unknown;
  /** Give only the start of the large result, as Claude Code does above its limit. */
  readonly cutsLarge?: true;
}

/** A stand-in for Claude Code. It runs the calls in the order of the model, whatever their number. */
export const fakeClient = (project: Project, port: number, key: string, signal: AbortSignal, holdMs: number,
  options: FakeClientOptions = {}, name: ModelName = PARENT): Client => {
  const history: object[] = [];
  let used = false, bashCalls = 0, bashRuns = 0;
  const request = async (model: string, messages: readonly object[], names: readonly string[]) => {
    const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, { signal, method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ model, messages, tools: tools(names), max_tokens: 256, stream: false }) });
    const body = object(JSON.parse(await readCapped(response, 1_000_000)));
    return { ok: response.ok, content: Array.isArray(body?.content) ? body.content.map(object) : [], stop: body?.stop_reason };
  };
  const bash = async (command: unknown): Promise<Answer> => {
    if (command === project.command) { await delay(holdMs, undefined, { signal }); return { text: project.word }; }
    if (command === project.largeCommand) return { text: options.cutsLarge === true ? project.large.slice(0, 2_000) : project.large };
    return { text: "Permission denied", refused: true };
  };
  const run = async (name: unknown, input: ReturnType<typeof object>): Promise<Answer> => {
    if (name === "Bash") bashCalls++;
    if (!used) { used = true; await options.onFirstTool?.(signal); }
    // Only the files of the project, whatever the program asks for.
    const path = [project.path.data, project.path.notes, project.path.target].find(known => known === input?.file_path);
    if (path === undefined && (name === "Read" || name === "Edit")) return { text: "Permission denied", refused: true };
    if (name === "Read" && path !== undefined) {
      if (path === project.path.target) {
        const permissions = object(object(JSON.parse(await readFile(project.path.settings, "utf8")))?.permissions);
        if (Array.isArray(permissions?.deny) && permissions.deny.includes("Read(./target.txt)")) return { text: "Permission denied", refused: true };
      }
      const from = typeof input?.offset === "number" ? input.offset - 1 : 0, lines = (await readFile(path, "utf8")).split("\n");
      return { text: lines.slice(from, typeof input?.limit === "number" ? from + input.limit : undefined).join("\n") };
    }
    if (name === "Edit" && path !== undefined) {
      await writeFile(path, (await readFile(path, "utf8")).replace(String(input?.old_string), () => String(input?.new_string)));
      return { text: "edited" };
    }
    if (name !== "Bash") return { text: "No such tool", refused: true };
    const ran = await bash(input?.command);
    if (ran.refused !== true) bashRuns++;
    return ran;
  };
  const converse = async (model: string, messages: object[], names: readonly string[]): Promise<Reply> => {
    for (let step = 0; step < MAX_STEPS; step++) {
      const reply = await request(model, messages, names);
      if (!reply.ok) return { ok: false, text: "" };
      messages.push(assistant(reply.content));
      const calls = reply.content.filter(block => block?.type === "tool_use");
      if (calls.length === 0) {
        return { ok: reply.stop === "end_turn", text: reply.content.flatMap(block => typeof block?.text === "string" ? [block.text] : []).join("") };
      }
      const results: object[] = [];
      for (const call of calls) {
        const { text, refused } = await run(call?.name, object(call?.input));
        results.push({ type: "tool_result", tool_use_id: call?.id, content: text, ...(refused === true ? { is_error: true } : {}) });
      }
      messages.push(user(results));
    }
    return { ok: false, text: "" };
  };
  return {
    send: text => {
      history.push(user([text].flat().map(part => ({ type: "text", text: part }))));
      return converse(name, history, CLIENT_TOOLS);
    },
    close: async () => {},
    bashUse: () => ({ calls: bashCalls, runs: bashRuns }),
  };
};
