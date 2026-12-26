/** A client history in which each tool call keeps its ID and name, but has another input. */
export const withChangedInput = (messages: readonly object[]): object[] => messages.map((message) => {
  const content: unknown = "content" in message ? message.content : undefined;
  if (!Array.isArray(content)) return message;
  return { ...message, content: content.map((block: { type: string }) =>
    block.type === "tool_use" ? { ...block, input: { changed: true } } : block) };
});
