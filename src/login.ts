import { isAbsolute, join, resolve } from "node:path";
import { apiKeyEnvPresence, isApiKeyFormat, type ApiKeySpec } from "./api-key-reader.js";
import { isKeychainWriteKey, type KeychainWriteError } from "./api-key-store.js";
import { loadConfig, mergeConfigObjects, resolveConfigCandidates, type Config } from "./config.js";
import { checkSetupConfigKeys, checkSetupConfigText, parseExistingJson, readSetupConfig, type SetupConfigFs } from "./init.js";
import { isPlainObject } from "./plain-object.js";
import { err, ok, type Result } from "./result.js";
import { ZAI_KEY_SPEC } from "./zai-auth.js";
import { ZAI_TERMS_NOTICE } from "./zai-constants.js";

interface LoginPrompts {
  text(opts: { readonly message: string }): Promise<string | symbol | undefined>;
  password(opts: { readonly message: string }): Promise<string | symbol | undefined>;
}

export interface LoginDeps {
  readonly platform: NodeJS.Platform;
  readonly isTTY: boolean;
  readonly cwd: string;
  readonly env: Readonly<NodeJS.ProcessEnv>;
  readonly prompts: () => Promise<LoginPrompts>;
  readonly fs: SetupConfigFs;
  readonly store: (key: string, spec: ApiKeySpec) => Promise<Result<void, KeychainWriteError>>;
  readonly readBack: (spec: ApiKeySpec) => Promise<string | undefined>;
  readonly serviceConfigPath: () => string | undefined;
  readonly validateConfig: (config: Config) => boolean;
  readonly write: (line: string) => void;
}

interface LoginProvider {
  readonly name: string;
  readonly flags: readonly string[];
  run(flags: ReadonlySet<string>, deps: LoginDeps): Promise<number>;
}

interface LoginCommand {
  readonly provider: LoginProvider;
  readonly flags: ReadonlySet<string>;
}

type LoginKey = { readonly source: "env" } | { readonly source: "keychain"; readonly key: string };
const ACCEPT_TERMS = "--accept-terms";
const NOTHING_CHANGED = "Nothing changed.";
const ENV_NAME = ZAI_KEY_SPEC.envName;

const readLoginKey = async (deps: LoginDeps, accept: boolean): Promise<Result<LoginKey, string>> => {
  if (!accept && !deps.isTTY) return err(`Use a terminal, or use ${ACCEPT_TERMS} with ${ENV_NAME}.`);
  const prompts = accept ? undefined : await deps.prompts();
  if (prompts !== undefined) {
    const answer = await prompts.text({ message: "Do you accept this risk? Type yes to continue." });
    if (typeof answer !== "string" || answer.trim().toLowerCase() !== "yes") return err(NOTHING_CHANGED);
  }
  const presence = apiKeyEnvPresence(deps.env, ZAI_KEY_SPEC);
  if (deps.platform !== "darwin" || prompts === undefined) {
    return presence === "present" ? ok({ source: "env" }) : err(`Set a valid ${ENV_NAME} before you run this command.`);
  }
  if (presence !== "absent") deps.write(`${ENV_NAME} takes precedence for a relay that starts from this shell.`);
  for (let attempt = 0; attempt < 3; attempt++) {
    const key = await prompts.password({ message: "Z.ai Coding Plan key" });
    if (typeof key !== "string") return err(NOTHING_CHANGED);
    if (!isApiKeyFormat(key)) deps.write("The Z.ai key format is not valid.");
    else if (!isKeychainWriteKey(key)) deps.write(`This key cannot go into Keychain. Use ${ENV_NAME}.`);
    else return ok({ source: "keychain", key });
  }
  return err(NOTHING_CHANGED);
};

const planZaiConfig = (path: string, text: string | null, validate: LoginDeps["validateConfig"]): Result<string, string> => {
  const original = text ?? "{}";
  const parsed = parseExistingJson(original, path);
  if (!parsed.ok) return err(parsed.error.message);
  const existing = parsed.value;
  const supported = checkSetupConfigKeys(existing, path);
  if (!supported.ok) return err(supported.error.message);
  const valid = (content: string): boolean => {
    const loaded = loadConfig({ configPath: path, env: {}, readFile: () => content });
    return loaded.ok && validate(loaded.value.config);
  };
  if (!valid(original)) return err("The Subswitch config is not valid. Correct it before you run login.");
  const providers = existing["providers"];
  const zai = isPlainObject(providers) ? providers["zai"] : undefined;
  const region = isPlainObject(zai) ? (zai["region"] ?? "international") : "international";
  const merged = mergeConfigObjects(existing, { providers: { zai: { enabled: true, region } } });
  const content = checkSetupConfigText(`${JSON.stringify(merged, null, 2)}\n`);
  if (!content.ok) return err(content.error.message);
  return valid(content.value) ? content : err("Cannot prepare a valid Z.ai config.");
};

const saveZaiConfig = async (path: string, key: LoginKey, deps: LoginDeps): Promise<Result<void, string>> => {
  const original = await readSetupConfig(deps.fs, path, true);
  if (!original.ok) return err(original.error.message);
  const content = planZaiConfig(path, original.value, deps.validateConfig);
  if (!content.ok) return content;
  const stage = await deps.fs.stageWrite(path, content.value, original.value);
  if (!stage.ok) return err("Cannot prepare the Subswitch config file. Nothing changed.");
  try {
    if (key.source === "keychain") {
      const stored = await deps.store(key.key, ZAI_KEY_SPEC);
      if (!stored.ok) return err("Could not store the Z.ai key in Keychain. The config did not change.");
      if (await deps.readBack(ZAI_KEY_SPEC) !== key.key) return err("Could not verify the Z.ai key in Keychain. The config did not change.");
    }
    if ((await stage.value.commit()).ok) return ok(undefined);
    return err(key.source === "keychain"
      ? "The Z.ai key is stored. The config did not change. You can safely run `subswitch login zai` again."
      : "Cannot save the Subswitch config file. Nothing changed.");
  } finally { await stage.value.discard(); }
};

const reportZaiLogin = (path: string, source: LoginKey["source"], deps: LoginDeps): void => {
  deps.write(`Z.ai key source: ${source === "keychain" ? "macOS Keychain" : ENV_NAME}.`);
  deps.write(`Subswitch config: ${path}`);
  deps.write("Run `subswitch doctor` to check the route.");
  deps.write("A relay that loads the same file and can read the key turns Z.ai on at its next hot reload.");
  if (source === "keychain") deps.write("If you replaced a key, run `subswitch restart` to load the new key.");
  else deps.write("If the relay started before you set the key, run `subswitch restart` from a shell that has the key.");
  const pinned = deps.serviceConfigPath();
  if (pinned !== undefined && resolve(pinned) !== path) {
    deps.write(`The macOS service uses ${pinned}. This command updated ${path}.`);
  }
};

const runZaiLogin = async (flags: ReadonlySet<string>, deps: LoginDeps): Promise<number> => {
  const refuse = (message: string): number => { deps.write(message); return 1; };
  deps.write(ZAI_TERMS_NOTICE);
  const key = await readLoginKey(deps, flags.has(ACCEPT_TERMS));
  if (!key.ok) return refuse(key.error);
  const { paths: [path] } = resolveConfigCandidates({ cwd: deps.cwd, env: deps.env, userOnly: true });
  // Do not collapse a parent traversal across a link. The relay opens the selected path as written.
  if (!isAbsolute(path) || path !== resolve(path) || /[\x00-\x1F\x7F-\x9F]/.test(path)) {
    return refuse("Use an absolute Subswitch config file path without dot segments or extra separators.");
  }
  const project = join(deps.cwd, "subswitch.config.json");
  const comparable = (name: string) => deps.platform === "darwin" || deps.platform === "win32"
    ? name.normalize("NFC").toLowerCase() : name;
  if (comparable(path) === comparable(project)) return refuse(`Cannot write the project config at ${path}.`);
  const saved = await saveZaiConfig(path, key.value, deps);
  if (!saved.ok) return refuse(saved.error);
  reportZaiLogin(path, key.value.source, deps);
  return 0;
};

const LOGIN_PROVIDERS = [{ name: "zai", flags: [ACCEPT_TERMS], run: runZaiLogin }] as const satisfies readonly LoginProvider[];

export const loginUsage = (table: readonly LoginProvider[] = LOGIN_PROVIDERS): readonly string[] =>
  table.map(row => [`subswitch login ${row.name}`, ...row.flags.map(flag => `[${flag}]`)].join(" "));

export const parseLogin = (args: readonly string[], table: readonly LoginProvider[] = LOGIN_PROVIDERS): Result<LoginCommand, string> => {
  const [name, ...rest] = args;
  const provider = table.find(row => row.name === name);
  const flags = new Set(rest);
  if (provider === undefined || rest.length !== flags.size || rest.some(flag => !provider.flags.includes(flag))) {
    return err(`Accepted login commands: ${loginUsage(table).join("; ")}.`);
  }
  return ok({ provider, flags });
};

export const runLogin = ({ provider, flags }: LoginCommand, deps: LoginDeps): Promise<number> => provider.run(flags, deps);
