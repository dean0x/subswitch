import { after } from "node:test";
import { spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import { cliChildCommand, cliChildFolders, type CliChildFolders } from "./cli-child.js";

interface SpawnResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** One fresh folder set for the runs that bring no folders of their own. */
let sharedFolders: Promise<CliChildFolders> | undefined;
after(async () => {
  if (sharedFolders !== undefined) await rm((await sharedFolders).home, { recursive: true, force: true });
});

/**
 * Module-level cache: collapsed (args, cwd, env, folders) tuples → their single spawn.
 *
 * Tests that use unique mkdtemp directories or other env values always get
 * distinct keys, so they are never aliased to a previous result. Parallel suites
 * therefore share at most one live process per unique invocation tuple.
 */
const runCliCache = new Map<string, Promise<SpawnResult>>();

/**
 * Spawn the CLI with the given args. `cwd` defaults to the fresh home folder, and `env`
 * holds only the variables to add for the child. Bounded by a 10 s timeout so a hanging
 * serve never blocks the suite.
 *
 * Identical invocations (same args, cwd, env, folders) are memoised to a single spawn so
 * repeated `it()` blocks over the same command do not each pay a tsx start-up cost.
 */
export const runCli = async (
  args: string[],
  options: {
    cwd?: string;
    env?: Readonly<Record<string, string | undefined>>;
    folders?: CliChildFolders;
    timeoutMs?: number;
  } = {},
): Promise<SpawnResult> => {
  const { timeoutMs = 10_000 } = options;
  const folders = options.folders ?? (await (sharedFolders ??= cliChildFolders()));
  // NO_COLOR defaults to "1" (colour off) but caller-supplied env wins,
  // including an explicit NO_COLOR: undefined (i.e. unsetting it).
  const env = { NO_COLOR: "1", SUBSWITCH_CONFIG: "", ...options.env };
  const command = cliChildCommand(folders, args, { ...(options.cwd === undefined ? {} : { cwd: options.cwd }), env });

  const key = JSON.stringify([args, command.cwd, Object.entries(env).sort(([a], [b]) => a.localeCompare(b)), folders.home]);
  const cached = runCliCache.get(key);
  if (cached !== undefined) return cached;

  const promise = new Promise<SpawnResult>((resolve, reject) => {
    // Do NOT pass stdio: "inherit" — we need to capture stdout/stderr
    const proc = spawn(command.file, command.args, { cwd: command.cwd, env: command.env });

    let stdout = "";
    let stderr = "";
    proc.stdout?.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    proc.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });

    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      reject(new Error(`CLI timed out after ${timeoutMs}ms (args: ${args.join(" ")})`));
    }, timeoutMs);

    proc.on("close", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });

    proc.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });

  runCliCache.set(key, promise);
  return promise;
};
