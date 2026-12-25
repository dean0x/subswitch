import { spawn, spawnSync } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import type { CliSpawn } from "../../src/cli-process.js";

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const account = "fake-account";
const privateText = "fake-email@example.invalid fake-org fake-token /Users/fake-account";
const side = "FAKE-DEVIN";
const offered = ["swe-2-flash-medium", "swe-1-6-slow"] as const;
const mode = "accept-edits";
const modeIds = [mode, "smart", "ask", "plan", "bypass"];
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
export const devinFakeMode = (currentValue: unknown) => ({ id: "mode", currentValue, options: modeIds.map(value => ({ value })) });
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

const fakeModules = ["devin-fake-acp", "devin-live-dry-run"];
let strippedModules: Promise<{ file: string; code: string }[]> | undefined;

export async function prepareDevinFake(root: string, name: string) {
  const install = join(root, "simulated-install"), bin = join(install, "bin"), helper = join(install, "libexec");
  for (const [folder, file] of [[bin, "devin"], [helper, "devin-telemetry"]] as const) {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await writeFile(join(folder, file), Buffer.from("feedfacf", "hex"), { mode: 0o700, flag: "wx" });
  }
  strippedModules ??= Promise.all(fakeModules.map(async module => ({ file: `${module}.mjs`,
    code: stripTypeScriptTypes(await readFile(new URL(`./${module}.ts`, import.meta.url), "utf8")) })));
  for (const { file, code } of await strippedModules) {
    await writeFile(join(install, file), code, { mode: 0o600, flag: "wx" });
  }
  const spawnFake = ((path, args, { cwd, env }) => {
    if (path !== join(bin, "devin")) throw new Error("fake_binary_required");
    return spawn(process.execPath, [join(install, "devin-fake-acp.mjs"), side, name, ...args],
      { cwd, env: { ...env, NODE_V8_COVERAGE: undefined }, detached: true, stdio: "pipe",
        ...(name.startsWith("leg:") ? { timeout: ["leg:stuck", "leg:status-hang"].includes(name) ? 8_000 : 5_000, killSignal: "SIGKILL" } : {}) });
  }) satisfies CliSpawn;
  return { path: bin, spawn: spawnFake, acpMs: name === "hang" ? 900 : 4_000 };
}

async function runFake(name: string, args: string[]) {
  const scenario = select(name);
  const has = (key: string) => key in scenario;
  const diag = () => process.stderr.write(`${side}: ${account} ${privateText}\n`);
  const json = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
  const signedOut = basename(process.env["XDG_DATA_HOME"] ?? "") === "empty-data" || has("signOut");
  if (args[0] === "--version") {
    if (name === "leg:bad-version" || name === "leg:wide-version") {
      process.stdout.write(name === "leg:bad-version" ? "unexpected version\n" : "x".repeat(4_097));
      return;
    }
    diag(); process.stdout.write(name === "leg:old-version" ? "devin 3000.17.26 (0a1b2c3d4e5f)\n" : "devin 3000.17.27 (0a1b2c3d4e5f)\n"); return;
  }
  if (args[0] === "auth") {
    diag();
    if (name === "leg:status-nonzero") process.exitCode = 7;
    const first = name === "leg:status-out" || signedOut ? "Not logged in." : name === "leg:status-unknown" ? "New status" : `Logged in as ${account}`;
    process.stdout.write(`${first}\nLogged in as private-status@example.invalid\n`);
    if (name === "leg:status-wide") process.stdout.write("x".repeat(4_096));
    if (name === "leg:status-combined") { process.stdout.write("x".repeat(2_000)); process.stderr.write("y".repeat(2_100)); }
    if (name === "leg:status-hang") await new Promise(resolve => setTimeout(resolve, 7_000));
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
  let frames = 0, prompts = 0;
  // These two write more error output than the relay keeps. A pipe can still hold a part when the write ends.
  // So they write twice the size that a test expects, and wait before they read a request.
  const longLog = { "leg:long-log": "cycles", "leg:long-log-stop": "builtin" }[name];
  if (longLog !== undefined) await new Promise(resolve => process.stderr.write("x".repeat(600_000), resolve));
  const leg = longLog ?? (name.startsWith("leg:") ? name.slice(4) : undefined);
  const step2 = name.startsWith("step2:") ? await import(new URL("./devin-live-dry-run.mjs", import.meta.url).href) as typeof import("./devin-live-dry-run.js") : undefined;
  let pendingPrompt: unknown, bridgeName: string | undefined, mcpSession: string | undefined;
  const choices = new Map<unknown, (option: unknown) => void>();
  const nextPermission = (choose: (option: unknown) => void) => {
    const id = `permit-${choices.size + 1}`;
    choices.set(id, choose);
    return id;
  };
  let server: ((method: string, id: number | undefined, params: object, extra?: Record<string, string>) => Promise<Response>) | undefined;
  const connect = async (post: NonNullable<typeof server>) => {
    await (await post("server/discover", 1, {})).text();
    const first = await post("initialize", 2, { protocolVersion: "2025-11-25", clientInfo: { name: "rmcp", version: privateText } });
    const session = first.headers.get("mcp-session-id");
    await first.text();
    if (session === null) return;
    mcpSession = session;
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
  const input = createInterface({ input: process.stdin });
  input.on("line", line => {
    if (++frames > 32) { input.close(); process.stdin.destroy(); return; }
    void reply(object(JSON.parse(line))).catch(() => { diag(); input.close(); process.stdin.destroy(); process.exitCode = 2; });
  });
  let outputCut = false;
  async function reply(frame: ReturnType<typeof object>) {
    const respond = (result: object) => json({ jsonrpc: "2.0", id: frame?.id, result });
    const update = (kind: string, data = {}) => json({ jsonrpc: "2.0", method: "session/update", params: {
      sessionId: account, update: { sessionUpdate: kind, ...data } } });
    const peerFault = (code: number, kind?: string, retryAfterSeconds?: number) => json({ jsonrpc: "2.0", id: frame?.id,
      error: { code, message: privateText, data: { "cognition.ai/errorKind": kind, "cognition.ai/retryAfterSeconds": retryAfterSeconds } } });
    const choose = choices.get(frame?.id);
    if (choose !== undefined) { choose(object(object(frame?.result)?.outcome)?.optionId); return; }
    if (frame?.method === "session/cancel" && (leg !== undefined || step2 !== undefined)) {
      // The relay sends a cancel before SIGTERM. A process that stops in a line sends no reply after it.
      if (outputCut) return;
      if (step2 !== undefined) {
        update("agent_message_chunk", { content: { type: "text", text: "late private reply" } });
        if (name === "step2:no-cancel-reply") return;
        await new Promise(resolve => setTimeout(resolve, name === "step2:slow-cancel" ? 4_300 : 50));
      }
      if (leg !== "stuck") {
        process.stdout.cork();
        json({ jsonrpc: "2.0", id: pendingPrompt, result: { stopReason: "cancelled" } });
        if (name === "step2:cancel-cut") process.stdout.write("cut");
        process.stdout.uncork();
      }
      return;
    }
    if (frame?.method === "session/prompt") {
      if (step2 !== undefined) {
        const blocks = object(frame.params)?.prompt;
        const text = Array.isArray(blocks) ? object(blocks[0])?.text : undefined;
        if (bridgeName === undefined || server === undefined || mcpSession === undefined || typeof text !== "string") throw Error("fixture_missing");
        pendingPrompt = frame.id;
        const post = server, headers = { "mcp-session-id": mcpSession };
        await step2.dryDevinTurn({ scenario: name.slice(6), config: args[args.indexOf("--config") + 1] ?? "", text, turn: ++prompts, bridge: bridgeName, update,
          cutOutput: () => { outputCut = true; },
          permission: (toolCall, options) => new Promise(resolve => {
            json({ jsonrpc: "2.0", id: nextPermission(resolve), method: "session/request_permission", params: { sessionId: account, toolCall, options } });
          }), call: async (tool, id) => object(object(await (await post("tools/call", id, { name: tool, arguments: {} }, headers)).json())?.result),
          settle: async () => (await post("server/discover", 0, {}, headers)).text(),
          clientRequest: method => json({ jsonrpc: "2.0", method, id: "fixture-request", params: { sessionId: account } }),
          end: (stopReason = "end_turn") => respond({ stopReason }), fail: (code = -32_001) => peerFault(code, code === -32_001 ? "deadline_exceeded" : undefined) });
        return;
      }
      if (leg !== undefined) {
        pendingPrompt = frame.id;
        prompts++;
        const text = (value: string, kind = "agent_message_chunk") => update(kind, { content: { type: "text", text: value } });
        const end = () => respond({ stopReason: "end_turn" });
        switch (leg) {
          case "wait": case "stuck":
            await writeFile(join(process.env["DEVIN_SESSIONS_DIR"] ?? "/dev/null", "prompt.started"), "", { mode: 0o600 });
            return;
          case "empty": return end();
          case "quota": return peerFault(-32_011);
          case "empty-response": return peerFault(-32_001, "empty_response");
          case "stream-quota": text("private thought", "agent_thought_chunk"); text("quota as text"); return peerFault(-32_011, undefined, 12);
          case "prompt-auth": return peerFault(-32_000);
          case "unknown": return peerFault(-32_001, "private_unknown_kind");
          case "missing-session": return peerFault(-32_001, "session_not_found");
          case "exit": process.exit(2);
          case "crash": process.kill(process.pid, "SIGKILL"); return;
          case "stdout-end": process.stdout.end(); return;
          case "usage":
            update("usage_update", { inputTokens: 1, outputTokens: 1 });
            update("usage_update", { inputTokens: prompts * 10, outputTokens: prompts * 200, cachedReadTokens: 3, cachedWriteTokens: 4, thoughtTokens: 5 });
            text("quota as text"); return end();
        }
        if (bridgeName === undefined || server === undefined || mcpSession === undefined) throw Error("bridge_required");
        const post = server, bridge = bridgeName, headers = { "mcp-session-id": mcpSession };
        const list = (id: string, withUpdates = false) => {
          const fields = { toolCallId: id, _meta: { "cognition.ai/inferenceToolName": "mcp_list_tools" } };
          update("tool_call", { ...fields, rawInput: {} });
          if (withUpdates) for (const status of ["in_progress", "completed"]) update("tool_call_update", { ...fields, status });
        };
        const status = (id: string, value: string) => update("tool_call_update", { toolCallId: id, status: value,
          _meta: { "cognition.ai/inferenceToolName": "mcp_call_tool" } });
        const report = (tool: string, id: string) => update("tool_call", devinFakeCall(bridge, tool, id));
        if (leg === "counter" || leg === "free-counter") {
          const free = leg === "free-counter";
          for (let i = 0; i <= (free ? 1024 : 256); i++) free ? list(`list-${i}`) : report("Read", `call-${i}`);
          return;
        }
        const blocks = object(frame.params)?.prompt;
        const promptText = Array.isArray(blocks) ? object(blocks[0])?.text : undefined;
        const history = typeof promptText === "string" ? promptText : "";
        if (leg === "one" && history.includes("fresh user text")) {
          if (!history.includes("saved result") || !history.includes("hello")) throw Error("history_required");
          text("full history"); return end();
        }
        if (leg === "builtin") return update("tool_call", { toolCallId: "builtin", name: "exec" });
        const call = async (tool: string, id: number) => {
          const response = await post("tools/call", id, { name: tool, arguments: { id } }, headers);
          return object(object(await response.json())?.result);
        };
        if (leg === "search") {
          if (history.includes('"type":"tool_result"')) {
            if (!history.includes("hello") || !history.includes("ToolSearch") || !history.includes("WebFetch")) throw Error("history_required");
            report("WebFetch", "replacement");
            text("limit missed"); return end();
          }
          for (let i = 0; i < 255; i++) update("tool_call", { ...devinFakeCall(bridge, "Read", `prior-${i}`), status: "completed" });
          report("ToolSearch", "search");
          await call("ToolSearch", 21);
          return end();
        }
        const permit = (tool: string, id: string) => new Promise<unknown>(resolve => {
          json({ jsonrpc: "2.0", method: "session/request_permission", id: nextPermission(resolve), params: {
            sessionId: account, toolCall: devinFakeCall(bridge, tool, id), options: [
              { kind: "allow_once", optionId: "once" }, { kind: "reject_once", optionId: "no" },
            ],
          } });
        });
        if (leg === "late-permission") {
          report("Read", "read");
          const held = call("Read", 21);
          for (let i = 0; i < 150; i++) {
            if (await readFile(join(process.env["HOME"] ?? "/dev/null", "permit"), "utf8").catch(() => "") === "yes") break;
            await new Promise(resolve => setTimeout(resolve, 5));
          }
          if (await permit("Read", "read") !== "once") throw Error("held_tool_refused");
          await permit("Write", "late");
          await held;
          return end();
        }
        if (leg === "unlisted") report("Other", "unknown");
        // The two reports that ended the live task of 2026-12-24.
        if (leg === "refused") for (const id of ["own-1", "own-2"]) {
          update("tool_call_update", { toolCallId: id, status: "failed", _meta: { "cognition.ai/inferenceToolName": "Read" },
            content: [{ type: "content", content: { type: "text", text: "This tool is not available." } }] });
        }
        if (["cycles", "one", "unnamed", "http-invalid", "unlisted", "refused"].includes(leg)) {
          if (leg === "http-invalid") {
            const response = await post("tools/call", 21, { name: "Read", arguments: [] }, headers);
            if (object(object(await response.json())?.result)?.isError !== true) throw Error("invalid_input_accepted");
            text("no tool"); return end();
          }
          if (leg === "cycles") list("list", true);
          if (leg === "unnamed") {
            update("tool_call", { toolCallId: "deferred" });
            update("tool_call_update", { ...devinFakeCall(bridge, "Read", "deferred"), status: "in_progress" });
          } else report("Read", "read");
          if (leg === "cycles" && await permit("Read", "read") !== "once") throw Error("tool_refused");
          const first = call("Read", 21);
          if (leg === "cycles") {
            status("read", "failed");
            report("Write", "write");
            const answers = await Promise.all([first, call("Write", 22)]);
            if (!answers.every((answer, i) => JSON.stringify(answer).includes(i === 0 ? '"text":"Read"' : '"text":"Write"')))
              throw Error("answers_out_of_order");
            status("write", "completed");
            report("Read", "again");
            await call("Read", 23);
          } else if ((await first)?.isError === true) return;
          return end();
        }
        text(args[acp + 4] ?? "no model"); return end();
      }
      if (has("connectOnPrompt") && server !== undefined) await connect(server);
      update("agent_message_chunk", { content: { type: "text", text: "Sample reply" } });
      respond({ stopReason: "end_turn" });
      return;
    }
    if (frame?.method === "initialize") {
      if (name === "step2:http-error") {
        const marker = join(process.env["TMPDIR"] ?? "/dev/null", "fixture-first-start");
        try { await writeFile(marker, "", { mode: 0o600, flag: "wx" }); return peerFault(-32_001, "unavailable"); }
        catch (error) { if (object(error)?.code !== "EEXIST") throw error; }
      }
      if (leg === "init-auth" || (leg !== undefined && signedOut)) return peerFault(-32_000);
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
    if (leg === "new-auth") return peerFault(-32_000);
    if (leg === "new-quota") return peerFault(-32_011);
    if (has("signOut")) {
      json({ jsonrpc: "2.0", id: frame.id, error: { code: -32000, message: privateText } }); return;
    }
    const params = object(frame.params), servers = params?.mcpServers;
    const entry = object(Array.isArray(servers) ? servers[0] : undefined);
    const url = entry?.url;
    if (typeof params?.cwd !== "string" || entry?.type !== "http" || typeof url !== "string" || !Array.isArray(entry.headers)) return;
    if (leg !== undefined && new URL(url).pathname !== "/__subswitch/devin/mcp") throw Error("wrong_bridge_path");
    const header = object(entry.headers[0]);
    if (typeof header?.name !== "string" || typeof header.value !== "string" || new URL(url).hostname !== "127.0.0.1") return;
    bridgeName = typeof entry.name === "string" ? entry.name : undefined;
    const headers = { [header.name]: header.value, "content-type": "application/json" };
    const current = args[acp + 4];
    const picked = offered.find(id => id === current) ?? offered[0];
    const configOptions = [devinFakeMode(mode), signedOut ? devinFakeModel("", []) : devinFakeModel(picked)];
    update("config_option_update", { configOptions });
    update("current_mode_update", { currentModeId: mode });
    update("session_info_update");
    update("available_commands_update", { availableCommands: [] });
    if ("update" in scenario) { update(scenario.update); return; }
    // The relay waits up to 2 s for a second call that Devin reported before the first HTTP call.
    const httpMs = name === "step2:run4" ? 5_000 : 2_000;
    server = (method, id, fields, extra = {}) => fetch(url, { method: "POST", headers: { ...headers, ...extra },
      body: JSON.stringify({ jsonrpc: "2.0", method, id, params: fields }), signal: AbortSignal.timeout(httpMs) });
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
    const pinned = args[args.indexOf("--config") + 1];
    if (args.includes("--config") && pinned !== undefined && leg !== "no-hook" && name !== "step2:no-hook") {
      const command = JSON.parse(await readFile(pinned, "utf8")).hooks.SessionStart[0].hooks[0].command;
      const old = leg === "old-hook" ? command.replace(/[0-9a-f]{32}/u, "0".repeat(32)) : command;
      if (spawnSync(old, { shell: "/bin/sh", timeout: 2_000, killSignal: "SIGKILL" }).status !== 0) throw Error("start_hook_failed");
    }
    if (leg === "changed-config") {
      const file = join(process.cwd(), "..", "config", "devin", "config.json");
      if (args[0] !== "--config" || args[1] !== file) throw Error("unexpected_config_path");
      await chmod(file, 0o600);
      await writeFile(file, "{}");
    }
    process.stdout.cork();
    respond({ sessionId: account, modes: { currentModeId: mode, availableModes: modeIds
      .map(id => ({ id, name: account })) }, configOptions, _meta: privateText });
    update("usage_update");
    process.stdout.uncork();
  }
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url && process.argv[2] === side) {
  await runFake(process.argv[3] ?? "pass", process.argv.slice(4));
}
