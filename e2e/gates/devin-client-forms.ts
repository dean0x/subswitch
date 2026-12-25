import { randomUUID } from "node:crypto";
import { watch } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { z } from "zod";
import { createAcpConversations, type AcpConversationReply } from "../../src/acp-conversation.js";
import { DEVIN_ERRORS } from "../../src/devin-errors.js";
import { toAnthropicErrorBody, toAnthropicErrorSse } from "../../src/errors.js";
import { err, ok } from "../../src/result.js";
import { blocksOf, claudeClientEnv, claudePrintArgs, close, objectFromJson, ownText, privateFolder, readRequestBody } from "./live-check-shared.js";
import { nativeProcess } from "./native-process.js";

const MAX_OUTPUT_TOKENS = 256;
const MODEL = "claude-sonnet-4-6";
const START = "Start the forms probe.";
const FOLLOW = "Continue the forms probe.";
const MARKER = "tool.started";
const TOOL_ID = "toolu_devin_forms";
const CASES = ["after409", "afterInterrupt", "afterSseError"] as const;
type Scenario = typeof CASES[number];

const textBlock = z.looseObject({ type: z.literal("text"), text: z.string() });
const wireBlock = z.discriminatedUnion("type", [textBlock, z.looseObject({ type: z.literal("tool_use") }),
  z.looseObject({ type: z.literal("tool_result"), tool_use_id: z.string(),
    content: z.union([z.string(), z.array(textBlock).max(32)]) })]);
const wire = z.looseObject({ stream: z.boolean().optional(), messages: z.array(z.looseObject({
  role: z.enum(["user", "assistant", "system"]), content: z.union([z.string(), z.array(wireBlock).max(32)]),
})).min(1).max(32) });
type Request = z.infer<typeof wire>;
const event = (type: string, fields: object = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
const late = DEVIN_ERRORS.result_not_used;
const streamError = DEVIN_ERRORS.process_exited;
const rejectLate = (res: ServerResponse) => res.writeHead(late.status, { ...late.headers, "content-type": "application/json" })
  .end(toAnthropicErrorBody(late.type, late.text));

function reply(res: ServerResponse, scenario?: Scenario): void {
  const tool = scenario === "after409" || scenario === "afterInterrupt";
  const block = tool ? { type: "tool_use", id: TOOL_ID, name: "Bash", input: {} } : { type: "text", text: "" };
  const usage = { input_tokens: 1, output_tokens: 1 };
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(event("message_start", { message: { id: "msg_devin_forms", type: "message", role: "assistant", model: MODEL,
    content: [], stop_reason: null, stop_sequence: null, usage } }));
  res.write(event("content_block_start", { index: 0, content_block: block }));
  const command = scenario === "afterInterrupt" ? `printf started >${MARKER}; /bin/sleep 20` : "printf probe-result";
  const delta = tool ? { type: "input_json_delta", partial_json: JSON.stringify({ command, description: "Test tool result" }) }
    : { type: "text_delta", text: "Probe reply." };
  res.write(event("content_block_delta", { index: 0, delta }));
  if (scenario === "afterSseError") { res.end(toAnthropicErrorSse(streamError.type, streamError.text)); return; }
  res.end(event("content_block_stop", { index: 0 }) + event("message_delta", {
    delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage,
  }) + event("message_stop"));
}

const INTERRUPT = "[Request interrupted by user for tool use]";
const INTERRUPTED_RESULT = "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed. Correction to the text above: this call was stopped while running, not refused before it ran. It may have run in part or in full, and its changes may have been written. No permission prompt was involved. Work it started elsewhere (a remote command, a background process) may still be running, so check before starting the same work again. The instruction to stop and wait still stands.";
const MASKED_REMINDER = "<system-reminder><masked></system-reminder>";
const isReminder = (text: string) => text.startsWith("<system-reminder>") && text.endsWith("</system-reminder>") && ownText(text) === "";
const asBlocks = <T>(content: string | T[]) => typeof content === "string" ? [{ type: "text" as const, text: content }] : content;
const clean = ({ messages }: Request) => messages.map(({ role, content }) => ({ role, content: asBlocks(content).map(block => {
  if (block.type === "tool_use") return { type: "tool_use" };
  if (block.type === "tool_result") return { type: "tool_result", content: asBlocks(block.content).map(({ text }) => ({ type: "text",
    text: text.startsWith(`${INTERRUPTED_RESULT}\n\n`) && isReminder(text.slice(INTERRUPTED_RESULT.length).trim())
      ? `${INTERRUPTED_RESULT}\n\n${MASKED_REMINDER}` : "<masked>",
  })) };
  const text = block.text.trim();
  if (role === "user" && text === INTERRUPT) return { type: "text", text };
  return { type: "text", text: role === "user" && isReminder(text) ? MASKED_REMINDER : "<masked>" };
}) }));
const lastUser = ({ messages }: Request) => blocksOf(messages.at(-1)?.role === "user" ? messages.at(-1)?.content : undefined) ?? [];
const userTexts = (request: Request) => lastUser(request).flatMap(block => block.type === "text" && typeof block.text === "string"
  && !isReminder(block.text.trim()) && block.text.trim() !== INTERRUPT ? [block.text] : []);
const hasFollow = (request: Request) => userTexts(request).length === 1 && userTexts(request)[0] === FOLLOW;
const hasResult = (request: Request) => lastUser(request).some(block => block.type === "tool_result" && block.tool_use_id === TOOL_ID);

async function equalFailureKey(first: Request, repeat: Request): Promise<boolean> {
  if (first.stream !== true || repeat.stream === true) return false;
  const code = "process_exited";
  const manager = createAcpConversations<never>({ maxConversations: 1, maxActivePrompts: 1, maxLiveProcesses: 1, maxHeldCalls: 1,
    conversationIdleMs: 1_000, toolCallWindowMs: 100, startTimeoutMs: 1_000, requestTimeoutMs: 1_000,
    streamIdleTimeoutMs: 1_000, maxPromptBytes: 1024 * 1024, maxRunOutputTokens: MAX_OUTPUT_TOKENS }, {
    report: () => undefined, start: async () => ok({ bridgeName: "forms", checkControls: async () => ok(undefined),
      prompt: async () => err(code), cancel: () => ok(undefined), revoke: () => undefined, stop: async () => undefined }),
  }, { maxTurnCalls: 1, countsAsReportedCall: () => true, finalStatus: () => false, usageScope: "record_only", reuseAfterCancel: false, keepStartFault: () => false,
    restartKeepsLimits: false, finishedCalls: "prompt", lostResults: () => "refuse", repeat: "non_stream",
    classifyEnd: ok, admitPermission: () => false, toolIdPrefix: "toolu_devin_", conversationIdPrefix: "forms-",
    resolveModel: model => model, bridgeTool: () => undefined });
  const signal = AbortSignal.timeout(2_000);
  let done = (_code: string) => {};
  const completion = new Promise<string>(resolve => { done = resolve; });
  signal.addEventListener("abort", () => done("timeout"), { once: true });
  const replyTo: AcpConversationReply = { signal, streamOpen: () => true,
    text: () => undefined, tools: () => undefined, end: () => done("unexpected_end"), fail: done };
  try {
    if (!manager.submit(MODEL, first, replyTo).ok || await completion !== code) return false;
    const found = manager.submit(MODEL, repeat, { ...replyTo, streamOpen: () => false });
    return !found.ok && found.error === code;
  } finally { await manager.close(); }
}

type StreamInput = NonNullable<Parameters<typeof nativeProcess>[2]["streamInput"]>;
function clientInput(scenario: Scenario, stop: () => void) {
  let send: ((line: string) => boolean) | undefined, finish: (() => void) | undefined;
  let interrupted = false, followSent = false, remainder = "", frames = 0;
  const decoder = new StringDecoder("utf8");
  const write = (value: object) => { if (send?.(JSON.stringify(value)) !== true) stop(); };
  const user = (content: string) => write({ type: "user", message: { role: "user", content }, parent_tool_use_id: null, session_id: "" });
  const streamInput: StreamInput = {
    attach: (sendLine, end) => { send = sendLine; finish = end; user(START); },
    stdout: chunk => {
      const lines = (remainder + decoder.write(chunk)).split("\n");
      remainder = lines.pop() ?? "";
      for (const line of lines) {
        if (++frames > 256) { stop(); return; }
        if (objectFromJson(line)?.type !== "result") continue;
        if (scenario === "afterInterrupt" && !interrupted) { stop(); return; }
        if (scenario === "afterSseError" || followSent) { finish?.(); return; }
        followSent = true;
        user(FOLLOW);
      }
    },
  };
  return { streamInput, interrupt: () => {
    if (scenario !== "afterInterrupt" || interrupted) return;
    interrupted = true;
    write({ type: "control_request", request_id: "forms-interrupt", request: { subtype: "interrupt" } });
  } };
}

async function capture(root: string) {
  const clientHome = join(root, "home"), clientConfig = join(root, "config");
  await Promise.all([clientHome, clientConfig, ...CASES.map(name => join(root, name))].map(path => mkdir(path, { mode: 0o700 })));
  let scenario: Scenario | undefined, bodies: Request[] = [];
  const clientKey = randomUUID();
  // The sandbox admits only this HTTP port. The client uses no account or real key.
  const server = createServer({ maxHeaderSize: 32 * 1024, requestTimeout: 4_000, headersTimeout: 4_000 }, (req, res) => {
    if (req.method !== "POST" || req.url?.split("?", 1)[0] !== "/v1/messages" || req.headers["x-api-key"] !== clientKey) {
      res.writeHead(404, { "x-should-retry": "false" }).end(); return;
    }
    void readRequestBody(req, 1024 * 1024).then(bytes => {
      const body = wire.safeParse(objectFromJson(bytes?.toString("utf8")));
      if (!body.success || scenario === undefined || bodies.length >= 3) {
        res.writeHead(400, { "x-should-retry": "false" }).end(); return;
      }
      const count = bodies.push(body.data);
      if (count === 1) reply(res, scenario);
      else if (scenario === "after409" && count === 2) rejectLate(res);
      else if (scenario === "afterSseError") {
        const repeat = DEVIN_ERRORS.request_already_failed;
        res.writeHead(repeat.status, { ...repeat.headers, "content-type": "application/json" })
          .end(toAnthropicErrorBody(repeat.type, streamError.text));
      } else reply(res);
    }).catch(() => res.destroy());
  });
  server.maxConnections = 4;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address();
    if (address === null || typeof address === "string") return err("no_loopback");
    const realHome = homedir();
    const policy = `(version 1)(allow default)(deny network*)` +
      `(deny file* (subpath ${JSON.stringify(join(realHome, ".claude"))}) (literal ${JSON.stringify(join(realHome, ".claude.json"))}))` +
      `(allow network-outbound (remote ip "localhost:${address.port}"))`;
    const run = (args: string[], cwd: string, signal?: AbortSignal, streamInput?: StreamInput) =>
      nativeProcess("/usr/bin/sandbox-exec", ["-p", policy, "claude", ...args], { cwd, timeoutMs: 16_000,
        ...(signal && { signal }), ...(streamInput && { streamInput }),
        env: { PATH: process.env["PATH"], HOME: clientHome, CLAUDE_CONFIG_DIR: clientConfig, TMPDIR: root,
          ...claudeClientEnv(MAX_OUTPUT_TOKENS), ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`,
          ANTHROPIC_API_KEY: clientKey } });
    const versionRun = await run(["--version"], root);
    const version = /^(\d+\.\d+\.\d+) \(Claude Code\)$/u.exec(versionRun.stdout.trim())?.[1];
    if (versionRun.failure || versionRun.cleanupError || versionRun.code !== 0 || version === undefined) {
      return err(`client_version_unavailable_${versionRun.failure ?? versionRun.code}`);
    }
    const observed: Partial<Record<Scenario, Request[]>> = {};
    for (const name of CASES) {
      scenario = name;
      bodies = [];
      const stop = new AbortController();
      const input = clientInput(name, () => stop.abort());
      const cwd = join(root, name);
      const marker = name === "afterInterrupt" ? watch(cwd, (_event, file) => {
        if (file === MARKER && bodies.length === 1) input.interrupt();
      }) : undefined;
      try {
        const tools = name === "afterSseError" ? "" : "Bash";
        const args = claudePrintArgs({ tools, allowedTools: tools, model: MODEL });
        args.splice(-1, 1, "stream-json", "--input-format", "stream-json", "--verbose");
        const ran = await run(args, cwd, stop.signal, input.streamInput);
        if (ran.failure || ran.cleanupError) return err(`${name}_${ran.failure ?? "cleanup"}_${bodies.length}`);
        observed[name] = bodies;
      } finally { marker?.close(); }
    }
    const [, lateOnly, followUp] = observed.after409 ?? [];
    const [, afterInterrupt, extraInterrupt] = observed.afterInterrupt ?? [];
    const [first, repeat, extra] = observed.afterSseError ?? [];
    if (lateOnly === undefined || followUp === undefined || !hasResult(lateOnly) || userTexts(lateOnly).length !== 0 ||
      !hasResult(followUp) || !hasFollow(followUp)) return err("after409_not_recorded");
    if (afterInterrupt === undefined || extraInterrupt !== undefined || !hasResult(afterInterrupt) || !hasFollow(afterInterrupt) ||
      !lastUser(afterInterrupt).some(block => block.type === "text" && typeof block.text === "string" && block.text.trim() === INTERRUPT)) {
      return err("afterInterrupt_not_recorded");
    }
    if (first === undefined || repeat === undefined || extra !== undefined) return err("afterSseError_not_recorded");
    if (!await equalFailureKey(first, repeat)) return err("afterSseError_key_not_proved");
    return ok({ version, after409: { lateOnly: clean(lateOnly), followUp: clean(followUp) }, afterInterrupt: clean(afterInterrupt),
      afterSseError: { first: clean(first), repeat: clean(repeat) } });
  } finally { await close(server); }
}

async function main(): Promise<number> {
  const base = process.argv[2];
  if (process.env["CI"] || process.env["GITHUB_ACTIONS"] || base === undefined || !isAbsolute(base) || !await privateFolder(base)) {
    process.stderr.write("Use a private scratch folder outside CI.\n"); return 1;
  }
  const root = await mkdtemp(join(await realpath(base), "client-forms-"));
  try {
    const result = await capture(root);
    if (!result.ok) { process.stderr.write(`${result.error}\n`); return 1; }
    process.stdout.write(`${JSON.stringify(result.value, null, 2)}\n`);
    return 0;
  } finally { await rm(root, { recursive: true, force: true }); }
}

void main().then(code => { process.exitCode = code; }, () => {
  process.stderr.write("Client forms probe failed.\n"); process.exitCode = 1;
});
