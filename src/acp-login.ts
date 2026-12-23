import type { Config } from "./config.js";
import {
  ACCEPT_TERMS, NOTHING_CHANGED, acceptsTerms, otherServiceConfig, planLoginConfig, readLoginConfig, saveLoginConfig, selectLoginConfigPath,
  type LoginConfigDeps, type LoginPrompts,
} from "./login-config.js";
import { CONTROL_CHARS } from "./logger.js";
import type { Result } from "./result.js";

export interface AcpLoginDeps extends LoginConfigDeps {
  readonly isTTY: boolean;
  readonly prompts: () => Promise<LoginPrompts>;
  readonly write: (line: string) => void;
}

export interface AcpLoginProfile {
  readonly notice: string;
  readonly question: string;
  readonly configName: string;
  readonly configBlock: Parameters<typeof planLoginConfig>[1];
  readonly checkVersion: (config: Config) => Promise<Result<{ readonly binaryPath: string; readonly version: string }, string>>;
  readonly closingLines: (binaryLabel: string, version: string) => readonly string[];
}

const label = (path: string): string => JSON.stringify(path).replace(CONTROL_CHARS, "?");

export const runAcpLogin = async (flags: ReadonlySet<string>, deps: AcpLoginDeps, profile: AcpLoginProfile): Promise<number> => {
  const refuse = (message: string): number => { deps.write(message); return 1; };
  deps.write(profile.notice);
  if (!flags.has(ACCEPT_TERMS)) {
    if (!deps.isTTY) return refuse(`Login needs a terminal. Use ${ACCEPT_TERMS} to accept the terms without a terminal.`);
    if (!await acceptsTerms(await deps.prompts(), profile.question)) return refuse(NOTHING_CHANGED);
  }

  const path = selectLoginConfigPath(deps);
  if (!path.ok) return refuse(path.error);
  const current = await readLoginConfig(path.value, deps);
  if (!current.ok) return refuse(current.error);
  const version = await profile.checkVersion(current.value.config);
  if (!version.ok) return refuse(version.error);
  const content = planLoginConfig(current.value, profile.configBlock, profile.configName, deps);
  if (!content.ok) return refuse(content.error);
  const saved = await saveLoginConfig(current.value, content.value, deps);
  if (!saved.ok) return refuse(saved.error);

  deps.write(`Subswitch config: ${path.value}`);
  for (const line of profile.closingLines(label(version.value.binaryPath), version.value.version)) deps.write(line);
  const pinned = otherServiceConfig(path.value, deps);
  if (pinned !== undefined) deps.write(`The macOS service uses ${label(pinned)}. This command updated ${path.value}.`);
  return 0;
};
