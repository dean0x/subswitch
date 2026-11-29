import { copyFile, lstat, mkdtemp, realpath } from "node:fs/promises";
import { createServer } from "node:net";
import { isAbsolute, join, normalize } from "node:path";
import { createInterface } from "node:readline";
import { err, ok, type Result } from "../../src/result.js";

export type Mode = "dry-run" | "live";
export interface LiveArguments { readonly mode: Mode; readonly evidenceRoot: string }

const PRIVATE_SEGMENTS: ReadonlySet<string> = new Set([".claude", ".codex", ".cursor", ".kimi-code", ".kimi", ".ssh", ".gnupg"]);
const plainAbsolute = (path: string): boolean => isAbsolute(path) && normalize(path) === path &&
  !/[\x00-\x1f\x7f]/.test(path) && !path.split("/").some((part) => PRIVATE_SEGMENTS.has(part));
const MODE_FLAGS: ReadonlyMap<string, Mode> = new Map([["--dry-run", "dry-run"], ["--live", "live"]]);

export function parseArguments(args: readonly string[]): LiveArguments | undefined {
  if (args.length !== 3) return undefined;
  const at = args.indexOf("--evidence-root");
  if (at < 0) return undefined;
  const evidenceRoot = args[at + 1];
  const [flag] = args.filter((_, index) => index !== at && index !== at + 1);
  const mode = flag === undefined ? undefined : MODE_FLAGS.get(flag);
  if (mode === undefined || evidenceRoot === undefined || !plainAbsolute(evidenceRoot)) return undefined;
  return { mode, evidenceRoot };
}

export type GateCode = "ci" | "no_tty" | "phrase_mismatch";
export interface GateIO {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdinIsTTY: boolean;
  readonly stdoutIsTTY: boolean;
  ask(prompt: string): Promise<string | undefined>;
}

export async function confirmLive(io: GateIO, phrase: string): Promise<Result<void, GateCode>> {
  if (["CI", "GITHUB_ACTIONS"].some((name) => name in io.env)) return err("ci");
  if (!io.stdinIsTTY || !io.stdoutIsTTY) return err("no_tty");
  const answer = await io.ask(`Type this line to start the live check with its caps:\n  ${phrase}\n> `);
  return answer?.trim() === phrase ? ok(undefined) : err("phrase_mismatch");
}

export interface MainIO extends GateIO {
  out(line: string): void;
  run(args: LiveArguments): Promise<boolean>;
}

export async function gatedMain(args: readonly string[], io: MainIO, phrase: string,
  beforeLive?: () => Promise<Result<void, string>>): Promise<number> {
  const refuse = (code: string): number => { io.out(JSON.stringify({ success: false, code })); return 2; };
  const parsed = parseArguments(args);
  if (parsed === undefined) return refuse("invalid_input");
  if (parsed.mode === "live") {
    const gate = await confirmLive(io, phrase);
    if (!gate.ok) return refuse(gate.error);
    const ready = await beforeLive?.();
    if (ready?.ok === false) return refuse(ready.error);
  }
  return (await io.run(parsed)) ? 0 : 1;
}

export const askLine = (prompt: string): Promise<string | undefined> => new Promise((resolve) => {
  const terminal = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const timer = setTimeout(() => terminal.close(), 120_000);
  terminal.once("close", () => { clearTimeout(timer); resolve(undefined); });
  terminal.question(prompt, (answer) => { resolve(answer.slice(0, 512)); terminal.close(); });
});

export const prepareClientFolder = async (scratch: string, repo: string): Promise<Result<string, "client_folder_failed">> => {
  try {
    const folder = await mkdtemp(join(scratch, "client-"));
    await copyFile(join(repo, "package.json"), join(folder, "package.json"));
    return ok(folder);
  } catch {
    return err("client_folder_failed");
  }
};

export const freePort = (): Promise<number> => new Promise((resolve, reject) => {
  const probe = createServer();
  probe.once("error", reject);
  probe.listen(0, "127.0.0.1", () => {
    const address = probe.address();
    probe.close(() => (typeof address === "object" && address !== null ? resolve(address.port) : reject(new Error("no_port"))));
  });
});

/** Native Claude Code controls shared by the live checks. */
export const claudeClientEnv = (maxOutputTokens: number): Readonly<Record<string, string>> => ({
  CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(maxOutputTokens), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
});

export const claudePrintArgs = (options: { readonly tools: string; readonly allowedTools: string;
  readonly model: string }): string[] => [
  "--print", "--setting-sources", "", "--settings", '{"disableAllHooks":true}', "--disable-slash-commands",
  "--strict-mcp-config", "--no-session-persistence", "--tools", options.tools, "--allowedTools", options.allowedTools,
  "--permission-mode", "dontAsk", "--model", options.model, "--effort", "low", "--output-format", "json",
];

/** Require a real folder that only its owner can write. */
export const privateFolder = async (path: string): Promise<boolean> => {
  try {
    if (await realpath(path) !== path) return false;
    const stat = await lstat(path);
    return stat.isDirectory() && (stat.mode & 0o022) === 0 && (typeof process.getuid !== "function" || stat.uid === process.getuid());
  } catch {
    return false;
  }
};

export const readCapped = async (response: Response, limit: number): Promise<string> => {
  const reader = response.body?.getReader();
  if (reader === undefined) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let step = 0; step < 65_536 && size <= limit; step++) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString("utf8");
    size += value.byteLength;
    chunks.push(value);
  }
  await reader.cancel();
  return "";
};
