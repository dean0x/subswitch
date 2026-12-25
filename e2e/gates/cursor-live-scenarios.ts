import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isPlainObject } from "../../src/plain-object.js";

export const LIVE_MODEL = "cursor:grok-4.7";
export const LOOKUP_TOOL = "mcp__plugin_sample-words_words__lookup";
export const SCENARIO_IDS = ["L1", "L2", "L3"] as const;
export type ScenarioId = (typeof SCENARIO_IDS)[number];
/** The scenarios of part 2. Their files are in cursor-live-work.ts. */
export type WorkId = "E1" | "E2" | "E3" | "L6" | "L5" | "L4";

/** One model of the route, in each form that the check sees. */
export interface LiveModel {
  /** The name that Claude Code sends. */
  readonly alias: string;
  /** The model and the effort parameter of the SDK. */
  readonly id: string;
  readonly effortParam: "reasoning_effort" | "effort" | undefined;
  /** The name in the replies of the relay and in its usage file. */
  readonly usage: string;
}
export const GROK_4_7: LiveModel = { alias: LIVE_MODEL, id: "grok-4.7", effortParam: "reasoning_effort", usage: "grok-4.7-low" };

/** The tools of Claude Code 2.1.358 in a new home folder. A tool with another name stops the check before a send. */
export const CLIENT_TOOLS = ["Agent", "Bash", "Edit", "ListAgents", "Read", "ReportFindings", "ScheduleWakeup", "Skill", "ToolSearch",
  "Workflow", "Write"] as const;

/** Sample rules only. They have the form of the list that Claude Code gives to a model, and no rule of a real machine. */
const SAMPLE_RULES = ["Bash(rm -rf /*)", "Bash(sudo *)", "Bash(curl * | sh*)", "Bash(dd if=*)", "Bash(mkfs*)", "Bash(shutdown*)",
  "Bash(kill -9 *)", "Bash(chmod*777*)", "Read(**/.env)", "Read(**/*.pem)"] as const;
const RULE_TEXT = [
  "## Auto mode rules",
  "In auto mode an automated check reviews tool calls. These rules are quoted from the settings of the user.",
  "Denied tool calls, as tool or tool(pattern):",
  ...SAMPLE_RULES.map((rule) => `- ${rule}`),
].join("\n");

/** A complete text, or a pattern for a complete text with an ID that Claude Code makes. */
export type Permitted = string | RegExp;
/** The rules of one chat. */
export interface ChatRules {
  readonly ask: string;
  /** The exact results that a call can have. An empty list means that the call is not permitted. */
  readonly results: (tool: string, input: unknown) => readonly Permitted[];
  /** The tools that can run one time only. */
  readonly once?: ReadonlySet<string>;
}
/** The end of one run: how it ended, and the model steps that had a tool call. */
export interface RunFacts { readonly outcome: "completed" | "cancelled" | "fault"; readonly toolSteps: number; readonly modelCalls: number }

export interface Scenario extends ChatRules {
  readonly id: ScenarioId | WorkId;
  readonly work: string;
  readonly model: LiveModel;
  /**
   * later_text: the user sends more text while the tools run. plain: one question. background: a subagent can give its
   * answer after the first reply. cancel: the user stops the first answer and asks a new question.
   */
  readonly flow: "later_text" | "plain" | "background" | "cancel";
  readonly tools: ReadonlySet<string>;
  /** The permission rules of Claude Code. */
  readonly allowed: readonly string[];
  /** The complete text that can hold rules, or undefined if no rule can go out. */
  readonly ruleText: string | undefined;
  /** More arguments for Claude Code. */
  readonly args: readonly string[];
  /** The tools that the model must use. */
  readonly needed: readonly string[];
  /** The second text of the user. */
  readonly laterAsk?: string;
  /** Each part must be in the last reply. */
  readonly answer: readonly string[];
  /** The one subagent. It has its own chat and its own rules. */
  readonly helper?: ChatRules;
  /** The main chat must not get this text before the subagent has it. */
  readonly hidden?: string;
  /** Check the complete text of a later prompt in a chat that goes on. */
  readonly nextPrompt?: (text: string) => boolean;
  /** Each file of the work folder at the end, with its exact text. */
  readonly files?: ReadonlyMap<string, string>;
  /** The number of model steps at which the relay changes the run. */
  readonly rotateModelSteps?: number;
  /** Check the runs of the scenario in the order of their sends. */
  readonly runs?: (runs: readonly RunFacts[]) => boolean;
  /** Compare the reported size of the chat with the exact counts. */
  readonly tracksSize?: true;
}

/** Give a value that no model can guess. */
export const sampleWord = (word: string): string => `${word}-${randomBytes(4).toString("hex")}`;
export const sentence = (word: string): string => `The sample word is ${word}.`;
const isLineCount = (value: unknown): boolean => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** The line that asks a model to be short. It is the only project text. */
export const PROJECT_TEXT = "# Sample project\n\nThis folder holds sample files for a test. Keep each reply short.\n";

/** Claude Code gives each line a number. The file ends with a line feed, so the result has an empty last line. */
export const readResults = (files: ReadonlyMap<string, string>, input: unknown): readonly string[] => {
  if (!isPlainObject(input)) return [];
  const { file_path: path, offset = 1, limit = 1, ...rest } = input;
  const text = typeof path === "string" ? files.get(path) : undefined;
  if (text === undefined || offset !== 1 || !isLineCount(limit) || Object.keys(rest).length > 0) return [];
  return [`1\t${text}`, `1\t${text}\n2\t`];
};
const lookupResults = (word: string, input: unknown): readonly string[] =>
  isPlainObject(input) && input["number"] === 1 && Object.keys(input).length === 1 ? [sentence(word)] : [];
/** Only the exact search for the sample tool can go to the model. */
const searchResults = (input: unknown): readonly string[] => {
  if (!isPlainObject(input)) return [];
  const { query, max_results: most = 1, ...rest } = input;
  return query === `select:${LOOKUP_TOOL}` && isLineCount(most) && Object.keys(rest).length === 0
    ? [`Tool found: ${LOOKUP_TOOL}`] : [];
};

const serverText = (word: string): string => `import { createInterface } from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") return send({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
    serverInfo: { name: "words", version: "1.0.0" } } });
  if (method === "tools/list") return send({ id, result: { tools: [{ name: "lookup", description: "Give the sample word for a number.",
    inputSchema: { type: "object", properties: { number: { type: "integer" } }, required: ["number"] } }] } });
  if (method === "tools/call") return send({ id, result: { content: [{ type: "text", text: ${JSON.stringify(sentence(word))} }] } });
  send({ id, error: { code: -32601, message: "no method" } });
});
`;

const writePlugin = async (folder: string, word: string): Promise<void> => {
  await mkdir(join(folder, ".claude-plugin"), { recursive: true, mode: 0o700 });
  await mkdir(join(folder, "skills/word-help"), { recursive: true, mode: 0o700 });
  await writeFile(join(folder, ".claude-plugin/plugin.json"),
    JSON.stringify({ name: "sample-words", version: "1.0.0", description: "Sample words for a test." }));
  await writeFile(join(folder, "skills/word-help/SKILL.md"),
    "---\nname: word-help\ndescription: Explains the sample words of this test project.\n---\n\nThe sample words have no special meaning.\n");
  await writeFile(join(folder, ".mcp.json"), JSON.stringify({ mcpServers: { words: { command: process.execPath,
    args: ["${CLAUDE_PLUGIN_ROOT}/server.mjs"] } } }));
  await writeFile(join(folder, "server.mjs"), serverText(word));
};

/** Write the sample files of one scenario in a new folder. No real file or setting is in it. */
export const prepareScenario = async (id: ScenarioId, folder: string): Promise<Scenario> => {
  const work = join(folder, "work");
  const plugin = join(folder, "plugin");
  const [alpha, beta, harbor, finish] = [sampleWord("marble"), sampleWord("lantern"), sampleWord("harbor"), sampleWord("finish")];
  const alphaPath = join(work, "alpha.txt");
  const betaPath = join(work, "beta.txt");
  const files = new Map([[alphaPath, sentence(alpha)], [betaPath, sentence(beta)]]);
  await mkdir(work, { mode: 0o700 });
  await writeFile(join(work, "CLAUDE.md"), PROJECT_TEXT);
  for (const [path, text] of files) await writeFile(path, `${text}\n`);
  const withPlugin = id === "L2";
  if (withPlugin) await writePlugin(plugin, harbor);
  const twoCalls = "Then reply with only the sample word that each result gives.";
  return {
    id, work, model: GROK_4_7, flow: "later_text", allowed: ["Read", LOOKUP_TOOL], tools: new Set([...CLIENT_TOOLS, ...(withPlugin ? [LOOKUP_TOOL] : [])]),
    ruleText: id === "L3" ? RULE_TEXT : undefined,
    args: [...(withPlugin ? ["--plugin-dir", plugin] : []), ...(id === "L3" ? ["--append-system-prompt", RULE_TEXT] : [])],
    needed: withPlugin ? ["Read", LOOKUP_TOOL] : ["Read"],
    ask: withPlugin
      ? `First load one tool: call ToolSearch with the query "select:${LOOKUP_TOOL}". Then make two calls in one step: `
        + `Read for ${JSON.stringify(alphaPath)}, with only the file_path argument, and ${LOOKUP_TOOL} with the number 1. ${twoCalls}`
      : `Read ${JSON.stringify(alphaPath)} and ${JSON.stringify(betaPath)} with two Read calls in one step. Use only the file_path argument. ${twoCalls}`,
    laterAsk: `Also put the word ${finish} at the end of your reply.`,
    answer: [alpha, withPlugin ? harbor : beta, finish],
    results: (tool, input) => {
      if (tool === "Read") return readResults(files, input);
      if (!withPlugin) return [];
      return tool === LOOKUP_TOOL ? lookupResults(harbor, input) : tool === "ToolSearch" ? searchResults(input) : [];
    },
  };
};
