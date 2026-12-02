import { sniffLeadingModel } from "./anthropic-parse.js";
import type { ForwardedBody } from "./anthropic-passthrough.js";
import type { RedirectTable } from "./model-redirect.js";
import { err, ok, type Result } from "./result.js";

type Span = { readonly start: number; readonly end: number };
type Rewrite = { readonly body: ForwardedBody; readonly rawHeaders: readonly string[] };
type ModelError = "missing" | "duplicate" | "mismatch";
type RewriteError = ModelError | "invalid_content_length";

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const OBJECT_OPEN = 0x7b;
const OBJECT_CLOSE = 0x7d;
const ARRAY_OPEN = 0x5b;
const ARRAY_CLOSE = 0x5d;
const COMMA = 0x2c;
const COLON = 0x3a;

const skipSpace = (bytes: Buffer, start: number): number => {
  for (let at = start; at < bytes.length; at++) {
    const byte = bytes[at];
    if (byte !== 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d) return at;
  }
  return bytes.length;
};

const stringEnd = (bytes: Buffer, start: number): number | undefined => {
  if (bytes[start] !== QUOTE) return undefined;
  for (let at = start + 1; at < bytes.length; at++) {
    const byte = bytes[at];
    if (byte === QUOTE) return at + 1;
    if (byte === BACKSLASH) at++;
  }
  return undefined;
};

const valueEnd = (bytes: Buffer, start: number): number | undefined => {
  if (bytes[start] === QUOTE) return stringEnd(bytes, start);
  let depth = 0;
  for (let at = start; at < bytes.length; at++) {
    const byte = bytes[at];
    if (depth === 0 && (byte === COMMA || byte === OBJECT_CLOSE)) return at;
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

const stringValue = (bytes: Buffer, start: number, end: number, maxLength: number): string | undefined => {
  // A JSON escape uses at most six bytes per UTF-16 code unit.
  if (bytes[start] !== QUOTE || end - start > maxLength * 6 + 2) return undefined;
  try {
    const value: unknown = JSON.parse(bytes.toString("utf8", start, end));
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
};

/** Select a top-level model field in JSON that the request parser has already validated. */
const selectModelField = <T>(bytes: Buffer, select: (span: Span) => T | undefined): Result<T | undefined, "missing"> => {
  const open = skipSpace(bytes, 0);
  if (bytes[open] !== OBJECT_OPEN) return err("missing");
  for (let key = skipSpace(bytes, open + 1); key < bytes.length && bytes[key] !== OBJECT_CLOSE;) {
    const end = stringEnd(bytes, key);
    if (end === undefined) return err("missing");
    const colon = skipSpace(bytes, end);
    if (bytes[colon] !== COLON) return err("missing");
    const start = skipSpace(bytes, colon + 1);
    const value = valueEnd(bytes, start);
    if (value === undefined || value === start) return err("missing");
    if (stringValue(bytes, key, end, "model".length) === "model") {
      const selected = select({ start, end: value });
      if (selected !== undefined) return ok(selected);
    }
    const separator = skipSpace(bytes, value);
    if (bytes[separator] === OBJECT_CLOSE) break;
    if (bytes[separator] !== COMMA) return err("missing");
    key = skipSpace(bytes, separator + 1);
  }
  return ok(undefined);
};

const completeModel = (bytes: Buffer, source: string): Result<Span, ModelError> => {
  let model: Span | undefined;
  const second = selectModelField(bytes, span => {
    if (model !== undefined) return span;
    model = span;
    return undefined;
  });
  if (!second.ok) return second;
  if (second.value !== undefined) return err("duplicate");
  if (model === undefined) return err("missing");
  return stringValue(bytes, model.start, model.end, source.length) === source ? ok(model) : err("mismatch");
};

/** JSON.parse keeps the last value. An earlier named field must still reach the duplicate check. */
export const createBufferedModelSelector = (table: RedirectTable) => {
  const longest = table.rules.reduce((max, rule) => "claudeModel" in rule ? Math.max(max, rule.source.length) : max, 0);
  const namedSource = (name: string | undefined): string | undefined => {
    const rule = name === undefined ? undefined : table.match(name);
    return rule && "claudeModel" in rule ? rule.source : undefined;
  };
  return (bytes: Buffer, last: string | undefined): string | undefined => {
    if (longest === 0 || namedSource(last) !== undefined) return last;
    const named = selectModelField(bytes, ({ start, end }) => namedSource(stringValue(bytes, start, end, longest)));
    return named.ok ? named.value ?? last : last;
  };
};

const prefixModel = (bytes: Buffer, source: string): Result<Span, ModelError> => {
  const model = sniffLeadingModel(bytes);
  if (model === undefined) return err("missing");
  return model.name === source ? ok(model) : err("mismatch");
};

const rewriteLength = (body: ForwardedBody, raw: readonly string[], delta: number): Result<readonly string[], "invalid_content_length"> => {
  const headers: string[] = [];
  let hasLength = false;
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i];
    const value = raw[i + 1];
    if (name === undefined || value === undefined) return err("invalid_content_length");
    if (name.toLowerCase() !== "content-length") {
      headers.push(name, value);
    } else if (body.kind === "prefix") {
      const length = Number(value);
      if (hasLength || !/^\d+$/.test(value) || !Number.isSafeInteger(length) || length < body.bytes.length ||
          !Number.isSafeInteger(length + delta)) return err("invalid_content_length");
      headers.push(name, String(length + delta));
      hasLength = true;
    }
  }
  if (body.kind === "complete") headers.push("content-length", String(body.bytes.length + delta));
  return ok(headers);
};

/**
 * Change only the model literal and the length. Leave the original body and headers intact.
 * Validate the complete body as JSON before the call. This precondition does not apply to a prefix.
 */
export const rewriteModel = (body: ForwardedBody, rawHeaders: readonly string[], source: string, claudeModel: string):
  Result<Rewrite, RewriteError> => {
  const span = body.kind === "complete" ? completeModel(body.bytes, source) : prefixModel(body.bytes, source);
  if (!span.ok) return span;
  const { start, end } = span.value;
  const literal = Buffer.from(JSON.stringify(claudeModel));
  const headers = rewriteLength(body, rawHeaders, literal.length - (end - start));
  if (!headers.ok) return headers;
  const bytes = Buffer.concat([body.bytes.subarray(0, start), literal, body.bytes.subarray(end)]);
  return ok({ body: { kind: body.kind, bytes }, rawHeaders: headers.value });
};
