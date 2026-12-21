import { Buffer } from "node:buffer";
import { z } from "zod";
import { err, ok, type Result } from "./result.js";

// The client must be able to return each emitted tool call in the next request.
export const ollamaToolName = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const ollamaToolId = ollamaToolName;
const TOOL_ARGUMENT_BYTES = 1024 * 1024;

/** Check parsed tool arguments in both directions. A schema uses the request window instead. */
export function serializeOllamaToolData(
  value: Readonly<Record<string, unknown>>, byteLimit = TOOL_ARGUMENT_BYTES,
): Result<string, "invalid_tool_data"> {
  // JSON.parse accepts numbers that overflow to Infinity. Do not convert them to null.
  let finite = true;
  try {
    const json = JSON.stringify(value, (_key: string, item: unknown) => {
      if (typeof item === "number" && !Number.isFinite(item)) finite = false;
      return item;
    });
    return finite && Buffer.byteLength(json) <= byteLimit ? ok(json) : err("invalid_tool_data");
  } catch {
    // A parsed JSON value can be too deep to serialize.
    return err("invalid_tool_data");
  }
}
