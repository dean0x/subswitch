import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { hookCommand } from "../../src/grok-guard.js";
import type { GrokWorkspace } from "../../src/grok-workspace.js";
import { closeServer, listen } from "../helpers/grok-guard-server.js";
import { createWorkspace, grokWorkspaces } from "../helpers/grok-workspaces.js";

const ALLOW = `{"decision":"allow"}`;
const DENY = `{"decision":"deny","reason":"Only the tools of the connected server can run here."}`;
const allowed = { code: 0, out: `${ALLOW}\n` };
const denied = { code: 2, out: `${DENY}\n` };
const quiet = { code: 0, out: "" };

/** Run one command in the way that Grok runs a hook. */
const run = (command: string, input: string, workspace: GrokWorkspace, env: NodeJS.ProcessEnv = {}) =>
  new Promise<{ code: number | null; out: string }>((resolve) => {
    const child = execFile("/bin/sh", ["-c", command], { cwd: workspace.cwd, env: { PATH: "/usr/bin:/bin", ...env },
      timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 },
    (_error, stdout) => resolve({ code: child.exitCode, out: stdout }));
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });

const fixture = async (t: TestContext, name?: string) => {
  const made = await grokWorkspaces(t, name === undefined ? {} : { name });
  const workspace = await createWorkspace(made.workspaces);
  workspace.guard.arm();
  const { hooks } = JSON.parse(await readFile(join(workspace.pluginDir, "hooks", "hooks.json"), "utf8"));
  const tool: string = hooks.PreToolUse[0].hooks[0].command;
  const start: string = hooks.SessionStart[0].hooks[0].command;
  const call = (input: object, name = `${workspace.bridgeName}__Bash`) =>
    JSON.stringify({ hookEventName: "pre_tool_use", toolName: name, toolInput: { tool_name: name, tool_input: input } });
  const own = JSON.stringify({ hookEventName: "pre_tool_use", toolName: "read_file", toolInput: { path: "a" } });
  return { ...made, workspace, tool, start, call, own };
};

it("TP-81 reads each command from hookCommand", async (t) => {
  const { workspace, tool, start } = await fixture(t);
  assert.equal(tool, hookCommand(workspace.pluginDir, "PreToolUse"));
  assert.equal(start, hookCommand(workspace.pluginDir, "SessionStart"));
});

it("TP-81 prints only the permitted decisions, and the start command ends with 0 and prints nothing", async (t) => {
  const { workspace, tool, start, call, own } = await fixture(t);
  assert.deepEqual(await run(start, "{}", workspace), quiet);
  assert.equal(workspace.guard.started(), true);
  assert.deepEqual(await run(tool, call({ command: "true" }), workspace), allowed);
  assert.equal(workspace.guard.take("Bash", { command: "true" }), true);
  assert.deepEqual(await run(tool, own, workspace), denied);
  assert.deepEqual(await run(tool, "{", workspace), denied);
  assert.deepEqual(await run(start, "{", workspace), quiet);
});

it("keeps the guard on this machine when a proxy is set", async (t) => {
  const { workspace, tool, call } = await fixture(t);
  const proxy = "http://127.0.0.1:1";
  assert.deepEqual(await run(tool, call({}), workspace, { http_proxy: proxy, HTTP_PROXY: proxy, ALL_PROXY: proxy }), allowed);
});

it("refuses an input that is too large for the guard", async (t) => {
  const { workspace, tool, call } = await fixture(t);
  assert.deepEqual(await run(tool, call({ text: "a".repeat(1024 * 1024) }), workspace), denied);
});

it("TP-23 refuses when the guard drops the connection or is silent", async (t) => {
  const { workspace, call } = await fixture(t);
  assert.ok(workspace.guard.openFaults().ok, "The fault records must open");
  for (const fault of ["drop", "silent"] as const) {
    assert.deepEqual(await run(hookCommand(workspace.faultDirs[fault], "PreToolUse"), call({}), workspace), denied, fault);
  }
});

it("TP-23 refuses when the guard is absent, and the start command still ends with 0", async (t) => {
  const { workspace, tool, start, call, server } = await fixture(t);
  await closeServer(server);
  assert.deepEqual(await run(tool, call({}), workspace), denied);
  assert.deepEqual(await run(start, "{}", workspace), quiet);
});

it("refuses after the chat of the command has ended", async (t) => {
  const { workspace, tool, call } = await fixture(t);
  workspace.guard.end();
  assert.deepEqual(await run(tool, call({}), workspace), denied);
});

it("TP-24 refuses when the fault record answers with the allow line", async (t) => {
  const { workspace, call } = await fixture(t);
  assert.ok(workspace.guard.openFaults().ok, "The fault records must open");
  assert.deepEqual(await run(hookCommand(workspace.faultDirs.wrong, "PreToolUse"), call({}), workspace), denied);
});

it("TP-24 refuses when another server on the port answers with the allow line", async (t) => {
  const { workspace, tool, call, server, port } = await fixture(t);
  await closeServer(server);
  let answer = "";
  let asked = 0;
  await listen(t, createServer((req, res) => {
    asked++;
    req.resume();
    req.on("end", () => res.writeHead(200, { connection: "close" }).end(answer));
  }), port);
  for (answer of [ALLOW, `${ALLOW}\n`, "", "\n\n", "0".repeat(64), "allow"]) {
    assert.deepEqual(await run(tool, call({}), workspace), denied, JSON.stringify(answer));
  }
  assert.equal(asked, 6);
});

for (const fault of ["a short transfer", "an extra line", "a redirect"]) {
  it(`refuses a matching reply with ${fault}`, async (t) => {
    const { workspace, tool, call, server, port } = await fixture(t);
    await closeServer(server);
    await listen(t, createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        const value = workspace.guard.keys.replyValue;
        if (fault === "a short transfer") res.setHeader("content-length", value.length + 1);
        res.writeHead(fault === "a redirect" ? 302 : 200, { connection: "close" }).end(fault === "an extra line" ? `${value}\nextra` : value);
      });
    }), port);
    assert.deepEqual(await run(tool, call({}), workspace), denied);
  });
}

it("TP-48 refuses and allows from a state path with quotes, spaces and dollar signs", async (t) => {
  const { workspace, tool, start, call, own } = await fixture(t, `it's a "state" $HOME $(exit 0) \`x\``);
  assert.deepEqual(await run(start, "{}", workspace), quiet);
  assert.equal(workspace.guard.started(), true);
  assert.deepEqual(await run(tool, call({}), workspace), allowed);
  assert.deepEqual(await run(tool, own, workspace), denied);
});
