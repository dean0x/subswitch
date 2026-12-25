import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";

const observer = fileURLToPath(new URL("../../e2e/gates/cursor-live-observe.mjs", import.meta.url));
const probe = fileURLToPath(new URL("../fixtures/cursor-live-observer-probe.mjs", import.meta.url));
const record = z.strictObject({ final: z.boolean(), connections: z.record(z.string(), z.number()),
  refusedHosts: z.record(z.string(), z.number()), programStarts: z.number(), programsRefusedByHost: z.number(),
  heapPeakBytes: z.number().positive(), rssPeakBytes: z.number().positive(), loopDelayMaxMs: z.number().nonnegative(), loopDelayP99Ms: z.number().nonnegative() });

async function observe(t: TestContext, mode: "host" | "program" | "simulated") {
  const cwd = await mkdtemp(join(tmpdir(), "cursor-observer-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const path = join(cwd, "observer.json");
  const { stdout } = await promisify(execFile)(process.execPath,
    ["--import", import.meta.resolve("../helpers/network-guard.mjs"), "--import", observer, probe, mode], {
      cwd, env: { SUBSWITCH_LIVE_RECORD: path, SUBSWITCH_LIVE_SIMULATED: mode === "simulated" ? "1" : "0" },
      timeout: 3_000, maxBuffer: 8_192, killSignal: "SIGKILL",
    });
  const seen = record.parse(JSON.parse(await readFile(path, "utf8")));
  assert.equal(seen.final, true);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.deepEqual(seen.connections, {});
  return { seen, codes: z.array(z.string()).parse(JSON.parse(stdout)) };
}

it("refuses and records TCP and DNS attempts to an unapproved host", async (t) => {
  const { seen, codes } = await observe(t, "host");
  assert.deepEqual(codes, ["ENETUNREACH", "ENETUNREACH"]);
  assert.deepEqual(seen.refusedHosts, { other: 2 });
  assert.equal(seen.programStarts, 0);
});

it("counts and refuses a program attempt before the operating system starts it", async (t) => {
  const { seen, codes } = await observe(t, "program");
  assert.deepEqual(codes, ["ENOENT"]);
  assert.equal(seen.programStarts, 1);
  assert.equal(seen.programsRefusedByHost, 0);
  assert.deepEqual(seen.refusedHosts, {});
});

it("refuses even the approved host in simulated mode", async (t) => {
  const { seen, codes } = await observe(t, "simulated");
  assert.deepEqual(codes, ["ENETUNREACH", "ENETUNREACH"]);
  assert.deepEqual(seen.refusedHosts, { other: 2 });
});
