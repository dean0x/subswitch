// Anthropic-side parsing helpers.
// Imported by conversation-key.ts (which must not depend on the Codex Responses
// translator) and by codex-request.ts (which needs it for instruction extraction).
// The model checks use the Anthropic wire type and the Ollama name rules.

import { StringDecoder } from "node:string_decoder";
import { ModelPeekSchema, type AnthropicRequest } from "./anthropic-wire-types.js";
import type { ProxyError } from "./errors.js";
import { ollamaModelNameKind } from "./ollama-models.js";
import { isPlainObject } from "./plain-object.js";
import { err, ok, type Result } from "./result.js";

// ---------------------------------------------------------------------------
// Over-window model sniff
// ---------------------------------------------------------------------------

/**
 * Fixed byte limit for the leading model sniff and the unread-model guard.
 */
export const MODEL_SNIFF_BYTES = 8 * 1024;

/** Check the raw prefix even if the model's quoted value is incomplete. */
export const hasOllamaModelLiteral = (prefix: Buffer): boolean =>
  prefix.toString("utf8", 0, MODEL_SNIFF_BYTES).split('"').slice(1)
    .some(text => ollamaModelNameKind(text) !== undefined);

/**
 * Anchored regex over the leading bytes of a request body.
 *
 * Why anchored: a nested `"model"` key inside `messages` or `tools` can appear at
 * any offset in the body, but the TOP-LEVEL `"model"` field can only be preceded by
 * optional whitespace and the opening `{`.  Anchoring prevents a false match on a
 * deeply nested object whose model key happens to sit within the sniff window.
 *
 * ReDoS safety (matches src/errors.ts pattern):
 *   - Input is bounded to MODEL_SNIFF_BYTES (8 KiB) before the match is run.
 *   - The three alternation arms are mutually exclusive: `[^"\\\x00-\x1f]` matches
 *     any printable non-special character; `\\["\\/bfnrt]` matches escape sequences;
 *     `\\u[0-9a-fA-F]{4}` matches Unicode escapes.  No arm overlaps another.
 *   - The byte window bounds the captured string, including an invalid qualified ID.
 *
 * The scan sees only the first key. It cannot detect a duplicate in the rest of
 * an over-window body.
 */
const JSON_STRING_UNIT = String.raw`(?:[^"\\\x00-\x1f]|\\["\\/bfnrt]|\\u[0-9a-fA-F]{4})`;
const JSON_STRING = `"${JSON_STRING_UNIT}*"`;
const FIRST_KEY = String.raw`^[ \t\r\n]*\{[ \t\r\n]*(${JSON_STRING})[ \t\r\n]*:[ \t\r\n]*`;
const MODEL_SNIFF_REGEX = new RegExp(`${FIRST_KEY}(${JSON_STRING})`, "d");
const MODEL_HEAD_REGEX = new RegExp(`${FIRST_KEY}"(${JSON_STRING_UNIT}{1,16})`, "u");

/** The model name and the byte span of its quoted value, with an exclusive end. */
export type LeadingModel = { readonly name: string; readonly start: number; readonly end: number };

/** Scan the prefix for a complete model string at the first top-level key. */
export const sniffLeadingModel = (prefix: Buffer): LeadingModel | undefined => {
  // Latin-1 keeps regex offsets equal to byte offsets. Decode only the literals as UTF-8.
  const text = prefix.toString("latin1", 0, MODEL_SNIFF_BYTES);
  const spans = MODEL_SNIFF_REGEX.exec(text)?.indices;
  const key = spans?.[1];
  const value = spans?.[2];
  if (key === undefined || value === undefined) return undefined;
  try {
    if (JSON.parse(prefix.toString("utf8", ...key)) !== "model") return undefined;
    const parsed: unknown = JSON.parse(prefix.toString("utf8", ...value));
    const name = ModelPeekSchema.safeParse({ model: parsed }).data?.model;
    return name === undefined ? undefined : { name, start: value[0], end: value[1] };
  } catch {
    return undefined;
  }
};

/** Decode the leading model name units without requiring a closing quote. */
export const sniffLeadingModelHead = (prefix: Buffer): string | undefined => {
  // Leave out any UTF-8 unit cut by the byte window.
  const text = new StringDecoder("utf8").write(prefix.subarray(0, MODEL_SNIFF_BYTES));
  const [, key, head] = MODEL_HEAD_REGEX.exec(text) ?? [];
  if (key === undefined || head === undefined) return undefined;
  // The match admits only complete JSON string units. Do not route from this head.
  try {
    if (JSON.parse(key) !== "model") return undefined;
    const parsed: unknown = JSON.parse(`"${head}"`);
    return typeof parsed === "string" ? parsed : undefined;
  } catch {
    return undefined;
  }
};

type Block = Record<string, unknown>;

/**
 * Concatenate the text of an Anthropic content-block array.
 *
 * Exported because BOTH the conversation-key path and the outbound request-body
 * path must produce identical text — two copies that drift would silently reshape
 * the prompt cache key while the request body kept working.
 */
export const textOfBlocks = (blocks: readonly Block[]): string =>
  blocks
    .filter((block) => block["type"] === "text")
    .map((block) => (typeof block["text"] === "string" ? block["text"] : ""))
    .join("\n\n");

/**
 * Claude Code can send a system message in the middle of the conversation. Give its text for a user turn,
 * in the tag that Claude Code uses for such text. Returns `undefined` when the message has no text.
 */
export const systemReminder = (content: string | readonly Block[]): string | undefined => {
  const text = typeof content === "string" ? content : textOfBlocks(content);
  return text === "" ? undefined : `<system-reminder>\n${text}\n</system-reminder>`;
};

export const TOOL_ERROR_MARKER = "[Tool error]";

/**
 * Text of a translated `tool_result` for a destination that has no tool-error
 * field (OpenAI Responses `function_call_output`, chat-completions `tool`
 * messages). The marker keeps a failed tool result from reading as a success.
 */
export const toolResultText = (text: string, isError: unknown): string =>
  isError === true ? `${TOOL_ERROR_MARKER} ${text}` : text;

const PICTURE_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"] as const;
export type PictureType = (typeof PICTURE_TYPES)[number];
const BASE64_DATA = /^[A-Za-z0-9+/]+={0,2}$/;

type PictureData = { readonly mediaType: PictureType; readonly data: string };
type PictureRefusal = "source" | "type" | "size" | "data";

/** Read an inline picture without a data URL or a format-specific start check. */
export const readBase64Picture = (source: unknown, maxUrlLength?: number): Result<PictureData, PictureRefusal> => {
  if (!isPlainObject(source) || source["type"] !== "base64") return err("source");
  const mediaType = PICTURE_TYPES.find((type) => type === source["media_type"]);
  if (mediaType === undefined) return err("type");
  const { data } = source;
  if (typeof data !== "string") return err("data");
  if (maxUrlLength !== undefined && `data:${mediaType};base64,`.length + data.length > maxUrlLength) return err("size");
  if (!BASE64_DATA.test(data)) return err("data");
  return ok({ mediaType, data });
};

const NOT_SENT_TEXT = {
  source: "picture not sent: only pictures inside the message are supported",
  type: "picture not sent: type not supported",
  size: "picture not sent: too large",
  data: "picture not sent: data not valid",
  toolImage: "picture not sent: not supported in a tool result",
  unsupported: "content not sent: type not supported",
} as const;
export const MAX_NOT_SENT_TEXTS = 1_500;

export type NotSentWriter = (reason: keyof typeof NOT_SENT_TEXT) => Result<string, ProxyError>;

/** Use one writer per request. Stop translation on the first error. */
export const createNotSentWriter = (warn: (code: "image_dropped" | "unsupported_block_dropped") => void): NotSentWriter => {
  let count = 0;
  return (reason) => {
    if (count >= MAX_NOT_SENT_TEXTS) {
      return err({ kind: "translate", message: `more than ${MAX_NOT_SENT_TEXTS} pictures or documents can not be sent; start a new session` });
    }
    count++;
    warn(reason === "unsupported" ? "unsupported_block_dropped" : "image_dropped");
    return ok(NOT_SENT_TEXT[reason]);
  };
};

/**
 * Extract the plain-text instruction string from an Anthropic `system` field.
 *
 * Returns `undefined` when the system is absent or produces no text — callers
 * that need an empty-string fallback must coalesce: `buildInstructions(x) ?? ""`.
 */
export const buildInstructions = (system: AnthropicRequest["system"]): string | undefined => {
  if (system === undefined) return undefined;
  if (typeof system === "string") return system;
  const text = textOfBlocks(system);
  return text === "" ? undefined : text;
};
