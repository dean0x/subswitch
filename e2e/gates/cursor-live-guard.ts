import { ACP_TRAILING_TEXT_PREFACE, HISTORY_PREFACE } from "../../src/acp-history.js";
import type { CursorHost } from "../../src/cursor-host.js";
import type { CursorHostEvent, CursorHostRun, CursorHostRunEnd } from "../../src/cursor-host-run.js";
import { redactCredentials } from "../../src/errors.js";
import { isPlainObject } from "../../src/plain-object.js";
import { err, ok, type Result } from "../../src/result.js";
import type { Scenario } from "./cursor-live-scenarios.js";
import { objectFromJson, TOKENS_LEFT } from "./live-check-shared.js";

export const LIVE_CAPS = { sends: 8, modelCalls: 40 } as const;
/** The model calls that one run can get, and the smallest number that is of use. */
const RUN_CALLS = { most: 12, least: 4 } as const;
export const LIVE_BYTES = { prompt: 256 * 1024, tools: 128 * 1024, laterText: 16 * 1024 } as const;
export const RUN_OUTPUT_TOKENS = 16_000;
const MODEL_ID = "grok-4.7";

type RunFault = Extract<CursorHostRunEnd, { kind: "run_fault" }>["code"];
type HostFault = Extract<Awaited<ReturnType<CursorHost["send"]>>, { ok: false }>["error"];
/** Closed codes only. A code never holds the text that it is about. */
export type StopCode = "send_cap" | "model_call_cap" | "private_text" | "rule_text" | "model_changed" | "tool_list" | "prompt_size"
  | "prompt_form" | "tool_call" | "tool_result" | RunFault | HostFault;

/** The budget of the whole check. Each send takes its model calls before it goes out. */
export const createBudget = (caps: { readonly sends: number; readonly modelCalls: number } = LIVE_CAPS) => {
  let sends = 0;
  let taken = 0;
  let counted = 0;
  return {
    reserve(): Result<number, "send_cap" | "model_call_cap"> {
      if (sends >= caps.sends) return err("send_cap");
      const calls = Math.min(RUN_CALLS.most, caps.modelCalls - taken);
      if (calls < RUN_CALLS.least) return err("model_call_cap");
      sends++;
      taken += calls;
      return ok(calls);
    },
    count(): void { counted++; },
    /** Give back the calls that a run did not use. Use this only for a run with a normal end, because its count is complete. */
    release(unused: number): void { taken -= unused; },
    totals: () => ({ sends, modelCallsReserved: taken, modelCallsCounted: counted }),
  };
};
export type Budget = ReturnType<typeof createBudget>;

const HOME_PATH = /\/(?:Users|home)\//;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
/** Claude Code names this address in its text about commits. */
const PUBLIC_EMAIL = "noreply@anthropic.com";
const KEY_FORM = new RegExp(["sk-[A-Za-z0-9_-]{16,}", "(?:key|crsr)_[A-Za-z0-9]{16,}", "gh[pousr]_[A-Za-z0-9]{20,}", "github_pat_\\w{20,}",
  "AKIA[0-9A-Z]{16}", "AIza[\\w-]{30,}", "xox[abeoprs]-[\\w-]{10,}", "-----BEGIN [A-Z ]*PRIVATE KEY"].join("|"));
/** A permission rule: a tool name and a pattern. */
const RULE_FORM = /\b(?:Agent|Bash|Edit|Glob|Grep|LS|MultiEdit|NotebookEdit|PowerShell|Read|Skill|Task|WebFetch|WebSearch|Write|mcp__[\w-]+)\([^)\s]/;
const RULE_HEADING = /denied tool calls/i;

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Match the private words of this machine. A very short word matches too much, so the caller must not depend on it. */
const privateWords = (words: readonly string[]): RegExp | undefined => {
  const usable = words.filter((word) => word.length >= 3 && word !== "localhost").map(escapeRegExp);
  return usable.length === 0 ? undefined : new RegExp(`(?<![A-Za-z0-9])(?:${usable.join("|")})(?![A-Za-z0-9])`, "i");
};

/** Check a text before it leaves the machine. The result never tells which value was found. */
export const checkText = (text: string, words: readonly string[], ruleText?: string): "private_text" | "rule_text" | undefined => {
  if (HOME_PATH.test(text) || KEY_FORM.test(text) || redactCredentials(text) !== text || privateWords(words)?.test(text) === true
    || (text.match(EMAIL) ?? []).some((address) => address !== PUBLIC_EMAIL)) return "private_text";
  // The sample list goes out as plain text or in a JSON string.
  const rest = ruleText === undefined ? text : text.replaceAll(JSON.stringify(ruleText).slice(1, -1), "").replaceAll(ruleText, "");
  return RULE_FORM.test(rest) || RULE_HEADING.test(rest) ? "rule_text" : undefined;
};

const textItems = (content: unknown): readonly string[] | undefined => {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return undefined;
  const texts = content.map((item: unknown) => isPlainObject(item) && item["type"] === "text" ? item["text"] : undefined);
  return texts.every((text) => typeof text === "string") ? texts : undefined;
};
/** Return the text after the result, "" if there is none, or undefined if the result is not a sample result. */
const laterTextOf = (content: unknown, permitted: readonly string[]): string | undefined => {
  const [result, later = "", ...rest] = textItems(content) ?? [];
  if (result === undefined || rest.length > 0 || !permitted.includes(result.replace(TOKENS_LEFT, ""))) return undefined;
  return later === "" || later.startsWith(ACP_TRAILING_TEXT_PREFACE) ? later : undefined;
};

/** Check the full history that a new chat gets: each line, each old tool call and each old result. */
export const checkPrompt = (prompt: string, scenario: Pick<Scenario, "ask" | "results" | "ruleText">,
  words: readonly string[]): StopCode | undefined => {
  if (Buffer.byteLength(prompt) > LIVE_BYTES.prompt) return "prompt_size";
  const [preface, ...lines] = prompt.split("\n");
  if (preface !== HISTORY_PREFACE) return "prompt_form";
  const calls = new Map<unknown, readonly string[]>();
  let asked = false;
  for (const line of lines) {
    const block = objectFromJson(line);
    switch (block?.["type"]) {
      case "text":
        asked ||= block["role"] === "user" && block["text"] === scenario.ask;
        break;
      case "tool_use": {
        const permitted = scenario.results(String(block["name"]), block["input"]);
        if (permitted.length === 0) return "tool_call";
        calls.set(block["id"], permitted);
        break;
      }
      case "tool_result":
        if (block["is_error"] === true || laterTextOf(block["content"], calls.get(block["tool_use_id"]) ?? []) !== "") return "tool_result";
        break;
      default: return "prompt_form";
    }
  }
  return asked ? checkText(prompt, words, scenario.ruleText) : "prompt_form";
};

export interface TokenCounts { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number }
const NO_TOKENS: TokenCounts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const add = (a: TokenCounts, b: TokenCounts): TokenCounts => ({ input: a.input + b.input, output: a.output + b.output,
  cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite });

interface GuardOptions {
  readonly inner: CursorHost;
  readonly scenario: Scenario;
  readonly budget: Budget;
  /** The user name and the other private words of this machine. */
  readonly words: readonly string[];
  /** The first prompt is on its way to the SDK. */
  readonly onFirstSend: () => void;
  readonly onStop: () => void;
}

/**
 * The one way from the relay to the SDK host in the live check. Each prompt, tool list, tool call and tool result passes
 * here before it goes on. The first bad item stops the check, and nothing goes out after that.
 */
export const guardHost = ({ inner, scenario, budget, words, onFirstSend, onStop }: GuardOptions) => {
  const refused = err("run_failed" as const);
  const calls = new Map<string, readonly string[]>();
  const running = new Set<number>();
  const used = new Set<string>();
  const totals: TokenCounts[] = [];
  let tokens = NO_TOKENS;
  let sends = 0;
  let modelCalls = 0;
  let laterText: "absent" | "in_history" | "after_result" = "absent";
  let stopped: StopCode | undefined;

  const stop = (code: StopCode): typeof refused => {
    if (stopped !== undefined) return refused;
    stopped = code;
    for (const chat of running) inner.cancel(chat).catch(() => {});
    onStop();
    return refused;
  };

  const accept = (chat: number, event: CursorHostEvent): boolean => {
    if (event.kind === "tool_call") {
      const permitted = scenario.results(event.name, event.input);
      if (permitted.length === 0) return stop("tool_call").ok;
      used.add(event.name);
      calls.set(`${chat}:${event.call}`, permitted);
    } else if (event.kind === "usage") {
      modelCalls++;
      budget.count();
      tokens = add(tokens, event.counts);
    }
    return true;
  };
  const watch = (chat: number, run: CursorHostRun, reserved: number): CursorHostRun => {
    const before = modelCalls;
    let over = false;
    const end = (last: CursorHostRunEnd): CursorHostRunEnd => {
      if (over) return last;
      over = true;
      running.delete(chat);
      if (last.kind === "run_fault") stop(last.code);
      else {
        const count = modelCalls - before;
        if (count > reserved) stop("model_call_cap");
        // A cancelled run or a run with no count gives nothing back.
        else if (last.outcome === "completed" && last.counts !== undefined && count > 0) budget.release(reserved - count);
        if (last.counts !== undefined) totals.push(last.counts);
      }
      return last;
    };
    return {
      ended: run.ended,
      async next() {
        const next = await run.next();
        if (next.kind === "run_end" || next.kind === "run_fault") return end(next);
        return accept(chat, next) ? next : { kind: "run_fault", code: "foreign_tool" };
      },
    };
  };

  const host: CursorHost = {
    ...inner,
    async create(options) {
      if (stopped !== undefined) return refused;
      const { model, tools } = options;
      if (model.id !== MODEL_ID || !model.params.some(({ id, value }) => id === "reasoning_effort" && value === "low")) return stop("model_changed");
      const text = JSON.stringify(tools);
      if (Buffer.byteLength(text) > LIVE_BYTES.tools || tools.some(({ name }) => !scenario.tools.has(name))) return stop("tool_list");
      const fault = checkText(text, words);
      if (fault !== undefined) return stop(fault);
      const created = await inner.create(options);
      return created.ok ? created : stop(created.error);
    },
    async send(chat, prompt) {
      if (stopped !== undefined) return refused;
      const fault = checkPrompt(prompt, scenario, words);
      if (fault !== undefined) return stop(fault);
      const reserved = budget.reserve();
      if (!reserved.ok) return stop(reserved.error);
      if (laterText === "absent" && prompt.includes(scenario.laterAsk)) laterText = "in_history";
      running.add(chat);
      if (++sends === 1) onFirstSend();
      const sent = await inner.send(chat, prompt, { maxSteps: reserved.value, maxOutputTokens: RUN_OUTPUT_TOKENS });
      return sent.ok ? ok(watch(chat, sent.value, reserved.value)) : stop(sent.error);
    },
    async answer(chat, call, result) {
      if (stopped !== undefined) return refused;
      const later = result.isError ? undefined : laterTextOf(result.content, calls.get(`${chat}:${call}`) ?? []);
      if (later === undefined || Buffer.byteLength(later) > LIVE_BYTES.laterText) return stop("tool_result");
      const fault = checkText(later, words, scenario.ruleText);
      if (fault !== undefined) return stop(fault);
      if (later.includes(scenario.laterAsk)) laterText = "after_result";
      const answered = await inner.answer(chat, call, result);
      return answered.ok ? answered : stop(answered.error);
    },
  };
  return {
    host,
    facts: () => ({ stopped: stopped ?? null, sends, modelCalls, tokens, toolsUsed: [...used].sort(), laterText }),
    /** The exact final counts the host gave, including counts of a cancelled run. */
    totals: (): readonly TokenCounts[] => totals,
  };
};
