import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { hideHostPrograms } from "../helpers/host-programs.js";

it("hides a grok program of this machine, and shows the fake one of a temporary folder", async t => {
  const dir = await mkdtemp(join(tmpdir(), "subswitch-host-programs-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fake = join(await realpath(dir), "grok");
  await writeFile(fake, "", { mode: 0o700 });
  t.after(hideHostPrograms());
  // No such folder exists, so the check reaches no program also when the hiding fails.
  assert.throws(() => realpathSync.native("/no-such-folder-of-subswitch/bin/grok"), /A test does not see this program/);
  // A realpath call starts no program. The lookup searches these two folders also with no PATH.
  for (const folder of ["/opt/homebrew/bin", "/usr/local/bin"]) {
    assert.throws(() => realpathSync.native(`${folder}/grok`), /A test does not see this program/, folder);
  }
  assert.equal(realpathSync.native(join(dir, "grok")), fake);
});
