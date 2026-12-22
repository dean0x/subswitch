import { isPlainObject } from "./plain-object.js";

/** Anthropic accepts these `thinking.display` values without a beta header. */
export const STABLE_DISPLAYS: readonly unknown[] = ["summarized", "omitted"];

/**
 * Remove the request fields that need a beta header, because no translated or routed request sends the header of the client.
 * `displays` lists the `thinking.display` values that the target gets.
 */
export const withoutBetaFields = <T extends Readonly<Record<string, unknown>>>(request: T, displays: readonly unknown[]): T => {
  const body: Record<string, unknown> = { ...request };
  delete body["context_management"];
  const thinking = body["thinking"];
  if (isPlainObject(thinking) && !displays.includes(thinking["display"])) {
    const { display: _display, ...fields } = thinking;
    body["thinking"] = fields;
  }
  return body as T;
};
