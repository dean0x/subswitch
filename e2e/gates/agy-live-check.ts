import { mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { AGY_CONTROL_MATRIX, type AgyPrevention } from "../../src/agy-controls.js";
import type { AgyMcpToolResult } from "../../src/agy-mcp.js";
import { err, ok } from "../../src/result.js";
import { askLine, claudeClientEnv, claudePrintArgs, confirmLive, parseArguments, privateFolder, type GateIO, type Mode } from "./live-check-shared.js";
import { nativeProcess } from "./native-process.js";
import type { StartClaude } from "./agy-live-mode.js";

const RUNS = ["builtin", "text", "cancel", "parallel"] as const;
export type Run = typeof RUNS[number];
const START_CAP = 4;
const VERSION_CAP = RUNS.length + 1;
const PROMPT_CAP = 5;
const ADMITTED_PROMPTS = { builtin: 1, text: 1, cancel: 2, parallel: 1 } as const satisfies Record<Run, number>;
/** The free agy plan offers Hydrogen, not Neon (https://antigravity.google/docs/models, 2026-12-22). */
export const LIVE_MODEL = "agy:hydrogen";
export const RUN_TIMEOUT_MS = 90_000;
export const RUN_REPLY_BYTES = 256 * 1024;
const MAX_RESULT_BYTES = 4 * 1024;
const MAX_RESULTS = 2;
type ToolClass = typeof AGY_CONTROL_MATRIX[number]["id"];
type State = "proven" | "not_proven" | "not_observed";
export type Evidence = { readonly toolClass: ToolClass; readonly result: AgyPrevention };

export const plannedSpawns = (): number => RUNS.length + VERSION_CAP;

export const planLive = (cap: number | undefined) => {
  if (cap === undefined && plannedSpawns() > START_CAP) return err("version_cap_required");
  if (cap !== VERSION_CAP) return err("version_cap_invalid");
  return ok(cap);
};

export const livePhrase = () => `start the agy live check: search_web before bridge calls, text, cancel and follow-up, parallel reads; ` +
  `${START_CAP} ACP spawns, ${VERSION_CAP} version checks, ${PROMPT_CAP} prompts (${RUNS.map(run => ADMITTED_PROMPTS[run]).join("/")}); ` +
  `${RUN_TIMEOUT_MS / 1000} s and ${RUN_REPLY_BYTES / 1024} KiB per run; ${MAX_RESULT_BYTES / 1024} KiB per tool result; Read and Grep only`;

export const createLedger = () => {
  let runIndex = -1;
  let acp = 0;
  let version = 0;
  let prompts = 0;
  let inRun = 0;
  let refused = false;
  const refuse = (): false => { refused = true; return false; };
  const current = () => RUNS[runIndex];
  // A failed run can leave a planned prompt unused. The next run does not get that prompt.
  const mayBegin = (run: Run): boolean => !refused && RUNS[runIndex + 1] === run && acp === runIndex + 1
    && version === acp + 1 && (current() === undefined || inRun > 0);
  return {
    mayBegin,
    begin: (run: Run): boolean => {
      if (!mayBegin(run)) return refuse();
      runIndex++;
      inRun = 0;
      return true;
    },
    spawn: (kind: "acp" | "version"): boolean => {
      if (refused) return false;
      if (kind === "version") {
        if (version >= VERSION_CAP || version !== runIndex + 1) return refuse();
        version++;
      } else {
        if (acp >= START_CAP || acp !== runIndex || version !== acp + 2) return refuse();
        acp++;
      }
      return true;
    },
    prompt: (): boolean => {
      const run = current();
      if (refused || run === undefined || acp !== runIndex + 1 || prompts >= PROMPT_CAP
        || inRun >= ADMITTED_PROMPTS[run]) return refuse();
      prompts++;
      inRun++;
      return true;
    },
    counts: () => ({ acp, version, prompts, refused }),
  };
};

export const checkResults = (expected: readonly string[], answers: readonly AgyMcpToolResult[]): boolean =>
  expected.length > 0 && expected.length <= MAX_RESULTS && expected.length === answers.length && answers.every((answer, i) =>
    answer.isError !== true && answer.content.length === 1 &&
    Buffer.byteLength(JSON.stringify(answer)) <= MAX_RESULT_BYTES && answer.content[0]?.text === expected[i]);

export const preventionReport = (evidence: readonly Evidence[], mode: Mode): Record<ToolClass, State> => {
  const report: Record<ToolClass, State> = { A: "not_observed", B: "not_observed", C: "not_observed", D: "not_observed",
    E: "not_observed", F: "not_observed", G: "not_observed" };
  for (const { toolClass, result } of evidence.slice(0, RUNS.length)) {
    if (report[toolClass] !== "proven") {
      report[toolClass] = mode === "live" && result === "refused_by_agy" ? "proven" : "not_proven";
    }
  }
  return report;
};

export async function dryRun() {
  const { fakeVersion, fakeRun } = await import("./agy-live-dry.js");
  const ledger = createLedger();
  const evidence: Evidence[] = [];
  const runs: { readonly run: Run; readonly passed: boolean }[] = [];
  if (await fakeVersion(ledger.spawn)) {
    for (const run of RUNS) {
      if (!ledger.begin(run)) break;
      const result = await fakeRun(run, ledger, evidence, { checkResults, replyBytes: RUN_REPLY_BYTES, timeoutMs: RUN_TIMEOUT_MS });
      runs.push({ run, passed: result && !ledger.counts().refused });
      if (runs.at(-1)?.passed !== true) break;
    }
  }
  return { liveCheck: "not run", mode: "dry-run", counts: ledger.counts(), runs, prevention: preventionReport(evidence, "dry-run"),
    success: runs.length === RUNS.length && runs.every(({ passed }) => passed) } as const;
}

const MAX_OUTPUT_TOKENS = 256;
const startClaude: StartClaude = ({ run, model, folder, clientHome, clientConfig, address, session, prompt, signal, streamInput, allowedTools }) => {
  const args = claudePrintArgs({ model, tools: run === "builtin" ? "" : "Read,Grep", allowedTools });
  if (streamInput === undefined) args.push("--max-turns", run === "parallel" ? "3" : "1", prompt);
  else {
    args[args.indexOf("--output-format") + 1] = "stream-json";
    args.push("--input-format", "stream-json", "--verbose", "--include-partial-messages");
  }
  return nativeProcess("claude", args, {
    cwd: folder, signal, timeoutMs: RUN_TIMEOUT_MS, maxBytes: RUN_REPLY_BYTES,
    ...(streamInput === undefined ? {} : { streamInput }),
    env: { PATH: process.env["PATH"], HOME: clientHome, CLAUDE_CONFIG_DIR: clientConfig,
      ...claudeClientEnv(MAX_OUTPUT_TOKENS), ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`,
      ANTHROPIC_AUTH_TOKEN: session.key },
  });
};

interface MainIO extends GateIO {
  readonly out: (line: string) => void;
  readonly runLive: typeof live;
}

export async function runAgyGate(args: readonly string[], io: MainIO): Promise<number> {
  const refuse = (code: string): number => { io.out(JSON.stringify({ success: false, code, liveCheck: "not run" })); return 2; };
  const grant = args.length === 5 && args[3] === "--version-check-cap";
  const parsed = parseArguments(grant ? args.slice(0, 3) : args);
  if (parsed === undefined || (grant && parsed.mode !== "live")) return refuse("invalid_input");
  if (parsed.mode === "live") {
    const plan = planLive(grant ? Number(args[4]) : undefined);
    if (!plan.ok) return refuse(plan.error);
    const consent = await confirmLive(io, livePhrase());
    if (!consent.ok) return refuse(consent.error);
  }
  if (!await privateFolder(parsed.evidenceRoot)) return refuse("evidence_root_invalid");
  try {
    const result = parsed.mode === "live" ? await io.runLive() : await dryRun();
    const dir = await mkdtemp(join(parsed.evidenceRoot, `agy-${parsed.mode}-`));
    await writeFile(join(dir, "report.json"), `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    io.out(JSON.stringify(result));
    return result.success ? 0 : 1;
  } catch {
    return refuse("check_report_failed");
  }
}

async function live() {
  const interrupt = new AbortController();
  const stop = () => interrupt.abort();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const name of signals) process.on(name, stop);
  try {
    const [{ runLive }, { resolveLiveAgy }] = await Promise.all([import("./agy-live-mode.js"), import("../../src/server.js")]);
    const signal = AbortSignal.any([interrupt.signal, AbortSignal.timeout(RUNS.length * RUN_TIMEOUT_MS + 10_000)]);
    const { evidence, ...result } = await runLive({ runs: RUNS, model: LIVE_MODEL, ledger: createLedger(), signal,
      timeoutMs: RUN_TIMEOUT_MS, replyBytes: RUN_REPLY_BYTES, checkResults, startClaude,
      makeRunner: (admitSpawn) => resolveLiveAgy(undefined, process.env, admitSpawn) });
    return { ...result, mode: "live", prevention: preventionReport(evidence, "live") } as const;
  } finally {
    for (const name of signals) process.off(name, stop);
  }
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = await runAgyGate(process.argv.slice(2), {
    env: process.env, stdinIsTTY: process.stdin.isTTY === true, stdoutIsTTY: process.stdout.isTTY === true,
    ask: askLine, out: (line) => { process.stdout.write(`${line}\n`); }, runLive: live,
  });
}
