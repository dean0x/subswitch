import { isAbsolute, basename, dirname, join, normalize, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AST } from "toml-eslint-parser";
import { readBoundedRegularFile } from "./bounded-file.js";
import { isLoopbackHost, MAX_CONFIG_BYTES, parseCredentialUrl, resolveConfigCandidates } from "./config.js";
import { isPlainObject } from "./plain-object.js";

export interface CodexRepairInput {
  readonly port: number;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly home: string;
}

export type EarlierAddressKey = "apiBaseUrl" | "subscriptionBaseUrl";
export type CodexRepairResult =
  | { readonly kind: "none" }
  | { readonly kind: "changed"; readonly file: string; readonly copy: string; readonly copyNumber: number;
      readonly earlier: "none" | "restored" | "refused"; readonly key: EarlierAddressKey; readonly message: string }
  | { readonly kind: "manual"; readonly file?: string; readonly lines: readonly string[];
      readonly key?: EarlierAddressKey; readonly message: string };

const fieldName = "openai_base_url";
const options = [
  { suffix: "backend-api/codex", key: "subscriptionBaseUrl", host: "chatgpt.com", defaultUrl: "https://chatgpt.com/backend-api/codex" },
  { suffix: "v1", key: "apiBaseUrl", host: "api.openai.com", defaultUrl: "https://api.openai.com/v1" },
] as const;
type Endpoint = (typeof options)[number] & { readonly literal: string; readonly line: string };
type Parser = typeof import("toml-eslint-parser");
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const preface = "Subswitch no longer gives Claude models to the Codex CLI.";
const restart = "Restart Codex. If a Codex agent file names a Claude model, change it to an OpenAI model.";
const none = { kind: "none" } as const;

function endpoints(port: number): Endpoint[] {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return [];
  return options.map(option => {
    const literal = `"http://127.0.0.1:${port}/codex/${option.suffix}"`;
    return { ...option, literal, line: `${fieldName} = ${literal}` };
  });
}

function safePath(path: string): boolean {
  return isAbsolute(path) && path.length <= 1000 && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(path);
}

function expand(path: string, home: string): string {
  return path.startsWith("~/") ? home + path.slice(1) : path;
}

function absoluteName(path: string): boolean {
  return isAbsolute(path) && basename(path) !== "" && !path.split(sep).includes("..");
}

function own(value: unknown, key: string): unknown {
  return isPlainObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}

function readSettings(file: string): { readonly bytes: Buffer | undefined; readonly raw: unknown } | undefined {
  try {
    if (!safePath(file)) return;
    const read = readBoundedRegularFile(file, MAX_CONFIG_BYTES);
    if (!read.ok) return;
    if (read.value === undefined) return { bytes: undefined, raw: {} };
    const raw: unknown = JSON.parse(decoder.decode(read.value));
    if (isPlainObject(raw)) return { bytes: read.value, raw };
  } catch { /* Do not report settings text or system errors. */ }
}

function discover(input: CodexRepairInput) {
  const { home, env } = input;
  const explicit = env["SUBSWITCH_CONFIG"];
  const selection = explicit?.startsWith("~/") ? { ...env, SUBSWITCH_CONFIG: expand(explicit, home) } : env;
  const { paths: [path] } = resolveConfigCandidates({ userOnly: true, env: selection, homeDir: home });
  const settingsFile = resolve(path);
  const settings = readSettings(settingsFile);
  const auth = own(own(own(settings?.raw, "providers"), "codex"), "authFile");
  const envHome = expand(env["CODEX_HOME"] ?? "", home);
  const authFile = typeof auth === "string" ? expand(auth, home) : "";
  const defaultHome = absoluteName(home) ? join(home, ".codex") : undefined;
  const homes = [...new Set([
    absoluteName(envHome) ? normalize(envHome).replace(/\/+$/, "") : undefined,
    absoluteName(authFile) && !authFile.endsWith(sep) && basename(authFile) !== "." ? dirname(normalize(authFile)) : undefined,
    defaultHome,
  ].filter(path => path !== undefined))];
  return { settingsFile, settings, homes, invalidCodexHome: envHome !== "" && !absoluteName(envHome) };
}

type Earlier = { readonly kind: "none" | "refused" } | { readonly kind: "restored"; readonly address: string };

function earlierAddress(settings: unknown, endpoint: Endpoint): Earlier {
  const ingress = own(settings, "codexIngress");
  const raw = own(ingress, endpoint.key);
  if (typeof raw !== "string" || raw === endpoint.defaultUrl) return none;
  const url = /^[\x20-\x7e]+$/.test(raw) && !/["\\]/.test(raw) ? parseCredentialUrl(raw) : undefined;
  if (!url) return { kind: "refused" };
  const loopback = isLoopbackHost(url.hostname);
  if (loopback && /^\/codex\/(?:v1|backend-api\/codex)\/?$/.test(url.pathname)) return none;
  return loopback || (url.hostname === endpoint.host && url.port === "") || own(ingress, "allowInsecureBaseUrl") === true
    ? { kind: "restored", address: raw } : { kind: "refused" };
}

function manual(file: string, candidates: readonly Endpoint[], key?: EarlierAddressKey): CodexRepairResult {
  const printFile = safePath(file);
  const lines = candidates.map(candidate => candidate.line);
  const where = printFile ? file : "the Codex configuration file";
  const instruction = lines.length === 1 ? `If the file has this line, remove it: ${lines[0]}.`
    : lines.length === 2 ? `If the file has either of these lines, remove it: ${lines.join(" or ")}.` : "";
  return {
    kind: "manual", ...(printFile ? { file } : {}), lines, ...(key === undefined ? {} : { key }),
    message: [`${preface} It did not change ${where}.`, instruction, restart,
      key === undefined ? "" : `Your earlier address is in codexIngress.${key}.`].filter(Boolean).join(" "),
  };
}

function look(file: string) {
  return safePath(file) ? readBoundedRegularFile(file, MAX_CONFIG_BYTES) : undefined;
}

function hasHit(bytes: Buffer | undefined, candidates: readonly Endpoint[]): boolean {
  return bytes !== undefined && candidates.some(({ literal }) => bytes.includes(literal.slice(1, -1)));
}

function parse(bytes: Buffer, parser: Parser) {
  const decoded = decoder.decode(bytes);
  const bom = decoded.startsWith("\uFEFF") ? "\uFEFF" : "";
  const text = decoded.slice(bom.length);
  return { text, bom, ast: parser.parseTOML(text, { tomlVersion: "1.0.0" }) };
}

type Document = ReturnType<typeof parse>;

function rootField(document: Document, parser: Parser): AST.TOMLKeyValue | undefined {
  return document.ast.body[0].body.find((node): node is AST.TOMLKeyValue =>
    node.type === "TOMLKeyValue" && node.key.keys.length === 1 && parser.getStaticTOMLValue(node.key)[0] === fieldName);
}

function match(document: Document, candidates: readonly Endpoint[], parser: Parser) {
  const field = rootField(document, parser);
  if (!field) return;
  const raw = document.text.slice(...field.value.range);
  const endpoint = candidates.find(candidate => candidate.literal === raw);
  if (endpoint) return { document, field, endpoint };
}

type Match = NonNullable<ReturnType<typeof match>>;

function otherDeclarations(document: Document, field: AST.TOMLKeyValue | undefined): readonly string[] {
  // Compare parsed declarations, not objects made from untrusted TOML keys.
  return document.ast.body[0].body.filter(node => node !== field).map(node => document.text.slice(...node.range));
}

function edit({ document, field }: Match, earlier: Earlier, parser: Parser): Buffer | undefined {
  const { text, bom } = document;
  const end = field.value.range[1];
  let next: string;
  if (earlier.kind === "restored") {
    next = text.slice(0, field.value.range[0]) + JSON.stringify(earlier.address) + text.slice(end);
  } else {
    const nextLf = text.indexOf("\n", end);
    const lineEnd = nextLf < 0 ? text.length : nextLf + 1;
    const start = field.key.range[0];
    if (/^[ \t]*\r?\n?$/.test(text.slice(end, lineEnd))) {
      const lineStart = text.lastIndexOf("\n", start - 1) + 1;
      if (!/^[ \t]*$/.test(text.slice(lineStart, start))) return;
      next = text.slice(0, lineStart) + text.slice(lineEnd);
    } else {
      if (!/^[ \t]*#/.test(text.slice(end, lineEnd))) return;
      next = text.slice(0, start) + text.slice(end);
    }
  }
  const bytes = Buffer.from(bom + next);
  if (bytes.length > MAX_CONFIG_BYTES) return;
  const parsed = parse(bytes, parser);
  const newField = rootField(parsed, parser);
  if (earlier.kind === "restored" ? newField?.value.type !== "TOMLValue" || newField.value.value !== earlier.address : newField !== undefined) return;
  if (!isDeepStrictEqual(otherDeclarations(document, field), otherDeclarations(parsed, newField))) return;
  return bytes;
}

function repairHome(file: string, candidates: readonly Endpoint[], source: ReturnType<typeof discover>, parser: Parser | undefined): CodexRepairResult {
  let selected: Match | undefined;
  let earlier: Earlier = none;
  const refuse = () => manual(file, selected ? [selected.endpoint] : candidates,
    earlier.kind === "restored" ? selected?.endpoint.key : undefined);
  try {
    const read = look(file);
    if (!read?.ok || !source.settings) return refuse();
    if (!read.value || !hasHit(read.value, candidates)) return none;
    if (!parser) return refuse();
    selected = match(parse(read.value, parser), candidates, parser);
    if (!selected) return none;
    earlier = earlierAddress(source.settings.raw, selected.endpoint);
    edit(selected, earlier, parser);
    return refuse();
  } catch { return refuse(); }
}

export async function prepare(input: CodexRepairInput): Promise<() => readonly CodexRepairResult[]> {
  const candidates = endpoints(input.port);
  const source = discover(input);
  const files = source.homes.map(home => join(home, "config.toml"));
  let parser: Parser | undefined;
  if (files.some(file => {
    try {
      const read = look(file);
      return read?.ok === true && hasHit(read.value, candidates);
    } catch { return false; }
  })) {
    try { parser = await import("toml-eslint-parser"); } catch { /* A hit without a parser needs the manual step. */ }
  }
  return () => files.map(file => repairHome(file, candidates, source, parser));
}
