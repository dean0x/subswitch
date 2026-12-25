import { lstatSync } from "node:fs";
import { join } from "node:path";
import { parseApiKeyFormat } from "./api-key-reader.js";
import type { CursorChannelAuth } from "./cursor-host-protocol.js";
import { registerExactCredential } from "./errors.js";
import { err, ok, type Result } from "./result.js";

export interface CursorAuthDeps {
  readonly env: Readonly<NodeJS.ProcessEnv>;
  readonly lstat?: (path: string) => void;
  readonly register?: (source: "cursor", key: string) => boolean;
}

export type CursorAuthFault = "key_refused" | "signed_out" | "auth_file_unavailable";

export const cursorKeyEnvPresence = (env: Readonly<NodeJS.ProcessEnv>): "present" | "absent" | "malformed" => {
  const raw = env.CURSOR_API_KEY;
  if (raw === undefined) return "absent";
  return parseApiKeyFormat(raw).ok ? "present" : "malformed";
};

/** Presence does not certify the file or any of its parent folders. */
export const probeCursorStoredSignIn = (
  home: string, lstat: (path: string) => void = lstatSync,
): Result<"present" | "absent", "auth_file_unavailable"> => {
  try {
    lstat(join(home, ".cursor", "sdk", "auth.json"));
    return ok("present");
  } catch (cause) {
    return cause instanceof Error && "code" in cause && cause.code === "ENOENT"
      ? ok("absent") : err("auth_file_unavailable");
  }
};

/** Pass an env key only in hello. A stored sign-in stays in the host. */
export const selectCursorAuth = (home: string, deps: CursorAuthDeps): Result<CursorChannelAuth, CursorAuthFault> => {
  const raw = deps.env.CURSOR_API_KEY;
  if (raw !== undefined) {
    const parsed = parseApiKeyFormat(raw);
    if (!parsed.ok) return err("key_refused");
    const register = deps.register ?? registerExactCredential;
    if (!register("cursor", parsed.value)) return err("key_refused");
    return ok({ source: "env", key: parsed.value });
  }
  const stored = probeCursorStoredSignIn(home, deps.lstat);
  if (!stored.ok) return stored;
  return stored.value === "present" ? ok({ source: "stored" }) : err("signed_out");
};
