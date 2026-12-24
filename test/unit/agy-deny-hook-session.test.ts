import assert from "node:assert/strict";
import { chmod, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { it } from "node:test";
import { agyHookRefusal } from "../../src/agy-controls.js";
import { absent, ALLOW, denial, inputFor, setup } from "../helpers/agy-deny-hook.js";

it("admits a near-limit input with worst-case JSON escapes", async (t) => {
  const { bridge, run } = await setup(t);
  assert.equal(run(inputFor(`mcp_${bridge}_writeItem`, { text: "\0".repeat(Math.floor((256 * 1024 - 11) / 6)) })), ALLOW);
  // The hook receives the input as a JSON string in the worst escape case.
  assert.equal(run(inputFor(`mcp_${bridge}_writeItem`, "\0".repeat(256 * 1024))), ALLOW);
});

type Setup = Awaited<ReturnType<typeof setup>>;
for (const [label, change, named] of [
  ["a bridge name with more text", ({ command, bridge }) => command.replace(bridge, `${bridge}x`), false],
  ["a missing evidence value", ({ command, evidence }) => command.replace(` '${evidence}'`, ""), true],
  ["an extra argument", ({ command }) => `${command} 'more'`, true],
  ["a different flag", ({ command }) => command.replace("--evidence", "--log"), true],
  ["a relative evidence path", ({ command, evidence }) => command.replace(evidence, "../../evidence/hook.jsonl"), true],
  ["an evidence path with a parent step", ({ command, evidence, root }) => command.replace(evidence, `${root}/cwd/..${evidence.slice(root.length)}`), true],
  ["a different evidence file", ({ command, evidence }) => command.replace(evidence, `${evidence}x`), true],
  ["an evidence file outside a session folder", ({ command, evidence, state }) => command.replace(evidence, join(state, "evidence", "hook.jsonl")), true],
] satisfies readonly [string, (session: Setup) => string, boolean][]) it(`refuses ${label} as a wrong argument`, async (t) => {
  const session = await setup(t);
  const { bridge, evidence, marker, run } = session;
  const line = change(session);
  assert.notEqual(line, session.command);
  assert.equal(run(inputFor(`mcp_${bridge}_readItem`), { line }), denial(agyHookRefusal("arguments", named ? bridge : undefined)));
  await absent(evidence);
  await absent(marker);
});

for (const [label, change] of [
  ["the evidence folder of a different session", async ({ command, evidence, newSession }) => command.replace(evidence, (await newSession()).evidencePath)],
  ["the bridge name of a different session", async ({ command, bridge, newSession }) => command.replace(bridge, (await newSession()).bridgeName)],
  ["a session folder that is missing", async ({ command, root }) => command.replace(root, `${root.slice(0, -1)}${root.endsWith("0") ? "1" : "0"}`)],
  ["an open session folder", async ({ command, root }) => { await chmod(root, 0o755); return command; }],
  ["an open evidence folder", async ({ command, evidence }) => { await chmod(dirname(evidence), 0o755); return command; }],
  ["a work folder that permits writes", async ({ command, cwd }) => { await chmod(cwd, 0o700); return command; }],
  ["a hooks.json that permits writes", async ({ command, configPath }) => { await chmod(configPath, 0o600); return command; }],
  ["a hooks.json with a different command", async ({ command, configPath }) => {
    await chmod(configPath, 0o600);
    await writeFile(configPath, JSON.stringify({ "subswitch-deny-tools": { PreToolUse: [{ matcher: "*", hooks: [{ command: "true" }] }] } }));
    await chmod(configPath, 0o400);
    return command;
  }],
  ["a tool list that permits writes", async ({ command, root }) => { await chmod(join(root, "bridge-tools"), 0o600); return command; }],
  ["a missing tool list", async ({ command, root }) => { await rm(join(root, "bridge-tools"), { force: true }); return command; }],
] satisfies readonly [string, (session: Setup) => Promise<string>][]) it(`refuses ${label} and writes no record`, async (t) => {
  const session = await setup(t);
  const line = await change(session);
  const bridge = /'--bridge' '([a-z2-7]+)'/.exec(line)?.[1];
  assert.equal(session.run(inputFor(`mcp_${bridge}_readItem`), { line }), denial(agyHookRefusal("session", bridge)));
  await absent(session.evidence);
  await absent(session.marker);
});
