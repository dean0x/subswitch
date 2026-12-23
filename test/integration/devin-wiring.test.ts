import assert from "node:assert/strict";
import { chmod, mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import { object } from "../../src/plain-object.js";
import { loadConfig } from "../../src/config.js";
import { DEVIN_TERMS_NOTICE_ID } from "../../src/devin-contract.js";
import { DEVIN_ERRORS } from "../../src/devin-errors.js";
import { runDoctor } from "../../src/doctor.js";
import { devinRelay, model, toolRequest } from "../helpers/devin-relay-fixture.js";

const message = async (response: Response, code: keyof typeof DEVIN_ERRORS) => {
  assert.equal(response.status, DEVIN_ERRORS[code].status);
  assert.equal(response.headers.get("x-should-retry"), "false");
  assert.deepEqual(object(await response.json())?.error, { type: DEVIN_ERRORS[code].type, message: DEVIN_ERRORS[code].text });
};
const healthHas = async (response: Response, on: boolean) => {
  const rows = object(await response.json())?.providers;
  return Array.isArray(rows) && rows.some((value: unknown) => {
    const row = object(value);
    return row?.id === "devin" && row.configured === on && row.state === (on ? "on" : "off") && row.modelCount === (on ? 7 : 0);
  });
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
  assert.equal(f.order.find(event => event.startsWith("devin_") || event === "spawn"), "devin_terms_notice_missing");
  assert.equal(f.logs.filter(line => line.includes("event=devin_terms_notice_missing")).length, 1);
});

it("TP-43, TP-185: Devin off returns the same reply over the body window", async t => {
  const f = await devinRelay(t, { enabled: false });
  const regular = await f.post(), big = await f.post(oversized);
  assert.equal(regular.status, 400);
  assert.equal(big.status, regular.status);
  const text = await regular.text();
  assert.match(text, /Devin is not turned on\. Run `subswitch login devin`\./u);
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

it("TP-155, TP-159, TP-160: reload rejects project opt-in and applies terms and aliases now", async t => {
  const f = await devinRelay(t);
  assert.equal((await f.post()).status, 200);
  const starts = f.commands.length;
  const acknowledged = { enabled: true, termsNotice: DEVIN_TERMS_NOTICE_ID };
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
  await writeFile(f.project, '{"logLevel":"error"}');
  for (const enabled of [false, true]) {
    await f.writeUser({ enabled, ...(enabled ? {} : { termsNotice: DEVIN_TERMS_NOTICE_ID }) });
    f.advance(1000);
    await f.health();
  }
  assert.equal(f.order.filter(event => event === "devin_terms_notice_missing").length, 2);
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
  [{ repository: true }, "state_in_repository"], [{ unbound: true }, "controls_unavailable"],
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
