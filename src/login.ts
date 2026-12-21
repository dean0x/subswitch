import type { Key } from "node:readline";
import { createAgyLogin } from "./agy-login.js";
import { makeClackPrompts } from "./init.js";
import type { LoginConfigIo } from "./login-config.js";
import { err, ok, type Result } from "./result.js";

export interface LoginIo extends LoginConfigIo {
  readonly home: string;
  readonly terminal: boolean;
  readonly ask: (message: string) => Promise<string | undefined>;
  readonly pinnedServiceConfig: () => string | undefined;
  readonly out: (text: string) => void;
  readonly errOut: (text: string) => void;
}

export interface LoginProvider {
  readonly name: string;
  readonly flags: readonly string[];
  readonly handle: (flags: ReadonlySet<string>, io: LoginIo) => Promise<0 | 1>;
}

export const LOGIN_PROVIDERS: readonly LoginProvider[] = [createAgyLogin()];

export const loginUsage = (rows = LOGIN_PROVIDERS): string => ["Usage: subswitch login <provider> [flags]", "", "Providers:",
  ...rows.map(({ name, flags }) => `  ${[name, ...flags.map(flag => `[${flag}]`)].join(" ")}`),
].join("\n");

type LoginSelection = { readonly kind: "login"; readonly provider: LoginProvider; readonly flags: ReadonlySet<string> };
export type LoginCommand = LoginSelection | { readonly kind: "login-help" };

export function parseLoginArgs(args: readonly string[], rows = LOGIN_PROVIDERS): Result<LoginCommand, { readonly message: string }> {
  const [name, ...flags] = args;
  if ((name === "--help" || name === "-h") && flags.length === 0) return ok({ kind: "login-help" });
  const provider = rows.find(row => row.name === name);
  if (provider === undefined || new Set(flags).size !== flags.length || flags.some(flag => !provider.flags.includes(flag))) {
    return err({ message: `Invalid login arguments.\n${loginUsage(rows)}` });
  }
  return ok({ kind: "login", provider, flags: new Set(flags) });
}

export const runLogin = (command: LoginSelection, io: LoginIo): Promise<0 | 1> => command.provider.handle(command.flags, io);

/** Load the prompt only with a terminal and no consent flag. EOF closes the question. */
export async function askLogin(message: string): Promise<string | undefined> {
  const prompts = await makeClackPrompts();
  const input = process.stdin;
  if (input.readableEnded || input.destroyed) return undefined;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const eofKey = (_: string | undefined, key: Key) => { if (key?.ctrl && key.name === "d") cancel(); };
  input.once("end", cancel);
  input.once("close", cancel);
  input.on("keypress", eofKey);
  process.once("SIGINT", cancel);
  try {
    const answer = await prompts.text({ message, signal: controller.signal });
    return typeof answer === "string" ? answer : undefined;
  } catch {
    return undefined;
  } finally {
    input.off("end", cancel);
    input.off("close", cancel);
    input.off("keypress", eofKey);
    process.off("SIGINT", cancel);
  }
}
