import { z } from "zod";
import type { CursorHostToParent } from "./cursor-host-protocol.js";

export type CursorCounts = Extract<CursorHostToParent, { kind: "usage" }>["counts"];

/** The SDK gives this provider name to the custom tools of its caller. */
const CUSTOM_TOOL_PROVIDER = "custom-user-tools";

type SdkTool = { readonly kind: "custom"; readonly name: string } | { readonly kind: "unnamed" } | { readonly kind: "foreign" };
export interface SdkToolEvent {
  readonly kind: "tool";
  /** "message" is the stream form. It has no model step. */
  readonly stage: "partial" | "started" | "completed" | "message";
  readonly callId: string;
  readonly modelCallId?: string;
  readonly tool: SdkTool;
}
export type SdkUpdate =
  | SdkToolEvent
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "hidden"; readonly bytes: number }
  | { readonly kind: "usage"; readonly modelCallId: string; readonly counts: CursorCounts }
  | { readonly kind: "summary_started" | "foreign_tool" | "ignored" };

const id = z.string().min(1).max(1024);
const count = z.int().min(0);
const usageSchema = z.object({ inputTokens: count, outputTokens: count, cacheReadTokens: count, cacheWriteTokens: count });
const textSchema = z.object({ text: z.string() });
const usageUpdateSchema = z.object({ modelCallId: id, usage: usageSchema });
const label = z.object({ type: z.string().optional(), name: z.string().optional(), args: z.unknown().optional() });
// The types of the SDK let the service send an empty model call ID.
const toolUpdateSchema = z.object({ callId: id, modelCallId: z.string().max(1024).optional(), toolCall: label });
const toolMessageSchema = z.object({ call_id: id, name: z.string(), args: z.unknown().optional() });
const mcpArgsSchema = z.object({ providerIdentifier: z.string().optional(), toolName: z.string().optional() });
const typeSchema = z.object({ type: z.string() });
const resultSchema = z.object({ status: z.enum(["finished", "error", "cancelled"]), error: z.unknown().optional(), usage: z.unknown().optional() });

const toCounts = (usage: z.infer<typeof usageSchema>): CursorCounts =>
  ({ input: usage.inputTokens, output: usage.outputTokens, cacheRead: usage.cacheReadTokens, cacheWrite: usage.cacheWriteTokens });

/** A custom tool shows as the SDK tool "mcp". Its own name is in the arguments. */
const readTool = (names: readonly (string | undefined)[], args: unknown): SdkTool => {
  const given = names.filter((name) => name !== undefined);
  if (given.length === 0 || given.some((name) => name !== "mcp")) return { kind: "foreign" };
  const mcp = mcpArgsSchema.safeParse(args ?? {});
  if (!mcp.success) return { kind: "foreign" };
  const { providerIdentifier: provider = "", toolName: name = "" } = mcp.data;
  if ((provider !== "" && provider !== CUSTOM_TOOL_PROVIDER) || name === "task") return { kind: "foreign" };
  return name === "" ? { kind: "unnamed" } : { kind: "custom", name };
};

const STAGES = { "partial-tool-call": "partial", "tool-call-started": "started", "tool-call-completed": "completed" } as const;

/** Read one onDelta update. Return undefined if a known update does not have its declared form. */
export const parseSdkUpdate = (raw: unknown): SdkUpdate | undefined => {
  const type = typeSchema.safeParse(raw).data?.type;
  switch (type) {
    case undefined: return undefined;
    case "text-delta": {
      const { data } = textSchema.safeParse(raw);
      return data && { kind: "text", text: data.text };
    }
    case "thinking-delta": {
      const { data } = textSchema.safeParse(raw);
      return data && { kind: "hidden", bytes: Buffer.byteLength(data.text) };
    }
    case "partial-tool-call":
    case "tool-call-started":
    case "tool-call-completed": {
      const { data } = toolUpdateSchema.safeParse(raw);
      return data && {
        kind: "tool", stage: STAGES[type], callId: data.callId, tool: readTool([data.toolCall.name, data.toolCall.type], data.toolCall.args),
        ...(data.modelCallId ? { modelCallId: data.modelCallId } : {}),
      };
    }
    case "model-call-completed": {
      const { data } = usageUpdateSchema.safeParse(raw);
      return data && { kind: "usage", modelCallId: data.modelCallId, counts: toCounts(data.usage) };
    }
    case "summary-started": return { kind: "summary_started" };
    // Only a child agent or a shell sends these updates. Each custom tool runs in Claude Code.
    case "tool-call-delta":
    case "shell-output-delta":
    case "shell-tool-call-delta": return { kind: "foreign_tool" };
    default: return { kind: "ignored" };
  }
};

/** Read one stream message, only for the tool check. The text comes from the updates. */
export const parseSdkMessage = (raw: unknown): SdkUpdate | undefined => {
  const type = typeSchema.safeParse(raw).data?.type;
  if (type === undefined) return undefined;
  if (type === "task") return { kind: "foreign_tool" };
  if (type !== "tool_call") return { kind: "ignored" };
  const { data } = toolMessageSchema.safeParse(raw);
  return data && { kind: "tool", stage: "message", callId: data.call_id, tool: readTool([data.name], data.args) };
};

export interface SdkRunResult {
  readonly status: "finished" | "error" | "cancelled";
  readonly error: unknown;
  readonly counts?: CursorCounts;
}

/** A bad count is the same as no count. The usage record then says that it is an estimate. */
export const parseSdkResult = (raw: unknown): SdkRunResult | undefined => {
  const { data } = resultSchema.safeParse(raw);
  if (data === undefined) return undefined;
  const usage = usageSchema.safeParse(data.usage);
  return { status: data.status, error: data.error, ...(usage.success ? { counts: toCounts(usage.data) } : {}) };
};
