import { realpath } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { loadConfig, mergeConfigObjects, resolveConfigCandidates, type Config } from "./config.js";
import { checkSetupConfigText, parseExistingJson, readSetupConfig, type InitFsDeps } from "./init.js";
import { err, ok, type Result } from "./result.js";

export interface LoginConfigIo {
  readonly cwd: string;
  readonly env: Readonly<NodeJS.ProcessEnv>;
  readonly fs: Pick<InitFsDeps, "readFile" | "writeFile">;
}

interface LoginConfig {
  readonly path: string;
  readonly raw: Record<string, unknown>;
  readonly source: string | null;
  readonly config: Config;
}

const invalid = "The Subswitch config is invalid. Fix the file before you run login again.";

// Parse one snapshot. Do not read project settings or write schema defaults.
const validate = (path: string, text: string, env: LoginConfigIo["env"]): Result<Config, string> => {
  try {
    const loaded = loadConfig({ configPath: path, env, readFile: () => text });
    return loaded.ok ? ok(loaded.value.config) : err(invalid);
  } catch {
    return err(invalid);
  }
};

export async function loadLoginConfig(io: LoginConfigIo): Promise<Result<LoginConfig, string>> {
  const target = resolveConfigCandidates({ env: io.env, cwd: io.cwd });
  const selected = target.kind === "project" ? target.paths[1] : target.paths[0];
  if (selected === undefined) return err("No user or explicit Subswitch config path is available.");
  const path = resolve(io.cwd, selected);
  const project = resolveConfigCandidates({ cwd: io.cwd, env: {}, globalConfigPath: false }).paths[0];
  if (basename(path).toLowerCase() === basename(project)) {
    try {
      if (await realpath(dirname(path)) === await realpath(io.cwd)) return err("Login does not change the project config.");
    } catch (cause) {
      if (!(cause instanceof Error && "code" in cause && cause.code === "ENOENT")) {
        return err("Subswitch could not verify the config folder.");
      }
    }
  }

  const existing = await readSetupConfig(io.fs, path, true);
  if (!existing.ok) return err("Subswitch could not read a regular config file with one link within the size limit.");
  const text = existing.value ?? "{}";
  const raw = parseExistingJson(text, path);
  if (!raw.ok) return err(invalid);
  const parsed = validate(path, text, io.env);
  if (!parsed.ok) return parsed;
  return ok({ path, raw: raw.value, source: existing.value, config: parsed.value });
}

export async function writeLoginConfig(
  current: LoginConfig, overlay: Record<string, unknown>, io: LoginConfigIo,
): Promise<Result<void, string>> {
  const text = checkSetupConfigText(`${JSON.stringify(mergeConfigObjects(current.raw, overlay), null, 2)}\n`);
  if (!text.ok) return err(text.error.message);
  const parsed = validate(current.path, text.value, io.env);
  if (!parsed.ok) return parsed;
  const latest = await readSetupConfig(io.fs, current.path, true);
  if (!latest.ok || latest.value !== current.source) return err("The config changed. Run login again.");
  try {
    await io.fs.writeFile(current.path, text.value);
    return ok(undefined);
  } catch {
    return err("Subswitch could not write the config.");
  }
}
