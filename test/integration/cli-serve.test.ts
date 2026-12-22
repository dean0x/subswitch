/** Integration tests for serve commands that the CLI refuses before the relay can listen. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCli } from "../helpers/cached-cli-child.js";
import { bounded, cli, deferred, get, launch, scratchHome } from "../helpers/relay-handover-process.js";
import { reserveTestPort } from "../helpers/test-port.js";

// ---------------------------------------------------------------------------
// serve --port abc → clean error, no server started (A3.20)
// ---------------------------------------------------------------------------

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
