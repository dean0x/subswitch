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
const shellFiles = [".zshrc", ".zprofile", ".zshenv", ".bash_profile", ".bashrc", ".profile"];
const scenarios = {
  pass: {}, marker: { marker: true }, prompt: { update: "agent_message_chunk" }, refused_flag: { rejectBoth: true },
  signed_out: { signOut: true }, permission: { agentRequest: "session/request_permission" },
  elicitation: { agentRequest: "elicitation/create" }, client_method: { agentRequest: "session/fake_extension" },
  non_json: { nonJson: true }, hang: { hang: true },
} satisfies Record<string, { marker?: boolean; update?: string; rejectBoth?: boolean; signOut?: boolean;
  agentRequest?: string; nonJson?: boolean; hang?: boolean }>;
const select = (name: string): (typeof scenarios)[keyof typeof scenarios] =>
  Object.hasOwn(scenarios, name) ? scenarios[name as keyof typeof scenarios] : scenarios.pass;

export async function prepareDevinFake(root: string, name: string) {
  const bin = join(root, "simulated-install", "bin"), helper = join(root, "simulated-install", "libexec");
  for (const [folder, file] of [[bin, "devin"], [helper, "devin-telemetry"]] as const) {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await writeFile(join(folder, file), Buffer.from("feedfacf", "hex"), { mode: 0o700, flag: "wx" });
  }
  const spawnFake: CliSpawn = (path, args, { cwd, env }) => {
    if (path !== join(bin, "devin")) throw new Error("fake_binary_required");
    return spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", fileURLToPath(import.meta.url), side, name, ...args],
      { cwd, env: { ...env, NODE_V8_COVERAGE: undefined }, detached: true, stdio: "pipe" });
  };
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
    process.stdout.write(`${signedOut ? "not logged in" : "logged in as"} ${account} ${privateText}\n`);
    if (signedOut) process.exitCode = 1;
    return;
  }
  if (args[0] === "models") {
    diag();
    json({ families: [{ id: "opus", name: account, models: [{ id: "opus-4.6", name: account, organization: privateText }, { id: privateText }] }], account });
    return;
  }
  const acp = args.indexOf("acp"), positive = process.env["XDG_CONFIG_HOME"] === undefined;
  if (acp < 0 || args[acp + 1] !== "--process-model" || args[acp + 2] !== "in-process"
    || args[acp + 3] !== undefined && args[acp + 3] !== "--model") { process.exitCode = 2; return; }
  if (has("rejectBoth") && args.includes("--sandbox") && args.includes("--config")) { diag(); process.exitCode = 2; return; }
  const input = createInterface({ input: process.stdin });
  let frames = 0;
  input.on("line", line => {
    if (++frames > 8) { input.close(); process.stdin.destroy(); return; }
    void reply(object(JSON.parse(line))).catch(() => { diag(); input.close(); process.stdin.destroy(); process.exitCode = 2; });
  });
  async function reply(frame: ReturnType<typeof object>) {
    const respond = (result: object) => json({ jsonrpc: "2.0", id: frame?.id, result });
    const update = (kind: string) => json({ jsonrpc: "2.0", method: "session/update", params: {
      sessionId: account, update: { sessionUpdate: kind, text: privateText } } });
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
      respond({ protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true, sse: false }, account },
        authMethods: [{ id: "devin-login", name: account }, { id: privateText }], agentInfo: { name: privateText, version: "3000.17.27" } });
      return;
    }
    if (frame?.method !== "session/new") return;
    if (signedOut) { json({ jsonrpc: "2.0", id: frame.id, error: { code: -32000, message: privateText, data: { reason: privateText } } }); return; }
    const params = object(frame.params), servers = params?.mcpServers;
    const server = object(Array.isArray(servers) ? servers[0] : undefined);
    if (typeof params?.cwd !== "string" || server?.type !== "http" || typeof server.url !== "string" || !Array.isArray(server.headers)) return;
    const header = object(server.headers[0]);
    if (typeof header?.name !== "string" || typeof header.value !== "string" || new URL(server.url).hostname !== "127.0.0.1") return;
    const headers = { [header.name]: header.value, "content-type": "application/json" };
    const signal = AbortSignal.timeout(2_000);
    update("available_commands_update");
    json({ jsonrpc: "2.0", method: "_fixture.dev/state", params: { state: privateText } });
    if ("update" in scenario) { update(scenario.update); return; }
    const post = (method: string, id: number, params: object, extra = {}) => fetch(server.url as string, { method: "POST",
      headers: { ...headers, ...extra }, body: JSON.stringify({ jsonrpc: "2.0", method, id, params }), signal });
    const initialized = await post("initialize", 1, { protocolVersion: "2025-03-26", clientInfo: { name: "fixture", version: privateText } });
    const session = initialized.headers.get("mcp-session-id");
    await initialized.text();
    if (session === null) return;
    const listed = await post("tools/list", 2, {}, { "mcp-session-id": session });
    await listed.text();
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
    respond({ sessionId: account, modes: { currentModeId: "normal", availableModes: [{ id: "normal", name: account }] },
      models: { availableModels: [{ modelId: "opus-4.6", name: account }] }, configOptions: [{ id: "model", name: account, currentValue: "opus-4.6",
        options: [{ value: "opus-4.6", name: account }, { value: privateText }] }], _meta: privateText });
    update("usage_update");
  }
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url && process.argv[2] === side) {
  await runFake(process.argv[3] ?? "pass", process.argv.slice(4));
}
