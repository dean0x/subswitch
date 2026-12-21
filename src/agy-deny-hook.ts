import { closeSync, constants, fstatSync, lstatSync, openSync, unlinkSync, writeSync } from "node:fs";
import { dirname, resolve } from "node:path";

const MAX_BYTES = 64 * 1024;
const INPUT_MS = 1500;
const MAX_LOCK_TRIES = 20;
const BRIDGE = /^ss[a-z2-7]{16}$/;
const PATH = /^\/[A-Za-z0-9._/-]+$/;
const TOOL = /^[A-Za-z0-9_.-]+$/;
const REFUSAL = "Subswitch refused this agy tool";
const uid = process.getuid?.();
type Decision = "allow" | "deny";

const readName = async (): Promise<string> => {
  const data = Buffer.alloc(MAX_BYTES);
  let size = 0;
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; process.stdin.destroy(); }, INPUT_MS);
  try {
    // Each iteration consumes at least one byte or leaves the loop.
    let chunks = 0;
    for await (const chunk of process.stdin) {
      if (!Buffer.isBuffer(chunk) || ++chunks > MAX_BYTES || chunk.length > MAX_BYTES - size) return "";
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

const appendEvidence = (path: string, decision: Decision, tool: string): void => {
  const record = Buffer.from(JSON.stringify({ decision, tool: tool.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 64) }) + "\n");
  const lock = `${path}.lock`;
  let lockFd: number | undefined;
  try {
    const parent = lstatSync(dirname(path));
    if (uid === undefined || !parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o7777) !== 0o700) return;
    for (let i = 0; i < MAX_LOCK_TRIES; i++) {
      try {
        lockFd = openSync(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        break;
      } catch (cause) {
        if (!(cause instanceof Error) || !("code" in cause) || cause.code !== "EEXIST") return;
        const wait = new Int32Array(new SharedArrayBuffer(4));
        Atomics.wait(wait, 0, 0, 5);
      }
    }
    if (lockFd === undefined) return;
    const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o7777) !== 0o600 || stat.nlink !== 1) return;
      if (stat.size <= MAX_BYTES - record.length) writeSync(fd, record);
    } finally { closeSync(fd); }
  } catch {
    // Evidence is local detection data. It never changes the hook decision.
  } finally {
    if (lockFd !== undefined) {
      try { closeSync(lockFd); } catch { /* The caller still needs the decision. */ }
      try { unlinkSync(lock); } catch { /* Leave the lock for the workspace sweep. */ }
    }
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
  const decision = tool.startsWith(prefix) && tool.length > prefix.length && TOOL.exec(tool)?.[0] === tool ? "allow" : "deny";
  appendEvidence(evidence, decision, tool);
  const reply = decision === "allow" ? { decision } : { decision, reason: `${REFUSAL} (bridge ${bridge}).` };
  process.stdout.write(JSON.stringify(reply) + "\n");
}
