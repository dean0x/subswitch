import { abortable } from "./abortable.js";
import { readCursorCommandOutput, type CursorRunner, type WorkspaceDir } from "./cursor-runner.js";

export type CursorSignIn = "signed in" | "signed out" | "unknown";

/** Read only the status line. Account and team text never leave this parser. */
const parseCursorStatus = (stdout: string): CursorSignIn => {
  const firstLine = stdout.split(/\r?\n/).find((line) => line.trim() !== "");
  const status = firstLine?.replace(/^[^\p{L}]*/u, "").trimEnd();
  if (status === "Logged in" || status?.startsWith("Logged in as ")) return "signed in";
  if (status === "Not logged in") return "signed out";
  return "unknown";
};

export const readCursorSignIn = async (runner: CursorRunner, workspace?: WorkspaceDir, signal?: AbortSignal): Promise<CursorSignIn> => {
  const output = await readCursorCommandOutput(runner, { kind: "status", ...(workspace === undefined ? {} : { workspace }) }, {
    timeoutMs: 5000, maxBytes: 4096, signal,
  });
  return output.ok ? parseCursorStatus(output.value.toString("utf8")) : "unknown";
};

interface Flight {
  readonly result: Promise<CursorSignIn>;
  readonly control: AbortController;
  waiters: number;
}

export const createCursorSignIn = (runner: CursorRunner) => {
  const flights = new Map<WorkspaceDir, Flight>();
  let tail: Promise<CursorSignIn> = Promise.resolve("unknown");

  const enqueue = (workspace: WorkspaceDir): Flight => {
    const control = new AbortController();
    const result = tail.then(() => readCursorSignIn(runner, workspace, control.signal))
      .catch((): CursorSignIn => "unknown")
      .finally(() => { flights.delete(workspace); });
    tail = result;
    const flight = { result, control, waiters: 0 };
    flights.set(workspace, flight);
    return flight;
  };

  return async (workspace: WorkspaceDir, signal?: AbortSignal): Promise<CursorSignIn> => {
    if (signal?.aborted) return "unknown";
    const flight = flights.get(workspace) ?? enqueue(workspace);
    flight.waiters++;
    try {
      return signal === undefined ? await flight.result : await abortable(flight.result, signal);
    } catch {
      return "unknown";
    } finally {
      if (--flight.waiters === 0 && signal?.aborted) {
        // Keep the admission slot until this queue entry settles.
        flight.control.abort();
        await flight.result;
      }
    }
  };
};
