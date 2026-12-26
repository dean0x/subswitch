import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

const preload = import.meta.resolve("../helpers/network-guard.mjs");
const child = fileURLToPath(new URL("../fixtures/network-guard-child.ts", import.meta.url));

const run = (...args: readonly string[]) => spawnSync(process.execPath,
  ["--import", import.meta.resolve("tsx"), "--import", preload, child, ...args],
  { encoding: "utf8", env: { TMPDIR: process.env["TMPDIR"] }, timeout: 5000, killSignal: "SIGKILL" });

for (const [mode, refusal] of [
  ["net host", "connect 192.0.2.1"], ["net options", "connect 192.0.2.1"], ["any address", "connect 0.0.0.0"],
  ["tls", "connect 192.0.2.1"], ["http", "connect 192.0.2.1"], ["http write", "connect 192.0.2.1"],
  ["https", "connect fixture.invalid"], ["fetch", "connect 192.0.2.1"], ["fetch name", "connect fixture.invalid"],
  ["dns lookup", "dns.lookup fixture.invalid"], ["dns resolve", "dns.resolve4 fixture.invalid"],
  ["dns promise", "dns.lookup fixture.invalid"], ["dgram", "dgram.send UDP"], ["worker", "connect 192.0.2.1"],
] as const) {
  it(`fails the run after the caller hides a refused call: ${mode}`, () => {
    const { status, error, stdout, stderr } = run(mode);
    assert.equal(error, undefined);
    assert.equal(stdout, "continued\n", stderr);
    assert.equal(stderr, `Network call refused: ${refusal}\n`);
    assert.equal(status, 1);
  });
}

for (const [host, allowed] of [
  ["127.0.0.2", true], ["127.255.255.254", true],
  ["127.0.0.1.evil.test", false], ["127.0.0.256", false], ["127.0.0.01", false], ["127.0.1", false],
] as const) {
  it(`${allowed ? "accepts" : "refuses"} a connection to ${host}`, () => {
    const { status, error, stdout, stderr } = run("connect", host);
    assert.equal(error, undefined);
    assert.equal(stdout, "continued\n", stderr);
    assert.equal(stderr, allowed ? "" : `Network call refused: connect ${host}\n`);
    assert.equal(status, allowed ? 0 : 1);
  });
}

it("lets a program use 127.0.0.1 and a local socket path", async (t) => {
  const folder = await mkdtemp(join(await realpath(tmpdir()), "net-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const { status, error, stdout, stderr } = run("local", join(folder, "s"));
  assert.equal(error, undefined);
  assert.equal(stderr, "");
  assert.equal(stdout, "local connected connected unix\n");
  assert.equal(status, 0);
});
