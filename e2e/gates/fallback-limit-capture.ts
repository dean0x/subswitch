import { writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { limitHeaders } from "../../src/limit-observation.js";
import { readLimitObservations } from "../../src/limit-recorder.js";
import { isPlainObject } from "../../src/plain-object.js";
import { privateFolder } from "./live-check-shared.js";

export async function captureLimit(directory: string, output: string): Promise<"written" | "no_limit" | "failed"> {
  if (!await privateFolder(directory) || !await privateFolder(dirname(output))) return "failed";
  try {
    const records = await readLimitObservations(directory);
    const first = records.find(({ status, transport, context }) => status === 429 && transport === "http" &&
      context?.provider === "claude" && context.product === "anthropic-unknown" && context.protocol === "messages");
    if (first === undefined) return "no_limit";
    if (!isPlainObject(first.headers)) return "failed";
    // A record from disk must pass the same field and value checks as a new observation.
    const unified = Object.fromEntries(Object.entries(first.headers).filter(([name, value]) =>
      name.startsWith("anthropic-ratelimit-unified-") && typeof value === "string"));
    const headers = limitHeaders(unified);
    await writeFile(output, `${JSON.stringify(headers, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    return "written";
  } catch {
    return "failed";
  }
}
