/** Fixed codes only. An exec error can hold the output of the process. */
export type KeychainReadError = "missing" | "denied" | "timeout" | "output_too_large" | "exec_failed";

export const classifyExecError = (cause: unknown): KeychainReadError => {
  if (typeof cause !== "object" || cause === null) return "exec_failed";
  if ("signal" in cause && cause.signal != null) return "exec_failed";
  if (!("code" in cause)) return "exec_failed";
  // The four numeric statuses are OSStatus low bytes (reported, not live).
  switch (cause.code) {
    case 44: return "missing";
    case 128: // User canceled.
    case 36: // Interaction not allowed.
    case 51: return "denied"; // Authorization failed.
    case "ERR_CHILD_PROCESS_STDIO_MAXBUFFER": return "output_too_large";
    default: return "exec_failed";
  }
};

