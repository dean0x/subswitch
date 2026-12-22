import { AGY_TERMS_NOTICE } from "./agy-contract.js";
import { AGY_ERRORS } from "./agy-errors.js";
import {
  ACCEPT_TERMS, NOTHING_CHANGED, acceptsTerms, otherServiceConfig, planLoginConfig, readLoginConfig, saveLoginConfig, selectLoginConfigPath,
} from "./login-config.js";
import type { LoginDeps } from "./login.js";
import { CONTROL_CHARS } from "./logger.js";

const label = (path: string): string => JSON.stringify(path).replace(CONTROL_CHARS, "?");

export const runAgyLogin = async (flags: ReadonlySet<string>, deps: LoginDeps): Promise<number> => {
  const refuse = (message: string): number => { deps.write(message); return 1; };
  deps.write(AGY_TERMS_NOTICE);
  if (!flags.has(ACCEPT_TERMS)) {
    if (!deps.isTTY) return refuse(`Login needs a terminal. Use ${ACCEPT_TERMS} to accept the terms without a terminal.`);
    if (!await acceptsTerms(await deps.prompts(), "Accept these terms and turn on the agy route? Type yes to continue.")) {
      return refuse(NOTHING_CHANGED);
    }
  }

  const path = selectLoginConfigPath(deps);
  if (!path.ok) return refuse(path.error);
  const current = await readLoginConfig(path.value, deps);
  if (!current.ok) return refuse(current.error);
  const version = await deps.checkAgyVersion(current.value.config.providers.agy.binaryPath);
  if (!version.ok) return refuse(AGY_ERRORS[version.error].text);
  const content = planLoginConfig(current.value, { agy: { enabled: true } }, "agy", deps);
  if (!content.ok) return refuse(content.error);
  const saved = await saveLoginConfig(current.value, content.value, deps);
  if (!saved.ok) return refuse(saved.error);

  deps.write(`Subswitch config: ${path.value}`);
  deps.write(`agy: ${label(version.value.binaryPath)} (${version.value.version})`);
  deps.write("Subswitch does not check the agy sign-in. If agy is not signed in, sign in to agy before the first agy: turn.");
  deps.write("Run `subswitch doctor` to check the route.");
  deps.write("A relay that loads this file turns the route on at its next reload.");
  const pinned = otherServiceConfig(path.value, deps);
  if (pinned !== undefined) deps.write(`The macOS service uses ${label(pinned)}. This command updated ${path.value}.`);
  return 0;
};
