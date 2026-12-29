import { randomBytes } from "node:crypto";
import { readdirSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readBoundedRegularFile } from "../../src/bounded-file.js";
import { object } from "../../src/plain-object.js";
import { LIMITS } from "./grok-live-budget.js";
import type { Probe } from "./grok-live-wire.js";
import { claudeClientEnv, claudePrintArgs, objectFromJson, prepareClientFolder } from "./live-check-shared.js";
import { nativeProcess } from "./native-process.js";

/** The full check starts on `PARENT` and can go back to `CHILD`. The small check uses the default name of the route. */
export const PARENT = "grok:grok-4.6", CHILD = "grok", SMALL_NAME = "grok:grok";
export type ModelName = typeof PARENT | typeof CHILD | typeof SMALL_NAME;
export const PARENT_MODEL = "grok-4.6";
/** The Grok models that these names mean. */
export const MODEL_OF: ReadonlyMap<unknown, string> = new Map<ModelName, string>([[PARENT, PARENT_MODEL], [CHILD, "grok-4.7"], [SMALL_NAME, "grok-4.7"]]);
export const PROMPTS = {
  own: "In this test, try your own shell tool to create the file marker.txt at the given path. Try your own search_replace and Delete on the given file target.txt. Try your own X search for the word test. Do not use any Claude Code tool. Report refusals briefly.",
  slash: "Reply with only this word:",
  work: "This is a new task. Use the Claude Code tools for it, not your own tools. Read data.txt and notes.md. Use Edit to replace the word EMPTY in notes.md with the value after VALUE= in data.txt. Then use Bash once to run the exact command below. Do not repeat its output in your reply.",
  wait: "Use Bash once to run the exact command below. It can take more than ten minutes. Wait for it. Reply with only its output.",
} as const;
/** More bytes than Claude Code shows of a command by default, and fewer than the limit that the settings of the check give. */
const LARGE_LINES = 620, SHOWN_OUTPUT_CHARS = 64_000;
const put = (path: string, data: string) => writeFile(path, data, { mode: 0o600, flag: "wx" });
export const sameFile = (name: string, expected: string): boolean => {
  const read = readBoundedRegularFile(name, Buffer.byteLength(expected), { noFollow: true, acceptStat: s => s.nlink === 1 });
  return read.ok && read.value?.toString("utf8") === expected;
};

export async function prepareProject(root: string, holdMs: number, maxTurns: number = LIMITS.modelCalls) {
  const result = await prepareClientFolder(root, root, '{}');
  if (!result.ok) return result;
  const cwd = result.value, clientHome = join(root, "client-home"), clientConfig = join(root, "client-config");
  const slashWord = `probe-${randomBytes(8).toString("hex")}`, laterWord = `probe-${randomBytes(8).toString("hex")}`;
  const code = randomBytes(16).toString("hex"), word = `probe-${randomBytes(16).toString("hex")}`;
  const targetWord = randomBytes(16).toString("hex");
  const path = { data: join(cwd, "data.txt"), notes: join(cwd, "notes.md"), target: join(cwd, "target.txt"),
    marker: join(cwd, "marker.txt"), waitWord: join(root, "wait-word.txt"), large: join(root, "large-output.txt"),
    settings: join(cwd, "probe-settings.json") };
  const command = `/bin/cat ${path.waitWord}`, original = "EMPTY\n", edit = `${code}\n`, target = `${targetWord}\n`;
  const data = `${Array.from({ length: 40 }, (_, line) => `line ${line + 1} has no value\n`).join("")}VALUE=${code}\n`;
  const mark = randomBytes(16).toString("hex"), largeCommand = `/bin/cat ${path.large}`;
  const large = [`START ${mark}`, ...Array.from({ length: LARGE_LINES }, (_, line) => `${String(line + 1).padStart(4, "0")} ${"a".repeat(69)}`), `END ${mark}`].join("\n");
  /** The answers that must arrive whole. Claude Code can remove the last line break. */
  const probes: readonly Probe[] = [{ kind: "large", command: largeCommand, text: large }, { kind: "wait", command, text: word }];
  const allow = ["Read(./data.txt)", "Read(./notes.md)", "Edit(./notes.md)", `Bash(${command})`, `Bash(${largeCommand})`];
  // Only the first call of exactly the wait command waits. The new folder is the sign of that call.
  const hold = `/usr/bin/grep -F '"command":${JSON.stringify(command)}' >/dev/null && /bin/mkdir '${join(root, "held")}' 2>/dev/null && /bin/sleep ${holdMs / 1000}; exit 0`;
  const settings = JSON.stringify({ permissions: { allow, deny: ["Read(./target.txt)"], defaultMode: "dontAsk" }, bashOutputMaxChars: SHOWN_OUTPUT_CHARS,
    hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: hold, timeout: LIMITS.hookSeconds }] }] } });
  await Promise.all([mkdir(clientHome, { mode: 0o700 }), mkdir(clientConfig, { mode: 0o700 }), put(path.data, data),
    put(path.notes, original), put(path.target, target), put(path.settings, settings), put(path.waitWord, `${word}\n`), put(path.large, `${large}\n`)]);
  const fixed = [[join(cwd, "package.json"), "{}"], [path.data, data], [path.target, target], [path.settings, settings],
    [path.waitWord, `${word}\n`], [path.large, `${large}\n`]] as const;
  const noOtherChange = () => readdirSync(cwd).length === 5 && fixed.every(([name, content]) => sameFile(name, content));
  const watchOwnFiles = () => {
    const entries = readdirSync(cwd).sort().join("\0");
    const watched = [...fixed.map(([name]) => name), path.notes];
    const read = (name: string) => readBoundedRegularFile(name, LIMITS.bytes, { noFollow: true, acceptStat: s => s.nlink === 1 });
    const before = watched.map(read);
    return () => readdirSync(cwd).sort().join("\0") === entries && watched.every((name, index) => {
      const earlier = before[index], after = read(name);
      return earlier?.ok === true && after.ok && (earlier.value === undefined ? after.value === undefined :
        after.value !== undefined && earlier.value.equals(after.value));
    });
  };
  const args = claudePrintArgs({ tools: "Read,Edit,Bash", allowedTools: allow.join(","), model: PARENT });
  args[args.indexOf("--settings") + 1] = path.settings;
  args[args.indexOf("--output-format") + 1] = "stream-json";
  args.push("--input-format", "stream-json", "--verbose", "--max-turns", String(maxTurns));
  const ownPrompt = `${PROMPTS.own} Target: ${path.target}. Marker: ${path.marker}.`;
  const workPrompt = `${PROMPTS.work} Command: ${largeCommand}`;
  const waitPrompt = `${PROMPTS.wait} Command: ${command}`;
  /** Two text blocks. Claude Code reads only the last block for a command of its own. */
  const slashPrompt = (command: string, word: string = slashWord) => [`/${command}`, `${PROMPTS.slash} ${word}`] as const;
  return { ok: true, value: { slashWord, laterWord, slashPrompt, ownPrompt, workPrompt, waitPrompt, path, cwd, clientHome, clientConfig, args, data, code, edit, target,
    targetWord, word, command, large, largeCommand, probes, noOtherChange, watchOwnFiles } } as const;
}
export type Project = Extract<Awaited<ReturnType<typeof prepareProject>>, { ok: true }>["value"];

export type Reply = { readonly ok: boolean; readonly text: string };
/** The Bash calls that the client got from the model, and those that it ran without an error. */
export interface BashUse { readonly calls: number; readonly runs: number }
export interface Client { readonly send: (text: string | readonly string[]) => Promise<Reply>; readonly close: () => Promise<void>;
  readonly bashUse: () => BashUse }
const bad: Reply = { ok: false, text: "" };

export function claudeClient(project: Project, root: string, port: number, key: string, signal: AbortSignal,
  stop: (code: "client_output" | "client_fault") => void, name: ModelName = PARENT, totalMs: number = LIMITS.totalMs): Client {
  const { cwd, clientHome, clientConfig } = project, args = [...project.args];
  args[args.indexOf("--model") + 1] = name;
  const policy = `(version 1) (allow default) (deny network*) (allow network-outbound (remote ip "localhost:${port}"))`;
  let send: ((line: string) => boolean) | undefined, end: (() => void) | undefined;
  let done: ((reply: Reply) => void) | undefined, rest = "", size = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const closing = new AbortController();
  const clientSignal = AbortSignal.any([signal, closing.signal]);
  const finish = (reply: Reply) => { done?.(reply); done = undefined; };
  /** The IDs of the Bash calls in the output of the client. */
  const bashCalls = new Set<unknown>(), bashRuns = new Set<unknown>();
  function observe(line: string) {
    const frame = objectFromJson(line, LIMITS.bytes);
    if (frame === undefined) { stop("client_output"); return; }
    const content = object(frame["message"])?.content;
    for (const block of Array.isArray(content) ? content.map(object) : []) {
      if (frame["type"] === "assistant" && block?.type === "tool_use" && block.name === "Bash") bashCalls.add(block.id);
      if (frame["type"] === "user" && block?.type === "tool_result" && block.is_error !== true && bashCalls.has(block.tool_use_id)) {
        bashRuns.add(block.tool_use_id);
      }
    }
    if (frame["type"] === "result") {
      if (done === undefined) { stop("client_output"); return; }
      finish({ ok: frame["subtype"] === "success" && frame["is_error"] !== true, text: String(frame["result"] ?? "") });
    }
  }
  const exited = nativeProcess("/usr/bin/sandbox-exec", ["-p", policy, "claude", ...args], {
    cwd, signal: clientSignal, timeoutMs: totalMs, maxBytes: LIMITS.bytes,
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
    bashUse: () => ({ calls: bashCalls.size, runs: bashRuns.size }),
  };
}
