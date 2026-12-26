import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { it, type TestContext } from "node:test";
import { z } from "zod";
import { GEMINI_ROUTE_REMOVED_TEXT } from "../../src/provider-opt-in.js";
import { cliChildFolders, offlineDoctorConfig, readExecLog, runCliChild, type CliChildFolders } from "../helpers/cli-child.js";
import { startRelayChild, type RelayChild } from "../helpers/relay-child.js";

// The serve child must listen on loopback. Refuse its outbound calls, not listen().
const refuseOutbound = `data:text/javascript,${encodeURIComponent(`
  import { appendFileSync } from "node:fs";
  import { Socket } from "node:net";
  const deny = (call) => {
    appendFileSync(process.env.SUBSWITCH_TEST_EXEC_LOG, "network " + call + "\\n");
    throw new Error("Outbound calls are disabled in this test process");
  };
  Socket.prototype.connect = () => deny("connect");
  globalThis.fetch = async () => deny("fetch");
`)}`;

const launch = async (t: TestContext, gemini?: Readonly<Record<string, unknown>>): Promise<RelayChild> => {
  const relay = await startRelayChild({
    config: {
      providers: { ollama: { enabled: false }, ...(gemini === undefined ? {} : { gemini }) },
      anthropic: { baseUrl: "http://127.0.0.1:9" },
      limits: { maxBufferedBodyBytes: 256 },
    },
    env: { NO_COLOR: "1", SUBSWITCH_LIMIT_RECORDING: "0" },
    extraImport: refuseOutbound,
    offlineDarwin: true,
  });
  t.after(relay.cleanup);
  await relay.waitFor("run `subswitch doctor`");
  return relay;
};

const post = (relay: RelayChild, path: string, model: string, content: string) =>
  fetch(`http://127.0.0.1:${relay.port}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, max_tokens: 16, messages: [{ role: "user", content }] }),
    signal: AbortSignal.timeout(5_000),
  });

const assertRemoved = async (relay: RelayChild, model: string, content = "Hello") => {
  const expected = JSON.stringify({
    type: "error", error: { type: "invalid_request_error", message: GEMINI_ROUTE_REMOVED_TEXT },
  });
  for (const path of ["/v1/messages", "/v1/messages/count_tokens"]) {
    const reply = await post(relay, path, model, content);
    assert.equal(reply.status, 400, `${path}: ${model}`);
    assert.equal(await reply.text(), expected, `${path}: ${model}`);
  }
};

const keychainsPath = ({ home }: CliChildFolders) => join(home, "Library", "Keychains");

const diagnostics = async (folders: CliChildFolders, args: string[]) => {
  const keychains = keychainsPath(folders);
  const before = (await readExecLog(folders)).length;
  const result = await runCliChild(folders, args, {
    offlineDarwin: true,
    recordFsUnder: keychains,
    // A PATH folder that does not exist: doctor can not find a program of this machine.
    env: { NO_COLOR: "1", SUBSWITCH_TEST_DOCTOR_JSON: "darwin", PATH: join(folders.home, "no-programs") },
  });
  const calls = (await readExecLog(folders)).slice(before);
  assert.ok(calls.includes("preload"), `Install the call recorder for ${args.join(" ")}`);
  const fileCalls = calls.filter(line => {
    if (!/^fs(?:\/promises)?\./.test(line)) return false;
    const path = line.slice(line.indexOf(" ") + 1);
    return path === keychains || path.startsWith(keychains + sep);
  });
  return { ...result, calls: calls.filter(line => /^(?:exec|spawn|fork|keychain|network|tls\.)/.test(line)), fileCalls };
};

it("records a doctor file call to the Codex fixture under Keychains", async (t) => {
  const folders = await cliChildFolders();
  t.after(() => rm(folders.home, { recursive: true, force: true }));
  const keychains = keychainsPath(folders);
  const fixture = join(keychains, "fixture-codex.json");
  await mkdir(keychains, { recursive: true });
  await writeFile(fixture, "{}", { mode: 0o600 });
  const config = await offlineDoctorConfig({ providers: {
    codex: { baseUrl: "http://127.0.0.1:9/backend-api/codex", authFile: fixture },
  } });
  await writeFile(folders.configFile, JSON.stringify(config));
  await writeFile(folders.execLog, "", { mode: 0o600 });

  const control = await diagnostics(folders, ["doctor"]);
  assert.ok(control.fileCalls.some(line => line.endsWith(` ${fixture}`)), "Record the Codex fixture file call");
});

const doctorReport = z.object({ providers: z.array(z.strictObject({
  id: z.string(), enabled: z.boolean(), state: z.string(), expiresAt: z.string().nullable(), renewable: z.boolean(),
  program: z.string().nullable().optional(),
})) });

const blockForms = [
  ["TP-2", "absent", undefined],
  ["TP-3", "empty", {}],
  ["TP-4", "enabled true", { enabled: true }],
  ["TP-5", "enabled false", { enabled: false }],
] as const;

for (const [tp, label, block] of blockForms) {
  it(`${tp}: no Gemini Keychain or network call when the block is ${label}`, async (t) => {
    const relay = await launch(t, block);
    assert.match(relay.stderr, /^  gemini\s+0 models\s+\(removed\)/m);
    assert.deepEqual(await readExecLog(relay.folders), ["preload"], "serve must not make an outbound call");
    await assertRemoved(relay, "gemini:neon");
    assert.deepEqual(await readExecLog(relay.folders), ["preload"], "Gemini requests must not make an outbound call");

    const doctor = await diagnostics(relay.folders, ["doctor"]);
    assert.match(doctor.stdout, /^  gemini auth:\s+removed$/m);
    // Text doctor checks the relay, default TLS hosts and the Together Keychain slot.
    assert.deepEqual(doctor.calls.sort(), ["execFile /usr/bin/security",
      'keychain ["find-generic-password","-s","Subswitch Together API key","-a","subswitch","-w"]',
      "network connect", "tls.connect", "tls.connect", "tls.connect"]);

    const json = await diagnostics(relay.folders, ["doctor", "--json"]);
    assert.equal(json.code, 0, json.stderr);
    assert.deepEqual(doctorReport.parse(JSON.parse(json.stdout)).providers.find(row => row.id === "gemini"),
      { id: "gemini", enabled: false, state: "removed", expiresAt: null, renewable: false });
    // The Cursor and Z.ai presence probes prove that the darwin child records a real Keychain call attempt.
    const login = join(keychainsPath(relay.folders), "login.keychain-db");
    assert.deepEqual(json.calls.sort(), ["execFile /usr/bin/security", "execFile /usr/bin/security",
      `keychain ${JSON.stringify(["find-generic-password", "-s", "Subswitch Z.ai Coding Plan key", "-a", "subswitch"])}`,
      `keychain ${JSON.stringify(["find-generic-password", "-s", "cursor-access-token", "-a", "cursor-user", login])}`]);
    assert.deepEqual({ text: doctor.fileCalls, json: json.fileCalls }, { text: [], json: [] },
      "Doctor must not directly access Keychain files");

    const models = await diagnostics(relay.folders, ["models"]);
    assert.equal(models.code, 0, models.stderr);
    assert.match(models.stdout, /^\s*neon\s+→\s+gemini-4-neon\s+gemini\s+gen:\S*\s+removed\s+\(derived\)$/m);
    assert.deepEqual(models.calls, []);
  });
}

it("TP-9, TP-10, TP-12, TP-13, TP-14: legacy names and over-window requests get the same local reply", async (t) => {
  const relay = await launch(t, { aliases: { "legacy-neon": "gemini-4-neon" } });
  assert.equal(GEMINI_ROUTE_REMOVED_TEXT, "The Gemini route was removed. Subswitch no longer sends the agy sign-in. Use an agy: model with the agy route.");
  for (const model of ["gemini:carbon", "gemini-4-neon-high", "hydrogen", "neon", "carbon", "legacy-neon", "gemini:unlisted"]) {
    await assertRemoved(relay, model);
  }
  for (const model of ["gemini:carbon", "gemini:unlisted"]) await assertRemoved(relay, model, "x".repeat(400));
  assert.deepEqual(await readExecLog(relay.folders), ["preload"]);

  // A Claude request proves that this relay records and refuses outbound network calls.
  const control = await post(relay, "/v1/messages", "claude-opus-5-5", "Hello");
  await control.arrayBuffer();
  assert.equal(control.ok, false, "The network control must not reach its upstream");
  assert.ok((await readExecLog(relay.folders)).includes("network connect"), "Record the refused Claude connection");
});
