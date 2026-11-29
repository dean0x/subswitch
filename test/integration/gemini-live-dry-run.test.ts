import assert from "node:assert/strict";
import { lstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

it("TP-47/48: attaches to the fake Gemini route and records its cancel and cleanup", async (t) => {
  const pkg: unknown = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
  assert.ok(pkg !== null && typeof pkg === "object" && "scripts" in pkg && pkg.scripts !== null && typeof pkg.scripts === "object");
  assert.ok("probe:gemini" in pkg.scripts, "The dry-run command must exist");
  const { main, runCheck, checkEvidence } = await import("../../e2e/gates/gemini-live-check.js");
  const { GEMINI_MODELS } = await import("../../src/gemini-models.js");
  const [model, other] = GEMINI_MODELS;
  const root = await mkdtemp(join(await realpath(tmpdir()), "subswitch-gemini-evidence-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const transport = globalThis.fetch;
  let offLoopback = 0;
  const loopbackFetch: typeof fetch = async (input, init) => {
    const destination = new URL(input instanceof Request ? input.url : input);
    if (destination.hostname !== "127.0.0.1") {
      offLoopback += 1;
      throw new Error("The dry run must not leave loopback");
    }
    return transport(input, { ...init, redirect: "error" });
  };
  t.mock.method(globalThis, "fetch", loopbackFetch);
  let clientFolder: string | undefined;
  const lines: string[] = [];
  const out = (line: string) => {
    lines.push(line);
    const prefix = "Client folder: ";
    if (!line.startsWith(prefix)) return;
    clientFolder = line.slice(prefix.length);
    assert.deepEqual(readdirSync(clientFolder), ["package.json"]);
    const userConfigDir = join(clientFolder, "..", "home", ".config", "subswitch");
    assert.throws(() => lstatSync(join(userConfigDir, "config.json")), { code: "ENOENT" });
    // Without the explicit dry-run config, run-action would read this invalid fixture and fail to attach.
    mkdirSync(userConfigDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(userConfigDir, "config.json"), "not JSON", { mode: 0o600, flag: "wx" });
  };
  const code = await main(["--dry-run", "--evidence-root", root, "--models", `${model},${other}`], {
    env: { CI: "true" }, stdinIsTTY: false, stdoutIsTTY: false,
    ask: async () => assert.fail("The dry run must not prompt"), out,
    run: (args) => runCheck(args, out),
  });
  assert.equal(code, 0, lines.at(-1));
  assert.equal(offLoopback, 0);
  assert.ok(clientFolder);
  assert.throws(() => lstatSync(clientFolder ?? ""), { code: "ENOENT" });
  const dirs = await readdir(root);
  assert.equal(dirs.length, 1);
  const report: unknown = JSON.parse(await readFile(join(root, dirs[0] ?? "", "report.json"), "utf8"));
  assert.equal(checkEvidence(report), true);
  const folder = join(root, dirs[0] ?? "");
  assert.deepEqual(JSON.parse(lines.at(-1) ?? "null"), { success: true, failure: null, evidence: folder });
  assert.deepEqual(report, {
    success: true, failure: null,
    caps: { probe: { load: 1, generate: 3, output: 63, thinking: 0 },
      session: Object.fromEntries([model, other].map((id) => [id, { generate: 2, output: 64, thinking: 682 }])), total: 8, cancel: 1 },
    probes: ["stream", "json", "cancel"].map((name) => ({ name, status: "2xx", ok: true })),
    models: [model, other].map((id) => ({ model: id, dispatches: 2, toolRoundTrip: true, errorReplies: 0, statusClasses: ["2xx"], pass: true })),
    cleanupOk: true,
  });
});
