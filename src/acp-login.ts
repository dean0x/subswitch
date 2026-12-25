import type { Config } from "./config.js";
import {
  ACCEPT_TERMS, NOTHING_CHANGED, acceptsTerms, otherServiceConfig, planLoginConfig, readLoginConfig, saveLoginConfig, selectLoginConfigPath,
  type LoginConfigDeps, type LoginPrompts, type LoginSourceCheck,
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
  readonly preflight?: { readonly source: LoginSourceCheck; readonly check: () => Result<void, string> };
  readonly checkVersion: (config: Config) => Promise<Result<{ readonly binaryPath: string; readonly version: string }, string>>;
  readonly closingLines: (binaryLabel: string, version: string) => readonly string[];
}

const label = (path: string): string => JSON.stringify(path).replace(CONTROL_CHARS, "?");

export const runAcpLogin = async (flags: ReadonlySet<string>, deps: AcpLoginDeps, profile: AcpLoginProfile): Promise<number> => {
  const refuse = (message: string): number => { deps.write(message); return 1; };
  const readCurrent = async () => {
    const path = selectLoginConfigPath(deps, profile.preflight?.source);
    return path.ok ? readLoginConfig(path.value, deps) : path;
  };
  const beforeNotice = profile.preflight === undefined ? undefined : await readCurrent();
  if (beforeNotice?.ok === false) return refuse(beforeNotice.error);
  const ready = profile.preflight?.check();
  if (ready?.ok === false) return refuse(ready.error);
  deps.write(profile.notice);
  if (!flags.has(ACCEPT_TERMS)) {
    if (!deps.isTTY) return refuse(`Login needs a terminal. Use ${ACCEPT_TERMS} to accept the terms without a terminal.`);
    if (!await acceptsTerms(await deps.prompts(), profile.question)) return refuse(NOTHING_CHANGED);
  }

  const current = beforeNotice ?? await readCurrent();
  if (!current.ok) return refuse(current.error);
  const version = await profile.checkVersion(current.value.config);
  if (!version.ok) return refuse(version.error);
  const { path } = current.value;
  const source = profile.preflight?.source;
  const checked = source?.check(path, false);
  if (checked?.ok === false) return refuse(checked.error);
  const content = planLoginConfig(current.value, profile.configBlock, profile.configName, deps);
  if (!content.ok) return refuse(content.error);
  const saved = await saveLoginConfig(current.value, content.value, deps, source === undefined ? {} : {
    beforeCommit: async () => source.check(path, false),
  });
  if (!saved.ok) return refuse(saved.error);

  deps.write(`Subswitch config: ${path}`);
  for (const line of profile.closingLines(label(version.value.binaryPath), version.value.version)) deps.write(line);
  const pinned = otherServiceConfig(path, deps);
  if (pinned !== undefined) deps.write(`The macOS service uses ${label(pinned)}. This command updated ${path}.`);
  return 0;
};
