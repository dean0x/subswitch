import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, renameSync } from "node:fs";
import { lstat, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";

const entry = new URL("../../e2e/gates/redirect-live-check.ts", import.meta.url);
const pkg = new URL("../../package.json", import.meta.url);
const probe = async () => {
  assert.ok(existsSync(entry), "The redirect gate must provide a dry run.");
  return import("../../e2e/gates/redirect-live-check.js");
};

const runDry = async (t: TestContext, breakClient = false) => {
  const { main, runCheck } = await probe();
  const evidenceRoot = await mkdtemp(join(await realpath(tmpdir()), "redirect-evidence-"));
  t.after(() => rm(evidenceRoot, { recursive: true, force: true }));
  const network = t.mock.method(globalThis, "fetch", async () => assert.fail("No external fetch in the dry run."));
  const folders: string[] = [];
  const lines: string[] = [];
  const out = (line: string) => {
    lines.push(line);
    const prefix = "Client folder: ";
    if (!line.startsWith(prefix)) return;
    const folder = line.slice(prefix.length);
    folders.push(folder);
    assert.deepEqual(readdirSync(folder), ["package.json"]);
    const copy = join(folder, "package.json");
    assert.equal(readFileSync(copy, "utf8"), readFileSync(pkg, "utf8"));
    if (breakClient) renameSync(copy, join(folder, "renamed.json"));
  };
  const code = await main(["--dry-run", "--evidence-root", evidenceRoot], {
    env: { CI: "true" }, stdinIsTTY: false, stdoutIsTTY: false,
    ask: async () => assert.fail("The dry run must not ask for approval."),
    out,
    run: (args) => runCheck(args, out),
  });
  assert.equal(network.mock.callCount(), 0);
  assert.equal(new Set(folders).size, breakClient ? 1 : 2, lines.join("\n"));
  for (const folder of folders) await assert.rejects(lstat(folder), { code: "ENOENT" });
  const files = await readdir(evidenceRoot);
  assert.equal(files.length, 1);
  const [file] = files;
  assert.ok(file);
  assert.match(file, /^redirect-live-.*\.json$/);
  const report: unknown = JSON.parse(await readFile(join(evidenceRoot, file), "utf8"));
  return { code, report };
};

it("runs the package probe with two simulated Codex turns and refuses the invalid rule", async (t) => {
  const manifest: unknown = JSON.parse(readFileSync(pkg, "utf8"));
  assert.ok(typeof manifest === "object" && manifest !== null && "scripts" in manifest);
  assert.deepEqual(Object.entries(manifest.scripts ?? {}).find(([key]) => key === "probe:redirect"),
    ["probe:redirect", "tsx e2e/gates/redirect-live-check.ts"]);
  assert.deepEqual(await runDry(t), { code: 0, report: {
    schemaVersion: 1, mode: "dry-run", success: true,
    steps: [
      { step: "main", ok: true, model: "claude-opus-5-5", redirect: "claude-opus-5-5->codex:gpt-6.2-sol", sends: 1 },
      { step: "subagent", ok: true, model: "claude-opus-5-5", redirect: "claude-opus-5-5->codex:gpt-6.2-sol", sends: 1 },
      { step: "invalid_rule", ok: true, rule: "modelRedirects.claude-opus-5-5", sends: 0 },
    ],
  } });
});

it("requires the exact answer from the successful Agent call", async () => {
  const { childReturnedAnswer } = await probe();
  const answer = "child-answer";
  const call = { type: "tool_result", tool_use_id: "call_child", content: answer };
  const check = (block: object) => childReturnedAnswer([{ role: "user", content: [block] }], "call_child", answer);
  assert.ok(check(call));
  assert.ok(check({ ...call, content: [{ type: "text", text: answer }, { type: "text", text: "usage" }] }));
  assert.ok(!check({ ...call, is_error: true }));
  assert.ok(!check({ ...call, tool_use_id: "call_other" }));
  assert.ok(!check({ ...call, content: `The child did not return ${answer}.` }));
});

it("removes the client folder and does not claim live evidence if the client fails", async (t) => {
  assert.deepEqual(await runDry(t, true), { code: 1, report: {
    schemaVersion: 1, mode: "dry-run", success: false, steps: [{ step: "main", ok: false, sends: 0 }],
  } });
});

it("refuses live input under CI, without both TTYs, and with the wrong phrase", async () => {
  const { main } = await probe();
  const args = ["--live", "--evidence-root", "/unused"];
  const io = {
    env: {}, stdinIsTTY: true, stdoutIsTTY: true, out: () => undefined,
    ask: async () => assert.fail("The input gate must refuse before it asks."),
    run: async () => assert.fail("The input gate must refuse before it runs anything."),
  };
  assert.equal(await main(args, { ...io, env: { CI: "" } }), 2);
  assert.equal(await main(args, { ...io, stdinIsTTY: false }), 2);
  assert.equal(await main(args, { ...io, stdoutIsTTY: false }), 2);
  assert.equal(await main(args, { ...io, ask: async () => "wrong phrase" }), 2);
});
