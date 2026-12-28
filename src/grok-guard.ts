import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { bodyBytes } from "./acp-bridge.js";
import { ACP_FIXED_LIMITS } from "./acp-limits.js";
import { isBridgeName, parseJson } from "./acp-rpc.js";
import { quoted } from "./devin-workspace.js";
import { GROK_CURL, GROK_GREP, GROK_GUARD_PATH, GROK_OWN_TOOL_NAMES } from "./grok-contract.js";
import type { Logger } from "./logger.js";
import { object, type ObjectValue } from "./plain-object.js";
import { GROK_EVENTS } from "./provider-events.js";
import { drainRejectedUpload } from "./provider-transport.js";
import { err, ok, type Result } from "./result.js";

export const GROK_GUARD_HEADER = "x-subswitch-guard";
export const GROK_EVENT_HEADER = "x-subswitch-event";
const HOOK_EVENTS = ["SessionStart", "PreToolUse"] as const;
export type GrokHookEvent = typeof HOOK_EVENTS[number];

export const GROK_HOOK_ALLOW = JSON.stringify({ decision: "allow" });
export const GROK_HOOK_DENY = JSON.stringify({ decision: "deny", reason: "Only the tools of the connected server can run here." });

export const grokGuardFiles = (folder: string) => ({
  curl: join(folder, "guard.curl"), reply: join(folder, "guard.reply"), hooks: join(folder, "hooks", "hooks.json"),
});

/**
 * The guard sends a private random value for "allow". The tool hook compares it with a pinned file and prints the decision
 * itself. So a transport fault, or another server on the port, ends in a refusal. The start hook only tells the guard
 * that Grok loaded the plugin.
 */
export const hookCommand = (folder: string, event: GrokHookEvent): string => {
  const { curl, reply } = grokGuardFiles(folder);
  const post = `${GROK_CURL} -q -K ${quoted(curl)} -H '${GROK_EVENT_HEADER}: ${event}'`;
  if (event === "SessionStart") return `${post} -o /dev/null; exit 0`;
  // Check curl's exit first. The only valid answer has 64 hex digits and the three status digits 200.
  return `answer=$(${post} --max-filesize 64 -w '%{http_code}') && [ "\${#answer}" = 67 ]`
    + ` && printf '%s\\n' "\${answer%200}" | ${GROK_GREP} -qxF -f ${quoted(reply)}`
    + ` && echo '${GROK_HOOK_ALLOW}' || { echo '${GROK_HOOK_DENY}'; exit 2; }`;
};

/** How a fault record behaves. The self-test of the hook command needs each of these transport faults. */
const FAULTS = ["drop", "silent", "wrong"] as const;
export type GrokGuardFault = typeof FAULTS[number];
export interface GrokGuardKeys {
  readonly secret: string;
  readonly replyValue: string;
  readonly faults: Readonly<Record<GrokGuardFault, string>>;
}

type Fault = "controls_unavailable";
/** The guard state of one chat. Each new record is closed until `open`. */
export interface GrokGuardRecord {
  readonly keys: GrokGuardKeys;
  /** Accept requests with the secret of this chat. Only the offered tools can pass. */
  readonly open: (tools: readonly string[]) => Result<void, Fault>;
  /** The tools that can pass, in the order of the request. */
  readonly offered: () => readonly string[];
  /** Accept the fault secrets too. The returned function removes these fault records. */
  readonly openFaults: () => Result<() => void, Fault>;
  /** Keep the start proof and the allowed calls from here on. Call it after the self-test, before Grok starts. */
  readonly arm: () => void;
  readonly started: () => boolean;
  /** Use up the permission for exactly this call. */
  readonly take: (name: string, input: ObjectValue) => boolean;
  /** Use the oldest slot for a request that the guard did not allow. */
  readonly takeRefusal: () => boolean;
  /** Forget the tool requests of the prompt that ended. */
  readonly endPrompt: () => void;
  readonly end: () => void;
}

export interface GrokGuard {
  readonly record: (bridgeName: string, maxHeldCalls: number) => GrokGuardRecord;
  readonly handle: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  readonly close: () => void;
}

const MAX_RECORDS = 64;
const MAX_HELD_CALLS = 64;
const MAX_DEPTH = 64;
const SILENT_MS = 10_000;
const REFUSED = "refused";
/** The tool with which Grok looks up the tools of a server. */
export const GROK_LOOKUP_TOOL = "GetDynamicTools";
const PROVEN_NAMES: ReadonlySet<string> = new Set<string>([...GROK_OWN_TOOL_NAMES, GROK_LOOKUP_TOOL]);

/** Grok can replace a value `$file:<path>` with the text of the file. A value that is too deep to check counts as one. */
const hasFileValue = (value: unknown, depth = 0): boolean => typeof value === "string" ? value.trimStart().startsWith("$file:")
  : typeof value === "object" && value !== null && (depth >= MAX_DEPTH || Object.values(value).some(part => hasFileValue(part, depth + 1)));

const hasExactKeys = (value: ObjectValue, keys: readonly string[]): boolean =>
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

interface Call { readonly name: string; readonly input: ObjectValue }
/**
 * The only two permitted forms: the lookup of tools, and an offered tool of our bridge in its wrapper.
 * `call` is absent for a lookup. All other events give undefined.
 */
const permit = (event: ObjectValue, bridgeName: string, tools: ReadonlySet<string>): { readonly call?: Call } | undefined => {
  const name = event.toolName, input = object(event.toolInput);
  if (typeof name !== "string" || input === undefined || hasFileValue(input)) return undefined;
  if (event.toolInputTruncated !== undefined && event.toolInputTruncated !== false) return undefined;
  if (name === GROK_LOOKUP_TOOL) {
    return Object.keys(input).length === 0 || hasExactKeys(input, ["namespace", "toolName"])
      && typeof input.namespace === "string" && typeof input.toolName === "string" ? {} : undefined;
  }
  const prefix = `${bridgeName}__`, tool = name.slice(prefix.length);
  if (!name.startsWith(prefix) || !tools.has(tool)) return undefined;
  if (!hasExactKeys(input, ["tool_name", "tool_input"])) return undefined;
  // Both spellings name the same tool of the same bridge.
  if (input.tool_name !== name && input.tool_name !== `mcp__${name}`) return undefined;
  const inner = object(input.tool_input);
  // Grok can read the input of a call from a file that one of these keys names.
  if (inner === undefined || Object.hasOwn(inner, "file") || Object.hasOwn(inner, "tool_input_file")) return undefined;
  return { call: { name: tool, input: inner } };
};

/** Keep the connection open. A close while a large body still arrives can lose the status. */
const reply = (res: ServerResponse, status: number, text: string): void => {
  if (res.destroyed) return;
  res.writeHead(status, { "content-type": "text/plain" }).end(text);
};
const reject = (req: IncomingMessage, res: ServerResponse, status: number): void => {
  reply(res, status, REFUSED);
  drainRejectedUpload(req);
};

interface Entry {
  readonly secret: Buffer;
  readonly signal: AbortSignal;
  readonly serve: (event: GrokHookEvent, req: IncomingMessage, res: ServerResponse) => Promise<void>;
}

const newKey = (): string => randomBytes(32).toString("hex");

const serveFault = (fault: GrokGuardFault, signal: AbortSignal): Entry["serve"] => async (_event, req, res) => {
  if (fault === "drop") { req.destroy(); return; }
  if (fault === "wrong") { reply(res, 200, GROK_HOOK_ALLOW); drainRejectedUpload(req); return; }
  req.resume();
  const drop = (): void => { res.destroy(); };
  const timer = setTimeout(drop, SILENT_MS).unref();
  signal.addEventListener("abort", drop, { once: true });
  res.once("close", () => { clearTimeout(timer); signal.removeEventListener("abort", drop); });
};

/** One registry for the server, with one record for each chat. */
export const createGrokGuard = ({ logger }: { readonly logger: Logger }): GrokGuard => {
  const entries = new Set<Entry>();
  const ends = new Set<() => void>();
  let closed = false;

  const record: GrokGuard["record"] = (bridgeName, maxHeldCalls) => {
    const keys: GrokGuardKeys = { secret: newKey(), replyValue: newKey(), faults: { drop: newKey(), silent: newKey(), wrong: newKey() } };
    const lifecycle = new AbortController();
    let tools: ReadonlySet<string> = new Set();
    let calls: Call[] = [];
    let chat: Entry | undefined;
    let armed = false, started = false, requests = 0, generation = 0;
    // Keep positions only for uploads in progress. The counters include slots for requests that ended.
    const pendingSlots = new Map<IncomingMessage, number>();
    let slots = 0, usedSlots = 0;
    const clearSlots = (): void => { pendingSlots.clear(); slots = 0; usedSlots = 0; };
    const removeSlot = (req: IncomingMessage): void => {
      const position = pendingSlots.get(req);
      if (position === undefined || position <= usedSlots) return;
      for (const [pending, later] of pendingSlots) if (later > position) pendingSlots.set(pending, later - 1);
      slots--;
    };

    const decide = (event: ObjectValue, req: IncomingMessage): string => {
      const permitted = permit(event, bridgeName, tools);
      if (armed) {
        const tool = event.toolName;
        if (permitted !== undefined || tool === GROK_LOOKUP_TOOL || (typeof tool === "string" && tool.startsWith(`${bridgeName}__`))) {
          removeSlot(req);
        }
        const name = typeof tool === "string" && PROVEN_NAMES.has(tool) ? { eventType: tool } : undefined;
        logger.log("info", permitted === undefined ? GROK_EVENTS.guardRefused : GROK_EVENTS.guardAllowed, name);
      }
      if (permitted === undefined) return REFUSED;
      if (armed && permitted.call !== undefined) {
        // A removed permission only refuses its call, so the oldest one gives its place to the new one.
        calls = [...calls, permitted.call].slice(-maxHeldCalls);
      }
      return keys.replyValue;
    };

    const serve: Entry["serve"] = async (hook, req, res) => {
      const position = armed && hook === "PreToolUse" && slots < Number.MAX_SAFE_INTEGER ? ++slots : undefined;
      if (requests >= maxHeldCalls + ACP_FIXED_LIMITS.mcpOpenRequestReserve) { reject(req, res, 429); return; }
      requests++;
      if (position !== undefined) pendingSlots.set(req, position);
      // An upload can outlast the self-test or its prompt. Never carry it into the next one.
      const owner = generation;
      try {
        const body = await bodyBytes(req, lifecycle.signal);
        if (!body.ok) {
          if (body.error !== "closed") reject(req, res, body.error === "large" ? 413 : body.error === "timeout" ? 408 : 404);
          return;
        }
        if (res.destroyed) return;
        if (lifecycle.signal.aborted || owner !== generation) { reply(res, 404, REFUSED); return; }
        const event = object(parseJson(body.value));
        if (event === undefined) {
          if (armed && hook === "PreToolUse") logger.log("info", GROK_EVENTS.guardRefused);
          reply(res, 400, REFUSED);
          return;
        }
        if (hook === "PreToolUse") { reply(res, 200, decide(event, req)); return; }
        if (armed) started = true;
        reply(res, 200, "noted");
      } finally { pendingSlots.delete(req); requests--; }
    };

    const end = (): void => {
      lifecycle.abort();
      ends.delete(end);
      if (chat !== undefined) entries.delete(chat);
      calls = [];
      clearSlots();
      started = false;
    };

    return {
      keys,
      open: (offered) => {
        if (closed || chat !== undefined || lifecycle.signal.aborted || entries.size >= MAX_RECORDS || !isBridgeName(bridgeName)
          || !Number.isInteger(maxHeldCalls) || maxHeldCalls < 1 || maxHeldCalls > MAX_HELD_CALLS) {
          return err("controls_unavailable");
        }
        tools = new Set(offered);
        chat = { secret: Buffer.from(keys.secret, "latin1"), signal: lifecycle.signal, serve };
        entries.add(chat);
        ends.add(end);
        return ok(undefined);
      },
      offered: () => [...tools],
      openFaults: () => {
        if (chat === undefined || lifecycle.signal.aborted || entries.size + FAULTS.length > MAX_RECORDS) return err("controls_unavailable");
        const test = new AbortController();
        const signal = AbortSignal.any([lifecycle.signal, test.signal]);
        const faults = FAULTS.map(fault => ({ secret: Buffer.from(keys.faults[fault], "latin1"), signal, serve: serveFault(fault, signal) }));
        for (const entry of faults) entries.add(entry);
        const remove = (): void => {
          test.abort();
          for (const entry of faults) entries.delete(entry);
        };
        lifecycle.signal.addEventListener("abort", remove, { once: true });
        return ok(remove);
      },
      arm: () => { generation++; armed = true; },
      started: () => started,
      take: (name, input) => {
        const index = calls.findIndex(call => call.name === name && isDeepStrictEqual(call.input, input));
        if (index < 0) return false;
        calls = calls.toSpliced(index, 1);
        return true;
      },
      takeRefusal: () => {
        if (usedSlots >= slots) return false;
        usedSlots++;
        return true;
      },
      endPrompt: () => { generation++; calls = []; clearSlots(); },
      end,
    };
  };

  const find = (value: string | string[] | undefined): Entry | undefined => {
    if (typeof value !== "string") return undefined;
    const given = Buffer.from(value, "latin1");
    let found: Entry | undefined;
    for (const entry of entries) {
      if (given.length === entry.secret.length && timingSafeEqual(given, entry.secret)) found = entry;
    }
    return found;
  };

  return {
    record,
    handle: async (req, res) => {
      if (closed || req.url !== GROK_GUARD_PATH) { reject(req, res, 404); return; }
      if (req.method !== "POST") { reject(req, res, 405); return; }
      const entry = find(req.headers[GROK_GUARD_HEADER]);
      const event = HOOK_EVENTS.find(value => value === req.headers[GROK_EVENT_HEADER]);
      if (entry === undefined || event === undefined) { reject(req, res, 404); return; }
      await entry.serve(event, req, res);
    },
    close: () => {
      closed = true;
      for (const end of ends) end();
    },
  };
};
