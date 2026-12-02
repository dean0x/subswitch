import assert from "node:assert/strict";

const [variant, ...args] = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("2.1.334 (Claude Code)\n");
} else {
  const flag = name => args[args.indexOf(name) + 1];
  assert.equal(process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
  assert.equal(process.env.CLAUDE_CODE_MAX_RETRIES, "0");
  assert.match(process.env.CLAUDE_CODE_OAUTH_TOKEN, /^sk-ant-oat01-[a-f0-9-]{36}$/);
  assert.ok(args.includes("--restricted"));
  const name = JSON.parse(flag("--agents"))["named-check"].model;
  const mainModel = flag("--model");
  const base = process.env.ANTHROPIC_BASE_URL;
  assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
  const post = async (model, { tools = [], stream = false, messages = [] } = {}) => {
    const res = await fetch(`${base}/v1/messages`, { method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
      headers: { authorization: `Bearer ${process.env.CLAUDE_CODE_OAUTH_TOKEN}` },
      body: JSON.stringify({ model, tools, stream, messages }) });
    const text = await res.text();
    assert.equal(res.status, 200);
    return text;
  };
  if (args.includes("--agent")) {
    assert.equal(flag("--agent"), "named-check");
    assert.equal(args.includes("--model"), false);
    await post(variant === "bad-A" ? "different-model" : name);
  } else {
    assert.equal(mainModel, "claude-haiku-5-5");
    const tool = variant === "task" ? "Task" : "Agent";
    if (tool === "Task") {
      const reply = JSON.parse(await post(mainModel, { tools: [{ name: tool }] }));
      assert.equal(reply.stop_reason, "tool_use");
      assert.equal(reply.content[0].name, tool);
      assert.equal(reply.content[0].input.subagent_type, "named-check");
    } else {
      const reply = await post(mainModel, { tools: [{ name: tool }], stream: true });
      assert.match(reply, /"type":"tool_use","id":"toolu_named_probe","name":"Agent"/);
      assert.match(reply, /\\"subagent_type\\":\\"named-check\\"/);
      assert.match(reply, /"stop_reason":"tool_use"/);
    }
    const childPrompt = "Reply with OK. Do not use tools.";
    const child = { messages: [
      { role: "user", content: [{ type: "text", text: variant === "wrong-prompt" ? "Different prompt." : childPrompt }] },
      { role: "user", content: childPrompt },
    ] };
    const continuation = { messages: [{ role: "user", content: args.at(-1) }, { role: "user", content: [
      { type: "tool_result", tool_use_id: "toolu_named_probe", content: "Async agent launched successfully." },
    ] }] };
    if (variant === "background" || variant === "bad-notice" || variant === "duplicate-notice") {
      await post(mainModel, continuation);
      await post(name, child);
      const callId = variant === "bad-notice" ? "another_call" : "toolu_named_probe";
      const notice = { type: "text", text: `<system-reminder>\n<task-notification>\n<tool-use-id>${callId}</tool-use-id>\n` +
        "<status>completed</status>\n<result>OK</result>\n</task-notification>\n</system-reminder>" };
      const complete = { messages: [continuation.messages[0], { role: "user", content: [...continuation.messages[1].content, notice] }] };
      await post(mainModel, complete);
      if (variant === "duplicate-notice") await post(mainModel, complete);
    } else {
      await post(variant === "bad-B" ? mainModel : name, child);
      await post(mainModel, continuation);
    }
  }
  process.stdout.write('{"is_error":false}\n');
}
