import { estimateTokens } from "./codex-request.js";
import type { CursorProviderConfig } from "./config.js";
import { CURSOR_MODEL_ERRORS, type CursorModelError, type CursorModelReply } from "./cursor-errors.js";
import {
  CURSOR_FAMILIES, CURSOR_FAMILY_WINNERS, cursorBillingState, cursorModelLookups,
  type CursorModelLookups, type CursorSdkLookups, type CursorSdkSelection,
} from "./cursor-models.js";
import { selectEffortId, type Effort } from "./effort.js";
import { object } from "./plain-object.js";
import { err, ok, type Result } from "./result.js";

const paidOnlyFamilies = new Set(CURSOR_FAMILIES
  .filter((version) => !CURSOR_FAMILY_WINNERS.has(version.family) && cursorBillingState(version) === "paid-only")
  .map(({ family }) => family));

export type CursorLegLimits = Pick<CursorProviderConfig, "allowPaidModels" | "maxRunOutputTokens">;

/** Map a resolved version or exact pin to its final compiled ID, then check its billing. */
const selectCursorModel = (
  effort: unknown, canonicalModel: string, allowPaidModels: boolean, catalog: CursorModelLookups,
): Result<ReturnType<typeof selectEffortId>, CursorModelError> => {
  const version = catalog.version(canonicalModel);
  const selected = version === undefined ? { id: canonicalModel, dropped: undefined }
    : selectEffortId(version.efforts, version.defaultId, effort);
  const record = catalog.billing(selected.id);
  const billing = cursorBillingState(record);
  if (billing === "unverified") {
    if (record === undefined && version === undefined && paidOnlyFamilies.has(canonicalModel)) {
      return err(allowPaidModels ? "paid_family_needs_pin" : "not_in_pool");
    }
    return err("unverified_billing");
  }
  return billing === "paid-only" && allowPaidModels !== true ? err("not_in_pool") : ok(selected);
};

export interface CheckedCursorModel {
  readonly model: string;
  readonly sdk: CursorSdkSelection;
  readonly droppedEffort?: Effort | "other";
  /** The output cap of the config that this check used. */
  readonly maxRunOutputTokens: number;
}

/**
 * Check the model, the effort and the billing of one request with the current limits. This runs for each request, also
 * for tool results, before the shared engine parses the body. So the body can have any form, and the engine refuses a bad one.
 */
export const checkCursorModel = (
  body: unknown, canonicalModel: string, { allowPaidModels, maxRunOutputTokens }: CursorLegLimits,
  catalog: CursorSdkLookups = cursorModelLookups,
): Result<CheckedCursorModel, CursorModelReply> => {
  const selected = selectCursorModel(object(object(body)?.output_config)?.effort, canonicalModel, allowPaidModels, catalog);
  if (!selected.ok) return err(CURSOR_MODEL_ERRORS[selected.error]);
  const { id, dropped } = selected.value;
  const sdk = catalog.selection(id);
  if (sdk === undefined) return err(CURSOR_MODEL_ERRORS.unverified_billing);
  return ok({ model: id, sdk, ...(dropped === undefined ? {} : { droppedEffort: dropped }), maxRunOutputTokens });
};

export const countCursorTokens = (rawBody: Buffer): { readonly input_tokens: number } => ({ input_tokens: estimateTokens(rawBody) });
