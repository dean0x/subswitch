import { lstatSync, type Stats } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { parseApiKeyFormat } from "./api-key-reader.js";
import type { CursorHostToParent } from "./cursor-host-protocol.js";
import type { CursorSdk } from "./cursor-sdk-loader.js";
import { isPrivateFile } from "./private-file.js";
import { err, ok, type Result } from "./result.js";
import { isPrivateFolder } from "./routing/state-dir.js";

/** The one permitted service of a stored key. This value is only compared. */
const KEY_BACKEND = "https://api2.cursor.sh";
const MAX_AUTH_FILE_BYTES = 64 * 1024;
export const CURSOR_LOGIN_LIMIT_MS = 25 * 60_000;

type PathFault = "signed_out" | "auth_file_unavailable" | "auth_file_unsafe";
export type CursorSignInFault = PathFault | "key_refused";
export interface CursorSignIn {
  readonly key: string;
  readonly expiresAtMs: number;
}
type LoginStatus = Extract<CursorHostToParent, { kind: "login_end" }>["status"];

const credentialsSchema = z.object({
  version: z.literal(1), backendUrl: z.string(), apiKey: z.string(),
  apiKeyExpiresAtMs: z.int().positive().max(8_640_000_000_000_000),
});

const isOwnFolder = (stat: Stats): boolean =>
  stat.isDirectory() && (stat.mode & 0o022) === 0 && stat.uid === process.getuid?.();

const checkPaths = (paths: readonly (readonly [string, (stat: Stats) => boolean])[]): Result<void, PathFault> => {
  try {
    for (const [path, isSafe] of paths) if (!isSafe(lstatSync(path))) return err("auth_file_unsafe");
    return ok(undefined);
  } catch (cause) {
    return err(cause instanceof Error && "code" in cause && cause.code === "ENOENT" ? "signed_out" : "auth_file_unavailable");
  }
};

const authFile = (home: string): string => join(home, ".cursor", "sdk", "auth.json");
// The home folder is private, so other users can not reach the folders in it.
const authFolders = (home: string) =>
  [[home, isPrivateFolder], [join(home, ".cursor"), isOwnFolder], [join(home, ".cursor", "sdk"), isPrivateFolder]] as const;

/** Check the private sign-in before the SDK class reads it, because that class also repairs a wrong mode. */
export const readCursorSignIn = async (
  sdk: Pick<CursorSdk, "FileCredentialStore">, home: string, now: () => number = Date.now,
): Promise<Result<CursorSignIn, CursorSignInFault>> => {
  const file = authFile(home);
  const safe = checkPaths([...authFolders(home), [file, (stat) => isPrivateFile(stat) && stat.size <= MAX_AUTH_FILE_BYTES]]);
  if (!safe.ok) return safe;
  let raw: unknown;
  try { raw = await new sdk.FileCredentialStore(file).load(); } catch { return err("auth_file_unavailable"); }
  const stored = credentialsSchema.safeParse(raw);
  if (!stored.success) return err("auth_file_unavailable");
  const { apiKey, apiKeyExpiresAtMs: expiresAtMs, backendUrl } = stored.data;
  const key = parseApiKeyFormat(apiKey);
  if (!key.ok || backendUrl !== KEY_BACKEND) return err("key_refused");
  return expiresAtMs > now() ? ok({ key: key.value, expiresAtMs }) : err("signed_out");
};

/** Run the browser sign-in of the SDK. Report only a fixed status and the URL. */
export const signInToCursor = async (
  sdk: Pick<CursorSdk, "Cursor" | "FileCredentialStore">, home: string, showUrl: (url: string) => boolean, stopped: AbortSignal,
): Promise<LoginStatus> => {
  const folders = checkPaths(authFolders(home));
  if (!folders.ok && folders.error !== "signed_out") return folders.error;
  const refused = new AbortController();
  const signal = AbortSignal.any([stopped, refused.signal, AbortSignal.timeout(CURSOR_LOGIN_LIMIT_MS)]);
  try {
    if (signal.aborted) return "login_failed";
    // The result holds the key. Do not read it.
    await sdk.Cursor.auth.login({
      openBrowser: false, store: new sdk.FileCredentialStore(authFile(home)), signal,
      onLoginUrl: (url: unknown) => { if (typeof url !== "string" || !showUrl(url)) refused.abort(); },
    });
  } catch {
    return "login_failed";
  }
  const saved = await readCursorSignIn(sdk, home);
  if (saved.ok) return "success";
  return saved.error === "auth_file_unsafe" || saved.error === "auth_file_unavailable" ? saved.error : "login_failed";
};
