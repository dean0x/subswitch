import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import { cleanUp } from "../helpers/clean-up.js";
import { installCursorHost } from "../helpers/cursor-fake-sdk.js";
import { startHost } from "../helpers/cursor-host-child.js";

it("starts no program from the SDK host in any form, before and after the SDK import", { timeout: 5000 }, async (t) => {
  const install = installCursorHost();
  cleanUp(t, () => install.remove());
  const marker = join(install.base, "marker");
  const started = `${marker}-started`;
  writeFileSync(marker, `#!/bin/sh\n: > "${started}"\n`);
  chmodSync(marker, 0o755);
  // The control: this program does write its mark if something starts it.
  await new Promise((resolve) => { spawn(marker, [], { stdio: "ignore" }).once("close", resolve); });
  assert.equal(existsSync(started), true);
  await rm(started);
  const host = startHost(t, install, { sdk: { marker, programsAtImport: true } });
  await host.ready();
  const run = host.run(await host.chat(), ["programs"]);
  assert.equal((await host.end(run)).kind, "run_end");
  const [atImport] = host.records("programs") as readonly Readonly<Record<string, string>>[];
  for (const codes of [atImport ?? {}, JSON.parse(host.text(run)) as Readonly<Record<string, string>>]) {
    assert.equal(Object.keys(codes).length, 33);
    assert.deepEqual(Object.entries(codes).filter(([, code]) => code !== "ENOENT"), []);
  }
  assert.equal(existsSync(started), false);
  assert.equal(host.output(), "");
});
