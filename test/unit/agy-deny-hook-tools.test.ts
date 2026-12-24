import assert from "node:assert/strict";
import { lstat, readFile } from "node:fs/promises";
import { it } from "node:test";
import { agyBridgeKey, agyBridgeTool } from "../../src/agy-controls.js";
import { absent, ALLOW, denial, inputFor, LONG, setup } from "../helpers/agy-deny-hook.js";

// Public recordings: agy 1.5.27 (ACP) without the display texts, and a PreToolUse input with both texts.
const wrapped = (bridge: string, change: object = {}) => ({ ServerName: bridge, ToolName: "readItem", Arguments: { path: "a" }, ...change });
const without = (bridge: string, key: string) => Object.fromEntries(Object.entries(wrapped(bridge)).filter(([name]) => name !== key));
const FORMS: readonly (readonly [string, string | undefined, (bridge: string) => readonly [string, unknown]])[] = [
  ["the direct form", "readItem", (b) => [`mcp_${b}_readItem`, {}]],
  ["the wrapper form", "readItem", (b) => ["call_mcp_tool", wrapped(b)]],
  ["the wrapper form with the display texts of agy", "readItem", (b) => ["call_mcp_tool", wrapped(b, { toolAction: "Read", toolSummary: "Read a" })]],
  ["a tool without a suffix", undefined, (b) => [`mcp_${b}_`, {}]],
  ["the direct form of a different server", undefined, () => ["mcp_sszzzzzzzzzzzzzzzz_readItem", {}]],
  ["the wrapper form of a different server", undefined, (b) => ["call_mcp_tool", wrapped(b, { ServerName: "sszzzzzzzzzzzzzzzz" })]],
  ["a server name with more text", undefined, (b) => ["call_mcp_tool", wrapped(b, { ServerName: `${b}\n` })]],
  ["a server name in different case", undefined, (b) => ["call_mcp_tool", wrapped(b, { ServerName: b.toUpperCase() })]],
  ...["ServerName", "ToolName", "Arguments"].map((key) =>
    [`a wrapper without ${key}`, undefined, (b: string) => ["call_mcp_tool", without(b, key)] as const] as const),
  ["a wrapper with an extra field", undefined, (b) => ["call_mcp_tool", wrapped(b, { CommandLine: "true" })]],
  ["a wrapper with a display text of the wrong type", undefined, (b) => ["call_mcp_tool", wrapped(b, { toolSummary: { text: "a" } })]],
  ["a wrapper with a list as server", undefined, (b) => ["call_mcp_tool", wrapped(b, { ServerName: [b] })]],
  ["a wrapper with a list as tool", undefined, (b) => ["call_mcp_tool", wrapped(b, { ToolName: ["readItem"] })]],
  ["a wrapper with text arguments", undefined, (b) => ["call_mcp_tool", wrapped(b, { Arguments: "{}" })]],
  ["a wrapper with list arguments", undefined, (b) => ["call_mcp_tool", wrapped(b, { Arguments: [] })]],
  ["a wrapper with a full tool name", undefined, (b) => ["call_mcp_tool", { name: `mcp_${b}_readItem` }]],
  ["a wrapper with a list as input", undefined, (b) => ["call_mcp_tool", [wrapped(b)]]],
  ["a wrapper with a bad tool name", undefined, (b) => ["call_mcp_tool", wrapped(b, { ToolName: "readItem\n" })]],
  ["wrapper fields under a different name", undefined, (b) => ["run_command", wrapped(b)]],
];
for (const [label, tool, form] of FORMS) it(`${tool === undefined ? "refuses" : "allows"} ${label} in the hook and in the relay`, async (t) => {
  const { bridge, evidence, marker, reason, run } = await setup(t);
  const [name, args] = form(bridge);
  assert.equal(run(inputFor(name, args)), tool === undefined ? denial(reason) : ALLOW);
  assert.equal(agyBridgeTool({ name, args, rawInput: args }, bridge), tool);
  if (tool === undefined) { assert.equal((await lstat(marker)).size, 0); await absent(evidence); }
  else { assert.equal(await readFile(evidence, "utf8"), `${agyBridgeKey(bridge, tool)}\n`); await absent(marker); }
});

for (const wrapper of [false, true]) it(`refuses a tool that the session does not offer (wrapper: ${wrapper})`, async (t) => {
  const { bridge, reason, run } = await setup(t);
  assert.equal(run(wrapper ? inputFor("call_mcp_tool", wrapped(bridge, { ToolName: "deleteItem" })) : inputFor(`mcp_${bridge}_deleteItem`)), denial(reason));
});

it("distinguishes long tool names with the same first 64 characters", async (t) => {
  const { bridge, evidence, run } = await setup(t);
  for (const name of LONG) assert.equal(run(inputFor(`mcp_${bridge}_${name}`)), ALLOW);
  const [a, b] = (await readFile(evidence, "utf8")).trimEnd().split("\n");
  assert.notEqual(a, b);
});
