import { createAcpConversations, type AcpConversationLimits } from "../../src/acp-conversation.js";
import { devinProfile } from "../../src/devin-profile.js";
import { ok } from "../../src/result.js";

export async function checkUnnamedDeadline(limits: AcpConversationLimits) {
  let now = 0, started = false, stopAt: number | undefined, failure: string | undefined;
  const timers = new Map<() => void, number>();
  const advance = (until: number) => {
    for (let i = 0; i < 16; i++) {
      const next = [...timers].filter(([, at]) => at <= until).sort((a, b) => a[1] - b[1])[0];
      if (next === undefined) { now = until; return true; }
      const [run, at] = next;
      now = at; timers.delete(run); run();
    }
    return false;
  };
  const control = createAcpConversations(limits, {
    now: () => now,
    schedule: (ms, run) => { timers.set(run, now + ms); return () => { timers.delete(run); }; },
    report: () => {},
    start: async context => ok({ bridgeName: "ssabcdefghijklmnop", checkControls: async () => ok(undefined),
      prompt: () => {
        started = true;
        context.onUpdate({ sessionUpdate: "tool_call", toolCallId: "unnamed", status: "pending" });
        return new Promise(() => {});
      },
      cancel: () => ok(undefined), revoke: () => {}, stop: async () => { stopAt = now; },
    }),
  }, devinProfile.conversation);
  try {
    const result = control.submit("swe-1-6-slow", {
      model: "devin:swe-1-6-slow", messages: [{ role: "user", content: "control" }], max_tokens: 16,
    }, { signal: new AbortController().signal, text: () => {}, tools: () => {}, end: () => {}, fail: error => { failure = error; } });
    if (!result.ok) return false;
    await new Promise<void>(resolve => setImmediate(resolve));
    if (!started || !advance(1_900) || failure !== undefined || stopAt !== undefined) return false;
    return advance(2_000) && failure === "builtin_tool_blocked" && stopAt === 2_000;
  } finally { await control.close(); }
}
