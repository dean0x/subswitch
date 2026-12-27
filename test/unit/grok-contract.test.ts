import assert from "node:assert/strict";
import { it } from "node:test";
import { GROK_ENV, GROK_MIN_VERSION, GROK_OWN_TOOL_NAMES, GROK_VERSION_LINE, grokStartArgs } from "../../src/grok-contract.js";

it("the version line gives three numbers, whatever follows them", () => {
  assert.deepEqual(GROK_MIN_VERSION, [2, 0, 25]);
  for (const line of ["grok 2.0.25 (d45bc0d81417, public 1.0.116) [unified]\n", "grok 2.0.25", "grok 2.0.25\r\n",
    "grok 2.1.0 some other words", `grok 2.0.25 ${"a".repeat(79)}`]) {
    assert.deepEqual(GROK_VERSION_LINE.exec(line)?.slice(2, 5), line.match(/\d+/g)?.slice(0, 3), JSON.stringify(line));
  }
});

it("the version line refuses other forms, long text and a second line", () => {
  for (const line of ["2.0.25", "Grok 2.0.25", "grok 2.0", "grok 2.0.25.1", "grok v2.0.25", "grok 2.00.25", "grok 2.0.1234567",
    `grok 2.0.25 ${"a".repeat(80)}`, "grok 2.0.25 \u001b[0m", "grok 2.0.25\nmore", " grok 2.0.25", "other\ngrok 2.0.25"]) {
    assert.equal(GROK_VERSION_LINE.test(line), false, JSON.stringify(line));
  }
});

it("the own tool names have no web tool", () => {
  assert.deepEqual(GROK_OWN_TOOL_NAMES, ["run_terminal_command", "read_file", "search_replace", "list_dir", "grep", "todo_write",
    "spawn_subagent", "send_feedback", "write", "exit_plan_mode", "ask_user_question", "image_gen", "image_edit",
    "image_to_video", "reference_to_video", "Delete", "glob"]);
});

it("the start arguments turn web search off and load one plugin folder", () => {
  assert.deepEqual(grokStartArgs("/fixture/plugin"),
    ["--disable-web-search", "agent", "--no-leader", "--plugin-dir", "/fixture/plugin", "stdio"]);
});

it("the environment turns off updates, telemetry, memory, other vendors' settings and Grok tools", () => {
  const off = ["SKILLS", "RULES", "AGENTS", "MCPS", "HOOKS"];
  assert.deepEqual(GROK_ENV, {
    GROK_DISABLE_AUTOUPDATER: "1", GROK_TELEMETRY_ENABLED: "false", GROK_TELEMETRY_TRACE_UPLOAD: "false",
    GROK_TURN_SUMMARY: "0", GROK_TITLE_REFRESH: "0", GROK_MEMORY: "0",
    ...Object.fromEntries(["CURSOR", "CLAUDE"].flatMap(vendor => off.map(part => [`GROK_${vendor}_${part}_ENABLED`, "0"]))),
    ...Object.fromEntries(["GROK_WEB_FETCH", "GROK_SUBAGENTS", "GROK_WRITE_FILE", "GROK_GOAL", "GROK_LSP_TOOLS",
      "GROK_BACKEND_SEARCH", "GROK_IMAGE_GEN", "GROK_IMAGE_EDIT", "GROK_VIDEO_GEN", "GROK_AGENT_HOST_HOSTED_MCP"]
      .map(name => [name, "0"])),
    GROK_MAX_MCP_OUTPUT_BYTES: "2097152",
  });
});
