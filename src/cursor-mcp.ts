import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

// Keep this child independent of the relay import graph.
const MAX_TOOL_FILE_BYTES = 4 * 1024 * 1024;
const MAX_LINE_BYTES = 1024 * 1024;
const MAX_LINES = 8192;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const refused = { ok: false } as const;
type Result<T> = { readonly ok: true; readonly value: T } | typeof refused;
type RequestId = string | number | null;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseJson = (bytes: Buffer): Result<unknown> => {
  try { return { ok: true, value: JSON.parse(decoder.decode(bytes)) }; }
  catch { return refused; }
};

interface Tool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: Record<string, unknown>;
}

const parseTool = (value: unknown): Result<Tool> => {
  if (!isRecord(value) || Object.keys(value).some((key) =>
    key !== "name" && key !== "description" && key !== "input_schema")) return refused;
  const { name, description, input_schema: inputSchema } = value;
  if (typeof name !== "string" || name.length === 0 || !isRecord(inputSchema)) return refused;
  if (description !== undefined && typeof description !== "string") return refused;
  return { ok: true, value: { name, inputSchema, ...(description === undefined ? {} : { description }) } };
};

const loadTools = async (path: string | undefined): Promise<Result<string>> => {
  if (path === undefined || !isAbsolute(path)) return refused;
  const absolutePath = resolve(path);
  if (absolutePath !== path) return refused;
  try {
    const file = await open(absolutePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      const uid = process.getuid?.();
      if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600 ||
          (uid !== undefined && uid !== stat.uid) || stat.size > MAX_TOOL_FILE_BYTES) return refused;

      // Read at most one byte past the checked size. Refuse a size change.
      const bytes = Buffer.alloc(stat.size + 1);
      let length = 0;
      for (; length < bytes.length;) {
        const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length !== stat.size) return refused;
      const parsed = parseJson(bytes.subarray(0, length));
      if (!parsed.ok || !Array.isArray(parsed.value)) return refused;
      const definitions: readonly unknown[] = parsed.value;
      const tools: Tool[] = [];
      for (const value of definitions) {
        const tool = parseTool(value);
        if (!tool.ok) return refused;
        tools.push(tool.value);
      }
      return { ok: true, value: JSON.stringify({ tools }) };
    } finally {
      await file.close();
    }
  } catch {
    return refused;
  }
};

const initialized = JSON.stringify({ protocolVersion: "2024-11-05", capabilities: { tools: {} },
  serverInfo: { name: "subswitch_cursor_bridge", version: "1.0.0" } });

const errorReply = (id: RequestId, code: number, message: string): string =>
  `${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })}\n`;

const resultReply = (id: RequestId, json: string): string =>
  `{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":${json}}\n`;

const replyFor = (line: Buffer, tools: string): string | undefined => {
  const request = parseJson(line);
  if (!request.ok) return errorReply(null, -32700, "Parse error");
  const message = request.value;
  if (!isRecord(message)) return errorReply(null, -32600, "Invalid Request");
  // Do not retain calls or start work. The CLI owns the pending request and its timeout.
  if (!Object.hasOwn(message, "id") || message.method === "tools/call") return undefined;
  const { id, method, jsonrpc } = message;
  if (jsonrpc !== "2.0" || typeof method !== "string" ||
      !(id === null || typeof id === "string" || (typeof id === "number" && Number.isFinite(id)))) {
    return errorReply(null, -32600, "Invalid Request");
  }
  switch (method) {
    case "initialize": return resultReply(id, initialized);
    case "tools/list": return resultReply(id, tools);
    default: return errorReply(id, -32601, "Method not found");
  }
};

const serve = async (tools: string): Promise<boolean> => {
  const line = Buffer.alloc(MAX_LINE_BYTES);
  let length = 0;
  let count = 0;
  try {
    for await (const input of process.stdin) {
      const chunk: unknown = input;
      if (!Buffer.isBuffer(chunk)) return false;
      for (let start = 0; start < chunk.length;) {
        const newline = chunk.indexOf(0x0a, start);
        const end = newline === -1 ? chunk.length : newline;
        if (length + end - start > line.length) return false;
        chunk.copy(line, length, start, end);
        length += end - start;
        if (newline === -1) break;
        if (++count > MAX_LINES) return false;
        const reply = replyFor(line.subarray(0, length), tools);
        if (reply !== undefined && !await new Promise<boolean>((resolve) => {
          process.stdout.write(reply, (error) => resolve(!error));
        })) return false;
        length = 0;
        start = newline + 1;
      }
    }
    return true;
  } catch {
    return false;
  }
};

const fail = (message: string): void => {
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
};

const tools = await loadTools(process.argv[2]);
if (!tools.ok) {
  fail("Cursor MCP could not load the tool file.");
} else {
  process.stdout.on("error", () => { process.exitCode = 1; });
  if (!await serve(tools.value)) fail("Cursor MCP could not read the input.");
}
