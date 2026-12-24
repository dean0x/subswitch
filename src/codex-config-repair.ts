import { randomUUID } from "node:crypto";
import {
  closeSync, constants, fchmodSync, fchownSync, fstatSync, fsyncSync, lstatSync, openSync,
  readSync, renameSync, unlinkSync, writeSync, type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, basename, dirname, join, normalize, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AST } from "toml-eslint-parser";
import { isEnoent, readBoundedRegularFile } from "./bounded-file.js";
import { checkSetupParents } from "./init.js";
import { isOwnerControlledFile, isPrivateFile } from "./private-file.js";
import { isLoopbackHost, MAX_CONFIG_BYTES, parseCredentialUrl, resolveConfigCandidates } from "./config.js";
import { isPlainObject } from "./plain-object.js";

export interface CodexRepairInput {
  readonly port: number;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly home: string;
}

export const codexRepairInput = (
  port: number, env: CodexRepairInput["env"] = process.env, home = env["HOME"] ?? homedir(),
): CodexRepairInput => ({ port, env, home });

export type EarlierAddressKey = "apiBaseUrl" | "subscriptionBaseUrl";
type None = { readonly kind: "none" };
type Manual = { readonly kind: "manual"; readonly file?: string; readonly lines: readonly string[];
  readonly key?: EarlierAddressKey; readonly message: string };

export type CodexRepairResult =
  | None
  | { readonly kind: "changed"; readonly file: string; readonly copy: string; readonly copyNumber: number;
      readonly earlier: "none" | "restored" | "refused"; readonly key: EarlierAddressKey; readonly message: string }
  | Manual;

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
  return isAbsolute(path) && path.length <= 1000 && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(path);
}

function expand(path: string, home: string): string {
  return path.startsWith("~/") && absoluteName(home) ? home + path.slice(1) : path;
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
  let settingsFile = "";
  try {
    const explicit = env["SUBSWITCH_CONFIG"];
    const selection = explicit === "~" || explicit?.startsWith("~/") ? { SUBSWITCH_CONFIG: join(home, explicit.slice(2)) } : env;
    const { kind, paths: [path] } = resolveConfigCandidates({ userOnly: true, env: selection, homeDir: home });
    // Keep the loader's path. A link before '..' can change which file the OS opens.
    if (isAbsolute(path)) settingsFile = path;
    else if (kind === "explicit" && selection === env) settingsFile = `${process.cwd()}${sep}${path}`;
  } catch { /* The user settings source is not available. */ }
  const settings = readSettings(settingsFile);
  const auth = own(own(own(settings?.raw, "providers"), "codex"), "authFile");
  const authFile = typeof auth === "string" ? expand(auth, home) : "";
  let envHome: string | undefined;
  let invalidCodexHome = false;
  try {
    const path = expand(env["CODEX_HOME"] ?? "", home);
    if (absoluteName(path)) envHome = normalize(path).replace(/\/+$/, "");
    else invalidCodexHome = path !== "";
  } catch { invalidCodexHome = true; }
  const homes = [...new Set([
    envHome,
    absoluteName(authFile) && !authFile.includes("\0") && !authFile.endsWith(sep) && basename(authFile) !== "." ? dirname(normalize(authFile)) : undefined,
    absoluteName(home) ? join(home, ".codex") : undefined,
  ].filter(path => path !== undefined))];
  return { settingsFile, settings, homes, invalidCodexHome };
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

function manual(file: string, candidates: readonly Endpoint[], key?: EarlierAddressKey): Manual {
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
  return isAbsolute(file) ? readBoundedRegularFile(file, MAX_CONFIG_BYTES) : undefined;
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

const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const createFlags = constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW;
const privateMode = 0o600;
const copyCount = 5;
const copyPath = (file: string, number: number) => `${file}.subswitch-backup-${number}`;
const mode = (stat: Stats) => stat.mode & 0o7777;
const knownIdentity = (stat: Stats) => Number.isSafeInteger(stat.dev) && Number.isSafeInteger(stat.ino);
const sameInode = (a: Stats, b: Stats) => knownIdentity(a) && a.dev === b.dev && a.ino === b.ino;
const sameFile = (a: Stats, b: Stats) => sameInode(a, b) && a.size === b.size &&
  a.uid === b.uid && a.gid === b.gid && a.mode === b.mode && a.nlink === b.nlink;
const unchangedRead = (a: Stats, b: Stats) => sameFile(a, b) && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
const isCopy = (stat: Stats) => isPrivateFile(stat) && mode(stat) === privateMode;
const close = (fd: number) => { try { closeSync(fd); } catch { /* The file has already been checked. */ } };

interface Sample { readonly bytes: Buffer; readonly stat: Stats }

function checkedSample(file: string, accept: (stat: Stats) => boolean): Sample | undefined {
  let stat: Stats | undefined;
  const read = readBoundedRegularFile(file, MAX_CONFIG_BYTES, {
    noFollow: true,
    acceptStat: current => {
      stat = current;
      return accept(current) && knownIdentity(current);
    },
  });
  if (!read.ok || !read.value || !stat) return;
  const current = lstatSync(file, { throwIfNoEntry: false });
  if (current && unchangedRead(stat, current)) return { bytes: read.value, stat };
}

function strictSample(file: string, uid: number): Sample | undefined {
  return checkedSample(file, stat => isOwnerControlledFile(stat, uid) && (mode(stat) & 0o7200) === 0o200);
}

function readBack(fd: number, bytes: Buffer): boolean {
  const read = Buffer.alloc(bytes.length + 1);
  return readSync(fd, read, 0, read.length, 0) === bytes.length && bytes.equals(read.subarray(0, bytes.length));
}

function safeFolder(file: string, directory: Stats): boolean {
  return checkSetupParents(file, false) && sameFolder(dirname(file), directory);
}

function writeBytes(file: string, fd: number, directory: Stats, bytes: Buffer): boolean {
  const opened = fstatSync(fd);
  if (opened.nlink !== 1 || !sameInode(opened, lstatSync(file)) || !sameFolder(dirname(file), directory)) return false;
  return writeSync(fd, bytes, 0, bytes.length, 0) === bytes.length;
}

function sameFolder(folder: string, directory: Stats): boolean {
  const current = lstatSync(folder, { throwIfNoEntry: false });
  return current?.isDirectory() === true && sameInode(directory, current);
}

function discard(file: string, fd: number, directory: Stats, copySize?: number): void {
  try {
    if (!safeFolder(file, directory)) return;
    const opened = fstatSync(fd);
    const current = lstatSync(file, { throwIfNoEntry: false });
    // A short read does not prove that the copy is incomplete.
    if (current && sameInode(opened, current) && (copySize === undefined || current.size < copySize)) unlinkSync(file);
  } catch { /* Leave the file if its identity or contents are not known. */ }
}

interface Copy { readonly path: string; readonly number: number; readonly stat: Stats }

function copyOriginal(file: string, sample: Sample, dirFd: number, directory: Stats): Copy | undefined {
  for (let number = 1; number <= copyCount; number++) {
    const path = copyPath(file, number);
    const current = checkedSample(path, isCopy);
    if (!current?.bytes.equals(sample.bytes)) continue;
    let fd: number;
    try { fd = openSync(path, readFlags); } catch (cause) {
      if (isEnoent(cause)) continue;
      return;
    }
    try {
      if (!unchangedRead(current.stat, fstatSync(fd))) return;
      fsyncSync(fd);
      fsyncSync(dirFd);
      return { path, number, stat: current.stat };
    } finally { closeSync(fd); }
  }
  for (let number = 1; number <= copyCount; number++) {
    const path = copyPath(file, number);
    if (!safeFolder(path, directory)) return;
    let fd: number;
    try { fd = openSync(path, createFlags, privateMode); } catch (cause) {
      if (cause instanceof Error && "code" in cause && cause.code === "EEXIST") continue;
      return;
    }
    let complete = false;
    try {
      fchmodSync(fd, privateMode);
      if (!writeBytes(path, fd, directory, sample.bytes) || !readBack(fd, sample.bytes)) return;
      complete = true;
      const stat = fstatSync(fd);
      if (!isCopy(stat) || !knownIdentity(stat)) return;
      fsyncSync(fd);
      fsyncSync(dirFd);
      return { path, number, stat };
    } finally {
      if (!complete) discard(path, fd, directory, sample.bytes.length);
      closeSync(fd);
    }
  }
}

function sameSettings(source: ReturnType<typeof discover>): boolean {
  if (!source.settings) return false;
  const read = readBoundedRegularFile(source.settingsFile, MAX_CONFIG_BYTES);
  const expected = source.settings.bytes;
  return read.ok && (expected === undefined ? read.value === undefined : read.value?.equals(expected) === true);
}

function mayReplace(file: string, source: ReturnType<typeof discover>, sample: Sample, copy: Copy,
  directory: Stats, temp: string, fd: number, staged: Stats, bytes: Buffer): boolean {
  if (!sameSettings(source)) return false;
  const currentCopy = checkedSample(copy.path, isCopy);
  if (!currentCopy || !sameInode(currentCopy.stat, copy.stat) || !currentCopy.bytes.equals(sample.bytes)) return false;
  if (!safeFolder(file, directory)) return false;
  if (!readBack(fd, bytes)) return false;
  const currentTemp = lstatSync(temp, { throwIfNoEntry: false });
  if (!currentTemp || !unchangedRead(staged, currentTemp)) return false;
  const current = strictSample(file, sample.stat.uid);
  return current !== undefined && sameFile(sample.stat, current.stat) && sample.bytes.equals(current.bytes);
}

function replaceConfig(file: string, source: ReturnType<typeof discover>, sample: Sample, directory: Stats, bytes: Buffer): Copy | undefined {
  const folder = dirname(file);
  const dirFd = openSync(folder, readFlags | constants.O_DIRECTORY);
  try {
    if (!sameInode(directory, fstatSync(dirFd))) return;
    const copy = copyOriginal(file, sample, dirFd, directory);
    if (!copy) return;
    const temp = `${file}.subswitch-${randomUUID()}.tmp`;
    if (!safeFolder(temp, directory)) return;
    const fd = openSync(temp, createFlags, privateMode);
    let renamed = false;
    try {
      if (!writeBytes(temp, fd, directory, bytes)) return;
      fchownSync(fd, -1, sample.stat.gid);
      fchmodSync(fd, mode(sample.stat));
      if (!readBack(fd, bytes)) return;
      const staged = fstatSync(fd);
      if (!staged.isFile() || staged.nlink !== 1 || staged.size !== bytes.length ||
          staged.uid !== sample.stat.uid || staged.gid !== sample.stat.gid || mode(staged) !== mode(sample.stat)) return;
      fsyncSync(fd);
      if (!mayReplace(file, source, sample, copy, directory, temp, fd, staged, bytes)) return;
      renameSync(temp, file);
      renamed = true;
      try { fsyncSync(dirFd); } catch { /* The new file is in place. */ }
      return copy;
    } finally {
      if (!renamed) discard(temp, fd, directory);
      close(fd);
    }
  } finally { close(dirFd); }
}

function changed(file: string, copy: Copy, endpoint: Endpoint, earlier: Earlier): CodexRepairResult {
  const action = earlier.kind === "restored" ? `It put your earlier address back in ${file}.` : `It removed its line from ${file}.`;
  const refusal = earlier.kind === "refused" ? ` It did not put back codexIngress.${endpoint.key}. Add that address again if you need it.` : "";
  return { kind: "changed", file, copy: copy.path, copyNumber: copy.number, earlier: earlier.kind, key: endpoint.key,
    message: `${preface} ${action} Copy of the old file: ${copy.path}.${refusal} ${restart}` };
}

function repairHome(file: string, candidates: readonly Endpoint[], source: ReturnType<typeof discover>, parser: Parser | undefined): CodexRepairResult {
  let selected: Match | undefined;
  let earlier: Earlier = none;
  const refuse = () => manual(file, selected ? [selected.endpoint] : candidates,
    earlier.kind === "restored" ? selected?.endpoint.key : undefined);
  try {
    const read = look(file);
    if (!read?.ok) return refuse();
    if (!read.value || !hasHit(read.value, candidates)) return none;
    if (!parser) return refuse();
    selected = match(parse(read.value, parser), candidates, parser);
    if (!selected) return none;
    if (!source.settings) return refuse();
    earlier = earlierAddress(source.settings.raw, selected.endpoint);
    const uid = process.getuid?.();
    if (uid === undefined || !checkSetupParents(file, false)) return refuse();
    const directory = lstatSync(dirname(file), { throwIfNoEntry: false });
    if (!directory?.isDirectory() || !knownIdentity(directory)) return refuse();
    const sample = strictSample(file, uid);
    if (!sample) return refuse();
    if (!hasHit(sample.bytes, candidates)) return none;
    const current = match(parse(sample.bytes, parser), candidates, parser);
    if (!current) return none;
    selected = current;
    earlier = earlierAddress(source.settings.raw, current.endpoint);
    const bytes = edit(current, earlier, parser);
    if (!bytes || !safePath(copyPath(file, 1))) return refuse();
    const copy = replaceConfig(file, source, sample, directory, bytes);
    return copy ? changed(file, copy, current.endpoint, earlier) : refuse();
  } catch { return refuse(); }
}

export async function prepare(input: CodexRepairInput): Promise<() => readonly CodexRepairResult[]> {
  const candidates = endpoints(input.port);
  const source = discover(input);
  const files = source.homes.map(home => join(home, "config.toml"));
  let parser: Parser | undefined;
  const hits = files.map(file => {
    try {
      const read = look(file);
      return read?.ok === true && hasHit(read.value, candidates);
    } catch { return false; }
  });
  if (hits.some(Boolean)) {
    try { parser = await import("toml-eslint-parser"); } catch { /* A hit without a parser needs the manual step. */ }
  }
  return () => files.map(file => repairHome(file, candidates, source, parser));
}

export type CodexRepairDoctorEntry = None | Manual
  | { readonly kind: "other_port" | "table"; readonly file: string; readonly line: string }
  | { readonly kind: "copies"; readonly file: string; readonly copies: readonly string[] };

export interface CodexRepairDoctorState {
  readonly invalidCodexHome: boolean;
  readonly homes: readonly CodexRepairDoctorEntry[];
}

const oldAddress = /"http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/codex\/(?:v1|backend-api\/codex)"/;

function doctorLine(document: Document, parser: Parser): { endpoint: Endpoint; table: boolean } | undefined {
  const root = rootField(document, parser);
  let table: Endpoint | undefined;
  let topLevel: Endpoint | undefined;
  parser.traverseNodes(document.ast, {
    enterNode(node) {
      if (node.type !== "TOMLKeyValue" || parser.getStaticTOMLValue(node.key).at(-1) !== fieldName) return;
      const raw = document.text.slice(...node.value.range);
      const endpoint = endpoints(Number(oldAddress.exec(raw)?.[1])).find(candidate => candidate.literal === raw);
      if (node === root) topLevel = endpoint;
      else table ??= endpoint;
    },
    leaveNode() {},
  });
  if (topLevel) return { endpoint: topLevel, table: false };
  if (table) return { endpoint: table, table: true };
}

async function inspectHome(file: string, input: CodexRepairInput, source: ReturnType<typeof discover>): Promise<CodexRepairDoctorEntry> {
  const candidates = endpoints(input.port);
  try {
    const read = look(file);
    if (!read?.ok) return manual(file, candidates);
    const printFile = safePath(file);
    if (read.value && oldAddress.test(read.value.toString("latin1"))) {
      const parser = await import("toml-eslint-parser");
      const line = doctorLine(parse(read.value, parser), parser);
      if (line) {
        if (line.table) return printFile ? { kind: "table", file, line: line.endpoint.line } : none;
        if (!candidates.some(candidate => candidate.literal === line.endpoint.literal)) {
          return printFile ? { kind: "other_port", file, line: line.endpoint.line } : none;
        }
        const earlier = earlierAddress(source.settings?.raw, line.endpoint);
        return manual(file, [line.endpoint], earlier.kind === "restored" ? line.endpoint.key : undefined);
      }
    }
    if (!printFile) return none;
    const copies: string[] = [];
    for (let number = 1; number <= copyCount; number++) {
      const path = copyPath(file, number);
      if (!safePath(path)) continue;
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat && process.getuid?.() !== undefined && isCopy(stat)) copies.push(path);
    }
    return copies.length === 0 ? none : { kind: "copies", file, copies };
  } catch { return manual(file, candidates); }
}

export async function readDoctorState(input: CodexRepairInput): Promise<CodexRepairDoctorState> {
  const source = discover(input);
  const homes = await Promise.all(source.homes.map(home => inspectHome(join(home, "config.toml"), input, source)));
  return { invalidCodexHome: source.invalidCodexHome, homes };
}
