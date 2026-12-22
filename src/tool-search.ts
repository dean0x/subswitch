import { z } from "zod";
import { object } from "./plain-object.js";

/**
 * Tool search forms of Claude Code 2.1.355. The client marks a tool as deferred and loads it after a search.
 * The result of the search names each found tool in a `tool_reference` block.
 */
export const toolReferenceSchema = z.object({ type: z.literal("tool_reference"), tool_name: z.string() });

type Text = { readonly type: "text"; readonly text: string };
export type ToolResultContent = string | readonly (Text | z.infer<typeof toolReferenceSchema>)[];

interface ClientTool {
  readonly name: string;
  readonly defer_loading?: unknown;
}

export interface ToolSearch<T> {
  /** The tools for the model, in the order of the client. */
  readonly offered: readonly T[];
  /** Each tool name that a search in the history found. */
  readonly found: ReadonlySet<string>;
  /** Each tool name in the list of the client. */
  readonly listed: ReadonlySet<string>;
}

/** Claude Code adds this entry to its tool list. It is not a tool for the model. */
export const isDeferredPlaceholder = (tool: { readonly name?: unknown; readonly defer_loading?: unknown } | undefined): boolean =>
  tool?.name === "DeferredToolPlaceholder" && tool.defer_loading === true;

const foundTools = (messages: readonly unknown[]): ReadonlySet<string> => {
  const found = new Set<string>();
  for (const value of messages) {
    const message = object(value);
    if (message?.role !== "user" || !Array.isArray(message.content)) continue;
    for (const item of message.content as readonly unknown[]) {
      const block = object(item);
      if (block?.type !== "tool_result" || !Array.isArray(block.content)) continue;
      for (const part of block.content as readonly unknown[]) {
        const name = toolReferenceName(part);
        if (name !== undefined) found.add(name);
      }
    }
  }
  return found;
};

/** Offer a deferred tool only if a search in the history found it. The model can find each other one with a search. */
export const readToolSearch = <T extends ClientTool>(tools: readonly T[], messages: readonly unknown[]): ToolSearch<T> => {
  const found = foundTools(messages);
  const real = tools.filter((tool) => !isDeferredPlaceholder(tool));
  return { found, listed: new Set(real.map(({ name }) => name)),
    offered: real.filter(({ name, defer_loading }) => defer_loading !== true || found.has(name)) };
};

/** Return the tool name of a reference block, or undefined for each other value. */
export const toolReferenceName = (value: unknown): string | undefined => {
  const block = object(value);
  return block?.type === "tool_reference" && typeof block.tool_name === "string" ? block.tool_name : undefined;
};

export const toolReferenceText = (name: string, listed: ReadonlySet<string>): string =>
  listed.has(name) ? `Tool found: ${name}` : `Tool not available: ${name}. It is not in the tool list.`;

/** A provider does not know the reference block. Give its model a text in the same place. */
export const withReferenceText = (content: ToolResultContent, listed: ReadonlySet<string>): string | readonly Text[] =>
  typeof content === "string" ? content : content.map((item) =>
    item.type === "text" ? item : { type: "text", text: toolReferenceText(item.tool_name, listed) });

/** The offered tools of a running conversation. */
export interface OfferedList {
  readonly names: ReadonlySet<string>;
  readonly digest: string;
}

/** True if the new list is the old list plus tools that a search found. Each old tool keeps its content and its order. */
export const onlyFoundToolsAdded = <T extends { readonly name: string }>(
  old: OfferedList, now: Pick<ToolSearch<T>, "offered" | "found">, digest: (tools: readonly T[]) => string | undefined,
): boolean => {
  const kept = now.offered.filter(({ name }) => old.names.has(name));
  return kept.length < now.offered.length && digest(kept) === old.digest
    && now.offered.every(({ name }) => old.names.has(name) || now.found.has(name));
};
