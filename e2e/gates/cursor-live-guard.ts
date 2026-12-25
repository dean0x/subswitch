import { ACP_TRAILING_TEXT_PREFACE, HISTORY_PREFACE } from "../../src/acp-history.js";
import type { CursorHost } from "../../src/cursor-host.js";
import type { CursorHostEvent, CursorHostRun, CursorHostRunEnd } from "../../src/cursor-host-run.js";
import { redactCredentials } from "../../src/errors.js";
import { isPlainObject } from "../../src/plain-object.js";
import { err, ok, type Result } from "../../src/result.js";
import type { ChatRules, Permitted, RunFacts, Scenario } from "./cursor-live-scenarios.js";
import { objectFromJson, TOKENS_LEFT } from "./live-check-shared.js";

export interface Caps { readonly sends: number; readonly modelCalls: number }
export interface RunCalls { readonly most: number; readonly least: number }
export const LIVE_CAPS = { sends: 8, modelCalls: 40 } as const;
/** The model calls that one run can get, and the smallest number that is of use. */
const RUN_CALLS: RunCalls = { most: 12, least: 4 };
export const LIVE_BYTES = { prompt: 256 * 1024, tools: 128 * 1024, laterText: 16 * 1024 } as const;
export const RUN_OUTPUT_TOKENS = 16_000;
/** The work at the provider must stop in this time after a cancel. */
const CANCEL_MS = 5_000;
const EFFORT_PARAMS: ReadonlySet<string> = new Set(["reasoning_effort", "effort", "reasoning"]);

type RunFault = Extract<CursorHostRunEnd, { kind: "run_fault" }>["code"];
type HostFault = Extract<Awaited<ReturnType<CursorHost["send"]>>, { ok: false }>["error"];
/** Closed codes only. A code never holds the text that it is about. */
export type StopCode = "send_cap" | "model_call_cap" | "private_text" | "rule_text" | "model_changed" | "tool_list" | "prompt_size"
  | "prompt_form" | "tool_call" | "tool_repeat" | "tool_result" | "helper_repeat" | "hidden_text" | "cancel_late" | "cancel_missed"
  | "late_model_call" | RunFault | HostFault;

/**
 * The budget of the whole check, or of one scenario in the budget of the whole check. Each send takes its model calls
 * before it goes out.
 */
export const createBudget = (caps: Caps = LIVE_CAPS, run: RunCalls = RUN_CALLS, whole?: BudgetPart) => {
  let sends = 0;
  let taken = 0;
  let counted = 0;
  return {
    reserve(wanted = run.most): Result<number, "send_cap" | "model_call_cap"> {
      if (sends >= caps.sends) return err("send_cap");
      const free = Math.min(run.most, wanted, caps.modelCalls - taken);
      if (free < run.least) return err("model_call_cap");
      const calls = whole === undefined ? ok(free) : whole.reserve(free);
      if (!calls.ok) return calls;
      sends++;
      taken += calls.value;
      return calls;
    },
    count(): void { counted++; whole?.count(); },
    /** Give back the calls that a run did not use. Use this only for a run with a normal end, because its count is complete. */
    release(unused: number): void { taken -= unused; whole?.release(unused); },
    totals: () => ({ sends, modelCallsReserved: taken, modelCallsCounted: counted }),
  };
};
export type Budget = ReturnType<typeof createBudget>;
interface BudgetPart {
  reserve(wanted: number): Result<number, "send_cap" | "model_call_cap">;
  count(): void;
  release(unused: number): void;
}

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

/** In a JSON text, the letter of an escape can touch the next word. */
const JSON_SPACE = /\\[nrtbf]/g;
/** Check a text before it leaves the machine. The result never tells which value was found. */
export const checkText = (text: string, words: readonly string[], ruleText?: string): "private_text" | "rule_text" | undefined => {
  if (HOME_PATH.test(text) || KEY_FORM.test(text) || redactCredentials(text) !== text || privateWords(words)?.test(text) === true
    || privateWords(words)?.test(text.replace(JSON_SPACE, " ")) === true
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
const fits = (text: string, permitted: readonly Permitted[]): boolean =>
  permitted.some((form) => typeof form === "string" ? form === text : form.test(text));
/** Return the text after the result, "" if there is none, or undefined if the result is not a sample result. */
const laterTextOf = (content: unknown, permitted: readonly Permitted[]): string | undefined => {
  const [result, later = "", ...rest] = textItems(content) ?? [];
  if (result === undefined || rest.length > 0 || !fits(result.replace(TOKENS_LEFT, ""), permitted)) return undefined;
  return later === "" || later.startsWith(ACP_TRAILING_TEXT_PREFACE) ? later : undefined;
};

/** Check the full history that a new chat gets: each line, each old tool call and each old result. */
export const checkPrompt = (prompt: string, scenario: ChatRules & Pick<Scenario, "ruleText">,
  words: readonly string[]): StopCode | undefined => {
  if (Buffer.byteLength(prompt) > LIVE_BYTES.prompt) return "prompt_size";
  const [preface, ...lines] = prompt.split("\n");
  if (preface !== HISTORY_PREFACE) return "prompt_form";
  const calls = new Map<unknown, readonly Permitted[]>();
  const used = new Set<string>();
  let asked = false;
  for (const line of lines) {
    const block = objectFromJson(line);
    switch (block?.["type"]) {
      case "text":
        asked ||= block["role"] === "user" && block["text"] === scenario.ask;
        break;
      case "tool_use": {
        const name = String(block["name"]);
        const permitted = scenario.results(name, block["input"]);
        if (permitted.length === 0) return "tool_call";
        if (scenario.once?.has(name) === true && used.has(name)) return "tool_repeat";
        used.add(name);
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
  /** The first text of an answer came. */
  readonly onFirstText?: () => void;
  readonly cancelMs?: number;
}

interface Chat { readonly rules: ChatRules; readonly helper: boolean }
/** One run. A step is the number that the host gives to a model call. */
interface Run { chat: number; readonly toolSteps: Set<number>; countedStep: number; modelCalls: number; outcome?: RunFacts["outcome"] }
interface Cancel { readonly at: number; readonly run: Run; readonly lastStep: number; readonly timer: ReturnType<typeof setTimeout>; ms?: number; over: boolean }
/** The exact counts of one model call, and the size that the relay told the client for the reply of this call. */
export interface StepCounts extends TokenCounts { readonly step: number; readonly cachePercent: number; readonly reported: number | null }

const asks = (prompt: string, ask: string): boolean => prompt.split("\n").slice(1).some((line) => {
  const block = objectFromJson(line);
  return block?.["type"] === "text" && block["role"] === "user" && block["text"] === ask;
});

/**
 * The one way from the relay to the SDK host in the live check. Each prompt, tool list, tool call and tool result passes
 * here before it goes on. The first bad item stops the check, and nothing goes out after that.
 */
export const guardHost = ({ inner, scenario, budget, words, onFirstSend, onStop, onFirstText, cancelMs = CANCEL_MS }: GuardOptions) => {
  const refused = err("run_failed" as const);
  const { helper, laterAsk } = scenario;
  const calls = new Map<string, readonly Permitted[]>();
  const running = new Set<number>();
  const chats = new Map<number, Chat>();
  const used = new Set<string>();
  /** The calls of each chat role. The subagent has its own count. */
  const usedBy = { main: new Set<string>(), helper: new Set<string>() };
  const runs: Run[] = [];
  const counts: (TokenCounts & { readonly step: number })[] = [];
  const reported = new Map<number, number>();
  let summaries = 0;
  let textSeen = false;
  let cancel: Cancel | undefined;
  let confirmCancel = (): void => {};
  const cancelConfirmed = new Promise<void>((resolve) => { confirmCancel = resolve; });
  const totals: TokenCounts[] = [];
  let tokens = NO_TOKENS;
  let sends = 0;
  let modelCalls = 0;
  let nextAsked = false;
  let laterText: "absent" | "in_history" | "after_result" = "absent";
  let stopped: StopCode | undefined;

  const stop = (code: StopCode): typeof refused => {
    if (stopped !== undefined) return refused;
    stopped = code;
    clearTimeout(cancel?.timer);
    for (const chat of running) inner.cancel(chat).catch(() => {});
    onStop();
    return refused;
  };

  /** The run at the cancel can still give the count of its open model call. A later step is new work. */
  const isLate = (run: Run, event: CursorHostEvent): boolean => cancel?.run === run && "modelStep" in event && event.modelStep > cancel.lastStep;
  const accept = (run: Run, event: CursorHostEvent): boolean => {
    if (isLate(run, event)) return stop("late_model_call").ok;
    if (event.kind === "tool_call") {
      const { rules, helper: isHelper } = chats.get(run.chat) ?? { rules: scenario, helper: false };
      const permitted = rules.results(event.name, event.input);
      if (permitted.length === 0) return stop("tool_call").ok;
      const own = isHelper ? usedBy.helper : usedBy.main;
      if (rules.once?.has(event.name) === true && own.has(event.name)) return stop("tool_repeat").ok;
      own.add(event.name);
      used.add(event.name);
      run.toolSteps.add(event.modelStep);
      calls.set(`${run.chat}:${event.call}`, permitted);
    } else if (event.kind === "usage") {
      modelCalls++;
      run.modelCalls++;
      run.countedStep = Math.max(run.countedStep, event.modelStep);
      budget.count();
      tokens = add(tokens, event.counts);
      counts.push({ step: event.modelStep, ...event.counts });
    } else if (event.kind === "summary_started") summaries++;
    else if (event.kind === "text_delta" && !textSeen) {
      textSeen = true;
      onFirstText?.();
    }
    return true;
  };
  const endCancel = (run: Run, outcome: RunFacts["outcome"]): void => {
    if (cancel?.run !== run || cancel.over) return;
    clearTimeout(cancel.timer);
    cancel.over = true;
    cancel.ms = Math.round(performance.now() - cancel.at);
    if (outcome !== "cancelled") stop("cancel_missed");
    confirmCancel();
  };
  const watch = (chat: number, source: CursorHostRun, reserved: number): CursorHostRun => {
    const run: Run = { chat, toolSteps: new Set(), countedStep: 0, modelCalls: 0 };
    runs.push(run);
    let over = false;
    const end = (last: CursorHostRunEnd): CursorHostRunEnd => {
      if (over) return last;
      over = true;
      running.delete(chat);
      run.outcome = last.kind === "run_fault" ? "fault" : last.outcome;
      endCancel(run, run.outcome);
      if (last.kind === "run_fault") stop(last.code);
      else {
        const count = run.modelCalls;
        if (count > reserved) stop("model_call_cap");
        // A cancelled run or a run with no count gives nothing back.
        else if (last.outcome === "completed" && last.counts !== undefined && count > 0) budget.release(reserved - count);
        if (last.counts !== undefined) totals.push(last.counts);
      }
      return last;
    };
    return {
      ended: source.ended,
      async next() {
        const next = await source.next();
        if (next.kind === "run_end" || next.kind === "run_fault") return end(next);
        return accept(run, next) ? next : { kind: "run_fault", code: "foreign_tool" };
      },
    };
  };

  const isScenarioModel = ({ id, params }: Parameters<CursorHost["create"]>[0]["model"]): boolean => {
    const effort = params.filter((param) => EFFORT_PARAMS.has(param.id));
    const wanted = scenario.model.effortParam;
    return id === scenario.model.id && !params.some((param) => param.id === "fast" && param.value !== "false")
      && (wanted === undefined ? effort.length === 0 : effort.length === 1 && effort[0]?.id === wanted && effort[0].value === "low");
  };
  /** Find the rules of a new chat, and check its first prompt. */
  const checkFirst = (chat: number, prompt: string): StopCode | undefined => {
    const isHelper = helper !== undefined && asks(prompt, helper.ask);
    if (isHelper && asks(prompt, scenario.ask)) return "prompt_form";
    if (isHelper && [...chats.values()].some((other) => other.helper)) return "helper_repeat";
    const rules = isHelper ? helper : scenario;
    chats.set(chat, { rules, helper: isHelper });
    return checkPrompt(prompt, { ...rules, ruleText: scenario.ruleText }, words);
  };
  /** Check a later prompt of a chat that goes on. It has only the new text. */
  const checkNext = (prompt: string): StopCode | undefined => {
    if (Buffer.byteLength(prompt) > LIVE_BYTES.prompt) return "prompt_size";
    return scenario.nextPrompt?.(prompt) === true ? checkText(prompt, words, scenario.ruleText) : "prompt_form";
  };
  const checkSend = (chat: number, prompt: string): StopCode | undefined => {
    const known = chats.get(chat);
    const fault = known === undefined || prompt.startsWith(HISTORY_PREFACE) ? checkFirst(chat, prompt)
      : known.helper ? "prompt_form" : checkNext(prompt);
    if (fault !== undefined) return fault;
    return scenario.hidden !== undefined && usedBy.helper.size === 0 && prompt.includes(scenario.hidden) ? "hidden_text" : undefined;
  };
  /** After a cancel, no request can go out before the test asks its new question. */
  const waitsAfterCancel = (): boolean => cancel !== undefined && !nextAsked;

  const host: CursorHost = {
    ...inner,
    async create(options) {
      if (stopped !== undefined) return refused;
      if (waitsAfterCancel()) return stop("late_model_call");
      const { model, tools } = options;
      if (!isScenarioModel(model)) return stop("model_changed");
      const text = JSON.stringify(tools);
      if (Buffer.byteLength(text) > LIVE_BYTES.tools || tools.some(({ name }) => !scenario.tools.has(name))) return stop("tool_list");
      const fault = checkText(text, words);
      if (fault !== undefined) return stop(fault);
      const created = await inner.create(options);
      return created.ok ? created : stop(created.error);
    },
    async send(chat, prompt) {
      if (stopped !== undefined) return refused;
      if (waitsAfterCancel()) return stop("late_model_call");
      const fault = checkSend(chat, prompt);
      if (fault !== undefined) return stop(fault);
      const reserved = budget.reserve();
      if (!reserved.ok) return stop(reserved.error);
      if (laterAsk !== undefined && laterText === "absent" && prompt.includes(laterAsk)) laterText = "in_history";
      running.add(chat);
      if (++sends === 1) onFirstSend();
      const sent = await inner.send(chat, prompt, { maxSteps: reserved.value, maxOutputTokens: RUN_OUTPUT_TOKENS });
      return sent.ok ? ok(watch(chat, sent.value, reserved.value)) : stop(sent.error);
    },
    async answer(chat, call, result) {
      if (stopped !== undefined) return refused;
      const later = result.isError ? undefined : laterTextOf(result.content, calls.get(`${chat}:${call}`) ?? []);
      if (later === undefined || Buffer.byteLength(later) > LIVE_BYTES.laterText) return stop("tool_result");
      const fault = checkText(JSON.stringify(result.content), words, scenario.ruleText);
      if (fault !== undefined) return stop(fault);
      if (laterAsk !== undefined && later.includes(laterAsk)) laterText = "after_result";
      const answered = await inner.answer(chat, call, result);
      return answered.ok ? answered : stop(answered.error);
    },
  };
  return {
    host,
    /** The user cancels now. The run must end in time, and no new model call can come. */
    cancelling(): void {
      const run = runs.at(-1);
      if (cancel !== undefined || stopped !== undefined) return;
      if (run === undefined || run.outcome !== undefined) { stop("cancel_missed"); return; }
      const timer = setTimeout(() => { stop("cancel_late"); }, cancelMs);
      cancel = { at: performance.now(), run, lastStep: Math.max(run.countedStep, ...run.toolSteps) + 1, timer, over: false };
    },
    /** Settles when the host confirms the end of the cancelled run. */
    cancelConfirmed,
    /** The user asks a new question after the cancel. */
    askingAgain(): void { nextAsked = true; },
    /** The relay gave this size of the chat in the last reply. A reply with tool calls comes before the count of its model call. */
    reply(size: number, isEnd: boolean): void {
      const run = runs.at(-1);
      if (run !== undefined) reported.set(isEnd ? run.countedStep : Math.max(0, ...run.toolSteps), size);
    },
    /** The facts of part 2. */
    work: () => ({
      runs: runs.map(({ outcome = "fault", toolSteps, modelCalls }): RunFacts => ({ outcome, toolSteps: toolSteps.size, modelCalls })),
      cancelMs: cancel?.ms ?? null, summaries,
      steps: scenario.tracksSize === true ? counts.map((count): StepCounts => ({ ...count,
        cachePercent: count.input === 0 ? 0 : Math.round(100 * count.cacheRead / count.input), reported: reported.get(count.step) ?? null })) : [],
    }),
    facts: () => ({ stopped: stopped ?? null, sends, modelCalls, tokens, toolsUsed: [...used].sort(), laterText }),
    /** The exact final counts the host gave, including counts of a cancelled run. */
    totals: (): readonly TokenCounts[] => totals,
  };
};
