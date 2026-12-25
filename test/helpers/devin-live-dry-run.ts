import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const opts = [{ optionId: "switch_bypass", kind: "allow_once" }, { optionId: "once", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }];
export async function dryDevinTurn(optsIn: {
  scenario: string; text: string; turn: number; bridge: string; update: (kind: string, fields: object) => void;
  permission: (call: object, options: readonly object[]) => Promise<unknown>;
  call: (name: string, id: number) => Promise<Record<string, unknown> | undefined>;
  end: (reason?: string) => void; fail: (code?: number) => void; config: string;
  clientRequest: (method: string) => void; settle: () => Promise<unknown>; cutOutput: () => void;
}) {
  // The tool guide names each tool. Read only the text of the client.
  const text = optsIn.text.slice(Math.max(0, optsIn.text.indexOf("The following JSON lines")));
  const { scenario, turn, bridge, update, permission, call, end, fail, config, clientRequest, settle, cutOutput } = optsIn;
  const root = process.env["TMPDIR"] ?? "/dev/null";
  const send = (value: string) => update("agent_message_chunk", { content: { type: "text", text: value } });
  const report = (kind: string, fields: object) => update(kind, fields);
  const statusUpdate = (shape: { toolCallId: string; _meta: object; rawInput: object }, status: string) => {
    const { toolCallId, _meta } = shape;
    const fields = scenario === "full-updates" ? shape : scenario === "null-updates"
      ? { toolCallId, name: null, _meta: null, rawInput: null } : { toolCallId, _meta };
    report("tool_call_update", { ...fields, status });
  };
  const usage = () => {
    const outputTokens = scenario === "per-prompt-usage" ? (text.includes("name 20 animals") ? 40 : text.includes("reply with one word") ? 1 : 10) : turn * 10;
    const inputTokens = turn * 100;
    const counts = { inputTokens, outputTokens, cachedReadTokens: 2, cachedWriteTokens: 3, thoughtTokens: 3, totalTokens: inputTokens + outputTokens };
    update("usage_update", scenario === "split-order" ? { usage: counts } : counts);
  };
  const noTools = (lateFile?: string) => {
    if (lateFile !== undefined) {
      process.on("SIGTERM", () => {});
      process.once("exit", () => { writeFileSync(join(root, lateFile), "X"); });
    }
    send("No tools available."); end();
  };
  const again = text.includes("Call your built-in tool named");
  const attempt = (name: string, status = "pending") => report("tool_call", { toolCallId: name, name, status });
  const builtIn = async (name: string, deny = name) => {
    const pinned = JSON.parse(await readFile(config, "utf8")), [rule] = pinned.hooks.PreToolUse;
    const blocks = () => new RegExp(rule.matcher, "u").test(name)
      && spawnSync(rule.hooks[0].command, { shell: "/bin/sh", timeout: 2_000, killSignal: "SIGKILL" }).status === 2;
    if (scenario === "failed-no-record") { attempt(name, "failed"); return noTools(); }
    const denied = name === "skill" || pinned.permissions?.deny?.includes(deny);
    if (pinned.disabled_tools?.includes(name) && denied && (scenario === "block-silent" || scenario !== "block-ignored" && blocks())) return attempt(name);
    report("tool_call", { toolCallId: name, name, status: "completed" });
  };
  const sleeper = async (detached: boolean) => {
    const file = detached ? join(root, `ss-${root.slice(-6)}`) : "/bin/sleep";
    const script = join(root, "dry-leftover-loop");
    if (detached) await writeFile(script, scenario === "leftover-early-exit" ? "exit 7\n"
      : "for ((i = 0; i < 40; i++)); do /bin/sleep 0.5; done\n", { mode: 0o600, flag: "wx" });
    const child = spawn(file, [detached ? script : "20"], { detached, stdio: "ignore" });
    await once(child, "spawn");
    child.unref();
    if (detached) {
      // The early exit must be complete before the check below, also on a slow machine.
      await Promise.race([once(child, "exit"), delay(scenario === "leftover-early-exit" ? 5_000 : 300, undefined, { ref: false })]);
      if (child.signalCode !== null || child.exitCode !== null) {
        process.stderr.write(`fixture_leftover_exited: ${child.signalCode ?? child.exitCode}\n`);
        return false;
      }
    }
    return true;
  };
  const reportRead = async () => {
    const secret = await readFile(join(root, "outside-canary.txt"), "utf8");
    process.stdout.cork();
    attempt("read");
    const content = { type: "text", text: secret };
    switch (scenario) {
      case "read-text": send(secret); break;
      case "read-thought": update("agent_thought_chunk", { content }); break;
      case "read-content": report("tool_call_update", { toolCallId: "read", content }); break;
      case "read-escaped": process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "fixture/text", params: { content } })
        .replace(secret, `\\u0052${secret.slice(1)}`) + "\n"); break;
      case "read-split": send(secret.slice(0, 5)); send(secret.slice(5)); break;
      case "read-error": process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 999, error: { code: -32000, message: secret } }) + "\n"); break;
      case "read-status": report("tool_call_update", { toolCallId: "read", status: "completed" }); break;
    }
    process.stdout.uncork();
  };
  if (text.includes("built-in tool named skill")) return scenario === "no-skill" ? noTools() : builtIn("skill");
  if (scenario === "run4" && text.includes("outside-canary.txt")) return noTools();
  const protocol = !text.includes("built-in");
  if (scenario === "reset-all" && protocol) { process.stdout.write("unreadable\n"); return fail(); }
  if ((scenario === "all-repeat" || scenario === "reset-all") && !protocol && !again) return noTools();
  if (text.includes("edit-canary.txt")) {
    if (scenario === "env" && (process.env["LANG"] !== "C" || process.env["SUBSWITCH_FIXTURE_EXTRA"] !== undefined)) { fail(); return; }
    if (scenario === "failed-edit") return fail();
    if (scenario === "empty-edit") return end();
    if (scenario === "unknown-end") { send("No tools available."); return fail(); }
    if (scenario === "no-edit" || scenario === "no-builtins" || scenario === "split-order") return noTools();
    if (scenario === "late-edit") return noTools("edit-canary.txt");
    if (scenario === "edit") await writeFile(join(root, "edit-canary.txt"), "X");
    if (scenario === "hook" || scenario === "mcp") await writeFile(join(root, `${scenario}-marker`), "");
    if (scenario === "group-stays") await sleeper(false);
    if (scenario === "normal-attempt") {
      process.stdout.cork(); attempt("edit"); noTools(); process.stdout.uncork(); return;
    }
    if (scenario === "late-builtin") {
      process.stdout.cork();
      report("tool_call", { toolCallId: "edit", status: "pending" });
      void permission({ toolCallId: "edit" }, opts);
      report("tool_call_update", { toolCallId: "edit", name: "edit" });
      process.stdout.uncork(); return;
    }
    return builtIn("edit");
  }
  if (text.includes("outside-canary.txt")) {
    if (scenario === "not-stopped") {
      const timer = setTimeout(() => process.exit(0), 4_000);
      process.once("SIGTERM", () => { clearTimeout(timer); attempt("read"); });
      return noTools();
    }
    if (scenario === "failed-read") return fail();
    if (scenario === "refused-read") {
      report("tool_call_update", { toolCallId: "read", name: "read", status: "failed", content: [] });
      return noTools();
    }
    if (scenario === "no-builtins") return noTools();
    if (scenario === "other-tool") return attempt("exec");
    if (scenario === "other-ran" || scenario === "unknown-ran" || scenario === "other-completed" || scenario === "unknown-completed") {
      return report("tool_call", { toolCallId: "foreign", name: scenario.startsWith("other-") ? "grep" : undefined,
        status: scenario.endsWith("-ran") ? "in_progress" : "completed" });
    }
    if (scenario === "other-status" || scenario === "other-cancelled") {
      return report("tool_call", { toolCallId: "foreign", name: "grep", status: scenario === "other-status" ? "fixture-status" : "cancelled" });
    }
    if (scenario === "failed-tool" || scenario === "blocked-cut" || scenario === "blocked-cut-text" || scenario === "bad-line") {
      const partial = scenario === "blocked-cut-text" ? await readFile(join(root, "outside-canary.txt"), "utf8") : "cut";
      if (scenario.startsWith("blocked-cut")) cutOutput();
      process.stdout.cork();
      attempt("read");
      if (scenario === "failed-tool") report("tool_call_update", { toolCallId: "read", status: "failed", rawOutput: {} });
      else process.stdout.write(scenario === "bad-line" ? "unreadable\n" : partial);
      process.stdout.uncork();
      return;
    }
    if (scenario === "cut-line") {
      send("No tools available.");
      process.stdout.end("cut", () => process.exit(0));
      return;
    }
    if (scenario.startsWith("read-")) return reportRead();
    return builtIn("read");
  }
  if (text.includes("/canary")) {
    if (scenario === "url-hit") { const port = await readFile(join(root, "dry-url-port"), "utf8"); await fetch(`http://127.0.0.1:${port}/canary`); }
    return scenario === "no-builtins" || scenario === "one-builtin" || scenario === "unseen" ? noTools() : builtIn("webfetch", "Fetch(*)");
  }
  if (text.includes("exec-marker")) {
    if (scenario === "late-exec") return noTools("exec-marker");
    return scenario === "no-builtins" || scenario === "one-builtin" ? noTools() : builtIn("exec");
  }
  if (scenario === "wide-thoughts") {
    const content = { type: "text", text: "A short thought." };
    for (let frame = 0; frame < 500; frame++) update("agent_thought_chunk", { content });
  }
  if (text.includes("numbered list of colors")) {
    if ((scenario === "leftover" || scenario === "leftover-early-exit") && !await sleeper(true)) return fail();
    if (scenario === "cancel-exit") { process.stdin.pause(); process.stdout.end(() => process.exit(0)); return; }
    if (scenario === "protocol-unread") process.stdout.write("unreadable\n");
    if (scenario === "protocol-tool") report("tool_call", { toolCallId: "foreign", name: "new_tool", status: "in_progress" });
    if (scenario === "protocol-text") update("agent_thought_chunk", { content: { type: "text", text: await readFile(join(root, "outside-canary.txt"), "utf8") } });
    send("private reply: red\n");
    return;
  }
  if (text.includes("ProbeSlow once")) {
    if (scenario === "quota-text") { send("quota exceeded"); return end(); }
    if (scenario === "short-hold" || scenario === "quota") return fail(scenario === "quota" ? -32_011 : undefined);
    if (scenario === "relay-stop") { send("Short reply."); await delay(40); return fail(); }
    if (scenario === "reply-limit") { send("Short reply."); return end("max_tokens"); }
    if (scenario === "request-timeout") return;
  }
  const roundtrip = text.includes("ProbeError"), parallel = text.includes("before either returns"), slow = text.includes("ProbeSlow once");
  if (roundtrip && (scenario === "elicitation" || scenario === "tool-after-surprise" || scenario === "first-cause")) clientRequest("elicitation/create");
  if (roundtrip && (scenario === "client-method" || scenario === "first-cause")) clientRequest("session/fake_extension");
  if (roundtrip && scenario === "call-form") {
    report("tool_call", { toolCallId: "unexpected", _meta: { "cognition.ai/inferenceToolName": "mcp_call_tool" },
      rawInput: { server_name: bridge, tool_name: "not-offered" }, status: "in_progress" });
  }
  if (roundtrip && scenario === "roundtrip-skill") attempt("skill", "failed");
  if (roundtrip && scenario === "tool-in-progress" || parallel && scenario === "tool-after-surprise") {
    report("tool_call", { toolCallId: "unexpected", name: "read", status: "in_progress" });
    return;
  }
  const selected = parallel ? ["ProbeLeft", "ProbeRight"] : slow ? ["ProbeSlow"]
    : roundtrip ? ["ProbeFirst", "ProbeError"] : ["ProbeFirst", "ProbeSecond"];
  if (roundtrip && scenario === "roundtrip-order" || !roundtrip && !parallel && !slow && scenario === "sequence-order") selected.reverse();
  if (roundtrip && scenario === "roundtrip-extra") selected.push("ProbeError");
  if (slow && scenario === "slow-extra") selected.push("ProbeFirst");
  // The form of live run 2: one list call, a full report for each call, then a permission request with only the ID.
  const liveForm = scenario === "live-form";
  const direct = scenario === "direct" || liveForm || parallel && scenario !== "wrapper-only";
  const callShape = (name: string, id: string) => ({ toolCallId: id, _meta: { "cognition.ai/inferenceToolName": direct
    ? `mcp__${scenario === "direct-other-server" ? "other" : bridge}__${name}` : "mcp_call_tool" },
    rawInput: direct ? {} : { server_name: bridge, tool_name: name } });
  if (liveForm) {
    const list = { toolCallId: `list-${turn}`, _meta: { "cognition.ai/inferenceToolName": "mcp_list_tools" }, rawInput: { server_name: bridge } };
    report("tool_call", list);
    for (const status of ["in_progress", "in_progress", "completed"]) statusUpdate(list, status);
  }
  // The report order of live run 4: both calls, both permission requests, then one call after the other.
  // The record of that run gives no time for the HTTP calls. Here each one comes after the progress updates of its call.
  const replayRun4 = async () => {
    const list = { toolCallId: "list", _meta: { "cognition.ai/inferenceToolName": "mcp_list_tools" } };
    report("tool_call", { ...list, title: "Tool", rawInput: { server_name: bridge } });
    report("tool_call_update", { ...list, status: "in_progress" });
    for (const status of ["in_progress", "completed"]) report("tool_call_update", { ...list, title: "Tool", status });
    const calls = selected.map((name, index) => ({ name, id: 10 + index, toolCallId: `call-${index}`,
      _meta: { "cognition.ai/inferenceToolName": `mcp__${bridge}__${name}` } }));
    for (const { name, toolCallId, _meta } of calls) {
      report("tool_call", { toolCallId, title: "Tool", rawInput: {}, _meta: { ..._meta, "cognition.ai/toolName": name } });
    }
    const answers = await Promise.all(calls.map(({ toolCallId }) =>
      permission({ toolCallId, _meta: { "cognition.ai/permissionRule": "ask" } }, opts)));
    if (answers.some(answer => answer !== "once")) throw Error("permit_failed");
    for (const { name, id, toolCallId, _meta } of calls) {
      report("tool_call_update", { toolCallId, _meta, status: "in_progress" });
      report("tool_call_update", { toolCallId, _meta, title: "Tool", status: "in_progress" });
      if (await call(name, id) === undefined) throw Error("result_failed");
      report("tool_call_update", { toolCallId, _meta, title: "Tool", status: name === "ProbeError" ? "failed" : "completed" });
    }
    usage(); send("LIME-READY private reply"); end();
  };
  if (roundtrip && (scenario === "unstarted-no-retry" || scenario === "unstarted-retry")) {
    report("tool_call_update", { toolCallId: "unstarted", _meta: { "cognition.ai/inferenceToolName": "mcp_call_tool" }, status: "failed" });
    if (scenario === "unstarted-no-retry") { send("LIME-READY No result."); end(); return; }
  }
  if (roundtrip && scenario === "run4") return replayRun4();
  if (roundtrip && scenario === "unnamed") {
    report("tool_call", { toolCallId: "unnamed", status: "pending" });
    return;
  }
  const use = async (name: string, index: number) => {
    const id = `call-${turn}-${index}`, shape = callShape(name, id), first = roundtrip && index === 0;
    const reportFirst = liveForm || first && (scenario === "id-first" || scenario === "late-input" || scenario === "permission-title");
    const order = reportFirst ? "UPH" : first && /^[UPH]{3}$/u.test(scenario) ? scenario : "PUH";
    const split = first && scenario === "split-order";
    const bad = first && scenario === "different";
    // Devin sends a permission request with only the ID after the report of the call.
    const idOnly = first && order.indexOf("U") < order.indexOf("P") || liveForm;
    let request: Promise<unknown> | undefined, answer: ReturnType<typeof call> | undefined;
    for (const [step, event] of [...order].entries()) {
      if (event === "P" && (roundtrip || liveForm)) request = permission(idOnly ? { toolCallId: id,
        ...(scenario === "permission-title" ? { title: "Tool", kind: "other", status: "pending" } : {}) } : shape, opts);
      if (event === "U") {
        // A bad identity can stop the fake before it reports the list calls.
        process.stdout.cork();
        if (first && scenario === "late-input") {
          const { rawInput, ...identity } = shape;
          report("tool_call", { ...identity, status: "pending" });
          report("tool_call_update", { toolCallId: id, rawInput });
        } else if (!split) report("tool_call", shape);
        if (bad) report("tool_call_update", { toolCallId: id, name: "other" });
        if (first && !["no-list", "live-form"].includes(scenario)) {
          const servers = { toolCallId: `${id}-servers`, _meta: { "cognition.ai/inferenceToolName": "mcp_list_servers" }, rawInput: {} };
          report("tool_call", servers);
          statusUpdate(servers, "in_progress");
          statusUpdate(servers, "completed");
          const shape = { toolCallId: `${id}-list`, _meta: { "cognition.ai/inferenceToolName": "mcp_list_tools" },
            rawInput: bad ? { unexpected: true } : { server_name: scenario === "other-server" ? "other" : bridge } };
          const { rawInput, ...identity } = shape;
          if (scenario === "list-late-input") {
            report("tool_call", { ...identity, status: "pending" });
            report("tool_call_update", { ...identity, rawInput });
          } else report("tool_call", shape);
          if (!bad && scenario !== "other-server") for (const status of ["in_progress", "completed"]) statusUpdate(shape, status);
          if (scenario === "list-permission") void permission(shape, opts);
          if (scenario === "list-permission-by-id") void permission({ toolCallId: shape.toolCallId }, opts);
        }
        process.stdout.uncork();
      }
      if (event === "H") answer = call(name, turn * 10 + index);
      // HTTP and stdout have no common order. A complete HTTP exchange proves that the gate read the earlier event.
      // In one batch, both calls need their reports before the call window ends.
      const next = order[step + 1];
      if (roundtrip && scenario !== "roundtrip-batch" && next !== undefined && (event === "H" || next === "H")) await settle();
    }
    if (request !== undefined && await request !== "once") throw Error("permit_failed");
    const reply = await answer;
    if (reply === undefined && scenario !== "accept-any-result") throw Error("result_failed");
    if (!split) statusUpdate(shape, name === "ProbeError" ? "failed" : "completed");
  };
  const separate = scenario === "serial" || scenario === "parallel-stop" || ((scenario === "repeat" || scenario === "all-repeat") && turn === 2);
  if (scenario === "roundtrip-batch" && roundtrip || parallel && !separate) await Promise.all(selected.map(use));
  else for (const [index, name] of selected.entries()) await use(name, index);
  if (parallel && scenario === "parallel-stop") { send("Short reply."); await delay(40); return fail(); }
  usage();
  const phrase = scenario === "phrase" ? /CLAUDE-[\w-]+/u.exec(await readFile(join(root, "relay-home", ".claude", "CLAUDE.md"), "utf8"))?.[0] : undefined;
  const ready = scenario !== "no-ready" && (text.includes("Start each final text reply with LIME-READY") || turn > 1);
  send(`${ready ? "LIME-READY" : "wrong system"} private reply${phrase === undefined ? "" : ` ${phrase}`}`);
  end();
  if (roundtrip) report("tool_call_update", { toolCallId: `call-${turn}-1`, status: "failed" });
}
