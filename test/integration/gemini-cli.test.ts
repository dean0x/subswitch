/**
 * Gemini through the CLI child. The serve banner has no terms notice. A Gemini request
 * starts the Keychain read only for a valid request when Gemini is not off. The models commands list the twelve Gemini
 * ids. Doctor probes Gemini only with the block and does not stat the Keychain file.
 * Each child has fresh HOME and XDG folders.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { cliChildFolders, offlineDoctorConfig, readExecLog, runCliChild } from "../helpers/cli-child.js";
import { startRelayChild } from "../helpers/relay-child.js";
import { GEMINI_TEST_MODEL, geminiTestProvider } from "../fixtures/gemini.js";

const geminiNotice = /Google's terms\s+do not allow third-party tools/;

describe("CLI Gemini surfaces", () => {
  for (const [state, gemini] of [["auto", undefined], ["off", { enabled: false }], ["configured", geminiTestProvider]] as const) {
    it(`serve omits the Gemini terms notice and reads Keychain only on a valid request (${state})`, async (t) => {
      const config = await offlineDoctorConfig(gemini === undefined ? {} : { providers: { gemini } });
      const relay = await startRelayChild({ config, offlineDarwin: true, env: { SUBSWITCH_LIMIT_RECORDING: "0" } });
      t.after(relay.cleanup);
      await relay.waitFor("to verify setup");
      const banner = relay.stderr;
      assert.match(banner, /subswitch ready/);
      assert.match(banner, /gemini\s+12 models/);
      assert.doesNotMatch(banner, geminiNotice);
      assert.deepEqual(await readExecLog(relay.folders), ["preload"], "serve must not start an exec before the request");
      const reply = await fetch(`http://127.0.0.1:${relay.port}/v1/messages`, {
        method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(5_000),
        body: JSON.stringify({ model: state === "configured" ? GEMINI_TEST_MODEL : "carbon", max_tokens: 16, messages: [{ role: "user", content: "hello" }] }),
      });
      const active = state !== "off";
      assert.equal(reply.status, active ? 503 : 400);
      assert.match(await reply.text(), active ? /Subswitch could not read from Keychain/ : /Gemini is not turned on/);
      assert.deepEqual(await readExecLog(relay.folders), active ? ["preload", "execFile /usr/bin/security"] : ["preload"]);
    });
  }

  it("reports the twelve Gemini models in text and JSON", async (t) => {
    const folders = await cliChildFolders();
    t.after(() => rm(folders.home, { recursive: true, force: true }));
    await writeFile(folders.configFile, "{}");
    const text = await runCliChild(folders, ["models"], { offlineDarwin: true });
    assert.equal(text.code, 0);
    assert.equal(text.stdout.split("\n").filter(line => /gemini-4-.*\s+gemini\s/.test(line)).length, 12);
    const json = await runCliChild(folders, ["models", "--json"], { offlineDarwin: true });
    assert.ok(!(await readExecLog(folders)).some(line => line.startsWith("execFile")));
    assert.equal(json.code, 0);
    const rows: { providers: { id: string }[]; models: { provider: string }[] } = JSON.parse(json.stdout);
    assert.ok(rows.providers.some(({ id }) => id === "gemini"));
    assert.equal(rows.models.filter(({ provider }) => provider === "gemini").length, 12);
    assert.doesNotMatch(text.stdout + text.stderr, geminiNotice);
    assert.doesNotMatch(json.stdout + json.stderr, geminiNotice);
  });

  it("probes Gemini only with the block and does not stat the Keychain file", async (t) => {
    for (const active of [false, true]) {
      const folders = await cliChildFolders();
      t.after(() => rm(folders.home, { recursive: true, force: true }));
      const keychains = join(folders.home, "Library", "Keychains");
      const fixture = join(keychains, "fixture-codex.json");
      const config = await offlineDoctorConfig(active ? { providers: {
        gemini: {}, codex: { baseUrl: "http://127.0.0.1:9", authFile: fixture },
      } } : {});
      await writeFile(folders.configFile, JSON.stringify(config));
      const result = await runCliChild(folders, ["doctor"], { recordFsUnder: keychains, offlineDarwin: true });
      const log = await readExecLog(folders);
      assert.doesNotMatch(result.stdout + result.stderr, geminiNotice);
      assert.match(result.stdout, active ? /gemini auth:\s+UNAVAILABLE/ : /gemini auth:\s+not configured/);
      assert.equal(log.filter((line) => line === "execFile /usr/bin/security").length, active ? 2 : 1,
        "Together probes once independently of Gemini");
      const fileCalls = log.filter((line) => line.startsWith("fs"));
      assert.ok(fileCalls.every((line) => line.endsWith(` ${fixture}`)));
      assert.equal(fileCalls.length > 0, active, "the configured Codex path proves the recorder sees file calls");
    }
  });
});
