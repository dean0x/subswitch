import { checkDevinConfigSource, comparableConfigPath } from "./devin-config-source.js";
import { isAbsolute, join, resolve } from "node:path";
import { loadConfig, mergeConfigObjects, resolveConfigCandidates, type Config } from "./config.js";
import { checkSetupConfigKeys, checkSetupConfigText, parseExistingJson, readSetupConfig, type SetupConfigFs } from "./init.js";
import { err, ok, type Result } from "./result.js";

export const ACCEPT_TERMS = "--accept-terms";
export const NOTHING_CHANGED = "Nothing changed.";

export interface LoginPrompts {
  text(opts: { readonly message: string }): Promise<string | symbol | undefined>;
  password(opts: { readonly message: string }): Promise<string | symbol | undefined>;
}

export interface LoginConfigDeps {
  readonly platform: NodeJS.Platform;
  readonly cwd: string;
  readonly env: Readonly<NodeJS.ProcessEnv>;
  readonly fs: SetupConfigFs;
  readonly serviceConfigPath: () => string | undefined;
  readonly validateConfig: (config: Config) => boolean;
}

export interface LoginConfig {
  readonly path: string;
  readonly original: string | null;
  readonly raw: Record<string, unknown>;
  readonly config: Config;
}

/** Ask for a typed yes. An empty line, end of input or a cancel is a no. */
export const acceptsTerms = async (prompts: LoginPrompts, message: string): Promise<boolean> => {
  const answer = await prompts.text({ message });
  return typeof answer === "string" && answer.trim().toLowerCase() === "yes";
};

export interface LoginSourceCheck {
  readonly check: (path: string, project: boolean) => Result<void, string>;
  readonly refusal: (path: string, reason: string) => string;
}

/** Select the user file or the explicit file. Login never writes the project file. */
export const selectLoginConfigPath = (deps: LoginConfigDeps, source?: LoginSourceCheck): Result<string, string> => {
  const { paths: [path] } = resolveConfigCandidates({ cwd: deps.cwd, env: deps.env, userOnly: true });
  // Do not collapse a parent traversal across a link. The relay opens the selected path as written.
  if (!isAbsolute(path) || path !== resolve(path) || /[\x00-\x1F\x7F-\x9F]/.test(path)) {
    const message = "Use an absolute Subswitch config file path without dot segments or extra separators";
    return err(source === undefined ? `${message}.` : source.refusal(JSON.stringify(path), message));
  }
  const project = join(deps.cwd, "subswitch.config.json");
  const comparable = (name: string) => comparableConfigPath(name, deps.platform);
  const isProject = comparable(path) === comparable(project);
  const checked = source?.check(path, isProject);
  if (checked?.ok === false) return checked;
  return isProject ? err(`Cannot write the project config at ${path}.`) : ok(path);
};

const checkConfigText = (path: string, text: string, deps: LoginConfigDeps): Config | undefined => {
  const loaded = loadConfig({ configPath: path, env: {}, checkDevinSource: checkDevinConfigSource, readFile: () => text });
  return loaded.ok && deps.validateConfig(loaded.value.config) ? loaded.value.config : undefined;
};

export const readLoginConfig = async (path: string, deps: LoginConfigDeps): Promise<Result<LoginConfig, string>> => {
  const original = await readSetupConfig(deps.fs, path, true);
  if (!original.ok) return err(original.error.message);
  const text = original.value ?? "{}";
  const parsed = parseExistingJson(text, path);
  if (!parsed.ok) return err(parsed.error.message);
  const supported = checkSetupConfigKeys(parsed.value, path);
  if (!supported.ok) return err(supported.error.message);
  const config = checkConfigText(path, text, deps);
  return config === undefined ? err("The Subswitch config is not valid. Correct it before you run login.")
    : ok({ path, original: original.value, raw: parsed.value, config });
};

/** Merge one provider block. Check the complete text before a write. */
export const planLoginConfig = (
  current: LoginConfig, providers: Readonly<Record<string, Readonly<Record<string, unknown>>>>, label: string, deps: LoginConfigDeps,
): Result<string, string> => {
  const content = checkSetupConfigText(`${JSON.stringify(mergeConfigObjects(current.raw, { providers }), null, 2)}\n`);
  if (!content.ok) return err(content.error.message);
  return checkConfigText(current.path, content.value, deps) === undefined ? err(`Cannot prepare a valid ${label} config.`) : content;
};

/** Save the text only if the file did not change after the read. Run beforeCommit after the stage and before the rename. */
export const saveLoginConfig = async (
  current: LoginConfig, content: string, deps: LoginConfigDeps,
  { beforeCommit = async () => ok(undefined), commitError = "Cannot save the Subswitch config file. Nothing changed." }: {
    readonly beforeCommit?: () => Promise<Result<void, string>>;
    readonly commitError?: string;
  } = {},
): Promise<Result<void, string>> => {
  const stage = await deps.fs.stageWrite(current.path, content, current.original);
  if (!stage.ok) return err("Cannot prepare the Subswitch config file. Nothing changed.");
  try {
    const ready = await beforeCommit();
    if (!ready.ok) return ready;
    return (await stage.value.commit()).ok ? ok(undefined) : err(commitError);
  } finally { await stage.value.discard(); }
};

/** Return the installed macOS service config path if it is not the file that login changed. */
export const otherServiceConfig = (path: string, deps: LoginConfigDeps): string | undefined => {
  const pinned = deps.serviceConfigPath();
  return pinned !== undefined && resolve(pinned) !== path ? pinned : undefined;
};
