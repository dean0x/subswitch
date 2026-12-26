import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { aliasesByProvider, loadConfig } from "../../src/config.js";
import { runDoctor } from "../../src/doctor.js";
import { MODEL_REGISTRY, buildRoutingTable, resolveModel } from "../../src/models.js";
import { err, ok } from "../../src/result.js";
import { assistant, init, mcp, result, tool } from "../fixtures/cursor-events.js";
import { routingGolden } from "../fixtures/routing-golden.js";
import { CLIENT_TOOLS, FOUND_TOOLS, searchResult } from "../fixtures/tool-search.js";
import { fakeAgy } from "../helpers/agy-fake-acp.js";
import { agyRelayFixture, agyRequest } from "../helpers/agy-relay-fixture.js";
import { cleanUp } from "../helpers/clean-up.js";
import { cliChildFolders, offlineDoctorConfig, runCliChild } from "../helpers/cli-child.js";
import { writeFakeCursorAgent } from "../helpers/cursor-fake-agent.js";
import { fixture as cursorRelay, messageOf, request, success, user } from "../helpers/cursor-leg-fixture.js";
import { mask, pin, wire } from "../helpers/golden.js";
import { noOllama } from "../helpers/ollama-doctor.js";
import { cli, launch, until } from "../helpers/relay-handover-process.js";
import { reserveTestPort } from "../helpers/test-port.js";

const pinRouting = (name: keyof typeof routingGolden, actual: string) => pin(name, actual, routingGolden[name]);
const providers = { agy: {}, cursor: { aliases: { sample: "composer-2.5" } } };
const relevant = (id: string) => id === "agy" || id === "cursor";
const catalogRow = /^  (\S+) +\d+ models |→ .* (\S+) +gen:|^  (\S+):<model-id>/;
/** Keep the rows of Cursor and agy. The column widths depend on the rows of all providers. */
const relevantRows = (text: string): string => text.split("\n").filter((line) => {
  const id = catalogRow.exec(line)?.slice(1).find((part) => part !== undefined);
  return id === undefined || relevant(id);
}).map((line) => line.replace(/ {2,}/g, "  ")).join("\n");
const load = (active: boolean) => {
  const loaded = loadConfig({ configPath: "/fixture/config.json", homeDir: "/fixture", env: {}, globalConfigPath: false,
    readFile: () => JSON.stringify({ providers: active ? providers : {} }) });
  assert.ok(loaded.ok);
  return loaded.value;
};

const cliFixture = async (t: TestContext) => {
  const folders = await cliChildFolders();
  cleanUp(t, () => rm(folders.home, { recursive: true }));
  const binaryPath = await writeFakeCursorAgent(folders.home, {
    "--version": { stdout: "2026.11.9-build Fixture account\n" },
    models: { stdout: "Available models\n\ncomposer-2.5 - Included\nclaude-opus-5-5-high - Paid\n\nTip: Fixture catalog\n" },
  });
  const options = { offlineDarwin: true, env: { NO_COLOR: "1", SUBSWITCH_TEST_CURSOR_FAKE: "1" } };
  const config = await offlineDoctorConfig({ providers: { ...providers, agy: { ...providers.agy, binaryPath: "/fixture/bin/agy" },
    cursor: { ...providers.cursor, binaryPath }, ollama: { enabled: false } } });
  await writeFile(folders.configFile, JSON.stringify(config), { mode: 0o600 });
  return { folders, config, run: (args: string[]) => runCliChild(folders, args, options) };
};

const checked = async (reply: ReturnType<typeof runCliChild>) => {
  const { code, stdout, stderr } = await reply;
  assert.equal(code, 0, stderr);
  assert.equal(stderr, "");
  return stdout;
};

const byId = z.array(z.looseObject({ id: z.string() }));
const byProvider = z.array(z.looseObject({ provider: z.string() }));
const legacy = z.looseObject({ providers: byId, models: byProvider });
const discovery = z.looseObject({ providers: byId, models: z.record(z.string(), z.unknown()) });
const picker = z.looseObject({ providers: byId, families: byProvider });
const version = /(?<="subswitchVersion":")\d+\.\d+\.\d+(?:[-+][\w.-]+)?(?=")/;
const json = (value: string): unknown => JSON.parse(value);
const scopedJson = (value: Record<string, unknown>): string => `{
${Object.entries(value).map(([key, field]) => {
  const serialized = Array.isArray(field) && field.length > 0
    ? `[\n${(field as readonly unknown[]).map((row) => `    ${JSON.stringify(row)}`).join(",\n")}\n  ]`
    : JSON.stringify(field);
  return `  ${JSON.stringify(key)}: ${serialized}`;
}).join(",\n")}
}`;

test("pins the ready banner for Cursor and agy", async (t) => {
  const { port, release } = await reserveTestPort();
  cleanUp(t, release);
  const { folders, config } = await cliFixture(t);
  await writeFile(join(folders.home, "subswitch.config.json"), JSON.stringify(config), { mode: 0o600 });
  const relay = launch(t, folders.home, cli, ["serve", "--port", String(port)], false, { mode: "foreground" });
  await until(() => relay.stderr().includes("run `subswitch doctor` to verify setup"), "No ready banner");
  const output = relay.stderr();
  const start = output.indexOf("\nsubswitch ready — ");
  assert.ok(start >= 0, "No ready heading");
  const banner = output.slice(start + 1);
  pinRouting("banner", relevantRows(mask(banner, `127.0.0.1:${port}`, "127.0.0.1:<port>", "ready port")));
});

test("pins the exact Cursor and agy routing results", () => {
  const { config } = load(true);
  const { table } = buildRoutingTable(MODEL_REGISTRY, aliasesByProvider(config), { cursorFamilies: true });
  const names = ["composer", "cursor:composer", "cursor:composer-2.5", "cursor:sample", "cursor:unlisted", "neon", "agy:neon",
    "agy:gemini-4-neon-high", "agy:sample", "agy:unlisted", "sample"];
  const routeNames = new Set([
    ...names,
    ...[...table.byQualified].filter(([, { provider }]) => relevant(provider)).map(([name]) => name),
    ...[...table.byFamily].flatMap(([name, row]) => row.kind === "unique" && relevant(row.model.provider) ? [name, `cursor:${name}`] : []),
    ...[...table.cursorAliases.keys()].map((name) => `cursor:${name}`),
  ]);
  pinRouting("routingTable", [...routeNames].map((name) => `${name}: ${JSON.stringify(resolveModel(table, name))}`).join("\n"));
});

test("pins models text and the Cursor and agy JSON catalog rows", async (t) => {
  const { folders, run } = await cliFixture(t);
  pinRouting("modelsText", relevantRows(await checked(run(["models"]))));
  const v1 = await checked(run(["models", "--json"]));
  const base = legacy.parse(json(mask(mask(v1, version, "<version>", "legacy version"),
    JSON.stringify(folders.home).slice(0, -1), '"<tmp>/subswitch-cli-child-<id>', "config home")));
  pinRouting("modelsLegacy", scopedJson({ ...base, providers: base.providers.filter(({ id }) => relevant(id)),
    models: base.models.filter(({ provider }) => relevant(provider)) }));
  const v3 = await checked(run(["models", "--json", "--schema-version", "3", "--client", "claude-code"]));
  const found = discovery.parse(json(v3));
  pinRouting("modelsDiscovery", scopedJson({ ...found, providers: found.providers.filter(({ id }) => relevant(id)),
    models: Object.fromEntries(Object.entries(found.models).filter(([id]) => relevant(id))) }));
  const v4 = await checked(run(["models", "--json", "--schema-version", "4"]));
  const rows = picker.parse(json(mask(v4, version, "<version>", "picker version")));
  pinRouting("modelsPicker", scopedJson({ ...rows, providers: rows.providers.filter(({ id }) => relevant(id)),
    families: rows.families.filter(({ provider }) => relevant(provider)) }));
});

const doctorRows = (lines: readonly string[]) =>
  lines.filter((line) => /^  (?:cursor|agy)[. ]/.test(line) || /^ +[A-G]\. /.test(line)).join("\n");

test("pins the doctor JSON rows and off text for Cursor and agy", async (t) => {
  const { folders, config, run } = await cliFixture(t);
  const read = async () => z.object({ providers: byId }).parse(json(await checked(run(["doctor", "--json"])))).providers
    .filter(({ id }) => relevant(id)).map((row) => JSON.stringify(row)).join("\n");
  pinRouting("doctorJsonOn", await read());
  const allProviders = z.record(z.string(), z.unknown()).parse(config.providers);
  await writeFile(folders.configFile, JSON.stringify({ ...config, providers: { ...allProviders,
    cursor: { enabled: false }, agy: { enabled: false } } }));
  const off = await run(["doctor"]);
  pinRouting("doctorOff", `${off.code}\n${doctorRows(off.stdout.split("\n"))}`);
  pinRouting("doctorJsonOff", await read());
});

const doctorReplies = {
  version: "2026.11.9-build Fixture account\n", status: "Logged in\n",
  models: "Available models\n\ncomposer-2.5 - Included\n\nTip: Fixture catalog\n",
};

test("pins the successful doctor rows with simulated CLIs", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "subswitch-doctor-golden-"));
  cleanUp(t, () => rm(dir, { recursive: true }));
  const fake = fakeAgy(dir);
  cleanUp(t, fake.stop);
  const loaded = load(true);
  const lines: string[] = [];
  const code = await runDoctor(loaded.config, loaded.configPath, true, {
    write: (line) => lines.push(line), readAuthFile: async () => "", listAgentFiles: async () => [], readTextFile: async () => "",
    httpGet: async () => ({ ok: true, status: 200, body: '{"name":"subswitch","version":"1.0.0"}' }),
    tlsConnect: async () => ({ kind: "reachable" }), color: false, ollama: noOllama,
    cursorRunner: ok({ binaryPath: "/fixture/bin/cursor-agent", runner: { start: ({ kind }) => {
      if (kind !== "version" && kind !== "status" && kind !== "models") return err("run_failed");
      return ok({ stdin: new PassThrough(), stdout: Readable.from([Buffer.from(doctorReplies[kind])]),
        stderr: Promise.resolve(ok(Buffer.alloc(0))), exited: Promise.resolve(ok({ code: 0, signal: null })), killGroup: () => {} });
    } } }),
    agy: { runner: fake.runner, prepareWorkspaces: async () => ok({
      create: async () => ok({ cwd: dir, bridgeName: "ssaaaaaaaaaaaaaaaa", evidencePath: dir }),
      check: async () => ok(undefined), remove: async () => ok(undefined),
    }) },
  }, loaded.configuredProviders);
  const cursorVersion = mask(doctorRows(lines), /(?<=^  cursor version: +)\d+\.\d+\.\d+$/m, "<version>", "Cursor version");
  pinRouting("doctorReady", `${code}\n${mask(cursorVersion, /(?<=^  agy version: +)\d+\.\d+\.\d+$/m, "<version>", "agy version")}`);
});

test("pins Cursor and agy route refusals", async (t) => {
  const cursor = await cursorRelay(t, {});
  pinRouting("cursorPaid", await wire(await cursor.post({ ...request("refused"), model: "cursor:claude-opus-5-5-high" })));
  pinRouting("cursorBadId", await wire(await cursor.post({ ...request("refused"), model: "cursor:unknown" })));
  const agy = await agyRelayFixture(t, {}, { initial: { enabled: false } });
  pinRouting("agyOff", await wire(await agy.post(agyRequest("refused", false))));
  agy.reload({});
  pinRouting("agyBadId", await wire(await agy.post({ ...agyRequest("refused", false), model: "agy:unknown" })));
  assert.deepEqual(cursor.forms, []);
  assert.equal(agy.starts, 0);
});

const runCall = (name: string) => ({ events: [init, tool("mcpToolCall", name, mcp(name, { name }))], hold: true });
const cursorMessage = (value: string) => mask(value, /(?<="id":"msg_cursor_)[0-9a-f]{32}(?=")/, "<id>", "message id");

test("pins Cursor text and tool event streams", async (t) => {
  const relay = await cursorRelay(t, { runs: { sample: { events: [init, assistant("sample reply"), result] }, read: runCall("alpha") } });
  pinRouting("cursorTextSse", cursorMessage(await wire(await relay.post({ ...request("sample"), stream: true }))));
  const call = cursorMessage(await wire(await relay.post({ ...request("read"), stream: true })));
  pinRouting("cursorToolSse", mask(call, /(?<="id":"toolu_)[0-9a-f]{32}(?=")/, "<id>", "tool id"));
});

test("pins the full Cursor restart input after a tool search", async (t) => {
  const restart = '{"role":"system","type":"text","text":"after search"}';
  const relay = await cursorRelay(t, { runs: { find: runCall("ToolSearch"), [restart]: success("continued") } });
  const first = { ...request("find"), tools: CLIENT_TOOLS };
  const call = await messageOf(await relay.post(first));
  const id = call.content[0]?.id;
  assert.match(id ?? "", /^toolu_[0-9a-f]{32}$/);
  assert.ok(id);
  const continued = await relay.post({ ...first, tools: FOUND_TOOLS, messages: [...first.messages,
    { role: "assistant", content: call.content }, user([searchResult(id, "WebFetch")]), { role: "system", content: "after search" }] });
  assert.equal(continued.status, 200);
  await continued.text();
  const runs = (await relay.trace()).filter(({ kind }) => kind === "-p");
  assert.equal(runs.length, 2);
  const input = runs[1]?.stdin ?? "";
  pinRouting("cursorRestart", mask(input, new RegExp(`(?<=toolu_)${id.slice("toolu_".length)}`, "g"), "<id>", "search tool id"));
});
