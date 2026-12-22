import { parentPort, Worker, workerData } from "node:worker_threads";
import { readBoundedRegularFile } from "./bounded-file.js";
import type { DoctorJsonDeps } from "./doctor-json.js";
import { err, ok } from "./result.js";

// An import from another worker must not use that worker's data or message port.
if (parentPort !== null && process.argv[1] === import.meta.filename) {
  const input: unknown = workerData;
  if (typeof input === "object" && input !== null && "path" in input && typeof input.path === "string"
    && "cap" in input && typeof input.cap === "number") {
    const result = readBoundedRegularFile(input.path, input.cap);
    parentPort.postMessage(result.ok ? result.value : result.error.reason);
  }
}

function workerExecArgv(): string[] | undefined {
  if (!import.meta.filename.endsWith(".ts")) return undefined;
  // Older Node releases do not inherit the tsx loader in workers.
  const api = JSON.stringify(import.meta.resolve("tsx/esm/api"));
  const preload = `import { register } from ${api}; register();`;
  return ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, ...process.execArgv];
}

/** Keep synchronous credential I/O off the report thread. Stop the worker at the probe deadline. */
export const readDoctorFile: DoctorJsonDeps["readBoundedFile"] = async (path, cap, signal) => {
  const failed = (reason: "read" | "size" = "read") => err({ reason, message: "credential read failed" });
  if (signal.aborted) return failed();
  try {
    const worker = new Worker(new URL(import.meta.url), { execArgv: workerExecArgv(), workerData: { path, cap } });
    const abort = (): void => { void worker.terminate().catch(() => undefined); };
    signal.addEventListener("abort", abort, { once: true });
    try {
      return await new Promise((resolve) => {
        worker.once("message", (value: unknown) => {
          if (value === undefined) resolve(ok(undefined));
          else if (value instanceof Uint8Array && value.byteLength <= cap) resolve(ok(Buffer.from(value)));
          else resolve(failed(value === "size" ? "size" : "read"));
        });
        worker.once("error", () => resolve(failed()));
        worker.once("exit", () => resolve(failed()));
      });
    } finally {
      signal.removeEventListener("abort", abort);
    }
  } catch {
    return failed();
  }
};
