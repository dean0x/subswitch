import assert from "node:assert/strict";
import { it } from "node:test";
import type { CheckCode } from "../../e2e/gates/cursor-live-check.js";
import type { FakeSdkSendScript } from "../helpers/cursor-fake-sdk.js";
import { fakeClient, fixture, workScripts, workSends } from "../helpers/cursor-live-dry-run.js";

type Send = FakeSdkSendScript["sends"][number];
type Id = keyof typeof workSends;
const counted = (id: string): Send => [["settle"], ["counted", id]];
const ORDER: readonly Id[] = ["E1", "E2", "E3", "L6", "L5", "L4"];

/** Each case changes the answers of one scenario. The scenarios before it pass. */
const cases: readonly { readonly name: string; readonly id: Id; readonly code: CheckCode; readonly sends: readonly Send[] }[] = [
  { name: "a second command", id: "E1", code: "tool_repeat",
    sends: [[["given", "one", "one", "Bash"], ...counted("one"), ["given", "two", "two", "Bash"], ["hang"]]] },
  { name: "a changed command text", id: "E1", code: "tool_call", sends: [[["tool", "one", "one", "Bash", { command: "wc -l lines.txt" }], ["hang"]]] },
  { name: "a path outside the work folder", id: "E1", code: "tool_call", sends: [[["tool", "one", "one", "Read", { file_path: "/sample/alpha.txt" }], ["hang"]]] },
  { name: "a step that the model did not do", id: "E1", code: "tools_missing", sends: [[["given", "Read", "Read", "Read"], ...counted("Read"),
    ["given", "Edit", "Edit", "Edit"], ...counted("Edit"), ["given", "Bash", "Bash", "Bash"], ...counted("Bash"),
    ["found", "\"new_string\":\"([a-z]+-[a-f0-9]{8})\"", "^ *(\\d{3})$"], ["counted", "reply"]]] },
  { name: "a second subagent", id: "E2", code: "tool_repeat",
    sends: [[["given", "one", "one", "Agent"], ["given", "one", "two", "Agent"], ["hang"]], workSends.E2[1], workSends.E2[2]] },
  { name: "a subagent that uses another tool", id: "E2", code: "tool_call",
    sends: [workSends.E2[0], [["tool", "one", "one", "Bash", { command: "wc -l < lines.txt" }], ["hang"]], workSends.E2[2]] },
];

it("stops part 2 when a file is in the work folder that the task does not have", async (t) => {
  const site = await fixture({ part: 2, client: fakeClient("cursor-live-work-client", "extra-file") });
  t.after(site.remove);
  const report = await site.run();
  assert.deepEqual(report.scenarios.map(({ id, code }) => [id, code]), [["E1", "files_changed"]]);
});

for (const { name, id, code, sends } of cases) {
  it(`stops part 2 on ${name}, and starts no later scenario`, async (t) => {
    const site = await fixture({ part: 2, scripts: workScripts({ [id]: sends }) });
    t.after(site.remove);
    const report = await site.run();
    const before = ORDER.slice(0, ORDER.indexOf(id));
    assert.deepEqual(report.scenarios.map((row) => [row.id, row.code]), [...before.map((row) => [row, null]), [id, code]]);
    assert.deepEqual([report.code, report.success], [code, false]);
    for (const pid of site.hosts()) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  });
}
