import assert from "node:assert/strict";
import { lstatSync, readFileSync, readdirSync, realpathSync, renameSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { it, type TestContext } from "node:test";
import { CapLedger, cappedClaudeForwarder, checkEvidence, main, runCheck } from "../../e2e/gates/kimi-live-check.js";
import { createAnthropicForwarder } from "../../src/anthropic-passthrough.js";
import { noopLogger } from "../../src/logger.js";
import { isPlainObject } from "../../src/plain-object.js";

const evidenceRoot = async (t: TestContext): Promise<string> => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "subswitch-kimi-evidence-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
};

const runDry = async (t: TestContext, root: string, onClientFolder?: (folder: string) => void, model?: string) => {
  const temp = join(root, "tmp");
  const evidence = join(root, "evidence");
  await mkdir(temp);
  await mkdir(evidence);
  const previousTemp = process.env["TMPDIR"];
  process.env["TMPDIR"] = temp;
  t.after(() => {
    if (previousTemp === undefined) delete process.env["TMPDIR"];
    else process.env["TMPDIR"] = previousTemp;
  });

  const fetchReal = globalThis.fetch;
  let refused = 0;
  const toolChoices: unknown[] = [];
  const loopbackFetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== "127.0.0.1") {
      refused += 1;
      throw new Error("The dry run must use only the loopback host.");
    }
    if (url.pathname === "/v1/messages" && typeof init?.body === "string") {
      const body: unknown = JSON.parse(init.body);
      if (isPlainObject(body) && body["tool_choice"] !== undefined) toolChoices.push(body["tool_choice"]);
    }
    return fetchReal(input, { ...init, redirect: "error" });
  };
  t.mock.method(globalThis, "fetch", loopbackFetch);
  const lines: string[] = [];
  const prefix = "Client folder: ";
  let clientFolder: string | undefined;
  const out = (line: string) => {
    lines.push(line);
    if (!line.startsWith(prefix)) return;
    clientFolder = realpathSync(line.slice(prefix.length));
    assert.ok(clientFolder.startsWith(`${temp}${sep}`), "The client folder must be below the temporary root.");
    onClientFolder?.(clientFolder);
  };
  const code = await main(["--dry-run", "--evidence-root", evidence, ...(model === undefined ? [] : ["--model", model])], {
    env: { CI: "true" }, stdinIsTTY: false, stdoutIsTTY: false,
    ask: async () => assert.fail("The dry run must not ask for the live phrase."),
    out, run: (args) => runCheck(args, out),
  });
  assert.equal(refused, 0, "The dry run must not attempt a request off the loopback host.");
  return { code, evidence, lines, clientFolder, toolChoices };
};

const readReport = async (root: string): Promise<Record<string, unknown>> => {
  const folders = await readdir(root);
  assert.equal(folders.length, 1, "The dry run must write one evidence folder.");
  const [folder] = folders;
  assert.ok(folder);
  const report: unknown = JSON.parse(await readFile(join(root, folder, "report.json"), "utf8"));
  assert.equal(checkEvidence(report), true);
  assert.ok(isPlainObject(report));
  return report;
};

it("runs the dry check with only loopback traffic and writes evidence of Kimi use", async (t) => {
  const root = await evidenceRoot(t);
  const { code, evidence, lines, toolChoices } = await runDry(t, root, (folder) => {
    const scratch = join(folder, "..");
    assert.throws(() => lstatSync(join(scratch, "home", ".config", "subswitch", "config.json")), { code: "ENOENT" },
      "TP-47: the dry run must attach without a user config");
  });
  assert.equal(code, 0, lines.at(-1));
  assert.deepEqual(toolChoices, [{ type: "auto" }]);
  const report = await readReport(evidence);
  assert.equal(report["success"], true);
  assert.equal(report["model"], "kimi-for-coding");
  assert.ok(isPlainObject(report["caps"]) && isPlainObject(report["caps"]["used"]));
  const kimi = report["caps"]["used"]["kimi"];
  assert.ok(typeof kimi === "number" && kimi > 0, "The evidence must show that the dry run reached Kimi.");
  assert.equal(report["cooldownMs"], 0);
});

for (const model of ["k3.1-pro", "k3.1-pro-highspeed"]) {
  it(`runs the dry check on ${model} and records the model in the evidence`, async (t) => {
    const { code, evidence, lines } = await runDry(t, await evidenceRoot(t), undefined, model);
    assert.equal(code, 0, lines.at(-1));
    const report = await readReport(evidence);
    assert.equal(report["schemaVersion"], 1);
    assert.equal(report["model"], model);
    assert.ok(isPlainObject(report["session"]));
    assert.equal(report["session"]["kimiDispatches"], 1);
  });
}

it("starts the fake client with only the probe package file and removes its folder", async (t) => {
  const root = await evidenceRoot(t);
  const { code, clientFolder, lines } = await runDry(t, root, (folder) => {
    assert.deepEqual(readdirSync(folder), ["package.json"]);
    assert.match(readFileSync(join(folder, "package.json"), "utf8"), /^\{"name":"probe-[a-f0-9-]{36}"\}$/);
  });
  assert.equal(code, 0, lines.find((line) => line.startsWith("The dry-run command failed")) ?? lines.at(-1));
  assert.ok(clientFolder, "The check must create a temporary client folder.");
  await assert.rejects(lstat(clientFolder), { code: "ENOENT" });
});

it("removes the client folder when the fake client fails", async (t) => {
  const root = await evidenceRoot(t);
  const { code, clientFolder, evidence } = await runDry(t, root, (folder) => {
    renameSync(join(folder, "package.json"), join(folder, "package-unused.json"));
  });
  assert.ok(clientFolder, "The check must create a temporary client folder.");
  assert.equal(code, 1);
  assert.equal((await readReport(evidence))["failure"], "attach_failed");
  await assert.rejects(lstat(clientFolder), { code: "ENOENT" });
});

const loopback = async (t: TestContext, handler: RequestListener): Promise<string> => {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
};

for (const variant of ["exact", "over", "stall"] as const) {
  it(`checks the Claude reply cutoff: ${variant}`, { timeout: 2000 }, async (t) => {
    const replyBytes = 1024 * 1024;
    let sawClose = (_aborted: boolean): void => undefined;
    const closed = new Promise<boolean>((resolve) => { sawClose = resolve; });
    const upstream = await loopback(t, (req, res) => {
      res.once("close", () => sawClose(!res.writableFinished));
      req.resume();
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(Buffer.alloc(replyBytes));
      if (variant === "over") res.write("x");
      if (variant === "exact") res.end();
    });
    const inner = createAnthropicForwarder({ baseUrl: upstream, connectTimeoutMs: 500, maxUpstreamSockets: 1, logger: noopLogger });
    const ledger = new CapLedger();
    const forward = cappedClaudeForwarder(ledger, inner, variant === "stall" ? 150 : undefined);
    t.after(() => forward.close?.());
    const request = '{"max_tokens":1}';
    const relay = await loopback(t, (req, res) => {
      req.resume().once("end", () => forward(req, res, { kind: "complete", bytes: Buffer.from(request) }));
    });
    const signal = AbortSignal.timeout(1000);
    const body = fetch(`${relay}/v1/messages`, { method: "POST", body: request, signal }).then((reply) => reply.arrayBuffer());
    if (variant === "exact") assert.equal((await body).byteLength, replyBytes);
    else await assert.rejects(body);
    assert.deepEqual(ledger.refusals, variant === "exact" ? [] : [variant === "over" ? "cost_cap" : "reply_timeout"]);
    assert.equal(await closed, variant !== "exact", "the fake upstream must see the cutoff");
  });
}
