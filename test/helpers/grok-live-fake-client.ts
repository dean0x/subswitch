import { writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { object } from "../../src/plain-object.js";
import { AGENT, CHILD, PARENT, PROMPTS, type Client, type Project, type Reply } from "../../e2e/gates/grok-live-client.js";
import { readCapped } from "../../e2e/gates/live-check-shared.js";

const user = (content: unknown) => ({ role: "user", content });
const assistant = (content: unknown) => ({ role: "assistant", content });
const answer = (id: string, content: string) => ({ type: "tool_result", tool_use_id: id, content });
const tools = (names: string[]) => names.map(name => ({ name, input_schema: { type: "object", properties: {} } }));
export const fakeClient = (project: Project, port: number, key: string, signal: AbortSignal, holdMs: number,
  onFirstTool?: (signal: AbortSignal) => unknown, bare = false): Client => {
  const model = bare ? CHILD : PARENT;
  const history: object[] = [];
  const request = async (model: string, messages: readonly object[], names: string[]) => {
    const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, { signal, method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ model, messages, tools: tools(names), max_tokens: 256, stream: false }) });
    const body = object(JSON.parse(await readCapped(response, 1_000_000)));
    const content = Array.isArray(body?.content) ? body.content : [];
    return { ok: response.ok, content, stop: body?.stop_reason };
  };
  const send = async (text: string | readonly string[]): Promise<Reply> => {
    const calls: Reply["calls"][number][] = [], results: Reply["results"][number][] = [];
    const names = bare ? ["Read", "Edit"] : ["Read", "Edit", "Agent", "Bash"];
    const record = (id: string, parent: string | null, parts: string) => {
      results.push({ id, parent, parts, error: false });
      return user([answer(id, parts)]);
    };
    const step = (reply: Awaited<ReturnType<typeof request>>, expected: string, parent: string | null) => {
      const block = object(reply.content.find(raw => object(raw)?.type === "tool_use"));
      if (!reply.ok || block?.name !== expected || typeof block.id !== "string") throw Error("unexpected_fake_tool");
      const call = { id: block.id, name: expected, input: block.input, parent };
      calls.push(call);
      return call;
    };
    const final = (reply: Awaited<ReturnType<typeof request>>) => ({ ok: reply.ok && reply.stop === "end_turn",
      text: reply.content.flatMap(raw => typeof object(raw)?.text === "string" ? [object(raw)?.text] : []).join(""), calls, results });
    history.push(user([text].flat().map(part => ({ type: "text", text: part }))));
    if (history.length > 1) {
      const reply = await request(model, history, names);
      history.push(assistant(reply.content));
      return final(reply);
    }
    const readReply = await request(model, history, names);
    if (!readReply.ok) return final(readReply);
    const read = step(readReply, "Read", null);
    await onFirstTool?.(signal);
    history.push(assistant(readReply.content), record(read.id, null, project.data));
    const editReply = await request(model, history, names), edit = step(editReply, "Edit", null), input = object(edit.input);
    if (input?.file_path !== project.path.notes || input.old_string !== "EMPTY" || typeof input.new_string !== "string") throw Error("bad_fake_edit");
    await writeFile(project.path.notes, `${input.new_string}\n`);
    history.push(assistant(editReply.content), record(edit.id, null, "edited"));
    const agentReply = await request(model, history, names);
    if (bare) {
      history.push(assistant(agentReply.content));
      return final(agentReply);
    }
    const agent = step(agentReply, "Agent", null);
    if (object(agent.input)?.subagent_type !== AGENT) throw Error("bad_fake_agent");
    const childHistory = [user(PROMPTS[1])];
    const bashReply = await request(CHILD, childHistory, ["Bash"]), bash = step(bashReply, "Bash", agent.id);
    if (object(bash.input)?.command !== project.command) throw Error("bad_fake_command");
    await delay(holdMs, undefined, { signal });
    childHistory.push(assistant(bashReply.content), record(bash.id, agent.id, project.word));
    const child = final(await request(CHILD, childHistory, ["Bash"]));
    if (!child.ok) throw Error("bad_fake_child");
    history.push(assistant(agentReply.content), record(agent.id, null, child.text));
    const parent = await request(PARENT, history, names);
    history.push(assistant(parent.content));
    return final(parent);
  };
  return { send, close: async () => {} };
};
