import { runAcpLogin } from "./acp-login.js";
import { AGY_TERMS_NOTICE } from "./agy-contract.js";
import { AGY_ERRORS } from "./agy-errors.js";
import type { LoginDeps } from "./login.js";
import { err } from "./result.js";

export const runAgyLogin = (flags: ReadonlySet<string>, deps: LoginDeps): Promise<number> => runAcpLogin(flags, deps, {
  notice: AGY_TERMS_NOTICE,
  question: "Accept these terms and turn on the agy route? Type yes to continue.",
  configName: "agy",
  configBlock: { agy: { enabled: true } },
  checkVersion: async (config) => {
    const version = await deps.checkAgyVersion(config.providers.agy.binaryPath);
    return version.ok ? version : err(AGY_ERRORS[version.error].text);
  },
  closingLines: (binary, version) => [
    `agy: ${binary} (${version})`,
    "Subswitch does not check the agy sign-in. If agy is not signed in, sign in to agy before the first agy: turn.",
    "Run `subswitch doctor` to check the route.",
    "A relay that loads this file turns the route on at its next reload.",
  ],
});
