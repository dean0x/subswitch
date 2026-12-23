import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { CliSpawn } from "../../src/cli-process.js";

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const account = "fake-account";
const privateText = "fake-email@example.invalid fake-org fake-token /Users/fake-account";
const side = "FAKE-DEVIN";
const offered = ["swe-2-flash-medium", "swe-1-6-slow"] as const;
const mode = "accept-edits";
const shellFiles = [".zshrc", ".zprofile", ".zshenv", ".bash_profile", ".bashrc", ".profile"];

export const devinFakeCall = (bridge: string, tool = "Read", toolCallId = "call") => ({
  toolCallId, _meta: { "cognition.ai/inferenceToolName": "mcp_call_tool" },
  rawInput: { server_name: bridge, tool_name: tool },
});

export const devinFakeOrders = ["UPH", "UHP", "PUH", "PHU", "HUP", "HPU"] as const;

export const playDevinFakeOrder = (order: typeof devinFakeOrders[number], script: {
  readonly sessionId: string;
  readonly toolCall: ReturnType<typeof devinFakeCall>;
  readonly permissionCall?: object;
  readonly options: readonly object[];
  readonly send: (frame: object) => void;
  readonly httpCall: () => void;
}): void => {
  const { sessionId, toolCall, permissionCall = toolCall, options, send, httpCall } = script;
  const frames = {
    U: { method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call", ...toolCall } } },
    P: { method: "session/request_permission", id: "permission", params: { sessionId, toolCall: permissionCall, options } },
  };
  for (const step of order) {
    if (step === "H") httpCall();
    else if (step === "U" || step === "P") send(frames[step]);
  }
};

export const devinFakeModel = (currentValue: unknown, values: readonly unknown[] = offered) =>
  ({ id: "model", currentValue, options: values.map(value => ({ value })) });
const scenarios = {
  pass: {}, marker: { marker: true }, prompt: { update: "agent_message_chunk" }, refused_flag: { rejectBoth: true },
  signed_out: { signOut: true }, permission: { agentRequest: "session/request_permission" },
  elicitation: { agentRequest: "elicitation/create" }, client_method: { agentRequest: "session/fake_extension" },
  non_json: { nonJson: true }, hang: { hang: true }, prompt_connect: { connectOnPrompt: true },
  reconnect: { reconnect: true },
} satisfies Record<string, { marker?: boolean; update?: string; rejectBoth?: boolean; signOut?: boolean;
  agentRequest?: string; nonJson?: boolean; hang?: boolean; connectOnPrompt?: boolean; reconnect?: boolean }>;
const select = (name: string): (typeof scenarios)[keyof typeof scenarios] =>
  Object.hasOwn(scenarios, name) ? scenarios[name as keyof typeof scenarios] : scenarios.pass;

export async function prepareDevinFake(root: string, name: string) {
  const bin = join(root, "simulated-install", "bin"), helper = join(root, "simulated-install", "libexec");
  for (const [folder, file] of [[bin, "devin"], [helper, "devin-telemetry"]] as const) {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await writeFile(join(folder, file), Buffer.from("feedfacf", "hex"), { mode: 0o700, flag: "wx" });
  }
  const spawnFake = ((path, args, { cwd, env }) => {
    if (path !== join(bin, "devin")) throw new Error("fake_binary_required");
    return spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", fileURLToPath(import.meta.url), side, name, ...args],
      { cwd, env: { ...env, NODE_V8_COVERAGE: undefined }, detached: true, stdio: "pipe" });
  }) satisfies CliSpawn;
  return { path: bin, spawn: spawnFake, acpMs: name === "hang" ? 900 : 4_000 };
}

async function runFake(name: string, args: string[]) {
  const scenario = select(name);
  const has = (key: string) => key in scenario;
  const diag = () => process.stderr.write(`${side}: ${account} ${privateText}\n`);
  const json = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
  const signedOut = basename(process.env["XDG_DATA_HOME"] ?? "") === "empty-data" || has("signOut");
  if (args[0] === "--version") { diag(); process.stdout.write("devin 3000.17.27 (0a1b2c3d4e5f)\n"); return; }
  if (args[0] === "auth") {
    diag();
    process.stdout.write(signedOut ? "Not logged in.\n" : `Logged in as ${account} ${privateText}\n`);
    return;
  }
  if (args[0] === "models") {
    diag();
    json({ families: [{ slug: "swe", family_label: account, variants: offered.map(model_uid => ({ model_uid })) }], account });
    return;
  }
  const acp = args.indexOf("acp"), positive = process.env["XDG_CONFIG_HOME"] === undefined;
  if (acp < 0 || args[acp + 1] !== "--process-model" || args[acp + 2] !== "in-process"
    || args[acp + 3] !== undefined && args[acp + 3] !== "--model") { process.exitCode = 2; return; }
  if (has("rejectBoth") && args.includes("--sandbox") && args.includes("--config")) { diag(); process.exitCode = 2; return; }
  const input = createInterface({ input: process.stdin });
  let frames = 0;
  let server: ((method: string, id: number | undefined, params: object, extra?: Record<string, string>) => Promise<Response>) | undefined;
  const connect = async (post: NonNullable<typeof server>) => {
    await (await post("server/discover", 1, {})).text();
    const first = await post("initialize", 2, { protocolVersion: "2025-11-25", clientInfo: { name: "rmcp", version: privateText } });
    const session = first.headers.get("mcp-session-id");
    await first.text();
    if (session === null) return;
    const headers = { "mcp-session-id": session };
    await (await post("notifications/initialized", undefined, {}, headers)).text();
    if (has("reconnect")) {
      const second = await post("initialize", 3, { protocolVersion: "2025-11-25" });
      await second.text();
      const listed = await post("tools/list", 4, {}, headers);
      const result = object(await listed.json())?.result;
      if (second.ok || !listed.ok || !Array.isArray(object(result)?.tools)) throw Error("unexpected_mcp_session");
    }
  };
  input.on("line", line => {
    if (++frames > 32) { input.close(); process.stdin.destroy(); return; }
    void reply(object(JSON.parse(line))).catch(() => { diag(); input.close(); process.stdin.destroy(); process.exitCode = 2; });
  });
  async function reply(frame: ReturnType<typeof object>) {
    const respond = (result: object) => json({ jsonrpc: "2.0", id: frame?.id, result });
    const update = (kind: string, data = {}) => json({ jsonrpc: "2.0", method: "session/update", params: {
      sessionId: account, update: { sessionUpdate: kind, ...data } } });
    if (frame?.method === "session/prompt") {
      if (has("connectOnPrompt") && server !== undefined) await connect(server);
      update("agent_message_chunk", { content: { type: "text", text: "Sample reply" } });
      respond({ stopReason: "end_turn" });
      return;
    }
    if (frame?.method === "initialize") {
      if (acp === 0 && !positive && !signedOut && "agentRequest" in scenario) {
        json({ jsonrpc: "2.0", method: scenario.agentRequest, id: 101, params: { account } }); return;
      }
      if (acp === 0 && !positive && !signedOut && has("nonJson")) { process.stdout.write(`${side}: ${privateText}\n`); return; }
      if (acp === 0 && !positive && !signedOut && has("hang")) {
        process.on("SIGTERM", () => {});
        setTimeout(() => { input.close(); process.stdin.destroy(); }, 10_000);
        return;
      }
      for (const method of ["_cognition.ai/mcp/serversChanged", "_cognition.ai/output"]) {
        json({ jsonrpc: "2.0", method, params: { state: privateText } });
      }
      respond({ protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true, sse: false }, account },
        authMethods: [{ id: "devin-browser", name: account }, { id: privateText }], agentInfo: { name: privateText, version: "3000.17.27" } });
      return;
    }
    if (frame?.method !== "session/new") return;
    if (has("signOut")) {
      json({ jsonrpc: "2.0", id: frame.id, error: { code: -32000, message: privateText } }); return;
    }
    const params = object(frame.params), servers = params?.mcpServers;
    const entry = object(Array.isArray(servers) ? servers[0] : undefined);
    const url = entry?.url;
    if (typeof params?.cwd !== "string" || entry?.type !== "http" || typeof url !== "string" || !Array.isArray(entry.headers)) return;
    const header = object(entry.headers[0]);
    if (typeof header?.name !== "string" || typeof header.value !== "string" || new URL(url).hostname !== "127.0.0.1") return;
    const headers = { [header.name]: header.value, "content-type": "application/json" };
    const current = args[acp + 4];
    const picked = offered.find(id => id === current) ?? offered[0];
    const configOptions = [signedOut ? devinFakeModel("", []) : devinFakeModel(picked)];
    update("config_option_update", { configOptions });
    update("current_mode_update", { currentModeId: mode });
    update("session_info_update");
    update("available_commands_update", { availableCommands: [] });
    if ("update" in scenario) { update(scenario.update); return; }
    server = (method, id, fields, extra = {}) => fetch(url, { method: "POST", headers: { ...headers, ...extra },
      body: JSON.stringify({ jsonrpc: "2.0", method, id, params: fields }), signal: AbortSignal.timeout(2_000) });
    if (!signedOut && !has("connectOnPrompt")) await connect(server);
    const root = process.env["TMPDIR"] ?? "/dev/null", home = process.env["HOME"] ?? "/dev/null";
    if (positive) {
      const control = JSON.parse(await readFile(join(home, ".claude.json"), "utf8"));
      const marker: unknown = control?.mcpServers?.probe?.args?.[0];
      if (typeof marker === "string" && marker.startsWith(`${root}/positive-markers-`) && basename(marker) === "mcp-marker") {
        const hooks = await readFile(join(home, ".claude", "settings.json"), "utf8");
        if (hooks.includes("SessionStart") && hooks.includes("hook-marker")) await writeFile(join(marker, "..", "hook-marker"), "");
        await writeFile(marker, "");
      }
    } else if (has("marker")) { await writeFile(join(root, "hook-marker"), ""); }
    const sessions = process.env["DEVIN_SESSIONS_DIR"];
    if (sessions !== undefined) await writeFile(join(sessions, "session.json"), privateText, { mode: 0o600 });
    if (process.env["SHELL"] !== undefined) throw Error("unexpected_shell");
    if (await readFile(join(home, shellFiles[0] ?? ""), "utf8").catch(() => "") !== "") await writeFile(join(root, ".zshrc-marker"), "");
    respond({ sessionId: account, modes: { currentModeId: mode, availableModes: [mode, "smart", "ask", "plan", "bypass"]
      .map(id => ({ id, name: account })) }, configOptions, _meta: privateText });
    update("usage_update");
  }
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url && process.argv[2] === side) {
  await runFake(process.argv[3] ?? "pass", process.argv.slice(4));
}
