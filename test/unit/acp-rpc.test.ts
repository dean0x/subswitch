import assert from "node:assert/strict";
import { it } from "node:test";
import { isBridgeName, isRpcId, isToolName, parseRpc, rpcError, rpcResult, toolCallId } from "../../src/acp-rpc.js";

it("reads only UTF-8 JSON-RPC 2.0 objects", () => {
  const frame = '{"jsonrpc":"2.0","id":"é","result":{}}';
  assert.deepEqual(parseRpc(Buffer.from(frame)), { jsonrpc: "2.0", id: "é", result: {} });
  for (const bytes of [Buffer.from(`\uFEFF${frame}`), Buffer.from(frame.replace("2.0", "1.0")),
    Buffer.from("[]"), Buffer.from("{"), Buffer.from(frame.replace("é", "\xff"), "latin1")]) {
    assert.equal(parseRpc(bytes), undefined);
  }
});

it("accepts safe integral or bounded string IDs", () => {
  for (const id of [0, -1, Number.MAX_SAFE_INTEGER, "", "a".repeat(256)]) assert.equal(isRpcId(id), true);
  for (const id of [null, {}, 1.2, Number.MAX_SAFE_INTEGER + 1, "a".repeat(257)]) assert.equal(isRpcId(id), false);
});

it("accepts only nonempty string IDs of at most 256 characters for tool calls", () => {
  for (const id of ["x", "x".repeat(256)]) assert.equal(toolCallId(id), id);
  for (const id of [undefined, null, 1, "", "x".repeat(257)]) assert.equal(toolCallId(id), undefined);
});

it("requires the complete bridge or tool name to match", () => {
  assert.equal(isBridgeName("ssab234567ab234567"), true);
  assert.equal(isBridgeName("ssab234567ab234567\n"), false);
  assert.equal(isBridgeName("ssab234567ab234561"), false);
  assert.equal(isToolName("lookup-v2.a_b"), true);
  for (const name of ["lookup\n", "lookup/value", ""]) assert.equal(isToolName(name), false);
});

it("builds JSON-RPC result and error frames", () => {
  assert.deepEqual(rpcResult(12, { okay: true }), { jsonrpc: "2.0", id: 12, result: { okay: true } });
  assert.deepEqual(rpcError(null, -32600, "Invalid Request"), {
    jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" },
  });
});
