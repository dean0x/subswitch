import { execFile, spawn, type ChildProcess, type ExecFileException } from "node:child_process";
import { closeSync } from "node:fs";
import { detachedNodeArgs, detachedRelayEnv, type SpawnRelay } from "./relay-detach.js";
import type { HandoverChild } from "./relay-handover.js";
import { openBootLog, type HandoverRequest } from "./relay-record.js";
import { LAUNCHCTL_PATH, type LaunchctlRunner } from "./relay-service.js";
import { err, ok, type Result } from "./result.js";

export const spawnRelay: SpawnRelay = (executable, argv, options) => {
  try {
    return ok(spawn(executable, argv, { ...options, shell: false }));
  } catch {
    return err("child_exited");
  }
};

export function spawnHandoverChild(
  request: HandoverRequest, port: number, home: string, node: { execArgv: readonly string[]; env: Readonly<NodeJS.ProcessEnv> },
): Result<HandoverChild, "unsafe_path" | "child_exited"> {
  const env = detachedRelayEnv(node.env);
  if (!env.ok) return err("unsafe_path");
  const boot = openBootLog(port, home);
  if (!boot.ok) return boot;
  let child: ChildProcess | undefined;
  try {
    child = spawn(request.execPath, [...detachedNodeArgs(node.execArgv), request.entry, "serve", "--port", String(port), "--takeover"], {
      detached: true, stdio: ["ignore", "ignore", boot.value, "ipc"], env: env.value, shell: false,
    });
  } catch {
    return err("child_exited");
  } finally {
    try { closeSync(boot.value); } catch { /* The child already owns its copy. */ }
  }
  const spawned = child;
  let observer: Parameters<HandoverChild["observe"]>[0] | undefined;
  // Keep an error listener after release, since a late IPC callback can still fail.
  spawned.on("error", () => observer?.lost());
  if (spawned.pid === undefined) { spawned.unref(); return err("child_exited"); }
  return ok({
    pid: spawned.pid,
    isConnected: () => spawned.connected,
    observe(next) {
      observer = next;
      spawned.on("message", next.message);
      spawned.once("disconnect", next.lost);
      spawned.once("exit", next.exit);
      return () => {
        observer = undefined;
        spawned.off("message", next.message);
        spawned.off("disconnect", next.lost);
        spawned.off("exit", next.exit);
      };
    },
    send(message, handle) {
      try { spawned.send(message, handle, (error) => { if (error) observer?.lost(); }); }
      catch { observer?.lost(); }
    },
    disconnect() { if (spawned.connected) spawned.disconnect(); },
    unref: () => spawned.unref(),
    kill: () => { spawned.kill("SIGKILL"); },
  });
}

export function launchctlResult(error: ExecFileException | null): Result<number, string> {
  if (error === null) return ok(0);
  return typeof error.code === "number" ? ok(error.code) : err("launchctl did not complete");
}

export const runLaunchctl: LaunchctlRunner = async (_path, args, timeout) => {
  try {
    return await new Promise<Result<number, string>>((resolve) => {
      execFile(LAUNCHCTL_PATH, [...args], { shell: false, env: {}, timeout, killSignal: "SIGKILL", maxBuffer: 64 * 1024 }, (error) => {
        resolve(launchctlResult(error));
      });
    });
  } catch {
    return err("could not run launchctl");
  }
};
