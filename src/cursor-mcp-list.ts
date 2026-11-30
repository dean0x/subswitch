import { CURSOR_MCP_SERVER_NAME } from "./cursor-contract.js";
import { readCursorCommandOutput, type CursorRunner } from "./cursor-runner.js";
import { err, ok, type Result } from "./result.js";

const CACHE_MS = 30_000;
const TIMEOUT_MS = 10_000;
const MAX_BYTES = 64 * 1024;
const ROW = /^([A-Za-z0-9_-]{1,64}): (?:ready|Error: [^\p{Cc}\p{Zl}\p{Zp}]+)$/u;
const refused = err("preflight_failed" as const);
type Check = Result<void, "preflight_failed">;

const parse = (output: Buffer): Check => {
  try {
    if (!output.length) return ok(undefined);
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(output);
    for (const row of text.replace(/\r?\n$/, "").split(/\r?\n/)) {
      const match = ROW.exec(row);
      if (match === null || match[1] === CURSOR_MCP_SERVER_NAME) return refused;
    }
    return ok(undefined);
  } catch {
    return refused;
  }
};

/** Use one instance per relay, with its registered runner and a monotonic clock. */
export const createCursorMcpPreflight = (runner: CursorRunner, now: () => number) => {
  let validUntil = -Infinity;
  let flight: Promise<Check> | undefined;

  const read = async (): Promise<Check> => {
    const output = await readCursorCommandOutput(runner, { kind: "mcp-list" }, {
      maxBytes: MAX_BYTES, timeoutMs: TIMEOUT_MS,
    });
    if (!output.ok) return refused;
    const result = parse(output.value);
    if (result.ok) validUntil = now() + CACHE_MS;
    return result;
  };

  return {
    check: async (signal?: AbortSignal): Promise<Check> => {
      if (signal?.aborted) return refused;
      if (now() < validUntil) return ok(undefined);
      const pending = flight ??= read().finally(() => { flight = undefined; });
      if (signal === undefined) return pending;
      if (signal.aborted) return refused;
      // Each caller can stop waiting without stopping the shared child.
      let abort = (): void => {};
      const cancelled = new Promise<Check>((resolve) => { abort = () => resolve(refused); });
      signal.addEventListener("abort", abort, { once: true });
      try { return await Promise.race([pending, cancelled]); }
      finally { signal.removeEventListener("abort", abort); }
    },
  };
};
