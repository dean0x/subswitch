export const CURSOR_MODEL_QUALIFIER = "cursor:";

const CURSOR_MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export const isCursorModelId = (id: string): boolean => CURSOR_MODEL_ID_PATTERN.test(id);

// Only these exact IDs use the base pool. Other IDs are paid models; allowPaidModels: false refuses them.
export const CURSOR_POOL_MODEL_IDS: ReadonlySet<string> = new Set([
  "composer-2.5",
  "cursor-grok-4.5-high",
  "cursor-grok-4.6-high",
]);

// Fixed short names after `cursor:`: exact, case-sensitive. A Map, so prototype keys do not match.
// Each change of a target needs a CHANGELOG line.
export const CURSOR_SHORT_NAMES: ReadonlyMap<string, string> = new Map([
  ["composer", "composer-2.5"],
  // A paid model: it passed one paid live check on 2026-12-07 (founder card D-477 A).
  ["grok", "grok-4.7-high"],
]);
