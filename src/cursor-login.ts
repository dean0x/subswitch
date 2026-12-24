import { providerState } from "./config.js";
import { cursorKeyEnvPresence } from "./cursor-auth.js";
import { CURSOR_COMMAND_ERRORS, CURSOR_LOGIN_COMMAND, CURSOR_START_RETRY_DELAY_MS } from "./cursor-errors.js";
import type { CursorLoginStatus } from "./cursor-host-connection.js";
import { CURSOR_LOGIN_LIMIT_MS } from "./cursor-sdk-sign-in.js";
import type { LoginDeps } from "./login.js";
import { readLoginConfig, selectLoginConfigPath } from "./login-config.js";

const START_CLEAN = `Remove the folder cursor-sdk/home in the Subswitch state folder, then run ${CURSOR_LOGIN_COMMAND} again.`;

/** The host checks the owner, the mode, the type and the links of the stored file after the sign-in. */
const LOGIN_FAULTS = {
  auth_file_unsafe: `The stored Cursor sign-in is not private, so Subswitch does not use it. ${START_CLEAN}`,
  auth_file_unavailable: `Subswitch could not read the stored Cursor sign-in. ${START_CLEAN}`,
  login_failed: `The Cursor sign-in did not succeed. Run ${CURSOR_LOGIN_COMMAND} again, and finish the sign-in in the browser `
    + `in less than ${CURSOR_LOGIN_LIMIT_MS / 60_000} minutes.`,
} as const satisfies Readonly<Record<Exclude<CursorLoginStatus, "success">, string>>;

const KEY_NOTICES = {
  absent: undefined,
  present: "CURSOR_API_KEY is set. For a relay that starts from this shell, the key has priority over the new sign-in.",
  malformed: "CURSOR_API_KEY is set, but its value is not valid. A relay that starts from this shell refuses it and does not use the new "
    + "sign-in. Unset CURSOR_API_KEY to use the sign-in.",
} as const;

/** Say what the config does with the new sign-in. The login does not need a config, and `doctor` reports a bad one. */
const routeNotice = async (deps: LoginDeps): Promise<string | undefined> => {
  const path = selectLoginConfigPath(deps);
  const loaded = path.ok ? await readLoginConfig(path.value, deps) : path;
  if (!loaded.ok) return undefined;
  switch (providerState("cursor", loaded.value.config.providers.cursor).kind) {
    case "off": return "The config turns the Cursor route off: providers.cursor.enabled is false.";
    case "auto": return "The config has no providers.cursor block. The route works without it, but `subswitch doctor` then does not check the sign-in.";
    default: return undefined;
  }
};

export const runCursorLogin = async (_flags: ReadonlySet<string>, deps: LoginDeps): Promise<number> => {
  const refuse = (message: string): number => { deps.write(message); return 1; };
  const keyNotice = KEY_NOTICES[cursorKeyEnvPresence(deps.env)];
  if (keyNotice !== undefined) deps.write(keyNotice);
  const ended = await deps.withCursorHost((host) => host.login((url) => {
    deps.write("Open this URL in your browser to sign in to Cursor:");
    deps.write(url);
    deps.write("Subswitch waits for the end of the sign-in. Press Ctrl+C to stop.");
  }));
  if (!ended.ok) return refuse(CURSOR_COMMAND_ERRORS[ended.error]);
  if (ended.value !== "success") return refuse(LOGIN_FAULTS[ended.value]);
  deps.write("The Cursor sign-in is stored.");
  deps.write("Run `subswitch doctor` to check the route.");
  deps.write("A relay that runs uses the new sign-in for new conversations, without a restart. "
    + `After a refused request, this can take up to ${CURSOR_START_RETRY_DELAY_MS / 1000} seconds.`);
  deps.write("A relay that started with CURSOR_API_KEY keeps that key. To use the sign-in, run `subswitch restart` from a shell without the key.");
  const notice = await routeNotice(deps);
  if (notice !== undefined) deps.write(notice);
  return 0;
};
