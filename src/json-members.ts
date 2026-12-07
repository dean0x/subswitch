import { isUtf8 } from "node:buffer";
import { err, ok, type Result } from "./result.js";

export type Span = { readonly start: number; readonly end: number };
export type JsonMember = { readonly key: string; readonly value: Span };

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
export const OBJECT_OPEN = 0x7b;
export const OBJECT_CLOSE = 0x7d;
const ARRAY_OPEN = 0x5b;
const ARRAY_CLOSE = 0x5d;
export const COMMA = 0x2c;
export const COLON = 0x3a;
type ContainerClose = typeof OBJECT_CLOSE | typeof ARRAY_CLOSE;

const isSpace = (byte: number | undefined): boolean => byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;

export const skipSpace = (bytes: Buffer, start: number): number => {
  for (let at = start; at < bytes.length; at++) {
    if (!isSpace(bytes[at])) return at;
  }
  return bytes.length;
};

export const stringEnd = (bytes: Buffer, start: number): number | undefined => {
  if (bytes[start] !== QUOTE) return undefined;
  for (let at = start + 1; at < bytes.length; at++) {
    const byte = bytes[at];
    if (byte === QUOTE) return at + 1;
    if (byte === BACKSLASH) at++;
  }
  return undefined;
};

/** Locate a value end. This scan does not validate JSON syntax. */
export const valueEnd = (bytes: Buffer, start: number, close: ContainerClose = OBJECT_CLOSE): number | undefined => {
  if (bytes[start] === QUOTE) return stringEnd(bytes, start);
  let depth = 0;
  for (let at = start; at < bytes.length; at++) {
    const byte = bytes[at];
    if (depth === 0 && (byte === COMMA || byte === close)) return at;
    if (byte === QUOTE) {
      const end = stringEnd(bytes, at);
      if (end === undefined) return undefined;
      at = end - 1;
    } else if (byte === OBJECT_OPEN || byte === ARRAY_OPEN) {
      depth++;
    } else if (byte === OBJECT_CLOSE || byte === ARRAY_CLOSE) {
      depth--;
    }
  }
  return undefined;
};

const parseSlice = (bytes: Buffer, start: number, end: number): unknown => {
  if (!isUtf8(bytes.subarray(start, end))) return undefined;
  try {
    return JSON.parse(bytes.toString("utf8", start, end));
  } catch {
    return undefined;
  }
};

type Syntax = "check" | "parsed";

const valueSpan = (bytes: Buffer, start: number, close: ContainerClose, syntax: Syntax): Span | undefined => {
  const end = valueEnd(bytes, start, close);
  if (end === undefined) return undefined;
  let last = end;
  for (; last > start && isSpace(bytes[last - 1]); last--) { /* Exclude trailing space. */ }
  if (syntax === "check" && parseSlice(bytes, start, last) === undefined) return undefined;
  return { start, end: last };
};

const walk = <T>(bytes: Buffer, start: number, open: number, close: ContainerClose,
  read: (at: number) => { readonly item: T; readonly end: number } | undefined): Result<readonly T[], "malformed"> => {
  if (!Number.isSafeInteger(start) || start < 0) return err("malformed");
  const first = skipSpace(bytes, start);
  if (bytes[first] !== open) return err("malformed");
  const items: T[] = [];
  const next = skipSpace(bytes, first + 1);
  if (bytes[next] === close) return ok(items);
  for (let at = next; at < bytes.length;) {
    const entry = read(at);
    if (entry === undefined) return err("malformed");
    items.push(entry.item);
    const separator = skipSpace(bytes, entry.end);
    if (bytes[separator] === close) return ok(items);
    if (bytes[separator] !== COMMA) return err("malformed");
    at = skipSpace(bytes, separator + 1);
  }
  return err("malformed");
};

const readObject = (bytes: Buffer, start: number, syntax: Syntax): Result<readonly JsonMember[], "malformed"> =>
  walk(bytes, start, OBJECT_OPEN, OBJECT_CLOSE, at => {
    const keyEnd = stringEnd(bytes, at);
    if (keyEnd === undefined) return undefined;
    const key = parseSlice(bytes, at, keyEnd);
    if (typeof key !== "string") return undefined;
    const colon = skipSpace(bytes, keyEnd);
    if (bytes[colon] !== COLON) return undefined;
    const value = valueSpan(bytes, skipSpace(bytes, colon + 1), OBJECT_CLOSE, syntax);
    return value === undefined ? undefined : { item: { key, value }, end: value.end };
  });

const readArray = (bytes: Buffer, start: number, syntax: Syntax): Result<readonly Span[], "malformed"> =>
  walk(bytes, start, ARRAY_OPEN, ARRAY_CLOSE, at => {
    const value = valueSpan(bytes, at, ARRAY_CLOSE, syntax);
    return value === undefined ? undefined : { item: value, end: value.end };
  });

/** Read one object at a byte offset. Keep repeated keys and stop at the object's close. */
export const objectMembers = (bytes: Buffer, start: number) => readObject(bytes, start, "check");

/** Read one array at a byte offset. Return absolute spans without surrounding space. */
export const arrayElements = (bytes: Buffer, start: number) => readArray(bytes, start, "check");

/** Keep the ordinary routing parse. Only valid UTF-8 permits a splice of the original bytes. */
export class ParsedJsonBody {
  private constructor(readonly bytes: Buffer, readonly value: unknown) {}

  static parse(bytes: Buffer): ParsedJsonBody | undefined {
    try {
      return new ParsedJsonBody(bytes, JSON.parse(bytes.toString("utf8")));
    } catch {
      return undefined;
    }
  }

  memberReader() {
    const { bytes } = this;
    if (!isUtf8(bytes)) return undefined;
    return {
      bytes,
      object: (start: number) => readObject(bytes, start, "parsed"),
      array: (start: number) => readArray(bytes, start, "parsed"),
    };
  }
}

export type JsonMemberReader = NonNullable<ReturnType<ParsedJsonBody["memberReader"]>>;
