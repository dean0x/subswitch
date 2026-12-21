import { z } from "zod";

const MAX_LIST_ITEMS = 1024;

/** Check the count before a schema can allocate space or validate any item. */
export const ollamaListInput = (limit: number) =>
  z.custom<unknown[]>((value) => Array.isArray(value) && value.length <= limit);

/** Return at most one issue per list, even when several nested lists fail. */
export function ollamaList<T extends z.ZodType>(item: T, options?: {
  readonly limit?: number;
  readonly checkUnknownKeys?: true;
}) {
  return ollamaListInput(options?.limit ?? MAX_LIST_ITEMS).transform((items, ctx): z.output<T>[] => {
    const data: z.output<T>[] = [];
    let invalid = false;
    for (let index = 0; index < items.length; index++) {
      const input = items[index];
      const parsed = item.safeParse(input);
      if (parsed.success) {
        if (!invalid) data.push(parsed.data);
        continue;
      }
      invalid = true;
      if (!options?.checkUnknownKeys) break;
      // A later item can have an unknown key. Keep that diagnostic if present.
      const unknown = parsed.error.issues.find((issue) => issue.code === "unrecognized_keys");
      if (unknown !== undefined) {
        ctx.issues.push({ ...unknown, input: undefined, path: [index, ...unknown.path] });
        return z.NEVER;
      }
    }
    if (!invalid) return data;
    ctx.issues.push({ code: "custom", message: "Invalid Ollama list item", input: items });
    return z.NEVER;
  });
}
