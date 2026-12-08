import { resolveTarget, type AuthFallbackEntry } from "./auth-fallback.js";
import { OBJECT_OPEN, type JsonMemberReader, type ParsedJsonBody, type Span } from "./json-members.js";
import { rewriteModel } from "./model-rewrite.js";
import { object } from "./plain-object.js";
import { err, ok, type Result } from "./result.js";

type PathError = "ambiguous" | undefined;
type Decline = PathError | "history_thinking";
type Rewrite = Extract<ReturnType<typeof rewriteModel>, { ok: true }>["value"];
const ARRAY_OPEN = 0x5b;

const uniqueMembers = (reader: JsonMemberReader, start: number): Result<ReadonlyMap<string, Span>, PathError> => {
  const members = reader.object(start);
  if (!members.ok) return err(undefined);
  const spans = new Map<string, Span>();
  for (const { key, value } of members.value) {
    if (spans.has(key)) return err("ambiguous");
    spans.set(key, value);
  }
  return ok(spans);
};

const objectElements = (reader: JsonMemberReader, span: Span | undefined): Result<readonly Span[], undefined> => {
  if (span === undefined || reader.bytes[span.start] !== ARRAY_OPEN) return ok([]);
  const elements = reader.array(span.start);
  return elements.ok ? ok(elements.value.filter(element => reader.bytes[element.start] === OBJECT_OPEN)) : err(undefined);
};

const scanMessagePath = (reader: JsonMemberReader): Result<undefined, PathError> => {
  const root = uniqueMembers(reader, 0);
  if (!root.ok) return root;
  const messages = objectElements(reader, root.value.get("messages"));
  if (!messages.ok) return messages;
  for (const message of messages.value) {
    const fields = uniqueMembers(reader, message.start);
    if (!fields.ok) return fields;
    const blocks = objectElements(reader, fields.value.get("content"));
    if (!blocks.ok) return blocks;
    for (const block of blocks.value) {
      const fields = uniqueMembers(reader, block.start);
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

/** Inspect only message-path keys in the complete, parsed request. */
export const checkAuthFallbackEligibility = (document: ParsedJsonBody, rawHeaders: readonly string[],
  model: string, entry: AuthFallbackEntry): Result<Rewrite, Decline> => {
  const reader = document.memberReader();
  if (reader === undefined) return err(undefined);
  const scan = scanMessagePath(reader);
  if (!scan.ok) return scan;
  const target = resolveTarget(entry.target);
  if (target === undefined) return err(undefined);
  const rewritten = rewriteModel({ kind: "complete", bytes: document.bytes }, rawHeaders, model, target);
  if (!rewritten.ok) return err(undefined);
  return hasThinking(document.value) ? err("history_thinking") : rewritten;
};
