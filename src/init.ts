import { mkdir, readFile as fsReadFile } from "node:fs/promises";
import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { dirname, join, parse, sep } from "node:path";
import { z } from "zod";
import { type Result, ok, err } from "./result.js";
import { DEFAULT_PORT, DEFAULT_CODEX_AUTH_FILE, expandHome, detectLegacyConfigKeys, MAX_CONFIG_BYTES, renderLegacyKeyEntry } from "./config.js";
import { readBoundedRegularFile } from "./bounded-file.js";
import { isPlainObject } from "./plain-object.js";
import { isOwnerControlledFile, stagePrivateWrite } from "./private-file.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type SettingsTarget = "local" | "shared";

export interface InitOptions {
  readonly port: number;
  readonly settingsTarget: SettingsTarget;
}

export type InitError =
  | { readonly kind: "malformed_json"; readonly message: string }
  | { readonly kind: "invalid_input"; readonly message: string }
  | { readonly kind: "write_error"; readonly message: string }
  | { readonly kind: "legacy_config"; readonly message: string };

// ---------------------------------------------------------------------------
// Validation schemas (parse at boundaries)
// ---------------------------------------------------------------------------

export const PortSchema = z.coerce.number().int().min(1).max(65535, { message: "port must be between 1 and 65535" });

export const SettingsTargetSchema = z.enum(["local", "shared"]);

// ---------------------------------------------------------------------------
// Init dispatch decision (pure — injectable for tests)
// ---------------------------------------------------------------------------

export type InitDispatchDecision = "interactive" | "non-interactive" | "refuse";

/**
 * Pure: determine which init path to take based on terminal/environment state.
 * - "interactive": both TTYs present, no CI env, no --yes → run the clack wizard.
 * - "non-interactive": --yes is set (anywhere) → run the non-interactive writer.
 * - "refuse": non-TTY / CI without explicit --yes → fail closed; caller must not write files.
 */
export const resolveInitDispatch = (
  stdinIsTTY: boolean,
  stdoutIsTTY: boolean,
  hasCIEnv: boolean,
  yesFlag: boolean,
): InitDispatchDecision => {
  if (stdinIsTTY && stdoutIsTTY && !hasCIEnv && !yesFlag) return "interactive";
  if (yesFlag) return "non-interactive";
  return "refuse";
};

// ---------------------------------------------------------------------------
// Prompts seam — injectable for tests (A2.12) [F25/F4/F23]
// ---------------------------------------------------------------------------

interface TextOptions {
  readonly message: string;
  readonly placeholder?: string;
  readonly initialValue?: string;
  readonly validate?: (value: string) => string | undefined;
}

interface SelectOption {
  readonly value: string;
  readonly label: string;
  readonly hint?: string;
}

interface SelectOptions {
  readonly message: string;
  readonly options: ReadonlyArray<SelectOption>;
  readonly initialValue?: string;
}

interface Spinner {
  start(msg: string): void;
  stop(msg: string): void;
}

/**
 * Abstraction seam for clack prompts — injectable for tests.
 * The real implementation (makeClackPrompts) lazy-imports @clack/prompts so
 * the heavy module is never loaded on non-interactive paths.
 */
export interface InitPrompts {
  intro(title: string): void;
  warn(message: string): void;
  text(opts: TextOptions): Promise<string | symbol>;
  select(opts: SelectOptions): Promise<string | symbol>;
  isCancel(v: unknown): v is symbol;
  cancel(message: string): void;
  spinner(): Spinner;
  note(message: string, title?: string): void;
  outro(message: string): void;
}

/**
 * Factory: lazily imports @clack/prompts and adapts it as InitPrompts.
 * Lazy import means clack is NEVER loaded on non-interactive paths (doctor, serve,
 * help, version). Call only when actually entering the interactive path. [F25/F4/F23]
 *
 * @clack/prompts was compiled without exactOptionalPropertyTypes, so its optional
 * property types include `undefined` implicitly. We bridge with `as unknown` casts
 * at the call sites — this is intentional and locally contained to this factory.
 */
export const makeClackPrompts = async ({ cancelOnEof = false } = {}): Promise<InitPrompts & {
  password(opts: { readonly message: string }): Promise<string | symbol>;
}> => {
  const clack = await import("@clack/prompts");

  // Typed bridge: relax exactOptionalPropertyTypes at the clack boundary.
  // clack's types pre-date exactOptionalPropertyTypes, so optional props are
  // effectively `T | undefined`. We cast to `unknown` then to the clack type
  // to satisfy tsc without leaking `any` into our own interface. [boundary-validation]
  type ClackText = typeof clack.text;
  type ClackSelect = typeof clack.select;

  const callText = clack.text as unknown as (o: unknown) => ReturnType<ClackText>;
  const callSelect = clack.select as unknown as (o: unknown) => ReturnType<ClackSelect>;
  const withEof = async <T,>(prompt: (signal?: AbortSignal) => Promise<T>): Promise<T> => {
    if (!cancelOnEof) return prompt();
    const input = process.stdin;
    const controller = new AbortController();
    const end = () => controller.abort();
    const key = (char: string | undefined) => { if (char === "\x04") end(); };
    if (input.readableEnded || input.destroyed) end();
    input.once("end", end);
    input.on("keypress", key);
    try { return await prompt(controller.signal); }
    finally { input.off("end", end); input.off("keypress", key); }
  };

  return {
    intro: (title) => clack.intro(title),
    warn: (message) => clack.log.warn(message),
    text: (opts) => withEof(signal => callText({
      message: opts.message,
      ...(signal !== undefined ? { signal } : {}),
      ...(opts.placeholder !== undefined ? { placeholder: opts.placeholder } : {}),
      ...(opts.initialValue !== undefined ? { initialValue: opts.initialValue } : {}),
      ...(opts.validate !== undefined ? { validate: opts.validate } : {}),
    })),
    password: (opts) => withEof(signal => clack.password({ ...opts, ...(signal !== undefined ? { signal } : {}) })),
    select: (opts) =>
      callSelect({
        message: opts.message,
        options: opts.options.map((o) => ({
          value: o.value,
          label: o.label,
          ...(o.hint !== undefined ? { hint: o.hint } : {}),
        })),
        ...(opts.initialValue !== undefined ? { initialValue: opts.initialValue } : {}),
      }) as Promise<string | symbol>,
    isCancel: (v) => clack.isCancel(v),
    cancel: (message) => clack.cancel(message),
    spinner: () => {
      const s = clack.spinner();
      return { start: (m) => s.start(m), stop: (m) => s.stop(m) };
    },
    note: (message, title) => clack.note(message, title),
    outro: (message) => clack.outro(message),
  };
};

// ---------------------------------------------------------------------------
// Pure planning (no side effects — unit-testable)
// ---------------------------------------------------------------------------

export interface SettingsWritePlan {
  readonly path: string;
  readonly content: string;
}

export interface ConfigWritePlan {
  readonly path: string;
  readonly content: string;
}

/**
 * Single source of truth for the Claude settings file path.
 * Used by planSettingsWrite and executeInit to avoid drift.
 */
export const settingsPathFor = (target: SettingsTarget, projectDir: string): string => {
  const filename = target === "local" ? ".claude/settings.local.json" : ".claude/settings.json";
  return join(projectDir, filename);
};

/**
 * Parse `json` and assert it is a plain object.
 * Returns the parsed object on success, or a malformed_json error referencing `path`.
 * Shared by planSettingsWrite and planConfigWrite.
 */
export const parseExistingJson = (json: string, path: string): Result<Record<string, unknown>, InitError> => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return err({ kind: "malformed_json", message: `${path}: malformed JSON — fix or delete this file and run init again` });
  }
  if (!isPlainObject(parsed)) {
    return err({ kind: "malformed_json", message: `${path}: expected a JSON object — fix or delete this file and run init again` });
  }
  return ok(parsed);
};

/**
 * Pure: merge ANTHROPIC_BASE_URL into an existing (or absent) settings JSON file.
 * Preserves all other keys. Fails on malformed JSON.
 * No side effects — callers supply the current file content.
 */
export const planSettingsWrite = (
  existingJson: string | null,
  port: number,
  settingsTarget: SettingsTarget,
  projectDir: string,
): Result<SettingsWritePlan, InitError> => {
  const path = settingsPathFor(settingsTarget, projectDir);
  const baseUrl = `http://127.0.0.1:${port}`;

  let existing: Record<string, unknown> = {};
  if (existingJson !== null) {
    const parseResult = parseExistingJson(existingJson, path);
    if (!parseResult.ok) return err(parseResult.error);
    existing = parseResult.value;
  }

  // Merge ONLY env.ANTHROPIC_BASE_URL — preserve all other keys untouched.
  const existingEnv = isPlainObject(existing["env"]) ? existing["env"] : {};

  const merged: Record<string, unknown> = {
    ...existing,
    env: { ...existingEnv, ANTHROPIC_BASE_URL: baseUrl },
  };

  return ok({ path, content: `${JSON.stringify(merged, null, 2)}\n` });
};

/**
 * Pure: merge port into an existing (or absent) subswitch.config.json.
 * Preserves every other top-level key.
 *
 * Fails on malformed JSON or non-object input.
 * No side effects — callers supply the current file content.
 */
export const planConfigWrite = (
  existingJson: string | null,
  port: number,
  projectDir: string,
): Result<ConfigWritePlan, InitError> => {
  const path = join(projectDir, "subswitch.config.json");

  let existing: Record<string, unknown> = {};
  if (existingJson !== null) {
    const parseResult = parseExistingJson(existingJson, path);
    if (!parseResult.ok) return err(parseResult.error);
    existing = parseResult.value;
  }

  const supported = checkSetupConfigKeys(existing, path);
  if (!supported.ok) return supported;

  const merged: Record<string, unknown> = {
    ...existing,
    port,
  };

  const content = checkSetupConfigText(`${JSON.stringify(merged, null, 2)}\n`);
  return content.ok ? ok({ path, content: content.value }) : content;
};

export const checkSetupConfigKeys = (existing: Record<string, unknown>, path: string): Result<void, InitError> => {
  const legacyKeys = detectLegacyConfigKeys(existing);
  if (legacyKeys.length === 0) return ok(undefined);
  return err({
    kind: "legacy_config",
    message: `unsupported config keys in ${path} — ` + legacyKeys.map(renderLegacyKeyEntry).join("; ") +
      `. Edit the file to match subswitch.config.example.json, or delete it and run init again.`,
  });
};

/** Refuse a setup input or output that the relay cannot load. */
export const checkSetupConfigText = (text: string): Result<string, InitError> =>
  Buffer.byteLength(text, "utf8") <= MAX_CONFIG_BYTES ? ok(text)
    : err({ kind: "invalid_input", message: `Subswitch config exceeds ${MAX_CONFIG_BYTES} bytes` });

// ---------------------------------------------------------------------------
// Effectful write (injectable fs deps for tests)
// ---------------------------------------------------------------------------

export interface InitFsDeps {
  /** Return null for a missing file. Bound a Subswitch config read at the file descriptor. */
  readonly readFile: (path: string, kind?: "subswitch-config") => Promise<string | null>;
  /** Write file atomically (creates parent directories first). */
  readonly writeFile: (path: string, content: string) => Promise<void>;
  /** Returns true if path exists. */
  readonly exists: (path: string) => boolean;
}

class SetupConfigSizeError extends Error {}

export const readSetupConfig = async (deps: Pick<InitFsDeps, "readFile">, path: string, fixedErrors = false): Promise<Result<string | null, InitError>> => {
  try {
    const text = await deps.readFile(path, "subswitch-config");
    return text === null ? ok(null) : checkSetupConfigText(text);
  } catch (cause) {
    if (fixedErrors && cause instanceof SetupConfigSizeError) {
      return err({ kind: "invalid_input", message: `Subswitch config exceeds ${MAX_CONFIG_BYTES} bytes` });
    }
    return err({ kind: "write_error", message: fixedErrors ? "Cannot read the Subswitch config file." : `cannot read ${path}: ${String(cause)}` });
  }
};

export interface SetupWriteStage {
  commit(): Promise<Result<void, "write">>;
  discard(): Promise<void>;
}

export interface SetupConfigFs extends Pick<InitFsDeps, "readFile"> {
  stageWrite(path: string, content: string, original: string | null): Promise<Result<SetupWriteStage, "write">>;
}

// Check one directory at a time before the next lookup can follow a link.
// In a root-owned sticky folder, another user cannot replace our child folder.
export const checkSetupParents = (path: string, create: boolean): boolean => {
  const parent = dirname(path);
  const { root } = parse(parent);
  if (root === "" || path.length > 4096) return false;
  const uid = process.getuid?.();
  let folder = root;
  for (const name of parent.slice(root.length).split(sep).filter(Boolean)) {
    if (name === "..") return false;
    folder = join(folder, name);
    let stat = lstatSync(folder, { throwIfNoEntry: false });
    if (stat === undefined) {
      if (!create) return true;
      mkdirSync(folder, { mode: 0o700 });
      stat = lstatSync(folder);
    }
    if (!stat.isDirectory()) return false;
    if (uid !== undefined && ((stat.uid !== 0 && stat.uid !== uid) ||
      ((stat.mode & 0o022) !== 0 && !(stat.uid === 0 && (stat.mode & 0o1000) !== 0)))) return false;
  }
  return true;
};

const readPrivateSetup = (path: string): string | null => {
  if (!checkSetupParents(path, false)) throw new Error("unsafe config path");
  const file = readBoundedRegularFile(path, MAX_CONFIG_BYTES, {
    noFollow: true, acceptStat: stat => isOwnerControlledFile(stat, process.getuid?.()),
  });
  if (!file.ok) {
    if (file.error.reason === "size") throw new SetupConfigSizeError();
    throw new Error("unsafe config file");
  }
  // Keep a leading byte order mark in the text. The relay's JSON parser rejects it.
  return file.value === undefined ? null : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(file.value);
};

export const makeRealFsDeps = ({ privateTarget = false } = {}): InitFsDeps & SetupConfigFs => ({
  readFile: async (path, kind): Promise<string | null> => {
    if (kind === "subswitch-config") {
      if (privateTarget) return readPrivateSetup(path);
      const file = readBoundedRegularFile(path, MAX_CONFIG_BYTES);
      if (!file.ok) throw new Error(file.error.message);
      return file.value?.toString("utf8") ?? null;
    }
    try {
      return await fsReadFile(path, "utf8");
    } catch (e) {
      if (e instanceof Error && (e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  },
  writeFile: async (path, content) => {
    await mkdir(dirname(path), { recursive: true });
    const stage = await stagePrivateWrite(path, content, cause => new Error("cannot stage setup file", { cause }));
    if (!stage.ok) throw stage.error;
    try {
      const result = stage.value.publish();
      if (!result.ok) throw result.error;
    } finally { await stage.value.discard(); }
  },
  async stageWrite(path, content, original) {
    const failure = () => "write" as const;
    try {
      if (!privateTarget || !checkSetupParents(path, true) || readPrivateSetup(path) !== original) return err(failure());
      const stage = await stagePrivateWrite(path, content, failure);
      if (!stage.ok) return stage;
      // Run the last target check in the same turn as the rename.
      return ok({ commit: async () => stage.value.publish(() => readPrivateSetup(path) === original), discard: stage.value.discard });
    } catch { return err(failure()); }
  },
  exists: (path: string): boolean => existsSync(path),
});

/**
 * Execute the init plan: write subswitch.config.json then the settings file.
 *
 * Write order is config-first: a dangling settings pointer (ANTHROPIC_BASE_URL
 * pointing at a port with no config) is the harmful partial state. [F1/F50]
 *
 * Returns [configPath, settingsPath] on success.
 * If either plan fails, nothing is written.
 */
export const executeInit = async (
  options: InitOptions,
  deps: InitFsDeps,
  projectDir: string,
): Promise<Result<readonly [string, string], InitError>> => {
  const configPath = join(projectDir, "subswitch.config.json");
  const settingsPath = settingsPathFor(options.settingsTarget, projectDir);

  // 1. Read both existing files (all reads before any write).
  const existingConfig = await readSetupConfig(deps, configPath);
  if (!existingConfig.ok) return existingConfig;
  let existingSettingsJson: string | null;
  try {
    existingSettingsJson = await deps.readFile(settingsPath);
  } catch (e) {
    return err({ kind: "write_error", message: `cannot read ${settingsPath}: ${String(e)}` });
  }

  // 2. Plan both writes (pure — if either fails, nothing is written).
  const configPlan = planConfigWrite(existingConfig.value, options.port, projectDir);
  if (!configPlan.ok) return err(configPlan.error);

  const settingsPlan = planSettingsWrite(existingSettingsJson, options.port, options.settingsTarget, projectDir);
  if (!settingsPlan.ok) return err(settingsPlan.error);

  // 3. Write: config before settings (config-first order). [F6]
  try {
    await deps.writeFile(configPlan.value.path, configPlan.value.content);
    await deps.writeFile(settingsPlan.value.path, settingsPlan.value.content);
  } catch (e) {
    return err({ kind: "write_error", message: `file write failed: ${String(e)}` });
  }

  return ok([configPlan.value.path, settingsPlan.value.path] as const);
};

// ---------------------------------------------------------------------------
// Non-interactive path (from flags + defaults)
// ---------------------------------------------------------------------------

/**
 * Raw CLI flag shape as produced by parseArgs.
 */
export interface InitFlags {
  readonly port?: string;
  readonly settingsTarget?: string;
}

export const resolveOptionsFromFlags = (flags: InitFlags): Result<InitOptions, InitError> => {
  // Validate port.
  const rawPort = flags.port ?? String(DEFAULT_PORT);
  const portResult = PortSchema.safeParse(rawPort);
  if (!portResult.success) {
    return err({
      kind: "invalid_input",
      message: `invalid --port "${rawPort}": port must be an integer between 1 and 65535`,
    });
  }

  // Validate settings-target.
  const rawTarget = flags.settingsTarget ?? "local";
  const targetResult = SettingsTargetSchema.safeParse(rawTarget);
  if (!targetResult.success) {
    return err({
      kind: "invalid_input",
      message: `invalid --settings-target "${rawTarget}": must be "local" or "shared"`,
    });
  }

  return ok({
    port: portResult.data,
    settingsTarget: targetResult.data,
  });
};

// ---------------------------------------------------------------------------
// Precondition warnings (pure — injectable for tests)
// ---------------------------------------------------------------------------

/**
 * Pure: collect warning strings for known precondition problems.
 * Auth path must be computed from homedir() by the caller, not env.HOME
 * (env.HOME is undefined on Windows). [F12/F13]
 */
export const collectPreconditionWarnings = (
  env: Record<string, string | undefined>,
  authFileExists: boolean,
  authFilePath: string,
): string[] => {
  const warnings: string[] = [];
  if (env["ANTHROPIC_API_KEY"] !== undefined && env["ANTHROPIC_API_KEY"] !== "") {
    warnings.push(
      "ANTHROPIC_API_KEY is set. This variable breaks claude.ai subscription auth in Claude Code.\n" +
        "  Unset it before starting Claude Code to avoid auth errors.",
    );
  }
  if (!authFileExists) {
    warnings.push(
      `Codex auth file not found at ${authFilePath}.\n` +
        "  Run `codex login` first to authenticate your Codex subscription.",
    );
  }
  return warnings;
};

// ---------------------------------------------------------------------------
// Interactive path (clack wizard) — only called when TTY is available (A2.12-15)
// ---------------------------------------------------------------------------

/**
 * Seed values for the interactive wizard, derived from flags and any existing
 * subswitch.config.json. Returns plain values ready to pass as initialValue(s)
 * to prompts. All fields are always defined (defaults fill any gaps).
 */
const seedWizard = async (
  flags: InitFlags,
  deps: InitFsDeps,
  projectDir: string,
): Promise<{
  readonly portSeed: string;
  readonly settingsTargetSeed: string;
}> => {
  // Try to read existing config for seeding — ignore read/parse errors here;
  // the real planning step (executeInit → planConfigWrite) will report them.
  const configPath = join(projectDir, "subswitch.config.json");
  let existingPort: number | undefined;
  try {
    const existing = await readSetupConfig(deps, configPath);
    if (existing.ok && existing.value !== null) {
      const parsed: unknown = JSON.parse(existing.value);
      if (isPlainObject(parsed)) {
        if (typeof parsed["port"] === "number") existingPort = parsed["port"];
      }
    }
  } catch {
    // Silently ignore — seeding is best-effort; planning catches real errors.
  }

  // Port: flags → existing config → default
  let portSeed: string;
  if (flags.port !== undefined) {
    portSeed = flags.port;
  } else if (existingPort !== undefined) {
    portSeed = String(existingPort);
  } else {
    portSeed = String(DEFAULT_PORT);
  }

  // Settings target: flags → default (no config file source for this one)
  const settingsTargetSeed = flags.settingsTarget ?? "local";

  return { portSeed, settingsTargetSeed };
};

/**
 * Run the interactive init wizard.
 *
 * Returns exit code: 0 on success, 1 on cancel / write failure.
 * Callers (cli.ts) must assign `process.exitCode = exitCode` — this function
 * does not mutate process state. [F18]
 *
 * Cancel at ANY prompt → return 1 with zero writes.
 * Write failure → return 1.
 */
export const runInitInteractive = async (
  projectDir: string,
  deps: InitFsDeps,
  env: Record<string, string | undefined>,
  prompts: InitPrompts,
  flags: InitFlags = {},
): Promise<number> => {
  // Helper: await a prompt, cancel on symbol. [F23 — eliminates duplicated isCancel guards]
  const prompt = async <T>(p: Promise<T | symbol>): Promise<{ readonly v: T } | null> => {
    const r = await p;
    if (prompts.isCancel(r)) {
      prompts.cancel("Setup cancelled — no files written.");
      return null;
    }
    return { v: r as T };
  };

  prompts.intro("subswitch init — interactive setup");

  // --- Precondition checks --- [F13]
  const authFilePath = expandHome(DEFAULT_CODEX_AUTH_FILE);
  const warnings = collectPreconditionWarnings(env, deps.exists(authFilePath), authFilePath);
  for (const w of warnings) {
    prompts.warn(w);
  }

  // --- Seed from flags → existing config → defaults --- [F1]
  const { portSeed, settingsTargetSeed } = await seedWizard(flags, deps, projectDir);

  // --- Port ---
  const portResult = await prompt<string>(
    prompts.text({
      message: "Proxy port",
      placeholder: String(DEFAULT_PORT),
      initialValue: portSeed,
      validate(value) {
        const r = PortSchema.safeParse(value);
        return r.success ? undefined : `invalid port: ${r.error.issues.map((i) => i.message).join("; ")}`;
      },
    }),
  );
  if (portResult === null) return 1;

  // safeParse — never throw in business logic [F54]
  const portParsed = PortSchema.safeParse(portResult.v);
  if (!portParsed.success) {
    prompts.cancel("Invalid port — no files written.");
    return 1;
  }
  const port = portParsed.data;

  // --- Settings target ---
  const settingsResult = await prompt<string>(
    prompts.select({
      message: "Where should ANTHROPIC_BASE_URL be written?",
      options: [
        {
          value: "local",
          label: ".claude/settings.local.json",
          hint: "gitignored — recommended for per-developer setup",
        },
        {
          value: "shared",
          label: ".claude/settings.json",
          hint: "shared — all team members get the proxy wiring",
        },
      ],
      initialValue: settingsTargetSeed,
    }),
  );
  if (settingsResult === null) return 1;

  const targetParsed = SettingsTargetSchema.safeParse(settingsResult.v);
  if (!targetParsed.success) {
    prompts.cancel("Invalid settings target — no files written.");
    return 1;
  }
  const settingsTarget = targetParsed.data;

  const options: InitOptions = {
    port,
    settingsTarget,
  };

  // --- Write files ---
  const spinner = prompts.spinner();
  spinner.start("Writing files…");

  const result = await executeInit(options, deps, projectDir);

  if (!result.ok) {
    spinner.stop("Write failed.");
    prompts.warn(result.error.message);
    prompts.outro("Setup incomplete — see error above.");
    return 1;
  }

  spinner.stop("Files written.");

  // --- Outro summary --- [F13/F54]
  const [configFile, settingsFile] = result.value;
  prompts.note(
    [
      `Written: ${configFile}`,
      `Written: ${settingsFile}`,
      "",
      `Next steps:`,
      `  1. Run \`subswitch serve\` from ${projectDir}`,
      `     (subswitch.config.json is resolved from the working directory)`,
      `  2. Run \`subswitch doctor\` to verify config + codex auth health`,
      `  3. Restart any running Claude Code session to pick up ANTHROPIC_BASE_URL`,
      `  4. Route a subagent to Codex by adding to its frontmatter:`,
      `       model: sol   # newest Sol registered in this SubSwitch version`,
      `       effort: low  # optional reasoning effort`,
    ].join("\n"),
    "Setup complete",
  );

  prompts.outro(`subswitch is ready — point Claude Code at http://127.0.0.1:${port}`);
  return 0;
};

// ---------------------------------------------------------------------------
// Dry-run path (A2.17) — plans but writes nothing; allowed without --yes
// ---------------------------------------------------------------------------

/**
 * Compute both write plans and print what would be written to stdout.
 * Writes NOTHING. Always exits 0 on success (even in non-TTY / CI). [F34]
 */
export const runInitDryRun = async (
  flags: InitFlags,
  projectDir: string,
  deps: InitFsDeps,
  write: (line: string) => void,
  errWrite: (line: string) => void,
): Promise<number> => {
  const optionsResult = resolveOptionsFromFlags(flags);
  if (!optionsResult.ok) {
    errWrite(`subswitch init --dry-run: ${optionsResult.error.message}`);
    return 1;
  }

  const options = optionsResult.value;

  const configPath = join(projectDir, "subswitch.config.json");
  const settingsPath = settingsPathFor(options.settingsTarget, projectDir);

  const existingConfig = await readSetupConfig(deps, configPath);
  if (!existingConfig.ok) {
    errWrite(`subswitch init --dry-run: ${existingConfig.error.message}`);
    return 1;
  }
  const existingSettingsJson = await deps.readFile(settingsPath);

  const configPlan = planConfigWrite(existingConfig.value, options.port, projectDir);
  if (!configPlan.ok) {
    errWrite(`subswitch init --dry-run: ${configPlan.error.message}`);
    return 1;
  }

  const settingsPlan = planSettingsWrite(existingSettingsJson, options.port, options.settingsTarget, projectDir);
  if (!settingsPlan.ok) {
    errWrite(`subswitch init --dry-run: ${settingsPlan.error.message}`);
    return 1;
  }

  write("[dry-run] No files written.");
  write(`[dry-run] Would write ${configPlan.value.path}:`);
  write(configPlan.value.content.trimEnd());
  write(`[dry-run] Would write ${settingsPlan.value.path}:`);
  write(settingsPlan.value.content.trimEnd());
  return 0;
};

// ---------------------------------------------------------------------------
// Non-interactive runner (prints to provided write fn, returns exit code)
// ---------------------------------------------------------------------------

export const runInitNonInteractive = async (
  flags: InitFlags,
  projectDir: string,
  deps: InitFsDeps,
  write: (line: string) => void,
  errWrite: (line: string) => void,
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>,
): Promise<number> => {
  // Emit precondition warnings before resolving options. [F12/F13]
  const authFilePath = expandHome(DEFAULT_CODEX_AUTH_FILE);
  const warnings = collectPreconditionWarnings(env, deps.exists(authFilePath), authFilePath);
  for (const w of warnings) {
    errWrite(`warning: ${w}`);
  }

  const optionsResult = resolveOptionsFromFlags(flags);
  if (!optionsResult.ok) {
    errWrite(`subswitch init: ${optionsResult.error.message}`);
    return 1;
  }

  const result = await executeInit(optionsResult.value, deps, projectDir);
  if (!result.ok) {
    errWrite(`subswitch init: ${result.error.message}`);
    return 1;
  }

  const [configFile, settingsFile] = result.value;
  write(`Written: ${configFile}`);
  write(`Written: ${settingsFile}`);
  write(`Next: run \`subswitch serve\` from ${projectDir}`);
  write(`      run \`subswitch doctor\` to verify config + codex auth health`);
  write(`      add \`model: sol\` to a subagent's frontmatter to route it (newest Sol registered in this SubSwitch version)`);
  return 0;
};
