/** Run one rehearsal of the small mode of the Grok live check in a new scratch folder, and read its report. */
import { mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { runGate } from "../../e2e/gates/grok-live-check.js";
import type { GrokFakeRecord } from "./grok-fake-acp.js";

export type SmallRehearsal = NonNullable<Parameters<typeof runGate>[3]>;

export const rehearseSmall = async (t: TestContext, rehearsal: SmallRehearsal = {}) => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "grok-live-small-")), lines: string[] = [];
  t.after(() => rm(dir, { recursive: true, force: true }));
  const status = await runGate(["--dry-run", "--small", "--scratch-root", dir], {}, line => lines.push(line), rehearsal);
  const text = lines[0] ?? "null", report = JSON.parse(text);
  const causes = Object.fromEntries(Object.entries(report.rows as Record<string, { result: string; cause: string }>)
    .map(([name, { result, cause }]) => [name, result === "pass" ? "pass" : `${result}:${cause}`]));
  /** The records of the fake program. They are evidence apart from the report. */
  const records = async (): Promise<GrokFakeRecord[]> => {
    const [run = ""] = await readdir(dir);
    return (await readFile(join(dir, run, "grok-home", "grok-fake.log"), "utf8")).trim().split("\n")
      .map(line => JSON.parse(line) as GrokFakeRecord);
  };
  return { status, text, report, causes, records };
};
