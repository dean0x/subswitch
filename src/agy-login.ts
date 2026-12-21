import { AGY_TERMS_NOTICE } from "./agy-contract.js";
import { AGY_ERRORS } from "./agy-errors.js";
import { loadLoginConfig, writeLoginConfig } from "./login-config.js";
import { resolve } from "node:path";
import type { LoginProvider } from "./login.js";
import { CONTROL_CHARS } from "./logger.js";
import { checkAgyLoginVersion } from "./server.js";

const ACCEPT_TERMS = "--accept-terms";
const label = (path: string): string => JSON.stringify(path).replace(CONTROL_CHARS, "?");

export const createAgyLogin = (checkVersion = checkAgyLoginVersion): LoginProvider => ({
  name: "agy",
  flags: [ACCEPT_TERMS],
  async handle(flags, io) {
    io.out(AGY_TERMS_NOTICE);
    const fail = (text: string): 1 => { io.errOut(text); return 1; };
    if (!flags.has(ACCEPT_TERMS)) {
      if (!io.terminal) return fail("Login needs a terminal. Use --accept-terms to accept the terms without a terminal.");
      if ((await io.ask("Accept these terms and turn on the agy route? Type yes to continue."))?.trim().toLowerCase() !== "yes") {
        io.out("Nothing changed.");
        return 1;
      }
    }

    const config = await loadLoginConfig(io);
    if (!config.ok) return fail(config.error);
    const version = await checkVersion(config.value.config.providers.agy.binaryPath, io.home, io.env);
    if (!version.ok) return fail(AGY_ERRORS[version.error].text);
    const written = await writeLoginConfig(config.value, { providers: { agy: { enabled: true } } }, io);
    if (!written.ok) return fail(written.error);

    const { path } = config.value;
    io.out(`Config: ${label(path)}`);
    io.out(`agy: ${label(version.value.binaryPath)} (${version.value.version})`);
    io.out("Subswitch does not check the agy sign-in. If agy is not signed in, sign in to agy before the first agy: turn.");
    io.out("Run `subswitch doctor` to check the route.");
    io.out("A relay that loads this file turns the route on at its next reload.");
    const pinned = io.pinnedServiceConfig();
    if (pinned !== undefined && resolve(pinned) !== path) {
      io.out(`The macOS service uses ${label(pinned)}, not ${label(path)}.`);
    }
    return 0;
  },
});
