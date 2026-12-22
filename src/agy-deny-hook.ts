import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

// The relay checks this entry file only. Keep its runtime dependencies built in.
const MAX_INPUT_BYTES = 2 * 1024 * 1024;
const MAX_EVIDENCE_BYTES = 64 * 1024;
const MAX_CONFIG_BYTES = 256 * 1024;
const DENIAL_MARKER = "denied";
const INPUT_MS = 1500;
const BRIDGE = /^ss[a-z2-7]{16}$/;
const EVIDENCE = /^\/[A-Za-z0-9._/-]+\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/evidence\/hook\.jsonl$/;
const TOOL = /^[A-Za-z0-9_.-]+$/;
const uid = process.getuid?.();
type Decision = "allow" | "deny";
type Fields = Readonly<Record<string, unknown>>;

const matches = (pattern: RegExp, value: string | undefined): value is string =>
  value !== undefined && pattern.exec(value)?.[0] === value;
const fields = (value: unknown): Fields | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Fields : undefined;
const only = (value: unknown): unknown => Array.isArray(value) && value.length === 1 ? value[0] : undefined;

const reply = (answer: { readonly decision: Decision; readonly reason?: string }): void => {
  process.stdout.write(JSON.stringify(answer) + "\n");
};
// agyHookRefusal in agy-controls.ts has the same texts. A test compares them.
const refuse = (cause: "" | ": wrong hook arguments" | ": wrong session folder" | ": unreadable hook input", bridge?: string): void => {
  reply({ decision: "deny", reason: `Subswitch refused this agy tool${cause}${bridge === undefined ? "" : ` (bridge ${bridge})`}.` });
};

const readCall = async (): Promise<Fields | undefined> => {
  const data = Buffer.alloc(MAX_INPUT_BYTES);
  let size = 0;
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; process.stdin.destroy(); }, INPUT_MS);
  try {
    // Each iteration consumes at least one byte or leaves the loop.
    let chunks = 0;
    for await (const chunk of process.stdin) {
      if (!Buffer.isBuffer(chunk) || ++chunks > MAX_INPUT_BYTES || chunk.length > MAX_INPUT_BYTES - size) return undefined;
      chunk.copy(data, size);
      size += chunk.length;
    }
    if (timedOut) return undefined;
    const call = fields(fields(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, size))))?.toolCall);
    return typeof call?.name === "string" ? call : undefined;
  } catch { return undefined; }
  finally { clearTimeout(timer); }
};

const privateFolder = (path: string, mode: number): boolean => {
  const stat = lstatSync(path);
  return uid !== undefined && stat.isDirectory() && stat.uid === uid && (stat.mode & 0o7777) === mode;
};

const readPrivate = (path: string): string | undefined => {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o7777) !== 0o400 || stat.nlink !== 1 || stat.size > MAX_CONFIG_BYTES) return undefined;
    const data = Buffer.alloc(stat.size);
    return readSync(fd, data, 0, data.length, 0) === data.length ? data.toString("utf8") : undefined;
  } finally { closeSync(fd); }
};

/**
 * agy selects the work folder of this process, so the session comes from the evidence argument only.
 * The hooks.json of that session must name the same bridge and the same evidence file.
 * Return the record keys of the tools that the session offers.
 */
const readSession = (evidence: string, bridge: string): ReadonlySet<string> | undefined => {
  try {
    const folder = dirname(evidence);
    const root = dirname(folder);
    const cwd = join(root, "cwd");
    const agents = join(cwd, ".agents");
    if (!privateFolder(root, 0o700) || !privateFolder(folder, 0o700) || !privateFolder(cwd, 0o500) || !privateFolder(agents, 0o500)) return undefined;
    const hook = fields(fields(JSON.parse(readPrivate(join(agents, "hooks.json")) ?? "null"))?.["subswitch-deny-tools"]);
    const command = fields(only(fields(only(hook?.PreToolUse))?.hooks))?.command;
    if (typeof command !== "string" || !command.endsWith(` '--bridge' '${bridge}' '--evidence' '${evidence}'`)) return undefined;
    const tools = readPrivate(join(root, "bridge-tools"));
    return tools === undefined ? undefined : new Set(tools.split("\n"));
  } catch { return undefined; }
};

/** agy has two forms of one bridge call. agyBridgeTool in agy-controls.ts reads them in the same way. A test compares them. */
const bridgeTool = (call: Fields, bridge: string): string | undefined => {
  const { name } = call;
  if (typeof name !== "string") return undefined;
  const prefix = `mcp_${bridge}_`;
  if (name !== "call_mcp_tool") return name.startsWith(prefix) ? name.slice(prefix.length) : undefined;
  const { ServerName, ToolName, Arguments, ...notes } = fields(call.args) ?? {};
  // agy adds these two display texts. Refuse all other fields.
  const known = Object.entries(notes).every(([key, note]) =>
    (key === "toolAction" || key === "toolSummary") && typeof note === "string");
  return ServerName === bridge && typeof ToolName === "string" && fields(Arguments) !== undefined && known ? ToolName : undefined;
};

const recordEvidence = (path: string, decision: Decision, key: string): void => {
  try {
    const folder = dirname(path);
    const create = constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW;
    if (decision === "deny") {
      closeSync(openSync(join(folder, DENIAL_MARKER), create | constants.O_EXCL, 0o600));
      return;
    }
    const record = `${key}\n`;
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

const decide = async (evidence: string, bridge: string): Promise<void> => {
  const offered = readSession(evidence, bridge);
  // This folder can belong to a different session. Write no record there.
  if (offered === undefined) { refuse(": wrong session folder", bridge); return; }
  const call = await readCall();
  const tool = call === undefined ? undefined : bridgeTool(call, bridge);
  const key = createHash("sha256").update(`mcp_${bridge}_${tool}`).digest("hex");
  const decision = matches(TOOL, tool) && offered.has(key) ? "allow" : "deny";
  recordEvidence(evidence, decision, key);
  if (decision === "allow") reply({ decision });
  else refuse(call === undefined ? ": unreadable hook input" : "", bridge);
};

const [bridgeFlag, bridgeArg, evidenceFlag, evidence] = process.argv.slice(2);
const bridge = matches(BRIDGE, bridgeArg) ? bridgeArg : undefined;
if (process.argv.length !== 6 || bridgeFlag !== "--bridge" || bridge === undefined
  || evidenceFlag !== "--evidence" || !matches(EVIDENCE, evidence) || resolve(evidence) !== evidence) {
  refuse(": wrong hook arguments", bridge);
} else await decide(evidence, bridge);
