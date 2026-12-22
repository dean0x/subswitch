import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

// The relay checks this entry file only. Keep its runtime dependencies built in.
const MAX_INPUT_BYTES = 2 * 1024 * 1024;
const MAX_EVIDENCE_BYTES = 64 * 1024;
const MAX_MCP_BODY_BYTES = 1024 * 1024;
const DENIAL_MARKER = "denied";
const INPUT_MS = 1500;
const BRIDGE = /^ss[a-z2-7]{16}$/;
const PATH = /^\/[A-Za-z0-9._/-]+$/;
const TOOL = /^[A-Za-z0-9_.-]+$/;
const REFUSAL = "Subswitch refused this agy tool";
const uid = process.getuid?.();
type Decision = "allow" | "deny";

const readName = async (): Promise<string> => {
  const data = Buffer.alloc(MAX_INPUT_BYTES);
  let size = 0;
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; process.stdin.destroy(); }, INPUT_MS);
  try {
    // Each iteration consumes at least one byte or leaves the loop.
    let chunks = 0;
    for await (const chunk of process.stdin) {
      if (!Buffer.isBuffer(chunk) || ++chunks > MAX_INPUT_BYTES || chunk.length > MAX_INPUT_BYTES - size) return "";
      chunk.copy(data, size);
      size += chunk.length;
    }
    if (timedOut) return "";
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, size)));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed) || !("toolCall" in parsed)) return "";
    const call = parsed.toolCall;
    if (call === null || typeof call !== "object" || Array.isArray(call) || !("name" in call)) return "";
    return typeof call.name === "string" ? call.name : "";
  } catch { return ""; }
  finally { clearTimeout(timer); }
};

const recordEvidence = (path: string, decision: Decision, tool: string): void => {
  try {
    const folder = dirname(path);
    const parent = lstatSync(folder);
    if (uid === undefined || !parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o7777) !== 0o700) return;
    const create = constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW;
    if (decision === "deny") {
      closeSync(openSync(join(folder, DENIAL_MARKER), create | constants.O_EXCL, 0o600));
      return;
    }
    const record = `${createHash("sha256").update(tool).digest("hex")}\n`;
    const fd = openSync(path, create | constants.O_APPEND | constants.O_NONBLOCK, 0o600);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o7777) !== 0o600 || stat.nlink !== 1
        || stat.size > MAX_EVIDENCE_BYTES - record.length) return;
      writeSync(fd, record);
    } finally { closeSync(fd); }
  } catch {
    // An existing denial needs no new record. The relay refuses unsafe or missing evidence for bridge calls.
  }
};

const [bridgeFlag, bridge, evidenceFlag, evidenceArg] = process.argv.slice(2);
const evidence = resolve(process.cwd(), "../evidence/hook.jsonl");
if (process.argv.length !== 6 || bridgeFlag !== "--bridge" || bridge === undefined || BRIDGE.exec(bridge)?.[0] !== bridge
  || evidenceFlag !== "--evidence" || evidenceArg !== evidence || PATH.exec(evidence)?.[0] !== evidence) {
  process.stdout.write(JSON.stringify({ decision: "deny", reason: `${REFUSAL}.` }) + "\n");
} else {
  const tool = await readName();
  const prefix = `mcp_${bridge}_`;
  const decision = tool.startsWith(prefix) && tool.length > prefix.length && tool.length <= MAX_MCP_BODY_BYTES + prefix.length
    && TOOL.exec(tool)?.[0] === tool ? "allow" : "deny";
  recordEvidence(evidence, decision, tool);
  const reply = decision === "allow" ? { decision } : { decision, reason: `${REFUSAL} (bridge ${bridge}).` };
  process.stdout.write(JSON.stringify(reply) + "\n");
}
