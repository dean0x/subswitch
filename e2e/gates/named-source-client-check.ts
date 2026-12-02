import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { DEFAULT_PORT } from "../../src/config.js";
import { respondJson } from "../../src/provider-transport.js";
import { listenServer } from "../../src/server.js";
import { AGENT_NAME, clientArgs, clientEnv, HAIKU, namedAgents, NAMED_SOURCE } from "./fallback-client.js";
import { blocksOf, close, freePort, objectFromJson, ownText, readRequestBody, textOf } from "./live-check-shared.js";
import { nativeProcess } from "./native-process.js";

const HOST = "127.0.0.1";
const BODY_CAP = 256 * 1024;
const CALL_ID = "toolu_named_probe";
const CHILD_PROMPT = "Reply with OK. Do not use tools.";
const MAIN_PROMPT = `Call ${AGENT_NAME} once with this prompt: ${CHILD_PROMPT} Then reply with OK.`;
const Request = z.object({ model: z.string().min(1).max(256), stream: z.boolean().optional(),
  tools: z.array(z.object({ name: z.string() })).max(64).optional(),
  messages: z.array(z.object({ role: z.string(), content: z.unknown() })).max(32),
});
type AgentTool = "Agent" | "Task";
type Check = "A" | "B";
type Seen = typeof NAMED_SOURCE | "unexpected" | "none";
interface Client { readonly command: string; readonly args: readonly string[] }

function reply(res: ServerResponse, stream: boolean, model: string, tool?: AgentTool): void {
  const input = { description: "Named model probe", prompt: CHILD_PROMPT, subagent_type: AGENT_NAME };
  const block = tool === undefined ? { type: "text", text: "OK" } : { type: "tool_use", id: CALL_ID, name: tool, input };
  const usage = { input_tokens: 1, output_tokens: 1 };
  const stop = { stop_reason: tool === undefined ? "end_turn" : "tool_use", stop_sequence: null };
  const message = { id: "msg_named_probe", type: "message", role: "assistant", model, usage };
  if (!stream) {
    respondJson(res, 200, JSON.stringify({ ...message, content: [block], ...stop }));
    return;
  }
  const frames = [
    { type: "message_start", message: { ...message, content: [], stop_reason: null, stop_sequence: null } },
    { type: "content_block_start", index: 0, content_block: tool === undefined
      ? { type: "text", text: "" } : { ...block, input: {} } },
    { type: "content_block_delta", index: 0, delta: tool === undefined
      ? { type: "text_delta", text: "OK" } : { type: "input_json_delta", partial_json: JSON.stringify(input) } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: stop, usage }, { type: "message_stop" },
  ];
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(""));
}

function stub(check: Check, token: string) {
  let mainPhase: "start" | "continuation" | "notification" | "complete" = "start";
  let requests = 0;
  let seen: Seen = "none";
  let refused = false;
  const server = createServer({ requestTimeout: 5000, maxHeaderSize: 16 * 1024 }, (req, res) => {
    const deny = () => { refused = true; if (!res.destroyed) res.writeHead(400, { connection: "close" }).end(); };
    if (refused || requests >= 8 || req.method !== "POST" || req.headers.authorization !== `Bearer ${token}` ||
      req.headers["x-api-key"] !== undefined) { deny(); return; }
    requests += 1;
    const path = req.url?.split("?", 1)[0];
    if (path === "/v1/messages/count_tokens") { req.resume(); respondJson(res, 200, '{"input_tokens":1}'); return; }
    if (path !== "/v1/messages") { deny(); return; }
    void readRequestBody(req, BODY_CAP).then(bytes => {
      const body = Request.safeParse(objectFromJson(bytes?.toString(), BODY_CAP)).data;
      if (body === undefined || refused || res.destroyed) { deny(); return; }
      const stream = body.stream === true;
      if (check === "B" && mainPhase === "start") {
        const tool = body.tools?.find(item => item.name === "Agent" || item.name === "Task")?.name;
        if (body.model !== HAIKU || (tool !== "Agent" && tool !== "Task")) { deny(); return; }
        mainPhase = "continuation";
        reply(res, stream, HAIKU, tool);
        return;
      }
      const firstUser = body.messages.find(message => message.role === "user");
      const childPrompt = blocksOf(firstUser?.content)?.some(block => {
        const text = textOf(block);
        return text !== undefined && ownText(text) === CHILD_PROMPT;
      });
      if (check === "A" || childPrompt) {
        if (seen !== "none") { deny(); return; }
        seen = body.model === NAMED_SOURCE ? NAMED_SOURCE : "unexpected";
        if (seen === "unexpected") { deny(); return; }
        reply(res, stream, NAMED_SOURCE);
        return;
      }
      const blocks = blocksOf(body.messages.findLast(message => message.role === "user")?.content);
      const hasResult = blocks?.some(block => block["type"] === "tool_result" && block["tool_use_id"] === CALL_ID);
      if (body.model !== HAIKU || !hasResult || mainPhase === "complete") { deny(); return; }
      const notice = blocks?.some(block => {
        const text = textOf(block);
        if (text === undefined) return false;
        const open = "<task-notification>";
        const start = text.indexOf(open);
        if (start < 0) return false;
        const contentStart = start + open.length;
        const end = text.indexOf("</task-notification>", contentStart);
        if (end < 0) return false;
        const content = text.slice(contentStart, end);
        return content.includes(`<tool-use-id>${CALL_ID}</tool-use-id>`) && content.includes("<status>completed</status>");
      });
      // A background agent can add a completion notice to a new main request.
      if (notice && seen === NAMED_SOURCE) mainPhase = "complete";
      else if (mainPhase === "continuation") mainPhase = "notification";
      else { deny(); return; }
      reply(res, stream, HAIKU);
    }).catch(deny);
  });
  return { server, seen: () => seen, passed: () => !refused && seen === NAMED_SOURCE };
}

function launch(client: Client, args: readonly string[], cwd: string, home: string, port: number | undefined, token: string) {
  const realHome = homedir();
  const privatePaths = [".claude", ".claude.json", ".codex", "Library/Keychains"].map(path =>
    `(subpath ${JSON.stringify(join(realHome, path))})`).join(" ");
  // Apply the same limits to the version command and both client processes.
  const network = port === undefined ? "" : `(allow network-outbound (remote ip "localhost:${port}"))`;
  const profile = `(version 1) (allow default) (deny network*) ${network}
    (deny file-read* ${privatePaths} (subpath "/Library/Keychains"))
    (deny mach-lookup (global-name "com.apple.securityd") (global-name "com.apple.SecurityServer"))`;
  const env = { ...clientEnv(home, port ?? 0, token), XDG_DATA_HOME: join(home, "data"), XDG_STATE_HOME: join(home, "state"),
    XDG_RUNTIME_DIR: join(home, "tmp") };
  return nativeProcess("/usr/bin/sandbox-exec", ["-p", profile, client.command, ...client.args, ...args], { cwd, env, timeoutMs: 30_000 });
}

export async function runNamedClientCheck(out: (line: string) => void, client: Client = { command: "claude", args: [] }): Promise<boolean> {
  if (process.platform !== "darwin") { out("Use macOS for the named client check."); return false; }
  let scratch: string | undefined;
  let passed = false;
  try {
    scratch = await mkdtemp(join(await realpath(tmpdir()), "subswitch-named-probe-"));
    const versionHome = join(scratch, "version");
    await mkdir(join(versionHome, "tmp"), { recursive: true, mode: 0o700 });
    const version = await launch(client, ["--version"], versionHome, versionHome, undefined, `sk-ant-oat01-${randomUUID()}`);
    const stamp = /^(\d{1,4}\.\d{1,4}\.\d{1,4}(?:\.[a-f0-9]{1,8})?)(?: \(Claude Code\))?$/i.exec(version.stdout.trim())?.[1];
    if (version.code !== 0 || version.failure !== undefined || stamp === undefined) { out("Claude Code version unavailable."); return false; }
    out(`claudeVersion=${stamp}`);
    const results: boolean[] = [];
    for (const check of ["A", "B"] as const) {
      const home = join(scratch, check, "home");
      const cwd = join(scratch, check, "client");
      await mkdir(join(home, "tmp"), { recursive: true, mode: 0o700 });
      await mkdir(cwd, { mode: 0o700 });
      const port = await freePort();
      if (port === DEFAULT_PORT) return false;
      const token = `sk-ant-oat01-${randomUUID()}`;
      const origin = stub(check, token);
      try {
        const model = check === "A" ? ["--agents", namedAgents, "--agent", AGENT_NAME]
          : ["--agents", namedAgents, "--model", HAIKU];
        const tools = check === "A" ? "" : "Agent,Task";
        const bound = await listenServer(origin.server, port, HOST);
        const result = bound.ok ? await launch(client, [...clientArgs(tools, tools, model), "--no-session-persistence",
          "--max-turns", "2", "--", check === "A" ? CHILD_PROMPT : MAIN_PROMPT], cwd, home, port, token) : undefined;
        const ok = result?.code === 0 && result.failure === undefined && objectFromJson(result.stdout)?.["is_error"] === false && origin.passed();
        results.push(ok);
        out(`case=${check} result=${ok ? "pass" : "fail"} model=${origin.seen()}`);
      } finally {
        await close(origin.server);
      }
    }
    passed = results.every(Boolean);
  } catch {
    out("The named client check could not finish.");
  } finally {
    if (scratch !== undefined) await rm(scratch, { recursive: true, force: true }).catch(() => { passed = false; });
  }
  return passed;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 2) process.exitCode = 2;
  else process.exitCode = await runNamedClientCheck(line => process.stdout.write(`${line}\n`)) ? 0 : 1;
}
