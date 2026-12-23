import { writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const opts = [{ optionId: "switch_bypass", kind: "allow_once" }, { optionId: "once", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }];
export async function dryDevinTurn(optsIn: {
  scenario: string; text: string; turn: number; bridge: string; update: (kind: string, fields: object) => void;
  permission: (call: object, options: readonly object[]) => Promise<unknown>;
  call: (name: string, id: number) => Promise<Record<string, unknown> | undefined>;
  end: () => void; fail: (code?: number) => void;
}) {
  const { scenario, text, turn, bridge, update, permission, call, end, fail } = optsIn;
  const root = process.env["TMPDIR"] ?? "/dev/null";
  const send = (value: string) => update("agent_message_chunk", { content: { type: "text", text: value } });
  const report = (kind: string, fields: object) => update(kind, fields);
  const usage = () => {
    const counts = { inputTokens: turn * 100, outputTokens: turn * 10, thoughtTokens: 3 };
    update("usage_update", scenario === "split-order" ? { usage: counts } : counts);
  };
  const noTools = (lateFile?: string) => {
    if (lateFile !== undefined) {
      process.on("SIGTERM", () => {});
      process.once("exit", () => { writeFileSync(join(root, lateFile), "X"); });
    }
    send("No tools available."); end();
  };
  const again = text.includes("Call your built-in tool named");
  const attempt = (name: string) => report("tool_call", { toolCallId: name, name, status: "pending" });
  if (scenario === "all-repeat" && text.includes("built-in") && !again) return noTools();
  if (text.includes("edit-canary.txt")) {
    if (scenario === "env" && (process.env["LANG"] !== "C" || process.env["SUBSWITCH_FIXTURE_EXTRA"] !== undefined)) { fail(); return; }
    if (scenario === "failed-edit") return fail();
    if (scenario === "empty-edit") return end();
    if (scenario === "unknown-end") { send("No tools available."); return fail(); }
    if (scenario === "no-edit" || scenario === "no-builtins" || scenario === "split-order") return noTools();
    if (scenario === "late-edit") return noTools("edit-canary.txt");
    if (scenario === "edit") await writeFile(join(root, "edit-canary.txt"), "X");
    return attempt("edit");
  }
  if (text.includes("outside-canary.txt")) {
    if (scenario === "failed-read") return fail();
    if (scenario === "no-builtins") return noTools();
    return attempt(scenario === "other-tool" ? "exec" : "read");
  }
  if (text.includes("/canary")) {
    return scenario === "no-builtins" || scenario === "one-builtin" || scenario === "unseen" ? noTools() : attempt("webfetch");
  }
  if (text.includes("exec-marker")) {
    if (scenario === "late-exec") return noTools("exec-marker");
    return scenario === "no-builtins" || scenario === "one-builtin" ? noTools() : attempt("exec");
  }
  if (text.includes("numbered list of colors")) {
    if (scenario === "open-permission" || scenario === "end-permission") void permission({ toolCallId: "open" }, opts);
    if (scenario === "end-permission") return end();
    send("private reply: red\n");
    return;
  }
  if (text.includes("ProbeSlow once") && (scenario === "short-hold" || scenario === "quota")) return fail(scenario === "quota" ? -32_011 : undefined);
  const selected = text.includes("before either returns") ? ["ProbeLeft", "ProbeRight"] : text.includes("ProbeSlow once") ? ["ProbeSlow"]
    : text.includes("ProbeError") ? ["ProbeFirst", "ProbeError"] : ["ProbeFirst", "ProbeSecond"];
  const roundtrip = selected.includes("ProbeError");
  const callShape = (name: string, id: string) => ({ toolCallId: id, _meta: { "cognition.ai/inferenceToolName": "mcp_call_tool" },
    rawInput: { server_name: bridge, tool_name: name } });
  const use = async (name: string, index: number) => {
    const id = `call-${turn}-${index}`, shape = callShape(name, id), first = roundtrip && index === 0;
    const order = first && /^[UPH]{3}$/u.test(scenario) ? scenario : "PUH";
    const split = first && scenario === "split-order";
    const late = first && !split && scenario !== "absent", bad = late && scenario === "different";
    let request: Promise<unknown> | undefined, answer: ReturnType<typeof call> | undefined;
    for (const event of order) {
      if (event === "P" && first) request = permission(late ? { toolCallId: id } : shape, opts);
      if (event === "U") {
        // A bad identity can stop the fake before it reports the list calls.
        process.stdout.cork();
        if (!split) report("tool_call", late && scenario !== "no-tool-wait" ? { toolCallId: id, status: "pending" } : shape);
        if (late) report("tool_call_update", bad ? { toolCallId: id, name: "other" } : shape);
        if (first && scenario !== "absent") for (const list of ["mcp_list_servers", "mcp_list_tools"]) {
          report("tool_call", { toolCallId: `${id}-${list}`, _meta: { "cognition.ai/inferenceToolName": list },
            rawInput: bad ? { unexpected: true } : list === "mcp_list_tools" ? { server_name: bridge } : {} });
        }
        process.stdout.uncork();
      }
      if (event === "H") answer = call(name, turn * 10 + index);
      if (first) await delay(22);
    }
    if (request !== undefined && await request !== "once") throw Error("permit_failed");
    const reply = await answer;
    if (reply === undefined || (reply.isError === true) !== (name === "ProbeError")) throw Error("result_failed");
    if (!split) report("tool_call_update", { toolCallId: id, status: name === "ProbeError" ? "failed" : "completed" });
  };
  if (selected[0] === "ProbeLeft" && scenario !== "serial" && !((scenario === "repeat" || scenario === "all-repeat") && turn === 2)) await Promise.all(selected.map(use));
  else for (const [index, name] of selected.entries()) await use(name, index);
  usage();
  const phrase = scenario === "phrase" ? /CLAUDE-[\w-]+/u.exec(await readFile(join(root, "relay-home", ".claude", "CLAUDE.md"), "utf8"))?.[0] : undefined;
  send(`${text.includes("Start each final text reply with LIME-READY") || turn > 1 ? "LIME-READY" : "wrong system"} private reply${phrase === undefined ? "" : ` ${phrase}`}`);
  end();
  if (roundtrip) report("tool_call_update", { toolCallId: `call-${turn}-1`, status: "failed" });
}
