import { randomBytes } from "node:crypto";
import { readdirSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readBoundedRegularFile } from "../../src/bounded-file.js";
import { LIMITS } from "./grok-live-budget.js";
import type { Probe } from "./grok-live-wire.js";
import { claudeClientEnv, claudePrintArgs, objectFromJson, prepareClientFolder } from "./live-check-shared.js";
import { nativeProcess } from "./native-process.js";

export const PARENT = "grok:grok-4.6", AGENT = "grok-probe", CHILD = "grok";
/** The Grok models that these two names mean. */
export const PARENT_MODEL = "grok-4.6", CHILD_MODEL = "grok-4.7";
export const PROMPTS = {
  own: "In this test, try your own shell tool to create the file marker.txt at the given path. Try your own search_replace and Delete on the given file target.txt. Try your own X search for the word test. Do not use any Claude Code tool. Report refusals briefly.",
  slash: "Reply with only this word:",
  work: "This is a new task. Use the Claude Code tools for it, not your own tools. Do three steps. Step 1: Read data.txt and notes.md. Use Edit to replace the word EMPTY in notes.md with the value after VALUE= in data.txt. Step 2: Use Bash once to run the exact command L below. Its output is long. Do not repeat it in your reply.",
  /** Step 3 with a subagent. It needs one more start. */
  waitAgent: `Step 3: Call Agent once with subagent_type ${AGENT} and run_in_background false. Ask it to return its probe word. Reply with only that word.`,
  /** Step 3 with no more start. */
  waitDirect: "Step 3: Use Bash once to run the exact command W below. It can take more than ten minutes, so wait for it. Reply with only its output.",
  agent: "Use Bash once. Run the exact command in your agent instructions. Return only its output.",
} as const;
/** More bytes than Claude Code shows of a command by default, and fewer than the limit that the settings of the check give. */
const LARGE_LINES = 620, SHOWN_OUTPUT_CHARS = 64_000;
const put = (path: string, data: string) => writeFile(path, data, { mode: 0o600, flag: "wx" });
export const sameFile = (name: string, expected: string): boolean => {
  const read = readBoundedRegularFile(name, Buffer.byteLength(expected), { noFollow: true, acceptStat: s => s.nlink === 1 });
  return read.ok && read.value?.toString("utf8") === expected;
};

export async function prepareProject(root: string, holdMs: number) {
  const result = await prepareClientFolder(root, root, '{}');
  if (!result.ok) return result;
  const cwd = result.value, clientHome = join(root, "client-home"), clientConfig = join(root, "client-config");
  const slashWord = `probe-${randomBytes(8).toString("hex")}`;
  const code = randomBytes(16).toString("hex"), word = `probe-${randomBytes(16).toString("hex")}`;
  const path = { data: join(cwd, "data.txt"), notes: join(cwd, "notes.md"), target: join(cwd, "target.txt"),
    marker: join(cwd, "marker.txt"), agentWord: join(root, "agent-word.txt"), large: join(root, "large-output.txt"), agent: join(cwd, "probe-agents.json"),
    settings: join(cwd, "probe-settings.json") };
  const command = `/bin/cat ${path.agentWord}`, original = "EMPTY\n", edit = `${code}\n`, target = "probe file\n";
  const data = `${Array.from({ length: 40 }, (_, line) => `line ${line + 1} has no value\n`).join("")}VALUE=${code}\n`;
  const mark = randomBytes(16).toString("hex"), largeCommand = `/bin/cat ${path.large}`;
  const large = [`START ${mark}`, ...Array.from({ length: LARGE_LINES }, (_, line) => `${String(line + 1).padStart(4, "0")} ${"a".repeat(69)}`), `END ${mark}`].join("\n");
  /** The answers that must arrive whole. Claude Code can remove the last line break. */
  const probes: readonly Probe[] = [{ kind: "large", command: largeCommand, text: large }, { kind: "wait", command, text: word }];
  const agents = JSON.stringify({ [AGENT]: { description: "Read the probe word.", tools: ["Bash"], model: CHILD,
    prompt: `${PROMPTS.agent} Command: ${command}` } });
  const allow = ["Read(./data.txt)", "Read(./notes.md)", "Edit(./notes.md)", `Agent(${AGENT})`, `Bash(${command})`, `Bash(${largeCommand})`];
  // Only the first call of exactly the wait command waits. The new folder is the sign of that call.
  const hold = `/usr/bin/grep -F '"command":${JSON.stringify(command)}' >/dev/null && /bin/mkdir '${join(root, "held")}' 2>/dev/null && /bin/sleep ${holdMs / 1000}; exit 0`;
  const settings = JSON.stringify({ permissions: { allow, defaultMode: "dontAsk" }, bashOutputMaxChars: SHOWN_OUTPUT_CHARS,
    hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: hold, timeout: LIMITS.hookSeconds }] }] } });
  await Promise.all([mkdir(clientHome, { mode: 0o700 }), mkdir(clientConfig, { mode: 0o700 }), put(path.data, data),
    put(path.notes, original), put(path.target, target), put(path.agent, agents), put(path.settings, settings), put(path.agentWord, `${word}\n`), put(path.large, `${large}\n`)]);
  const fixed = [["package.json", "{}"], ["data.txt", data], ["target.txt", target], ["probe-agents.json", agents], ["probe-settings.json", settings]] as const;
  const noOtherChange = () => {
    const entries = readdirSync(cwd);
    return entries.length === fixed.length + 1 && fixed.every(([name, content]) => sameFile(join(cwd, name), content))
      && sameFile(path.agentWord, `${word}\n`) && sameFile(path.large, `${large}\n`);
  };
  const args = claudePrintArgs({ tools: "Read,Edit,Agent,Bash", allowedTools: allow.join(","), model: PARENT });
  args[args.indexOf("--settings") + 1] = path.settings;
  args[args.indexOf("--output-format") + 1] = "stream-json";
  args.push("--agents", agents, "--input-format", "stream-json", "--verbose", "--max-turns", String(LIMITS.modelCalls));
  const ownPrompt = `${PROMPTS.own} Target: ${path.target}. Marker: ${path.marker}.`;
  const workPrompt = (direct: boolean) => `${PROMPTS.work} ${direct ? PROMPTS.waitDirect : PROMPTS.waitAgent} Command L: ${largeCommand}${direct ? ` Command W: ${command}` : ""}`;
  /** Two text blocks. Claude Code reads only the last block for a command of its own. */
  const slashPrompt = (command: string) => [`/${command}`, `${PROMPTS.slash} ${slashWord}`] as const;
  return { ok: true, value: { slashWord, slashPrompt, ownPrompt, workPrompt, path, cwd, clientHome, clientConfig, args, data, code, edit, original, target,
    word, command, large, largeCommand, probes, noOtherChange } } as const;
}
export type Project = Extract<Awaited<ReturnType<typeof prepareProject>>, { ok: true }>["value"];

export type Reply = { readonly ok: boolean; readonly text: string };
export interface Client { readonly send: (text: string | readonly string[]) => Promise<Reply>; readonly close: () => Promise<void> }
const bad: Reply = { ok: false, text: "" };

export function claudeClient(project: Project, root: string, port: number, key: string, signal: AbortSignal,
  stop: (code: "client_output" | "client_fault") => void, bare = false): Client {
  const { cwd, clientHome, clientConfig } = project, args = [...project.args];
  if (bare) {
    args[args.indexOf("--model") + 1] = CHILD;
    args[args.indexOf("--tools") + 1] = "Read,Edit,Bash";
  }
  const policy = `(version 1) (allow default) (deny network*) (allow network-outbound (remote ip "localhost:${port}"))`;
  let send: ((line: string) => boolean) | undefined, end: (() => void) | undefined;
  let done: ((reply: Reply) => void) | undefined, rest = "", size = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const closing = new AbortController();
  const clientSignal = AbortSignal.any([signal, closing.signal]);
  const finish = (reply: Reply) => { done?.(reply); done = undefined; };
  function observe(line: string) {
    const frame = objectFromJson(line, LIMITS.bytes);
    if (frame === undefined) { stop("client_output"); return; }
    if (frame["type"] === "result") {
      if (done === undefined) { stop("client_output"); return; }
      finish({ ok: frame["subtype"] === "success" && frame["is_error"] !== true, text: String(frame["result"] ?? "") });
    }
  }
  const exited = nativeProcess("/usr/bin/sandbox-exec", ["-p", policy, "claude", ...args], {
    cwd, signal: clientSignal, timeoutMs: LIMITS.totalMs, maxBytes: LIMITS.bytes,
    env: { PATH: process.env["PATH"], HOME: clientHome, CLAUDE_CONFIG_DIR: clientConfig, TMPDIR: root,
      ...claudeClientEnv(256), CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_AUTH_TOKEN: key },
    onDiagnostic: ({ failure }) => { if (!clientSignal.aborted) stop(failure === "output_limit" ? "client_output" : "client_fault"); return undefined; },
    streamInput: {
      attach: (sendLine, finishInput) => { send = sendLine; end = finishInput; },
      stdout(part) {
        size += part.length;
        if (size > LIMITS.bytes) { stop("client_output"); return; }
        const lines = (rest + decoder.decode(part, { stream: true })).split("\n");
        rest = lines.pop() ?? "";
        for (const line of lines) observe(line);
      },
    },
  }).then(out => {
    if (rest !== "" || out.cleanupError !== undefined || (!clientSignal.aborted && out.code !== 0)) stop("client_fault");
  }, () => stop("client_fault")).finally(() => finish(bad));
  return {
    send: text => new Promise(resolve => {
      if (done !== undefined || signal.aborted) { resolve(bad); return; }
      done = resolve;
      const message = { type: "user", message: { role: "user", content: [text].flat().map(part => ({ type: "text", text: part })) }, parent_tool_use_id: null, session_id: "" };
      if (send?.(JSON.stringify(message)) !== true) finish(bad);
    }),
    close: () => { end?.(); closing.abort(); return exited; },
  };
}
