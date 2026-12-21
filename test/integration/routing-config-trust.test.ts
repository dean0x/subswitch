import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { cliChildFolders, readExecLog, runCliChild, type CliChildFolders, type CliChildOptions } from "../helpers/cli-child.js";
import { rawHttpRequest, sseHandler, startFakeUpstream, startSubswitch } from "./fake-upstreams.js";
import { lateToolNames } from "../fixtures/together/streams.js";

async function fixture() {
  const folders = await cliChildFolders();
  const userPath = join(folders.configHome, "subswitch", "config.json");
  await mkdir(join(userPath, ".."), { recursive: true });
  return { root: folders.home, userPath, folders };
}

/** These tests read the user or the project file, so SUBSWITCH_CONFIG is empty unless a test sets it. */
function run(folders: CliChildFolders, args: string[], options: CliChildOptions = {}) {
  return runCliChild(folders, args, { ...options, env: { SUBSWITCH_CONFIG: "", ...options.env } });
}

async function writeControl(root: string, port: number, value: unknown) {
  const path = join(root, ".cache", "subswitch", "actions", String(port), "control.json");
  await mkdir(join(path, ".."), { recursive: true, mode: 0o700 });
  await writeFile(path, JSON.stringify(value), { mode: 0o600 });
}

const native = ["run-action", "--client", "claude-code", "--", process.execPath, "--version"];

describe("CLI routing configuration sources", () => {
  for (const source of ["user", "explicit"] as const) {
    it(`uses the ${source} port for run-action instead of the project port`, { timeout: 15_000 }, async () => {
      const f = await fixture();
      try {
        await writeFile(f.userPath, '{"port":65533}');
        await writeFile(join(f.root, "subswitch.config.json"), '{"port":65534}');
        // Invalid metadata pins the selected port and must stop the native command.
        await writeControl(f.root, 65533, {});
        const result = await run(f.folders, native, source === "explicit" ? { env: { SUBSWITCH_CONFIG: f.userPath } } : {});
        assert.equal(result.code, 1);
        assert.match(result.stderr, /invalid_action_control_file/);
        assert.equal(result.stdout, "");
      } finally { await rm(f.root, { recursive: true, force: true }); }
    });
  }

  it("ignores the project port for run-action when the user file is absent", { timeout: 15_000 }, async () => {
    const f = await fixture();
    try {
      await writeFile(join(f.root, "subswitch.config.json"), '{"port":65534}');
      await writeControl(f.root, 65534, {});
      // run-action must start its client command here, so the preload allows only that command.
      const result = await run(f.folders, native, { allowNodeArgs: ["--version"] });
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /v\d+\./);
      assert.deepEqual(await readExecLog(f.folders), ["preload", `allowed spawn ${process.execPath}`]);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  it("TP-122: refuses a project Ollama address before the native command starts", { timeout: 15_000 }, async () => {
    const f = await fixture();
    try {
      await writeFile(f.userPath, '{"providers":{"ollama":{"address":"[::1]:11435"}}}');
      await writeFile(join(f.root, "subswitch.config.json"), '{"providers":{"ollama":{"address":"127.0.0.1:9"}}}');
      const result = await run(f.folders, native);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /providers\.ollama not allowed in project configuration/);
      assert.equal(result.stdout, "");
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  it("reports project routes before it starts a native command", { timeout: 15_000 }, async () => {
    const f = await fixture();
    try {
      await writeFile(join(f.root, "subswitch.config.json"), '{"routes":{}}');
      const result = await run(f.folders, native);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /routes.*not allowed in project configuration/);
      assert.equal(result.stdout, "");
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
});

describe("Together configuration and host trust", () => {
  const togetherProfile = {
    configVersion: 2,
    accessProfiles: { together: { provider: "together", product: "chatgpt-codex", billing: "subscription", account: "test",
      credential: { kind: "native-oauth", authFile: "/no-auth.json" } } },
    routes: { test: { clients: ["claude-code"], primary: { profile: "together", model: "fixture", effort: "low" } } },
  };
  for (const [label, file, config, error] of [
    ["a user profile and route that name together", "user", togetherProfile, /unsupported provider: together/],
    ["a project providers.together block", "project", { providers: { together: {} } }, /providers\.together not allowed in project configuration/],
  ] as const) {
    it(`refuses ${label} before it starts a native command`, { timeout: 15_000 }, async () => {
      const f = await fixture();
      try {
        await writeFile(file === "user" ? f.userPath : join(f.root, "subswitch.config.json"), JSON.stringify(config));
        const result = await run(f.folders, native);
        assert.equal(result.code, 1);
        assert.match(result.stderr, error);
        assert.equal(result.stdout, "");
      } finally { await rm(f.root, { recursive: true, force: true }); }
    });
  }

  it("refuses a foreign Host or Origin for a Together model before the key load", async (t) => {
    const together = await startFakeUpstream(sseHandler(lateToolNames));
    t.after(together.close);
    const anthropic = await startFakeUpstream((_req, res) => { res.writeHead(418); res.end(); });
    t.after(anthropic.close);
    const exec = t.mock.fn(async (): Promise<{ stdout: string }> => { throw new Error("item not found"); });
    const proxy = await startSubswitch({ anthropic: { baseUrl: anthropic.url }, providers: { together: { baseUrl: `${together.url}/v1` } } },
      { providerDeps: { together: { env: {}, platform: "darwin", exec, setTimer: () => () => {} } } });
    t.after(proxy.close);
    const body = Buffer.from(JSON.stringify({ model: "together:fixture/model", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }));
    const send = (headers: string[]) => rawHttpRequest(`${proxy.url}/v1/messages`, {
      method: "POST", rawHeaders: [...headers, "Content-Type", "application/json"], body,
    });

    for (const headers of [["Host", "foreign.invalid"], ["Host", new URL(proxy.url).host, "Origin", "https://foreign.invalid"]]) {
      assert.equal((await send(headers)).status, 403, headers.join(" "));
    }
    assert.equal(exec.mock.callCount() + together.requests.length + anthropic.requests.length, 0);

    // Control: the same request from a loopback client reaches the key load.
    assert.equal((await send([])).status, 401);
    assert.equal(exec.mock.callCount(), 1);
    assert.equal(together.requests.length + anthropic.requests.length, 0);
  });
});
