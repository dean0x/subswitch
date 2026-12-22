import assert from "node:assert/strict";
import type { AnthropicTool } from "./anthropic-wire-types.js";
import {
  cursorToolDigest, matchCursorToolResults, type CursorHistoryHash, type CursorResumeHistory, type CursorResumeTurn,
  type CursorSystemDigest, type CursorToolDigest,
} from "./cursor-history.js";
import type { WorkspaceDir } from "./cursor-runner.js";
import { err, ok, type Result } from "./result.js";
import { onlyFoundToolsAdded } from "./tool-search.js";

interface Progress {
  readonly history: CursorHistoryHash;
  readonly pendingIds: readonly string[];
  readonly lateSiblingNames: readonly string[];
  readonly tokenSum: number;
}

export interface CursorConversationData extends Progress {
  readonly chatId: string;
  readonly workspace: WorkspaceDir;
  readonly systemDigest: CursorSystemDigest;
  readonly toolDigest: CursorToolDigest;
  readonly toolNames: ReadonlySet<string>;
}

interface Entry extends CursorConversationData {
  readonly inFlight: boolean;
  readonly usable: boolean;
  readonly lastUsedAt: number;
}

interface Slot {
  entry: Entry;
  removal?: Promise<void>;
}

interface Options {
  readonly maxConversations: number;
  readonly conversationIdleMs: number;
  readonly now: () => number;
  /** The workspace owner removes both folders and reports any cleanup fault. */
  readonly onEvict: (workspace: WorkspaceDir) => void | Promise<void>;
}

interface ResumeRequest extends CursorResumeHistory {
  readonly systemDigest: CursorSystemDigest;
  readonly toolDigest: CursorToolDigest;
  /** The offered tools of this request. */
  readonly tools: readonly AnthropicTool[];
  /** Each tool name that a search in the history found. */
  readonly found: ReadonlySet<string>;
}

type Completion = ({ readonly type: "full" } & Progress) |
  { readonly type: "partial" } | { readonly type: "not_started" };

interface Lease {
  readonly entry: Entry;
  readonly turn: CursorResumeTurn;
  /** A search added a tool. A resumed chat does not show it to the model, so this request needs a new chat. */
  readonly restart: boolean;
  readonly finish: (completion: Completion) => void;
  /** Remove this chat after its new chat ends the turn. Settle after cleanup. */
  readonly replace: () => Promise<void>;
}

type ResumeFault = "history_mismatch" | "history_unusable" | "system_text_changed" |
  "tool_list_changed" | "tool_results_mismatch" | "busy_chat" | "relay_shutting_down";

const digestOf = (tools: readonly AnthropicTool[]): string | undefined => {
  const digest = cursorToolDigest(tools);
  return digest.ok ? digest.value : undefined;
};

const copyProgress = (data: Progress): Progress => ({ history: data.history, pendingIds: [...data.pendingIds],
  lateSiblingNames: [...data.lateSiblingNames], tokenSum: data.tokenSum });

/** Own only adopted workspaces. A retiring workspace still occupies a slot until cleanup ends. */
export class CursorConversations {
  private readonly slots = new Map<string, Slot>();
  private closed = false;

  constructor(private readonly options: Options) {
    assert(Number.isSafeInteger(options.maxConversations) && options.maxConversations > 0, "maxConversations must be a positive integer");
    assert(Number.isSafeInteger(options.conversationIdleMs) && options.conversationIdleMs > 0, "conversationIdleMs must be a positive integer");
  }

  get size(): number { return this.slots.size; }

  /** False leaves cleanup of this workspace with the caller. */
  async insert(data: CursorConversationData): Promise<boolean> {
    if (this.closed) return false;
    await this.sweepIdle();
    if (this.closed) return false;
    let usable = this.invalidateMatches(data.history);
    if (this.duplicateChat(data.chatId)) return false;
    if (this.size >= this.options.maxConversations) {
      const oldest = this.oldestUnlocked();
      if (oldest === undefined) return false;
      await this.retire(oldest);
      if (this.closed) return false;
      // Another insert can finish during removal. Refuse any new collision before adoption.
      usable = this.invalidateMatches(data.history) && usable;
      if (this.duplicateChat(data.chatId) || this.size >= this.options.maxConversations) return false;
    }
    this.slots.set(data.chatId, { entry: { ...data, ...copyProgress(data), usable,
      inFlight: false, lastUsedAt: this.options.now() } });
    assert(this.size <= this.options.maxConversations, "Cursor conversation map exceeded its slot bound");
    return true;
  }

  /** Check and lock in one synchronous turn. No failed check takes a lock. */
  acquire(request: ResumeRequest): Result<Lease, ResumeFault> {
    if (this.closed) return err("relay_shutting_down");
    const slot = this.find(request.history);
    if (slot === undefined) return err("history_mismatch");
    const entry = slot.entry;
    if (this.isIdle(slot, this.options.now())) {
      void this.retire(slot);
      return err("history_mismatch");
    }
    if (!entry.usable) return err("history_unusable");
    if (entry.inFlight) return err("busy_chat");
    if (entry.systemDigest !== request.systemDigest) return err("system_text_changed");
    const restart = entry.toolDigest !== request.toolDigest;
    if (restart && !onlyFoundToolsAdded({ names: entry.toolNames, digest: entry.toolDigest },
      { offered: request.tools, found: request.found }, digestOf)) return err("tool_list_changed");
    const turn = matchCursorToolResults(request.turn, entry.pendingIds);
    if (!turn.ok) return turn;
    slot.entry = { ...entry, inFlight: true };
    let finished = false;
    return ok({ entry: slot.entry, turn: turn.value, restart, finish: (completion) => {
      if (finished || this.closed) return;
      finished = true;
      this.finish(slot, completion);
    }, replace: () => {
      finished = true;
      return this.retire(slot);
    } });
  }

  async sweepIdle(): Promise<void> {
    const now = this.options.now();
    const removals: Promise<void>[] = [];
    for (const slot of this.slots.values()) {
      if (this.isIdle(slot, now)) removals.push(this.retire(slot));
    }
    await Promise.all(removals);
  }

  async closeAll(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.slots.values()].map((slot) => this.retire(slot)));
  }

  private finish(slot: Slot, completion: Completion): void {
    const entry = { ...slot.entry, inFlight: false, lastUsedAt: this.options.now() };
    if (completion.type === "full") {
      const unique = this.invalidateMatches(completion.history, slot);
      slot.entry = { ...entry, ...copyProgress(completion), usable: entry.usable && unique };
    } else {
      slot.entry = { ...entry, usable: entry.usable && completion.type === "not_started" };
    }
  }

  private isIdle(slot: Slot, now: number): boolean {
    return !slot.entry.inFlight && now - slot.entry.lastUsedAt >= this.options.conversationIdleMs;
  }

  private find(history: CursorHistoryHash): Slot | undefined {
    for (const slot of this.slots.values()) {
      if (slot.removal === undefined && slot.entry.history === history) return slot;
    }
  }

  private duplicateChat(chatId: string): boolean {
    const slot = this.slots.get(chatId);
    if (slot === undefined) return false;
    slot.entry = { ...slot.entry, usable: false };
    return true;
  }

  /** Return false on a collision. Keep each affected entry unusable until removal. */
  private invalidateMatches(history: CursorHistoryHash, except?: Slot): boolean {
    let unique = true;
    for (const slot of this.slots.values()) {
      if (slot !== except && slot.removal === undefined && slot.entry.history === history) {
        slot.entry = { ...slot.entry, usable: false };
        unique = false;
      }
    }
    return unique;
  }

  private oldestUnlocked(): Slot | undefined {
    let oldest: Slot | undefined;
    for (const slot of this.slots.values()) {
      if (slot.removal !== undefined || slot.entry.inFlight) continue;
      if (oldest === undefined || slot.entry.lastUsedAt < oldest.entry.lastUsedAt) oldest = slot;
    }
    return oldest;
  }

  private retire(slot: Slot): Promise<void> {
    slot.removal ??= Promise.resolve().then(() => this.options.onEvict(slot.entry.workspace))
      .catch(() => { /* The workspace owner reports removal faults. */ })
      .finally(() => { this.slots.delete(slot.entry.chatId); });
    return slot.removal;
  }
}
