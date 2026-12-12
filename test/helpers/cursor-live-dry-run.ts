import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { main, runCheck } from "../../e2e/gates/cursor-live-check.js";
import { assistant, claudeReadText, init, liveTool, mcp, result, tool } from "../fixtures/cursor-events.js";
import { writeFakeCursorAgent } from "./cursor-fake-agent.js";

export const answered = { failure: null, code: 0, signal: null, answer: "result" };
export const refusalScenarios = ["auth", "endpoint", "loopback_cap", "claude_cap", "after_stop", "body"] as const;
type ClientScenario = (typeof refusalScenarios)[number] | "paid-cap" | "invalid-retry";
type Variant = "builtin" | "builtin-self-exit" | "extra-read" | "read-input" | "read-type" | "read-path" | "read-extra" | "reply-bytes" |
  "live-usage" | "bad-usage" | ClientScenario;
/** The plain run's result event: the live usage form of CLI 2026.11.22, or a usage count that the stream refuses. */
const PLAIN_RESULTS: Readonly<Partial<Record<Variant | "default", object>>> = {
  "live-usage": { ...result, usage: { ...result.usage, reasoningTokens: 5 } },
  "bad-usage": { ...result, usage: { ...result.usage, outputTokens: -1 } },
};
const isClientScenario = (variant: Variant): variant is ClientScenario =>
  variant === "paid-cap" || variant === "invalid-retry" || refusalScenarios.some((reason) => reason === variant);
const READ_INPUTS: Readonly<Partial<Record<Variant, Record<string, unknown>>>> = {
  "read-input": { file_path: "./package.json", encoding: "utf8" },
  "read-type": { file_path: "./package.json", limit: "5" },
  "read-path": { file_path: "/etc/hosts" },
  "read-extra": { file_path: "./package.json", offset: 1, limit: 2000 },
};
const plain = "Reply with the single word ready.";
const ask = "Call the Read tool of the subswitch_cursor_bridge MCP server once. Set its file_path argument to the absolute path of package.json in Claude Code's working directory. Use no other argument. Use no built-in tool. Return only the name field.";
export const packageFile = new URL("../../package.json", import.meta.url);

export const fixture = async (t: TestContext, variant?: Variant, extraArgs: readonly string[] = []) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "cursor-live-dry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const evidence = join(root, "evidence");
  await mkdir(evidence, { mode: 0o700 });
  const sessionId = "00000000-0000-4000-8000-000000000002";
  const builtin = variant === "builtin" || variant === "builtin-self-exit";
  const binary = await writeFakeCursorAgent(root, { status: { stdout: "Logged in\n" }, runs: {
    [plain]: { events: builtin ? [init, tool("readToolCall", "fixture-read"),
      tool("readToolCall", "fixture-read", {}, { error: { errorMessage: "Permission denied" } }), assistant("ready"), result]
      : [init, assistant("ready"), PLAIN_RESULTS[variant ?? "default"] ?? result],
      // A real CLI does not end at a tool event. Keep the run open, so the stop and the exit come in a fixed order.
      ...(variant === "builtin" ? { untilStop: true } : {}),
      ...(variant === "builtin-self-exit" ? { hold: true } : {}),
      // Leave a write pending when the gate stops the run. Each line stays below the parser limit.
      ...(variant === "reply-bytes" ? {
        hold: true, stdout: `${" ".repeat(1023)}\n`.repeat(1024), termStdout: "\n", traceTermStdout: true,
      } : {}) },
    [ask.slice(-128)]: variant === "after_stop" ? { events: [init, assistant("ready")], hold: true } : {
      sessionId, events: [init,
        liveTool("mcpToolCall", "fixture-request", mcp("Read", (variant === undefined ? undefined : READ_INPUTS[variant]) ??
          { file_path: "./package.json" })),
        ...(variant === "extra-read" ? [liveTool("mcpToolCall", "fixture-extra", mcp("Read", { file_path: "./package.json" }))] : [])], hold: true },
    [JSON.stringify({ content: claudeReadText(await readFile(packageFile, "utf8")) }).slice(-128)]: {
      sessionId, events: [init, assistant("subswitch"), result] },
  } });
  const lines: string[] = [];
  const out = (line: string) => {
    lines.push(line);
    if (!line.startsWith("Client folder: ")) return;
    const client = line.slice("Client folder: ".length);
    assert.deepEqual(readdirSync(client), ["package.json"]);
    assert.equal(readFileSync(join(client, "package.json"), "utf8"), readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
    if (variant !== undefined && isClientScenario(variant)) {
      writeFileSync(join(dirname(client), "cursor-test-scenario"), variant, { mode: 0o600, flag: "wx" });
    }
  };
  const run = () => main(["--dry-run", "--evidence-root", evidence, ...extraArgs], {
    env: { CI: "true" }, stdinIsTTY: false, stdoutIsTTY: false,
    ask: async () => assert.fail("The dry run must not ask for the live phrase."),
    wait: async () => assert.fail("The dry run must not wait for the live cooldown."),
    clientReady: async () => assert.fail("The dry run must not check the live client."),
    out, run: (args) => runCheck(args, out, binary),
  });
  const report = async (): Promise<unknown> => {
    const folders = await readdir(evidence);
    assert.equal(folders.length, 1);
    const folder = folders[0];
    assert.ok(folder);
    return JSON.parse(await readFile(join(evidence, folder, "report.json"), "utf8"));
  };
  const trace = async () => (await readFile(join(root, "trace.jsonl"), "utf8")).trim().split("\n")
    .map((line): { kind: string; cwd: string; stdin?: string; argv?: string[] } => JSON.parse(line));
  return { run, report, trace, lines };
};
