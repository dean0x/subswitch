/**
 * Integration tests for the CLI entry point.
 *
 * Each test starts the CLI through the shared CLI-child helper and checks exit
 * code + stdout/stderr. Tests are bounded with a 10 s timeout. [F9/F26]
 *
 * Important constraints:
 * - Spawned processes have no TTY (piped I/O), so init without --yes triggers
 *   the fail-closed "refuse" path — this is what we test.
 * - We never assert that doctor exits 0 (avoids PF-006 pattern).
 * - Each child gets fresh HOME and XDG folders and the exec-deny preload. These tests
 *   check the project and user files, so SUBSWITCH_CONFIG is empty: the user file is
 *   in the fresh folder.
 * - A CLI start is slow on CI, so the groups run three at a time. Equal runs share one start.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { runCli } from "../helpers/cached-cli-child.js";
import { cliChildFolders, runCliChild } from "../helpers/cli-child.js";

describe("CLI", { concurrency: 3 }, () => {
  it("includes the Claude model for a named rule in the schema 1 contract", async (t) => {
    const folders = await cliChildFolders();
    t.after(() => rm(folders.home, { recursive: true, force: true }));
    await writeFile(folders.configFile, JSON.stringify({ modelRedirects: {
      review: { primary: "anthropic", claudeModel: "claude-opus-5-5", fallbacks: [{ target: "codex:sol" }] },
    } }));

    const result = await runCliChild(folders, ["models", "--json"]);
    assert.equal(result.code, 0, result.stderr);
    const parsed = z.record(z.string(), z.unknown()).parse(JSON.parse(result.stdout));
    assert.deepEqual([parsed["schemaVersion"], parsed["modelRedirects"]], [1, [
      { source: "review", kind: "primary", claudeModel: "claude-opus-5-5", enabled: true, triggers: ["limit"],
        targets: [{ provider: "codex", id: "gpt-6.2-sol", metered: false }], status: "on", reason: "ok" },
    ]]);
  });

  // ---------------------------------------------------------------------------
  // --help / --version → exit 0
  // ---------------------------------------------------------------------------

  describe("CLI --help", () => {
    it("exits 0 and prints usage to stdout", async () => {
      const result = await runCli(["--help"]);
      assert.equal(result.exitCode, 0, result.stderr);
      assert.ok(result.stdout.includes("Usage:"), "stdout should contain 'Usage:'");
      assert.ok(result.stdout.includes("subswitch"), "stdout should mention subswitch");
    });

    it("--help output contains Examples section", async () => {
      const result = await runCli(["--help"]);
      assert.equal(result.exitCode, 0);
      assert.ok(result.stdout.includes("Examples:"), "USAGE should have Examples section");
    });

    it("--help output contains Environment section", async () => {
      const result = await runCli(["--help"]);
      assert.equal(result.exitCode, 0);
      assert.ok(result.stdout.includes("Environment:"), "USAGE should have Environment section");
    });

    it("--help output mentions NO_COLOR and FORCE_COLOR", async () => {
      const result = await runCli(["--help"]);
      assert.ok(result.stdout.includes("NO_COLOR"), "USAGE should document NO_COLOR");
      assert.ok(result.stdout.includes("FORCE_COLOR"), "USAGE should document FORCE_COLOR");
    });

    it("--help output lists the models command", async () => {
      const result = await runCli(["--help"]);
      assert.equal(result.exitCode, 0);
      assert.ok(result.stdout.includes("models"), "help output must mention the models command");
    });

    // The CLI reference block of docs/cli.md is the published contract for these flags.
    // Substring checks let it drift silently once already — it documented
    // --codex-model/--codex-models for a release after both were deleted.
    it("--help output is byte-identical to the CLI reference block of docs/cli.md", async () => {
      const result = await runCli(["--help"]);
      assert.equal(result.exitCode, 0);

      const page = await readFile(new URL("../../docs/cli.md", import.meta.url), "utf8");
      const marker = "subswitch — local subscription-routing proxy for Claude Code";
      const start = page.indexOf("```\n" + marker);
      assert.ok(start >= 0, "docs/cli.md must contain a fenced CLI reference block");
      const bodyStart = start + 4;
      const end = page.indexOf("```", bodyStart);
      assert.ok(end > bodyStart, "The CLI reference block of docs/cli.md must be closed");

      const pageBlock = page.slice(bodyStart, end);
      assert.equal(result.stdout, pageBlock, "USAGE and the CLI block of docs/cli.md must stay byte-identical");
      assert.match(result.stdout, /^      --detach +\S/m);
      assert.match(result.stdout, /^  stop +\S/m);
      assert.match(result.stdout, /^Flags \(stop\):\n      --port <n> +\S[^\n]*\n      --by <label> +\S/m);
      assert.match(result.stdout, /^  service install +\S/m);
      assert.match(result.stdout, /^  service uninstall +\S/m);
      assert.match(result.stdout, /^Flags \(service install\):\n      --port <n> +\S[^\n]*\n      --config <path> +\S/m);
    });
  });

  describe("CLI --version", () => {
    it("exits 0 and prints a version string to stdout", async () => {
      const result = await runCli(["--version"]);
      assert.equal(result.exitCode, 0);
      assert.ok(result.stdout.trim().length > 0, "stdout should not be empty");
      // Version should look like x.y.z or contain a number
      assert.ok(/\d/.test(result.stdout), "version output should contain a number");
    });
  });

  // ---------------------------------------------------------------------------
  // Unknown flag → clean subswitch: prefixed error, no stack trace
  // ---------------------------------------------------------------------------

  describe("CLI unknown flag", () => {
    it("--nope → exit 1 with subswitch: prefix on stderr", async () => {
      const result = await runCli(["--nope"]);
      assert.equal(result.exitCode, 1);
      assert.ok(result.stderr.includes("subswitch:"), "stderr should have 'subswitch:' prefix");
    });

    it("--nope → no stack trace in stderr", async () => {
      const result = await runCli(["--nope"]);
      assert.ok(
        !result.stderr.includes("at ") || !result.stderr.includes(".ts:"),
        "stderr should not contain a TypeScript stack trace",
      );
    });

    it("--nope → stderr contains the flag name", async () => {
      const result = await runCli(["--nope"]);
      assert.ok(result.stderr.includes("nope") || result.stderr.includes("unknown"), "stderr should mention the unknown flag");
    });
  });

  // ---------------------------------------------------------------------------
  // init non-TTY without --yes → exit 1 + refusal + ZERO files
  // ---------------------------------------------------------------------------

  it("init without --yes on a non-TTY exits 1 with a refusal and writes ZERO files", async (t) => {
    const tmpDir = await mkdtemp(join(tmpdir(), "croxy-cli-test-"));
    t.after(() => rm(tmpDir, { recursive: true, force: true }));
    const result = await runCli(["init"], { cwd: tmpDir });
    assert.equal(result.exitCode, 1);
    assert.ok(
      result.stderr.includes("subswitch:") || result.stderr.includes("interactive"),
      "stderr should contain refusal message",
    );
    const entries = await readdir(tmpDir);
    assert.equal(entries.length, 0, "no files should be written on fail-closed refuse path");
  });

  // ---------------------------------------------------------------------------
  // Per-command flag validation: misapplied flags → error (A3.19)
  // ---------------------------------------------------------------------------

  describe("CLI per-command flag validation", () => {
    it("doctor --verbose → exit 1 with error mentioning the flag", async () => {
      const result = await runCli(["doctor", "--verbose"]);
      assert.equal(result.exitCode, 1);
      assert.ok(
        result.stderr.includes("verbose") || result.stderr.includes("subswitch:"),
        "stderr should mention the misapplied flag or be a subswitch error",
      );
    });

    it("doctor --verbose → no stack trace", async () => {
      const result = await runCli(["doctor", "--verbose"]);
      assert.ok(
        !result.stderr.includes("at ") || !result.stderr.includes(".ts:"),
        "should not print a stack trace for misapplied flag",
      );
    });
  });

  // ---------------------------------------------------------------------------
  // init --dry-run → exit 0 without writing files (A2.17)
  // ---------------------------------------------------------------------------

  it("init --dry-run without --yes on a non-TTY exits 0, prints the planned paths and writes no files", async (t) => {
    const tmpDir = await mkdtemp(join(tmpdir(), "croxy-cli-test-"));
    t.after(() => rm(tmpDir, { recursive: true, force: true }));
    // Should NOT refuse even without --yes, because dry-run writes nothing
    const result = await runCli(["init", "--dry-run"], { cwd: tmpDir });
    assert.equal(result.exitCode, 0, "dry-run should exit 0 without --yes in non-TTY");
    assert.ok(result.stdout.includes("subswitch.config.json"), "dry-run stdout should show config path");
    const entries = await readdir(tmpDir);
    assert.equal(entries.length, 0, "dry-run must not write any files");
  });
});
