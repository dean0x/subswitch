import { closeSync, constants, fstatSync, lstatSync, openSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { AGY_ALLOW_RECORD_BYTES, AGY_DENIAL_MARKER, agyAllowKey } from "./agy-controls.js";
import { AGY_FIXED_LIMITS } from "./agy-limits.js";

const { maxHookInputBytes, maxHookEvidenceBytes, maxMcpBodyBytes } = AGY_FIXED_LIMITS;
const INPUT_MS = 1500;
const BRIDGE = /^ss[a-z2-7]{16}$/;
const PATH = /^\/[A-Za-z0-9._/-]+$/;
const TOOL = /^[A-Za-z0-9_.-]+$/;
const REFUSAL = "Subswitch refused this agy tool";
const uid = process.getuid?.();
type Decision = "allow" | "deny";

const readName = async (): Promise<string> => {
  const data = Buffer.alloc(maxHookInputBytes);
  let size = 0;
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; process.stdin.destroy(); }, INPUT_MS);
  try {
    // Each iteration consumes at least one byte or leaves the loop.
    let chunks = 0;
    for await (const chunk of process.stdin) {
      if (!Buffer.isBuffer(chunk) || ++chunks > maxHookInputBytes || chunk.length > maxHookInputBytes - size) return "";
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
      closeSync(openSync(join(folder, AGY_DENIAL_MARKER), create | constants.O_EXCL, 0o600));
      return;
    }
    const fd = openSync(path, create | constants.O_APPEND | constants.O_NONBLOCK, 0o600);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o7777) !== 0o600 || stat.nlink !== 1
        || stat.size > maxHookEvidenceBytes - AGY_ALLOW_RECORD_BYTES) return;
      writeSync(fd, `${agyAllowKey(tool)}\n`);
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
  const decision = tool.startsWith(prefix) && tool.length > prefix.length && tool.length <= maxMcpBodyBytes + prefix.length
    && TOOL.exec(tool)?.[0] === tool ? "allow" : "deny";
  recordEvidence(evidence, decision, tool);
  const reply = decision === "allow" ? { decision } : { decision, reason: `${REFUSAL} (bridge ${bridge}).` };
  process.stdout.write(JSON.stringify(reply) + "\n");
}
