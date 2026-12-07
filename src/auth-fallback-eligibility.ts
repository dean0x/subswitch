import { resolveTarget, type AuthFallbackEntry } from "./auth-fallback.js";
import { arrayElements, OBJECT_OPEN, objectMembers, type Span } from "./json-members.js";
import { rewriteModel } from "./model-rewrite.js";
import { object } from "./plain-object.js";
import { err, ok, type Result } from "./result.js";

type PathError = "ambiguous" | undefined;
type Decline = PathError | "history_thinking";
type Rewrite = Extract<ReturnType<typeof rewriteModel>, { ok: true }>["value"];
const ARRAY_OPEN = 0x5b;

const uniqueMembers = (bytes: Buffer, start: number): Result<ReadonlyMap<string, Span>, PathError> => {
  const members = objectMembers(bytes, start);
  if (!members.ok) return err(undefined);
  const spans = new Map<string, Span>();
  for (const { key, value } of members.value) {
    if (spans.has(key)) return err("ambiguous");
    spans.set(key, value);
  }
  return ok(spans);
};

const objectElements = (bytes: Buffer, span: Span | undefined): Result<readonly Span[], undefined> => {
  if (span === undefined || bytes[span.start] !== ARRAY_OPEN) return ok([]);
  const elements = arrayElements(bytes, span.start);
  return elements.ok ? ok(elements.value.filter(element => bytes[element.start] === OBJECT_OPEN)) : err(undefined);
};

const scanMessagePath = (bytes: Buffer): Result<undefined, PathError> => {
  const root = uniqueMembers(bytes, 0);
  if (!root.ok) return root;
  const messages = objectElements(bytes, root.value.get("messages"));
  if (!messages.ok) return messages;
  for (const message of messages.value) {
    const fields = uniqueMembers(bytes, message.start);
    if (!fields.ok) return fields;
    const blocks = objectElements(bytes, fields.value.get("content"));
    if (!blocks.ok) return blocks;
    for (const block of blocks.value) {
      const fields = uniqueMembers(bytes, block.start);
      if (!fields.ok) return fields;
    }
  }
  return ok(undefined);
};

const hasThinking = (parsed: unknown): boolean => {
  const messages = object(parsed)?.messages;
  return Array.isArray(messages) && messages.some((message: unknown) => {
    const content = object(message)?.content;
    return Array.isArray(content) && content.some((block: unknown) => {
      const type = object(block)?.type;
      return type === "thinking" || type === "redacted_thinking";
    });
  });
};

/** The parsed value and byte buffer must come from the same complete request. */
export const checkAuthFallbackEligibility = (bytes: Buffer, rawHeaders: readonly string[], parsed: unknown,
  model: string, entry: AuthFallbackEntry): Result<Rewrite, Decline> => {
  const scan = scanMessagePath(bytes);
  if (!scan.ok) return scan;
  const target = resolveTarget(entry.target);
  if (target === undefined) return err(undefined);
  const rewritten = rewriteModel({ kind: "complete", bytes }, rawHeaders, model, target);
  if (!rewritten.ok) return err(undefined);
  return hasThinking(parsed) ? err("history_thinking") : rewritten;
};
