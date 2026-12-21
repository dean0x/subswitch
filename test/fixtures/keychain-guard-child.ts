import { exec, execFile, execFileSync, execSync, fork, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

// Capture these functions at module load, as the credential store does.
const execFileAsync = promisify(execFile);
const execAsync = promisify(exec);
const target = process.argv[3];
if (target === undefined) throw new Error("Supply a fixture program");
const command = JSON.stringify(target);
const attempts: Readonly<Record<string, () => unknown>> = {
  spawn: () => once(spawn(target, [], { stdio: "ignore" }), "close"),
  spawnSync: () => spawnSync(target),
  execFile: () => once(execFile(target), "close"),
  execFileSync: () => execFileSync(target),
  exec: () => once(exec(command), "close"),
  execSync: () => execSync(`printf '' && ${command}`),
  fork: () => once(fork(fileURLToPath(import.meta.url), [], { execPath: target, stdio: "ignore" }), "close"),
  "execFile:promise": () => execFileAsync(target, [], { timeout: 1000 }),
  "execFile:bare promise": () => execFileAsync(basename(target), [], { timeout: 1000 }),
  "exec:promise": () => execAsync(`MODE=fixture command ${command}`),
  "spawn:shell": () => once(spawn(`exec ${command}`, { shell: true }), "close"),
  "execFileSync:shell": () => execFileSync("exec", [command], { shell: true }),
  "execSync:shell path": () => execSync("printf fixture", { shell: target }),
};

const mode = process.argv[2] ?? "";
if (mode === "normal") {
  const file = await execFileAsync(target);
  const shell = await execAsync("printf '%s' /fixture/security");
  process.stdout.write(JSON.stringify({ file, shell }));
} else {
  const attempt = attempts[mode];
  if (attempt === undefined) throw new Error("Supply a fixture mode");
  try {
    await attempt();
  } catch {
    process.exitCode = 0;
  }
  process.stdout.write("continued\n");
}
