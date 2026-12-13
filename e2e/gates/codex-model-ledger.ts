import { z } from "zod";
import { err, ok, type Result } from "../../src/result.js";
import { answerAccepted, type AnswerFit } from "./live-check-shared.js";

export const CODEX_RESPONSES_URL = "https://chatgpt.com/backend-api/codex/responses";
export const MAX_STAGE_REQUESTS = 4;
export const MAX_CHECK_REQUESTS = 8;
export const MAX_REFRESHES = 0;
export const MAX_REPLY_BYTES = 256 * 1024;
export const REQUEST_MS = 60_000;
export const RUN_MS = 5 * 60_000;
export const ERROR_TEXT_BYTES = 4 * 1024;
export const RAISED_UA_FLOOR = "0.177.1";
export const READ_FIXTURE_PATH = "package.json";
export const CODEX_USER_AGENT_NAME = "codex_cli_rs";

const TERRA = "gpt-6.1-terra";
const SOL = "gpt-6.2-sol";
const ASTRA = "gpt-6.3-astra";
const OLD_TERRA = "gpt-5.6-terra";
export const CODEX_CHECK_MODEL_IDS = [TERRA, SOL, ASTRA, OLD_TERRA] as const;
export type ModelId = (typeof CODEX_CHECK_MODEL_IDS)[number];
export type Slot = { readonly model: ModelId; readonly turn: 1 | 2 };
export interface StageVariant {
  readonly variant: "default" | "raised";
  readonly version: string;
}

export const stagePhrase = ({ variant, version }: StageVariant): string => {
  const agent = variant === "default" ? "default user agent" : `user agent ${CODEX_USER_AGENT_NAME}/${version}`;
  return `start the Codex model check: at most ${MAX_STAGE_REQUESTS} Codex requests, ${MAX_REFRESHES} refreshes, ` +
    `${MAX_REPLY_BYTES / 1024} KiB and ${REQUEST_MS / 1000} s per reply, ${RUN_MS / 60_000} min run, ${agent}`;
};

export const VERSION_PATTERN = /^(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})$/;
const compareVersions = (left: string, right: string): number => {
  const [majorL = 0, minorL = 0, patchL = 0] = left.split(".").map(Number);
  const [majorR = 0, minorR = 0, patchR = 0] = right.split(".").map(Number);
  return majorL - majorR || minorL - minorR || patchL - patchR;
};
const raisesVersion = (version: string, current: string): boolean =>
  VERSION_PATTERN.test(version) && VERSION_PATTERN.test(current) && compareVersions(version, current) > 0;

export type ModelRefusal = { readonly code: "model_unsupported" } |
  { readonly code: "client_version"; readonly floorVersion: string };
export type ErrorClassification = ModelRefusal | { readonly code: "other_4xx" };
const other4xx = { code: "other_4xx" } as const;
const ErrorEnvelope = z.object({
  detail: z.string().optional(),
  error: z.object({ message: z.string().optional(), code: z.string().nullish(), type: z.string().optional() }).optional(),
});

export const classifyError = (body: Uint8Array, complete: boolean, model: ModelId, currentVersion: string): ErrorClassification => {
  if (!complete || body.byteLength > ERROR_TEXT_BYTES) return other4xx;
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    return other4xx;
  }
  const parsed = ErrorEnvelope.safeParse(raw);
  if (!parsed.success) return other4xx;
  const { detail, error } = parsed.data;
  // Do not infer a refusal from a code with no documented meaning for this endpoint.
  if (error?.code != null || (error?.type !== undefined && error.type !== "invalid_request_error")) return other4xx;
  if (detail !== undefined && error?.message !== undefined && detail !== error.message) return other4xx;
  const message = detail ?? error?.message;
  if (message === `The '${model}' model is not supported when using Codex with a ChatGPT account.`) {
    return { code: "model_unsupported" };
  }
  const prefix = `The '${model}' model requires Codex CLI version `;
  const suffix = " or later.";
  if (!message?.startsWith(prefix) || !message.endsWith(suffix)) return other4xx;
  const floorVersion = message.slice(prefix.length, -suffix.length);
  return raisesVersion(floorVersion, currentVersion) ? { code: "client_version", floorVersion } : other4xx;
};

const ReadInput = z.strictObject({ file_path: z.literal(READ_FIXTURE_PATH) });
type ToolUse = "none" | "fixture_read" | "other";
export const toolUseFact = (calls: readonly { readonly name: string; readonly input: unknown }[]): ToolUse => {
  if (calls.length === 0) return "none";
  const call = calls[0];
  return calls.length === 1 && call?.name === "Read" && ReadInput.safeParse(call.input).success ? "fixture_read" : "other";
};

export const linkToolResult = (callId: string | undefined, resultIds: readonly string[]): boolean =>
  Boolean(callId) && resultIds.length === 1 && resultIds[0] === callId;

export const REPLY_FAILURE_CODES = ["transport_failure", "not_event_stream", "no_body", "empty_chunk", "read_error",
  "decode_error", "sse_parse_error", "cutoff_bytes", "cutoff_time"] as const;
export type ReplyFailure = (typeof REPLY_FAILURE_CODES)[number];
type TurnFailure = ReplyFailure | "local_refusal" | "missing";
export type RunFailure = "gate" | "cleanup" | "evidence";
interface StreamObservation {
  readonly kind: "stream";
  readonly status: number;
  readonly terminal: "completed" | "incomplete" | "failed" | "eof";
  readonly messageStop: boolean;
  readonly toolUse: ToolUse;
  readonly stopReason: "tool_use" | "end_turn" | "other";
  readonly linkedToolResult: boolean;
  readonly answer: AnswerFit;
}
export type TurnObservation = StreamObservation |
  { readonly kind: "http_error"; readonly status: number; readonly error: ErrorClassification } |
  { readonly kind: TurnFailure };

type InconclusiveCode = TurnFailure | RunFailure | "http_status" | "other_4xx" | "incomplete_stream" |
  "wrong_tool" | "unlinked_result" | "another_tool" | "answer_missing";
export type ModelOutcome = { readonly outcome: "pass" | "not_sent" } |
  { readonly outcome: "confirmed_refusal"; readonly error: ModelRefusal } |
  { readonly outcome: "inconclusive"; readonly code: InconclusiveCode };
type Check = "status" | "round_trip";

const inconclusive = (code: InconclusiveCode) => ({ outcome: "inconclusive", code } as const);
const completeStream = (turn: TurnObservation | undefined): Result<StreamObservation, InconclusiveCode> => {
  if (turn === undefined) return err("missing");
  if (turn.kind === "http_error") return err(turn.error.code === "other_4xx" && turn.status >= 400 && turn.status < 500 ? "other_4xx" : "http_status");
  if (turn.kind !== "stream") return err(turn.kind);
  if (turn.status !== 200) return err("http_status");
  if (turn.terminal !== "completed" || !turn.messageStop) return err("incomplete_stream");
  return ok(turn);
};
const firstRead = (turn: StreamObservation): boolean => turn.toolUse === "fixture_read" && turn.stopReason === "tool_use";
const passRead = (turn: TurnObservation | undefined): boolean => {
  const stream = completeStream(turn);
  return stream.ok && firstRead(stream.value);
};

export const modelOutcome = (check: Check, first?: TurnObservation, second?: TurnObservation, failure?: RunFailure): ModelOutcome => {
  if (first === undefined) return { outcome: "not_sent" };
  if (failure !== undefined) return inconclusive(failure);
  if (first.kind === "http_error" && (first.status === 400 || first.status === 404 || first.status === 422) &&
    first.error.code !== "other_4xx") return { outcome: "confirmed_refusal", error: first.error };
  const start = completeStream(first);
  if (!start.ok) return inconclusive(start.error);
  if (check === "status") return { outcome: "pass" };
  if (!firstRead(start.value)) return inconclusive("wrong_tool");
  const final = completeStream(second);
  if (!final.ok) return inconclusive(final.error);
  if (!final.value.linkedToolResult) return inconclusive("unlinked_result");
  if (final.value.toolUse !== "none" || final.value.stopReason === "tool_use") return inconclusive("another_tool");
  if (!answerAccepted(final.value.answer)) return inconclusive("answer_missing");
  return { outcome: "pass" };
};

const PLANS = {
  default: [{ model: TERRA, check: "round_trip" }, { model: ASTRA, check: "status" }, { model: OLD_TERRA, check: "status" }],
  raised: [{ model: TERRA, check: "round_trip" }, { model: SOL, check: "round_trip" }],
} as const;
interface Entry extends Slot { readonly observation?: TurnObservation }
interface Stage extends StageVariant {
  readonly id: symbol;
  readonly predecessor: symbol | undefined;
  readonly entries: readonly Entry[];
}
export interface StageResult extends StageVariant {
  readonly id: symbol;
  readonly predecessor: symbol | undefined;
  readonly sent: number;
  readonly slots: readonly Slot[];
  readonly outcomes: Readonly<Partial<Record<ModelId, ModelOutcome>>>;
  readonly failure: RunFailure | undefined;
}

const entry = ({ entries }: Stage, model: ModelId, turn: Slot["turn"]): Entry | undefined =>
  entries.find((item) => item.model === model && item.turn === turn);
const seen = (item: Entry | undefined): TurnObservation | undefined =>
  item === undefined ? undefined : item.observation ?? { kind: "missing" };
const plannedSlot = (stage: Stage): Slot | undefined => {
  if (stage.entries.some((item) => item.observation === undefined)) return undefined;
  for (const { model, check } of PLANS[stage.variant]) {
    if (model === SOL && modelOutcome("round_trip", seen(entry(stage, TERRA, 1)), seen(entry(stage, TERRA, 2))).outcome !== "pass") break;
    const first = entry(stage, model, 1);
    if (first === undefined) return { model, turn: 1 };
    if (check === "round_trip" && passRead(first.observation) && entry(stage, model, 2) === undefined) return { model, turn: 2 };
  }
  return undefined;
};

const summarize = (stage: Stage, failure?: RunFailure): StageResult => {
  const { id, predecessor, variant, version, entries } = stage;
  const outcomes: Partial<Record<ModelId, ModelOutcome>> = {};
  for (const { model, check } of PLANS[variant]) {
    outcomes[model] = Object.freeze(modelOutcome(check, seen(entry(stage, model, 1)), seen(entry(stage, model, 2)), failure));
  }
  const slots = entries.map(({ model, turn }) => Object.freeze({ model, turn }));
  return Object.freeze({ id, predecessor, variant, version, sent: slots.length, slots: Object.freeze(slots),
    outcomes: Object.freeze(outcomes), failure });
};

interface FinishedStage { readonly summary: StageResult; readonly complete: boolean }
const matchesLedger = (result: StageResult, finished: FinishedStage | undefined): boolean => {
  if (!finished?.complete || result.failure !== undefined) return false;
  const { summary } = finished;
  return result.id === summary.id && result.predecessor === summary.predecessor && result.variant === summary.variant &&
    result.version === summary.version && result.sent === summary.sent && result.sent <= MAX_STAGE_REQUESTS &&
    result.slots.length === result.sent && summary.slots.every((slot, index) =>
      slot.model === result.slots[index]?.model && slot.turn === result.slots[index]?.turn) && result.outcomes === summary.outcomes;
};

type NextAction = { readonly action: "row_a" | "stop" } | { readonly action: "raised_run"; readonly version: string };
type Row = "row_a" | "row_b" | "row_c" | "stop";
const defaultAction = (result: StageResult): NextAction => {
  const terra = result.outcomes[TERRA];
  if (terra?.outcome === "pass") return { action: "row_a" };
  if (terra?.outcome !== "confirmed_refusal") return { action: "stop" };
  const floor = terra.error.code === "client_version" ? terra.error.floorVersion : RAISED_UA_FLOOR;
  const version = compareVersions(floor, RAISED_UA_FLOOR) > 0 ? floor : RAISED_UA_FLOOR;
  return raisesVersion(version, result.version) ? { action: "raised_run", version } : { action: "stop" };
};

type LedgerError = "slot_refused" | "slot_closed" | "stage_refused";
interface Reservation { finish(observation: TurnObservation): Result<void, LedgerError> }

/** Owns the two stages of one check. No stage can open from a report on disk. */
export const createLedger = (defaultVersion: string) => {
  let stage: Stage = { id: Symbol(), predecessor: undefined, variant: "default", version: defaultVersion, entries: [] };
  let first: FinishedStage | undefined;
  let second: FinishedStage | undefined;
  const finished = () => stage.variant === "default" ? first : second;
  const sent = () => stage.entries.length + (stage.variant === "raised" ? first?.summary.sent ?? 0 : 0);
  const nextSlot = (): Slot | undefined => {
    if (finished() !== undefined || !VERSION_PATTERN.test(stage.version) || stage.entries.length >= MAX_STAGE_REQUESTS || sent() >= MAX_CHECK_REQUESTS) {
      return undefined;
    }
    return plannedSlot(stage);
  };
  const checkIntegrity = (result: StageResult, predecessor?: StageResult): boolean => {
    if (predecessor === undefined) return matchesLedger(result, first);
    if (!matchesLedger(predecessor, first) || !matchesLedger(result, second)) return false;
    const action = defaultAction(predecessor);
    return action.action === "raised_run" && result.version === action.version && result.predecessor === predecessor.id &&
      predecessor.sent + result.sent <= MAX_CHECK_REQUESTS;
  };
  const nextAction = (result: StageResult): NextAction =>
    checkIntegrity(result) ? defaultAction(result) : { action: "stop" };

  return {
    get sent() { return sent(); },
    nextSlot,
    reserve(model: ModelId, turn: Slot["turn"]): Result<Reservation, LedgerError> {
      const slot = nextSlot();
      if (slot === undefined || slot.model !== model || slot.turn !== turn) return err("slot_refused");
      const pending: Entry = { ...slot };
      stage = { ...stage, entries: [...stage.entries, pending] };
      return ok({ finish(observation) {
        if (finished() !== undefined || stage.entries.at(-1) !== pending) return err("slot_closed");
        let observed = { ...observation };
        if (observed.kind === "http_error") {
          const { error } = observed;
          const valid = error.code !== "client_version" || raisesVersion(error.floorVersion, stage.version);
          observed = { ...observed, error: Object.freeze(valid ? { ...error } : other4xx) };
        }
        stage = { ...stage, entries: [...stage.entries.slice(0, -1), { ...pending, observation: observed }] };
        return ok(undefined);
      } });
    },
    // A preview can feed the evidence writer, but only a finalized stage can authorize a row.
    snapshot: (): StageResult => finished()?.summary ?? summarize(stage),
    finishStage(failure?: RunFailure): StageResult {
      const prior = finished();
      if (prior !== undefined) return prior.summary;
      const summary = summarize(stage, failure);
      const complete = VERSION_PATTERN.test(stage.version) && stage.entries.every((item) => item.observation !== undefined) &&
        plannedSlot(stage) === undefined;
      if (stage.variant === "default") first = { summary, complete };
      else second = { summary, complete };
      return summary;
    },
    openStage2(predecessor?: StageResult): Result<StageVariant, LedgerError> {
      if (stage.variant !== "default" || predecessor === undefined || predecessor !== first?.summary) return err("stage_refused");
      const action = nextAction(predecessor);
      if (action.action !== "raised_run") return err("stage_refused");
      stage = { id: Symbol(), predecessor: predecessor.id, variant: "raised", version: action.version, entries: [] };
      return ok({ variant: stage.variant, version: stage.version });
    },
    checkIntegrity,
    nextAction,
    selectRow(defaultResult: StageResult, raisedResult?: StageResult): Row {
      const action = nextAction(defaultResult);
      if (raisedResult === undefined) return action.action === "row_a" ? "row_a" : "stop";
      if (!checkIntegrity(raisedResult, defaultResult)) return "stop";
      const terra = raisedResult.outcomes[TERRA]?.outcome;
      if (terra === "pass" && raisedResult.outcomes[SOL]?.outcome === "pass") return "row_b";
      if (terra === "confirmed_refusal" && defaultResult.outcomes[OLD_TERRA]?.outcome === "pass") return "row_c";
      return "stop";
    },
  };
};
