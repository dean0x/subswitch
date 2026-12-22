import { object, type ObjectValue } from "./plain-object.js";

export type AgyRpcId = number | string;

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export const parseAgyRpc = (bytes: Buffer): ObjectValue | undefined => {
  try {
    const value: unknown = JSON.parse(decoder.decode(bytes));
    const frame = object(value);
    return frame?.jsonrpc === "2.0" ? frame : undefined;
  } catch {
    return undefined;
  }
};

export const isAgyRpcId = (value: unknown): value is AgyRpcId =>
  typeof value === "number" ? Number.isSafeInteger(value) : typeof value === "string" && value.length <= 256;

export const isAgyBridgeName = (value: string): boolean => /^ss[a-z2-7]{16}$/u.exec(value)?.[0] === value;
export const isAgyToolName = (value: string): boolean => /^[A-Za-z0-9_.-]+$/u.exec(value)?.[0] === value;

export const rpcResult = (id: AgyRpcId, result: object) => ({ jsonrpc: "2.0", id, result });
export const rpcError = (id: AgyRpcId | null, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
