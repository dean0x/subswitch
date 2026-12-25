import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { after, it } from "node:test";
import { readExecLog } from "../helpers/cli-child.js";
import {
  checkPrivate, commandHomes, installedCommand, listed, LOGIN, loginUrl, modelRows, MODELS_PREFIX, PRIVATE, privateSignIn, startCommand,
} from "../helpers/cursor-command.js";
import { installCursorServe } from "../helpers/cursor-fake-sdk.js";
import { HOST_KEY, STORED_KEY } from "../helpers/cursor-host-child.js";

const install = installCursorServe();
after(() => install.remove());
const commandHome = commandHomes(install);

const PLAN = "  The Cursor account list does not show what your plan includes.";

it("models offers only known versions of the account list, by billing group, with one plan sentence", async (t) => {
  const { folders, cursor, signIn, configure, hosts, run, checkGone } = await commandHome(t, {});
  await signIn();
  const all = listed("unknown-model", "claude-opus-5-5", "grok-4.7", "composer-2.5", "gpt-6.3-astra", "grok-4.7-high");
  const paidOnly = listed("claude-opus-5-5");
  const pool = "base pool: cursor:composer-2.5, cursor:grok-4.7";
  for (const [models, changed, text] of [
    [all, {}, `base pool only; ${pool}`],
    [all, { allowPaidModels: true }, `paid models allowed; ${pool}; paid: cursor:claude-opus-5-5, cursor:gpt-6.3-astra (can incur charges)`],
    [paidOnly, { allowPaidModels: true }, "paid models allowed; paid: cursor:claude-opus-5-5 (can incur charges)"],
    [paidOnly, {}, "base pool only; no eligible models listed"],
    [listed(), {}, "base pool only; no eligible models listed"],
  ] as const) {
    install.configure({ models });
    await configure(changed);
    const result = await run(["models"]);
    assert.deepEqual([result.code, result.stderr], [0, ""]);
    assert.deepEqual(modelRows(result.stdout), [MODELS_PREFIX + text, PLAN]);
    checkGone();
    checkPrivate(folders, [STORED_KEY, "unknown-model"], result.stdout);
  }
  assert.equal(hosts(), 5);
  assert.equal(cursor.calls().filter((kind) => kind === "models").length, 5);
});

it("models keeps its exit code and gives one fixed row for a list that did not come", async (t) => {
  const { folders, signIn, hosts, run, checkGone } = await commandHome(t, {});
  const signedOut = await run(["models"]);
  assert.deepEqual([signedOut.code, modelRows(signedOut.stdout), hosts()],
    [0, [MODELS_PREFIX + "base pool only; model list unknown: Subswitch has no valid Cursor sign-in. Run `subswitch login cursor`, or set CURSOR_API_KEY."], 0]);
  await signIn();
  for (const [name, text] of [["AuthenticationError", /subswitch login cursor/], ["NetworkError", /./], ["RateLimitError", /./], ["Error", /./]] as const) {
    install.configure({ modelsFail: { name }, errorText: PRIVATE.error });
    const result = await run(["models"]);
    assert.deepEqual([result.code, result.stderr], [0, ""]);
    const [row = "", ...rest] = modelRows(result.stdout);
    assert.deepEqual(rest, []);
    assert.ok(row.startsWith(MODELS_PREFIX + "base pool only; model list unknown: "));
    assert.match(row, text);
    checkGone();
    checkPrivate(folders, [STORED_KEY], result.stdout);
  }
});

it("doctor --json and models --json start no host and load no SDK, also with a sign-in", async (t) => {
  install.configure({ models: listed("grok-4.7") });
  const { folders, cursor, signIn, hosts, run } = await commandHome(t, {});
  const cursorOf = async (env: Readonly<Record<string, string>> = {}) => {
    const result = await run(["doctor", "--json"], env);
    assert.deepEqual([result.code, result.stderr], [0, ""]);
    checkPrivate(folders, [STORED_KEY, HOST_KEY, "marker key"], result.stdout);
    const { schema, providers } = JSON.parse(result.stdout) as { schema: number; providers: readonly { id: string }[] };
    assert.equal(schema, 1);
    return providers.find(({ id }) => id === "cursor");
  };
  const row = (state: string) => ({ id: "cursor", enabled: true, state, expiresAt: null, renewable: false, sdk: "present" });
  assert.deepEqual(await cursorOf(), row("signed_out"));
  assert.deepEqual(await cursorOf({ CURSOR_API_KEY: HOST_KEY }), row("signed_in"));
  assert.ok(!existsSync(cursor.root));
  await signIn();
  await writeFile(folders.execLog, "");
  assert.deepEqual(await cursorOf(), row("signed_in"));
  const calls = await readExecLog(folders);
  // One check of the directory entry, and no read of the file.
  assert.deepEqual(calls.filter((line) => line.includes(cursor.authFile)), [`fs.lstatSync ${cursor.authFile}`]);
  assert.ok(!calls.some((line) => line.includes("spawn ")));
  assert.deepEqual(await cursorOf({ CURSOR_API_KEY: "marker key" }), row("unknown"));
  assert.equal((await run(["models", "--json"])).code, 0);
  assert.deepEqual([hosts(), cursor.calls()], [0, []]);
});

it("a command leaves the host and the store of another command alone", async (t) => {
  install.configure({ stored: privateSignIn(), loginUrl, loginWaits: true, models: listed("grok-4.7") });
  const { folders, cursor, signIn, run, checkGone } = await commandHome(t, {});
  await signIn();
  const login = startCommand(t, folders, LOGIN, installedCommand(install));
  await login.waitFor("Press Ctrl+C to stop.");
  const stores = cursor.stores();
  assert.equal(stores.length, 1);
  for (const command of ["doctor", "models"]) {
    await run([command]);
    assert.deepEqual(cursor.stores(), stores);
  }
  assert.equal(login.child.exitCode, null);
  login.child.kill("SIGINT");
  assert.deepEqual(await login.end(), [130, null]);
  checkGone();
});

for (const command of ["doctor", "models"]) {
  it(`${command} stops its host after Ctrl+C, SIGTERM and a closed terminal`, async (t) => {
    install.configure({ slowImport: true });
    const { folders, cursor, signIn, hosts, checkGone } = await commandHome(t, {});
    await signIn();
    for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) {
      const before = hosts();
      const running = startCommand(t, folders, [command], installedCommand(install));
      await running.until("a host with its store", () => hosts() > before && cursor.stores().length === 1);
      running.child.kill(signal);
      assert.deepEqual(await running.end(), [code, null]);
      assert.equal(hosts(), before + 1);
      checkGone();
    }
  });
}
