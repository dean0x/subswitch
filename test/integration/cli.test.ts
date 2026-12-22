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
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { runCli } from "../helpers/cached-cli-child.js";
import { cliChildFolders, runCliChild } from "../helpers/cli-child.js";
import { bounded, cli, deferred, get, launch, scratchHome } from "../helpers/relay-handover-process.js";
import { reserveTestPort } from "../helpers/test-port.js";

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

  it("lists restart and its two flags in the help output", async () => {
    const result = await runCli(["restart", "--help"]);
    assert.equal(result.exitCode, 0);
    assert.match(result.stdout, /^  restart +\S/m);
    assert.match(result.stdout, /^Flags \(restart\):\n      --port <n> +\S[^\n]*\n      --by <label> +\S/m);
  });

  it("refuses extra arguments, another command's flag, and duplicate labels for restart", async () => {
    await Promise.all(([
      [["extra"], /does not take positional arguments/],
      [["--detach"], /not valid for 'restart'/],
      [["--by", "first", "--by", "second"], /accepts --by only once/],
    ] as const).map(async ([args, reason]) => {
      const result = await runCli(["restart", "--port", "0", ...args]);
      assert.equal(result.exitCode, 1);
      assert.match(result.stderr, reason);
    }));
  });

  // The README's CLI reference block is the published contract for these flags.
  // Substring checks let it drift silently once already — it documented
  // --codex-model/--codex-models for a release after both were deleted.
  it("--help output is byte-identical to the README CLI reference block", async () => {
    const result = await runCli(["--help"]);
    assert.equal(result.exitCode, 0);

    const readme = await readFile(new URL("../../README.md", import.meta.url), "utf8");
    const marker = "subswitch — local subscription-routing proxy for Claude Code";
    const start = readme.indexOf("```\n" + marker);
    assert.ok(start >= 0, "README must contain a fenced CLI reference block");
    const bodyStart = start + 4;
    const end = readme.indexOf("```", bodyStart);
    assert.ok(end > bodyStart, "README CLI reference block must be closed");

    const readmeBlock = readme.slice(bodyStart, end);
    assert.equal(result.stdout, readmeBlock, "USAGE and the README CLI block must stay byte-identical");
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

describe("CLI init (non-TTY, no --yes) — fail-closed", () => {
  it("exits 1 with refusal message on stderr", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "croxy-cli-test-"));
    try {
      const result = await runCli(["init"], { cwd: tmpDir });
      assert.equal(result.exitCode, 1);
      assert.ok(
        result.stderr.includes("subswitch:") || result.stderr.includes("interactive"),
        "stderr should contain refusal message",
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("writes ZERO files on non-TTY init without --yes", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "croxy-cli-test-"));
    try {
      await runCli(["init"], { cwd: tmpDir });
      const entries = await readdir(tmpDir);
      assert.equal(entries.length, 0, "no files should be written on fail-closed refuse path");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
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
// serve --port abc → clean error, no server started (A3.20)
// ---------------------------------------------------------------------------

describe("CLI stop argument validation", { concurrency: 3 }, () => {
  for (const [args, message] of [
    [["stop", "--port", "23123", "extra"], /stop does not take positional arguments/],
    [["stop", "--port", "23123", "--by=PRIVATE INPUT"], /invalid --by/],
    [["stop", "--port", "23123", "--by=PRIVATE INPUT", "--by=ops"], /stop accepts --by only once/],
    [["stop", "--port", "65536"], /invalid --port/],
    [["stop", "--port", "23123", "--detach"], /flag '--detach' is not valid for 'stop'/],
    [["doctor", "--by=ops"], /flag '--by' is not valid for 'doctor'/],
  ] as const) {
    it(`refuses ${args.join(" ")}`, async () => {
      const result = await runCli([...args]);
      assert.equal(result.exitCode, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, message);
      assert.doesNotMatch(result.stderr, /PRIVATE INPUT/);
    });
  }
});

describe("CLI serve --port validation", () => {
  it("serve --port abc → exit 1 with clean error on stderr", async () => {
    const result = await runCli(["serve", "--port", "abc"]);
    assert.equal(result.exitCode, 1);
    assert.ok(result.stderr.includes("subswitch:"), "stderr should have subswitch: prefix");
    assert.ok(result.stderr.includes("port") || result.stderr.includes("abc"), "stderr should mention the invalid port");
  });

  it("serve --port abc → no server banner on stderr", async () => {
    const result = await runCli(["serve", "--port", "abc"]);
    // If the server had started, stderr would contain the "subswitch ready" banner
    assert.ok(!result.stderr.includes("subswitch ready"), "server should not start with invalid port");
  });

  it("serve --port 99999 → exit 1 with port range error", async () => {
    const result = await runCli(["serve", "--port", "99999"]);
    assert.equal(result.exitCode, 1);
    assert.ok(result.stderr.includes("subswitch:"), "stderr should have subswitch: prefix");
  });
});

describe("CLI serve --takeover with IPC", () => {
  for (const testCase of ["no --port", "--detach", "launchd"] as const) {
    it(`refuses ${testCase} before the relay can listen`, async (t) => {
      const home = await scratchHome(t);
      const { port, release } = await reserveTestPort();
      t.after(release);
      await writeFile(join(home, "subswitch.config.json"), JSON.stringify({ port,
        anthropic: { baseUrl: "http://127.0.0.1:9" } }), { mode: 0o600 });
      const args = ["serve", "--takeover"];
      if (testCase !== "no --port") args.push("--port", String(port));
      if (testCase === "--detach") args.push("--detach");
      const relay = launch(t, home, cli, args, true, { mode: testCase === "launchd" ? "launchd" : "foreground" });
      const ipc = deferred<"started takeover IPC">();
      relay.child.once("message", () => ipc.resolve("started takeover IPC"));

      const outcome = await bounded(Promise.race([relay.exited, ipc.promise]), "takeover did not refuse the arguments");
      assert.deepEqual(outcome, { code: 1, signal: null });
      assert.match(relay.stderr(), /subswitch: takeover requires --port and cannot use detach or launchd/);
      assert.doesNotMatch(relay.stderr(), /subswitch ready/);
      await assert.rejects(get(port), { code: "ECONNREFUSED" });
    });
  }
});

// ---------------------------------------------------------------------------
// init --dry-run → exit 0 without writing files (A2.17)
// ---------------------------------------------------------------------------

describe("CLI init --dry-run", () => {
  it("exits 0 without writing any files", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "croxy-cli-test-"));
    try {
      const result = await runCli(["init", "--dry-run"], { cwd: tmpDir });
      assert.equal(result.exitCode, 0);
      const entries = await readdir(tmpDir);
      assert.equal(entries.length, 0, "dry-run must not write any files");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("dry-run works without --yes in non-TTY (allowed because nothing is written)", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "croxy-cli-test-"));
    try {
      // Should NOT refuse even without --yes, because dry-run writes nothing
      const result = await runCli(["init", "--dry-run"], { cwd: tmpDir });
      assert.equal(result.exitCode, 0, "dry-run should exit 0 without --yes in non-TTY");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("prints planned file paths to stdout", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "croxy-cli-test-"));
    try {
      const result = await runCli(["init", "--dry-run"], { cwd: tmpDir });
      assert.ok(result.stdout.includes("subswitch.config.json"), "dry-run stdout should show config path");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
