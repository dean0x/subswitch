import assert from "node:assert/strict";
import crypto from "node:crypto";
import { chownSync, readdirSync, readFileSync, statSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { chmod, mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { TestContext } from "node:test";
import { it } from "node:test";
import { livePrivateGroup } from "../../src/binary-trust.js";
import { object } from "../../src/plain-object.js";
import { loadConfig } from "../../src/config.js";
import { DEVIN_ERRORS } from "../../src/devin-errors.js";
import { runDoctor } from "../../src/doctor.js";
import { devinRelay, ended, model, offReply, offText, toolRequest, type DevinSpawn } from "../helpers/devin-relay-fixture.js";

const message = async (response: Response, code: keyof typeof DEVIN_ERRORS) => {
  assert.equal(response.status, DEVIN_ERRORS[code].status);
  assert.equal(response.headers.get("x-should-retry"), "false");
  assert.deepEqual(object(await response.json())?.error, { type: DEVIN_ERRORS[code].type, message: DEVIN_ERRORS[code].text });
};
const healthHas = async (response: Response, on: boolean, configured = on) => {
  const rows = object(await response.json())?.providers;
  return Array.isArray(rows) && rows.some((value: unknown) => {
    const row = object(value);
    return row?.id === "devin" && row.configured === configured && row.state === (on ? "on" : "off") && row.modelCount === (on ? 7 : 0);
  });
};
/** One auto or configured tool turn: each Devin start with its arguments, environment and private folders. */
const observedStarts = async (t: TestContext, auto: boolean) => {
  const starts: object[] = [];
  const onSpawn = ({ dir, port, file, args, cwd, env }: DevinSpawn) => {
    const stable = (text: string) => text.replaceAll(dir, "<dir>").replaceAll(String(port), "<port>")
      .replace(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/g, "<id>").replace(/[0-9a-f]{32,}/g, "<hex>");
    const root = dirname(cwd);
    const folders = readdirSync(root, { recursive: true, encoding: "utf8" }).sort().map(name => {
      const entry = statSync(join(root, name));
      return [name, entry.mode & 0o777, entry.isFile() ? stable(readFileSync(join(root, name), "utf8")) : "folder"];
    });
    starts.push({ file: stable(file), args: args.map(stable), cwd: stable(cwd),
      env: Object.fromEntries(Object.entries(env).map(([key, value]) => [key, stable(value ?? "")])), folders });
  };
  const f = await devinRelay(t, { auto, scenario: "one", onSpawn });
  const reply = await f.post(toolRequest);
  assert.equal(reply.status, 200, await reply.clone().text());
  return { starts, stop: object(await reply.json())?.stop_reason };
};
const oversized = { padding: "x".repeat(1024) };

it("TP-153, TP-159, TP-170, TP-185: user opt-in serves a tool through its own bridge; other endpoints do not start Devin", async t => {
  const f = await devinRelay(t, { scenario: "one" });
  assert.ok(await healthHas(await f.health(), true));
  const big = await f.post(oversized);
  assert.equal(big.status, 413);
  assert.equal(big.headers.get("x-should-retry"), "false");
  assert.equal((await f.post({}, { count: true })).status, 200);
  assert.equal(f.commands.length, 0);
  const reply = await f.post(toolRequest);
  assert.equal(reply.status, 200, await reply.clone().text());
  assert.equal(object(await reply.json())?.stop_reason, "tool_use");
  assert.equal(f.commands.at(-1)?.args.at(-1), model);
  assert.match(f.commands.at(-1)?.file ?? "", /\/simulated-install\/bin\/devin$/u);
  assert.equal(f.order.find(event => event.startsWith("devin_") || event === "spawn"), "spawn");
  assert.ok(!f.logs.some(line => line.includes("terms_notice")));
});

it("with no Devin block, a devin: request reaches the Devin program and no reminder is logged", async t => {
  const f = await devinRelay(t, { auto: true });
  assert.ok(await healthHas(await f.health(), true, false));
  const reply = await f.post();
  assert.equal(reply.status, 200, await reply.clone().text());
  assert.equal(f.commands.at(-1)?.args.at(-1), model);
  assert.ok(!f.logs.some(line => line.includes("terms_notice")));
});

it("an auto turn has the same start arguments, tool controls, private home and workspace as a configured turn", async t => {
  // Each turn draws a new bridge name, which the tool controls hold. Fix the bytes so the two turns can be equal.
  t.mock.method(crypto, "randomBytes", (size: number) => Buffer.alloc(size, 7));
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const auto = await observedStarts(t, true);
  const configured = await observedStarts(t, false);
  assert.equal(auto.starts.length, 2);
  assert.ok(JSON.stringify(auto.starts).includes("config/devin/config.json"));
  assert.deepEqual(auto, configured);
});

for (const [code, missing] of [["binary_missing", true], ["launcher_unverified", false]] as const) {
  it(`an auto route with ${code} sends no prompt and gives the fixed error`, async t => {
    const f = await devinRelay(t, { auto: true, missing });
    if (!missing) await chmod(f.binary, 0o777);
    await message(await f.post(), code);
    assert.equal(f.commands.length, 0);
  });
}

// Only Linux CI runs the live check with the modes of umask 0002. The result depends on the groups of the host.
it("an auto route accepts group write on the program exactly when the group is private",
  { skip: process.platform !== "linux" }, async t => {
    const f = await devinRelay(t, { auto: true });
    const uid = process.getuid?.() ?? 0, gid = process.getgid?.() ?? 0;
    const bin = dirname(f.binary), helper = join(bin, "..", "libexec");
    for (const path of [join(bin, ".."), bin, helper, join(bin, "devin"), join(helper, "devin-telemetry")]) {
      chownSync(path, uid, gid);
      await chmod(path, 0o775);
    }
    const reply = await f.post();
    if (uid !== 0 && livePrivateGroup(uid)() === gid) assert.equal(reply.status, 200, await reply.clone().text());
    else await message(reply, "launcher_unverified");
  });

it("a reload turns the route off and on with no restart, and a refused candidate keeps the old state", async t => {
  const f = await devinRelay(t, { auto: true });
  const turnedOn = async () => { const reply = await f.later(); assert.equal(reply.status, 200, await reply.clone().text()); };
  await turnedOn();
  await f.writeUser({ enabled: false });
  const starts = f.commands.length;
  await offReply(await f.later());
  await offReply(await f.post(oversized));
  await f.writeUser(undefined);
  await writeFile(f.project, '{"providers":{"devin":null}}');
  await offReply(await f.later());
  assert.equal(f.commands.length, starts);
  await writeFile(f.project, '{"logLevel":"error"}');
  await turnedOn();
  await writeFile(f.project, '{"providers":{"devin":{"enabled":false}}}');
  await turnedOn();
  assert.equal(f.order.filter(event => event === "config_reload_rejected").length, 2);
  assert.ok(!f.order.includes("config_restart_required"));
});

it("a relay that starts with the route off turns it on by a reload, with no restart", async t => {
  const f = await devinRelay(t, { enabled: false });
  await offReply(await f.post());
  assert.equal(f.commands.length, 0);
  await f.writeUser({ enabled: true });
  const reply = await f.later();
  assert.equal(reply.status, 200, await reply.clone().text());
  assert.ok(f.commands.length > 0);
  assert.ok(!f.order.includes("config_restart_required"));
});

it("a change to off refuses a held chat, and its process ends at the time limit of a held call", async t => {
  // The limit is below the 2 s after which the simulated CLI drops its own tool call.
  const f = await devinRelay(t, { scenario: "one", settings: { holdTimeoutMs: 1_200 } });
  const first = await f.post(toolRequest);
  assert.equal(first.status, 200, await first.clone().text());
  const content = object(await first.json())?.content;
  assert.ok(Array.isArray(content));
  const id = content.map(block => object(block)).find(block => block?.type === "tool_use")?.id;
  assert.equal(typeof id, "string");
  const child = f.commands.at(-1)?.child, starts = f.commands.length;
  assert.ok(child);

  await f.writeUser({ enabled: false });
  await offReply(await f.later(toolRequest));
  await offReply(await f.post({ ...toolRequest, messages: [{ role: "user", content: "hello" }, { role: "assistant", content },
    { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "saved result" }] }] }));
  // The change does not stop the process of the held call at once.
  assert.equal(ended(child), false);

  for (let attempt = 0; !ended(child) && attempt < 400; attempt++) await delay(10);
  assert.ok(ended(child));
  assert.ok(f.order.includes(DEVIN_ERRORS.hold_timeout.event), f.order.join());
  assert.equal(f.commands.length, starts);
});

it("TP-43, TP-185: Devin off returns the same reply over the body window", async t => {
  const f = await devinRelay(t, { enabled: false });
  const regular = await f.post(), big = await f.post(oversized);
  assert.equal(regular.status, 400);
  assert.equal(big.status, regular.status);
  const text = await regular.text();
  assert.ok(text.includes(offText), text);
  assert.equal(await big.text(), text);
  assert.equal(f.commands.length, 0);
  assert.ok(await healthHas(await f.health(), false));
});

for (const code of ["devin_not_signed_in", "binary_missing"] as const) {
  it(`TP-42, TP-63: checks for recovery from ${code} at 30 seconds without a restart`, async t => {
    const f = await devinRelay(t, { signIn: false, missing: code === "binary_missing" });
    await message(await f.post(), code);
    const starts = f.commands.length;
    if (code === "binary_missing") await f.link();
    f.signIn();
    f.advance(29_999);
    await message(await f.post(), code);
    assert.equal(f.commands.length, starts);
    f.advance(1);
    assert.equal((await f.post()).status, 200);
  });
}

it("TP-155, TP-160: reload rejects a project Devin block, needs no restart for a notice ID and applies aliases now", async t => {
  const f = await devinRelay(t);
  assert.equal((await f.post()).status, 200);
  const starts = f.commands.length;
  const acknowledged = { enabled: true, termsNotice: "2026-12-22" };
  await f.writeUser(acknowledged);
  f.advance(1000);
  await f.health();
  assert.equal(f.commands.length, starts);
  assert.ok(!f.order.includes("config_restart_required"));
  await f.writeUser({ ...acknowledged, aliases: { sample: model } });
  f.advance(1000);
  assert.equal((await f.post({}, { id: "devin:sample" })).status, 200);
  assert.ok(!f.order.includes("config_restart_required"));
  await writeFile(f.project, '{"providers":{"devin":{"enabled":false}}}');
  assert.equal(loadConfig(f.load).ok, false);
  f.advance(1000);
  assert.equal((await f.post({}, { id: "devin:sample" })).status, 200);
  assert.ok(f.order.includes("config_reload_rejected"));
});

it("keeps a newly added Devin binary path out of the effective config until restart", async t => {
  const f = await devinRelay(t);
  assert.equal((await f.post()).status, 200);
  await f.writeUser({ enabled: true, binaryPath: join(f.state, "missing") });
  f.advance(1000);
  const { devin } = f.check().config.providers;
  assert.ok(f.order.includes("config_restart_required"));
  assert.equal(devin.binaryPath, undefined);
});

for (const [options, code] of [
  [{ unbound: true }, "controls_unavailable"],
] as const) {
  it(`TP-114: refuses an unsafe state or absent test dependency: ${Object.keys(options)[0]}`, async t => {
    const f = await devinRelay(t, options);
    await message(await f.post(), code);
    await assert.rejects(stat(f.state), { code: "ENOENT" });
    assert.equal(f.commands.length, 0);
  });
}

it("TP-114: a state folder without private access gives a fixed refusal", async t => {
  const f = await devinRelay(t);
  await mkdir(f.state);
  await chmod(f.state, 0o755);
  await message(await f.post(), "controls_unavailable");
  assert.equal(f.commands.length, 0);
});

it("TP-153: doctor accepts a Devin agent pin only when the route is on", async t => {
  const f = await devinRelay(t);
  for (const enabled of [true, false]) {
    await f.writeUser({ enabled });
    const loaded = loadConfig(f.load);
    assert.ok(loaded.ok);
    const lines: string[] = [];
    await runDoctor(loaded.value.config, f.project, true, {
      color: false, write: line => lines.push(line), readAuthFile: async () => "{}",
      httpGet: async () => ({ ok: true, status: 200, body: '{"name":"subswitch"}' }),
      tlsConnect: async () => ({ kind: "reachable" }), listAgentFiles: async () => [join(f.state, "agent.md")],
      readTextFile: async () => "---\nmodel: devin:swe\n---\n",
    });
    assert.equal(lines.some(line => line.includes('model "devin:swe"') && line.includes("provider is not configured")), !enabled);
  }
});

it("TP-15: preserves old workspaces during handover", async t => {
  const f = await devinRelay(t);
  const scope = join(f.state, "devin", String(f.port)), stale = "00000000-0000-0000-0000-000000000000";
  await mkdir(join(scope, stale), { recursive: true, mode: 0o700 });
  f.handover();
  assert.equal((await f.post()).status, 200);
  assert.ok((await readdir(scope)).includes(stale));
});
