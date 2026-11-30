import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("../../dist/cursor-mcp.js", import.meta.url));
const schema = { type: "object", properties: { path: { type: "string" } }, additionalProperties: false };
const tool = { name: "Read", description: "Read a file", input_schema: schema };
const valid = JSON.stringify([tool, { name: "Other", input_schema: { type: "object" } }]);
const request = (method: string, id?: number | string, params?: object) =>
  `${JSON.stringify({ jsonrpc: "2.0", method, id, params })}\n`;
const init = request("initialize", 0, { protocolVersion: "2024-11-05" });
const list = request("tools/list", "list");
const toolError = "Cursor MCP could not load the tool file.\n";
const inputError = "Cursor MCP could not read the input.\n";

const fixture = async (t: TestContext, text = valid) => {
  const root = await mkdtemp(join(tmpdir(), "cursor-mcp-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "tools.json");
  await writeFile(file, text, { mode: 0o600 });
  return { file, root };
};

const run = (file: string, input: string, cwd?: string) => {
  const result = spawnSync(process.execPath, [entry, file], {
    input, cwd, encoding: "utf8", env: {}, timeout: 5_000, maxBuffer: 8 * 1024 * 1024,
  });
  // A child can refuse input and exit before the parent sends the last bytes.
  if (result.error && (!("code" in result.error) || result.error.code !== "EPIPE")) assert.ifError(result.error);
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
};

const lines = (text: string): readonly unknown[] => text.trimEnd().split("\n").map((line): unknown => JSON.parse(line));
const toolRefusal = { code: 1, stdout: "", stderr: toolError };

it("answers initialize and lists only the tools from the private file", async (t) => {
  const { file } = await fixture(t);
  const result = run(file, init + list);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.deepEqual(lines(result.stdout), [
    { jsonrpc: "2.0", id: 0, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} },
      serverInfo: { name: "subswitch_cursor_bridge", version: "1.0.0" } } },
    { jsonrpc: "2.0", id: "list", result: { tools: [
      { name: "Read", description: "Read a file", inputSchema: schema },
      { name: "Other", inputSchema: { type: "object" } },
    ] } },
  ]);
});

it("does not answer calls or notifications and still answers later requests", async (t) => {
  const { file } = await fixture(t, "[]");
  const result = run(file, request("notifications/initialized") + request("tools/call", 1, { name: "Read" }) +
    request("notifications/cancelled", undefined, { requestId: 1 }) + request("tools/call", 2) + list);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(lines(result.stdout), [{ jsonrpc: "2.0", id: "list", result: { tools: [] } }]);
});

it("returns fixed errors for unsupported methods and invalid input", async (t) => {
  const { file } = await fixture(t);
  const result = run(file, "{\r\n" + '{"jsonrpc":"1.0","method":"initialize","id":1}\r\n' + request("unknown", 2));
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(lines(result.stdout), [
    { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
    { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } },
    { jsonrpc: "2.0", id: 2, error: { code: -32601, message: "Method not found" } },
  ]);
});

it("exits on stdin EOF with an unanswered call", async (t) => {
  const { file } = await fixture(t);
  assert.deepEqual(run(file, request("tools/call", 1)), { code: 0, stdout: "", stderr: "" });
});

it("accepts a tool file at the 4 MiB limit", async (t) => {
  const { file } = await fixture(t, valid.padEnd(4 * 1024 * 1024));
  assert.equal(run(file, list).code, 0);
});

it("refuses a tool file over 4 MiB even if it contains valid JSON", async (t) => {
  const { file } = await fixture(t, valid.padEnd(4 * 1024 * 1024 + 1));
  assert.deepEqual(run(file, list), toolRefusal);
});

for (const [label, value] of Object.entries({
  "a non-array list": { tools: [tool] },
  "an extra field": [{ ...tool, extra: true }],
  "a non-string name": [{ ...tool, name: 1 }],
  "a non-string description": [{ ...tool, description: null }],
  "a missing input schema": [{ name: "Read" }],
  "a non-object input schema": [{ ...tool, input_schema: [] }],
})) {
  it(`refuses ${label} before it lists tools`, async (t) => {
    const { file } = await fixture(t, JSON.stringify(value));
    assert.deepEqual(run(file, list), toolRefusal);
  });
}

it("refuses a tool file with a mode other than 0600", async (t) => {
  const { file } = await fixture(t);
  await chmod(file, 0o644);
  assert.deepEqual(run(file, list), toolRefusal);
});

it("does not follow a tool file symlink", async (t) => {
  const { root, file } = await fixture(t);
  const link = join(root, "linked.json");
  await symlink(file, link);
  assert.deepEqual(run(link, list), toolRefusal);
});

it("refuses a relative tool file path", async (t) => {
  const { root } = await fixture(t);
  assert.deepEqual(run("tools.json", list, root), toolRefusal);
});

it("refuses an absolute path with a parent segment", async (t) => {
  const { root } = await fixture(t);
  assert.deepEqual(run(`${root}/../${basename(root)}/tools.json`, list), toolRefusal);
});

it("reads a 1 MiB line across chunks and does not lose the next line", async (t) => {
  const { file } = await fixture(t, "[]");
  const input = list.trimEnd().padEnd(1024 * 1024) + "\n" + list;
  const result = run(file, input);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(lines(result.stdout).length, 2);
});

it("refuses a line over 1 MiB before it receives a delimiter", async (t) => {
  const { file } = await fixture(t);
  const input = '"' + "é".repeat(512 * 1024);
  assert.deepEqual(run(file, input), { code: 1, stdout: "", stderr: inputError });
});

it("refuses more than 8192 input lines", async (t) => {
  const { file } = await fixture(t);
  const input = request("notifications/initialized").repeat(8192) + list;
  assert.deepEqual(run(file, input), { code: 1, stdout: "", stderr: inputError });
});

it("imports only Node modules in the standalone entry", async () => {
  const file = new URL("../../src/cursor-mcp.ts", import.meta.url);
  const source = await readFile(file, "utf8").catch(() => "");
  const declarations = /(?:^|\n)\s*(?:import|export)\b\s*(?:[^;'"`]*?\bfrom\s*)?["']([^"']+)["']/g;
  const imports = [...source.matchAll(declarations)].map((match) => match[1] ?? "");
  assert.ok(imports.length > 0, "The source must declare its Node imports");
  assert.deepEqual(imports.filter((name) => !name.startsWith("node:")), []);
  assert.doesNotMatch(source, /\b(?:import|require)\s*\(/);
});
