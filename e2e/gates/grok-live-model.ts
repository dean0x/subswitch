import { object, type ObjectValue } from "../../src/plain-object.js";

type Told = "none" | "same" | "other";
type Named = "absent" | "same" | "other" | "unreadable";
type MetaForm = "absent" | "text_same" | "text_other" | "ok_same" | "ok_other" | "err" | "unreadable";
/** The form of the answer to the model request of one chat. It holds only these closed values. */
export interface ModelAnswer {
  /** The request on the wire names the model that the client asked for. */
  readonly sentIdMatches: boolean;
  readonly listState: "listed" | "not_listed" | "no_list";
  readonly currentBefore: Told;
  readonly replyKind: "result" | "error" | "invalid" | "none";
  readonly errorCode: number | null;
  readonly replyModels: Named;
  readonly replyTop: Named;
  readonly replyMeta: MetaForm;
  readonly updateBeforeReply: Told;
  readonly configOption: Told;
  readonly vendorNotice: Told;
  /** The last notice of any kind that came after the reply. */
  readonly lateNotice: Told;
  readonly replyMs: number | null;
}

const own = (row: ObjectValue | undefined, key: string): unknown => row !== undefined && Object.hasOwn(row, key) ? row[key] : undefined;
const VENDOR_NOTICES: readonly unknown[] = ["x.ai/session_notification", "_x.ai/session_notification"];

/** Read the frames of one chat. It keeps the model names only in memory, to compare them. */
export const modelAnswerReader = (wanted: string | undefined, now: () => number = () => performance.now()) => {
  let newId: unknown, modelId: unknown, sent: string | undefined, sentAt: number | undefined;
  let current: string | undefined, listed: readonly unknown[] | undefined;
  let reply: ObjectValue | undefined, replyMs: number | null = null;
  const before: { update?: string; option?: string; vendor?: string } = {};
  let late: string | undefined;

  const told = (name: string | undefined): Told => name === undefined ? "none" : name === sent ? "same" : "other";
  const named = (value: unknown): Named => value === undefined ? "absent" : typeof value === "string" ? value === sent ? "same" : "other" : "unreadable";
  const metaForm = (value: unknown): MetaForm => {
    if (value === undefined) return "absent";
    if (typeof value === "string") return value === sent ? "text_same" : "text_other";
    const result = object(value);
    if (result !== undefined && Object.hasOwn(result, "Err")) return "err";
    const good = own(result, "Ok");
    return typeof good !== "string" ? "unreadable" : good === sent ? "ok_same" : "ok_other";
  };
  const notice = (kind: keyof typeof before, value: unknown) => {
    if (typeof value !== "string" || sentAt === undefined) return;
    if (reply === undefined) before[kind] = value; else late = value;
  };

  return {
    sent: (row: ObjectValue): void => {
      if (row.method === "session/new") newId = row.id;
      if (row.method !== "session/set_model" || sentAt !== undefined) return;
      const id = object(row.params)?.modelId;
      modelId = row.id; sentAt = now();
      if (typeof id === "string") sent = id;
    },
    received: (row: ObjectValue): void => {
      if (row.method === undefined && row.id !== undefined) {
        if (row.id === newId && listed === undefined && current === undefined) {
          const result = object(row.result), models = object(result?.models), rows = models?.availableModels;
          const id = models?.currentModelId ?? result?.currentModelId;
          if (typeof id === "string") current = id;
          if (Array.isArray(rows)) listed = rows.map(item => object(item)?.modelId);
        } else if (row.id === modelId && sentAt !== undefined && reply === undefined) {
          reply = row; replyMs = Math.round(now() - sentAt);
        }
        return;
      }
      const params = object(row.params), update = object(params?.update);
      if (VENDOR_NOTICES.includes(row.method)) {
        const event = update ?? params;
        if ([event?.sessionUpdate, event?.type, event?.kind].includes("model_changed")) notice("vendor", event?.model_id);
        return;
      }
      if (row.method !== "session/update") return;
      notice("update", update?.currentModelId);
      if (update?.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
        const option = update.configOptions.map(object).find(item => item?.id === "model" || item?.category === "model");
        notice("option", option?.currentValue);
      }
    },
    /** The model name of the request. */
    requested: () => sent,
    answer: (): ModelAnswer => {
      const error = object(reply?.error), result = object(reply?.result), code = error?.code;
      return {
        sentIdMatches: sent !== undefined && sent === wanted,
        listState: listed === undefined ? "no_list" : sent !== undefined && listed.includes(sent) ? "listed" : "not_listed",
        currentBefore: told(current),
        replyKind: reply === undefined ? "none" : error !== undefined ? "error" : result !== undefined ? "result" : "invalid",
        errorCode: typeof code === "number" && Number.isSafeInteger(code) ? code : null,
        replyModels: named(own(object(own(result, "models")), "currentModelId")),
        replyTop: named(own(result, "currentModelId")),
        replyMeta: metaForm(own(object(own(result, "_meta")), "model")),
        updateBeforeReply: told(before.update), configOption: told(before.option), vendorNotice: told(before.vendor),
        lateNotice: told(late), replyMs,
      };
    },
  };
};
