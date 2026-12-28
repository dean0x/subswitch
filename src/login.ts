import { apiKeyEnvPresence, isApiKeyFormat, type ApiKeySpec } from "./api-key-reader.js";
import { isKeychainWriteKey, type KeychainWriteError } from "./api-key-store.js";
import {
  ACCEPT_TERMS, NOTHING_CHANGED, acceptsTerms, otherServiceConfig, planLoginConfig, readLoginConfig, saveLoginConfig, selectLoginConfigPath,
  type LoginConfigDeps, type LoginPrompts,
} from "./login-config.js";
import { isPlainObject } from "./plain-object.js";
import { err, ok, type Result } from "./result.js";
import { ZAI_KEY_SPEC } from "./zai-auth.js";
import { ZAI_TERMS_NOTICE } from "./zai-constants.js";

export interface LoginDeps extends LoginConfigDeps {
  readonly isTTY: boolean;
  readonly prompts: () => Promise<LoginPrompts>;
  readonly store: (key: string, spec: ApiKeySpec) => Promise<Result<void, KeychainWriteError>>;
  readonly readBack: (spec: ApiKeySpec) => Promise<string | undefined>;
  readonly write: (line: string) => void;
}

interface LoginProvider {
  readonly name: string;
  readonly flags: readonly string[];
  /** Flags that the command accepts and ignores, so that old scripts do not fail. The usage text does not list them. */
  readonly unlistedFlags?: readonly string[];
  /** True when the usage text does not list the command. */
  readonly unlisted?: boolean;
  run(flags: ReadonlySet<string>, deps: LoginDeps): Promise<number>;
}

interface LoginCommand {
  readonly provider: LoginProvider;
  readonly flags: ReadonlySet<string>;
}

type LoginKey = { readonly source: "env" } | { readonly source: "keychain"; readonly key: string };
const ENV_NAME = ZAI_KEY_SPEC.envName;

const readLoginKey = async (deps: LoginDeps, accept: boolean): Promise<Result<LoginKey, string>> => {
  if (!accept && !deps.isTTY) return err(`Use a terminal, or use ${ACCEPT_TERMS} with ${ENV_NAME}.`);
  const prompts = accept ? undefined : await deps.prompts();
  if (prompts !== undefined && !await acceptsTerms(prompts, "Do you accept this risk? Type yes to continue.")) return err(NOTHING_CHANGED);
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

const saveZaiConfig = async (path: string, key: LoginKey, deps: LoginDeps): Promise<Result<void, string>> => {
  const current = await readLoginConfig(path, deps);
  if (!current.ok) return current;
  const providers = current.value.raw["providers"];
  const zai = isPlainObject(providers) ? providers["zai"] : undefined;
  const region = isPlainObject(zai) ? (zai["region"] ?? "international") : "international";
  const content = planLoginConfig(current.value, { zai: { enabled: true, region } }, "Z.ai", deps);
  if (!content.ok) return content;
  if (key.source === "env") return saveLoginConfig(current.value, content.value, deps);
  return saveLoginConfig(current.value, content.value, deps, {
    beforeCommit: async () => {
      const stored = await deps.store(key.key, ZAI_KEY_SPEC);
      if (!stored.ok) return err("Could not store the Z.ai key in Keychain. The config did not change.");
      return await deps.readBack(ZAI_KEY_SPEC) === key.key ? ok(undefined)
        : err("Could not verify the Z.ai key in Keychain. The config did not change.");
    },
    commitError: "The Z.ai key is stored. The config did not change. You can safely run `subswitch login zai` again.",
  });
};

const reportZaiLogin = (path: string, source: LoginKey["source"], deps: LoginDeps): void => {
  deps.write(`Z.ai key source: ${source === "keychain" ? "macOS Keychain" : ENV_NAME}.`);
  deps.write(`Subswitch config: ${path}`);
  deps.write("Run `subswitch doctor` to check the route.");
  deps.write("A relay that loads the same file and can read the key turns Z.ai on at its next hot reload.");
  if (source === "keychain") deps.write("If you replaced a key, run `subswitch restart` to load the new key.");
  else deps.write("If the relay started before you set the key, run `subswitch stop`, then `subswitch serve --detach` from a shell that has the key.");
  const pinned = otherServiceConfig(path, deps);
  if (pinned !== undefined) deps.write(`The macOS service uses ${pinned}. This command updated ${path}.`);
};

const runZaiLogin = async (flags: ReadonlySet<string>, deps: LoginDeps): Promise<number> => {
  const refuse = (message: string): number => { deps.write(message); return 1; };
  deps.write(ZAI_TERMS_NOTICE);
  const key = await readLoginKey(deps, flags.has(ACCEPT_TERMS));
  if (!key.ok) return refuse(key.error);
  const path = selectLoginConfigPath(deps);
  if (!path.ok) return refuse(path.error);
  const saved = await saveZaiConfig(path.value, key.value, deps);
  if (!saved.ok) return refuse(saved.error);
  reportZaiLogin(path.value, key.value.source, deps);
  return 0;
};

/** The agy and Devin routes are on without a login step. */
const autoRouteLogin = (name: "agy" | "devin") => ({
  name, flags: [], unlistedFlags: [ACCEPT_TERMS],
  run: async (_flags: ReadonlySet<string>, deps: LoginDeps): Promise<number> => {
    deps.write(`Nothing to do: this route is on, unless \`providers.${name}.enabled\` is \`false\`.`);
    return 0;
  },
});

/** Grok signs in with its own program. The command only says that. */
const grokLogin = {
  name: "grok", flags: [], unlistedFlags: [ACCEPT_TERMS], unlisted: true,
  run: async (_flags: ReadonlySet<string>, deps: LoginDeps): Promise<number> => {
    deps.write("Subswitch has no sign-in command for Grok. Start `grok` in your terminal and sign in there.");
    return 0;
  },
};

const LOGIN_PROVIDERS = [
  { name: "zai", flags: [ACCEPT_TERMS], run: runZaiLogin },
  autoRouteLogin("agy"),
  autoRouteLogin("devin"),
  grokLogin,
] as const satisfies readonly LoginProvider[];

export const loginUsage = (table: readonly LoginProvider[] = LOGIN_PROVIDERS): readonly string[] =>
  table.filter(row => row.unlisted !== true).map(row => [`subswitch login ${row.name}`, ...row.flags.map(flag => `[${flag}]`)].join(" "));

export const parseLogin = (args: readonly string[], table: readonly LoginProvider[] = LOGIN_PROVIDERS): Result<LoginCommand, string> => {
  const [name, ...rest] = args;
  const provider = table.find(row => row.name === name);
  const flags = new Set(rest);
  if (provider === undefined || rest.length !== flags.size
    || rest.some(flag => !provider.flags.includes(flag) && provider.unlistedFlags?.includes(flag) !== true)) {
    return err(`Accepted login commands: ${loginUsage(table).join("; ")}.`);
  }
  return ok({ provider, flags });
};

export const runLogin = ({ provider, flags }: LoginCommand, deps: LoginDeps): Promise<number> => provider.run(flags, deps);
