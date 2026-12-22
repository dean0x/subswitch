import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type Stats } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { TextDecoder } from "node:util";
import { z } from "zod";
import { parseOllamaAddress } from "./ollama-address.js";
import { ollamaList } from "./ollama-list.js";
import {
  ollamaLookupName, ollamaModelRoutability, ollamaTagsDigestSchema, parseOllamaVersion,
  type OllamaModelEvidence, type OllamaNotRoutable,
} from "./ollama-models.js";
import { isPrivateFile, stagePrivateWrite } from "./private-file.js";
import { err, ok, type Result } from "./result.js";
import { isPrivateFolder } from "./routing/state-dir.js";
import { SUBSWITCH_VERSION } from "./version.js";

const SCHEMA_VERSION = 1;
const MAX_ROWS = 256;
const MAX_BYTES = 256 * 1024;
const PRIVATE_FILE_MODE = 0o600;
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const evidenceSchema = z.strictObject({
  key: z.strictObject({ canonicalName: z.string(), address: z.string(), serverVersion: z.string(), digest: ollamaTagsDigestSchema }),
  locality: z.enum(["local", "remote", "unverified"]),
  hasUnverifiedKeys: z.boolean(),
  hasTools: z.boolean(),
  runner: z.enum(["mlx", "ggml", "llamacpp"]).optional(),
  runnerKind: z.enum(["llama-shift", "llama-no-shift", "mlx", "go"]).optional(),
  trainedContext: z.int().nonnegative().optional(),
});
const snapshotSchema = z.strictObject({
  schemaVersion: z.literal(SCHEMA_VERSION),
  address: z.string(),
  endpointId: z.string(),
  serverVersion: z.string(),
  subswitchVersion: z.string().min(1).max(100).optional(),
  revision: z.int().positive(),
  evidence: ollamaList(evidenceSchema, { limit: MAX_ROWS }),
});

interface SnapshotLocation {
  readonly directory: string;
  readonly path: string;
  readonly address: string;
  readonly endpointId: string;
}

export interface OllamaSnapshotInput {
  readonly serverVersion: string;
  readonly revision: number;
  readonly evidence: readonly OllamaModelEvidence[];
}

/** A report row, not proof of the current listener or permission to chat. */
interface SnapshotRow {
  readonly evidence: OllamaModelEvidence;
  readonly verdict: { readonly routable: true; readonly numCtx: number }
    | { readonly routable: false; readonly reason: OllamaNotRoutable };
}

export interface OllamaSnapshot {
  readonly endpointId: string;
  readonly serverVersion: string;
  readonly subswitchVersion?: string | undefined;
  readonly revision: number;
  readonly rows: readonly SnapshotRow[];
}

type ReadFault = "absent" | "unsafe" | "invalid";
type StageFault = "unsafe" | "invalid" | "stale" | "write_failed";
export interface StagedOllamaSnapshot {
  publish(allowed: () => boolean): Promise<Result<void, StageFault>>;
  discard(): Promise<void>;
}

const endpointIdFor = (address: string): string => createHash("sha256").update(address).digest("hex");

export function ollamaSnapshotLocation(directory: string, address: string): Result<SnapshotLocation, "unsafe" | "invalid"> {
  if (!parseOllamaAddress(address).ok) return err("invalid");
  if (!isAbsolute(directory) || process.getuid === undefined || !constants.O_NOFOLLOW || !constants.O_NONBLOCK) return err("unsafe");
  // Normalize the folder so a final slash cannot cause lstat to follow a link.
  const parent = resolve(directory);
  const endpointId = endpointIdFor(address);
  return ok({ directory: parent, path: join(parent, `ollama-${endpointId}.json`), address, endpointId });
}

export const OllamaSnapshotStateSchema = z.strictObject({
  endpointId: z.string().regex(/^[a-f0-9]{64}$/),
  snapshotRevision: z.int().positive().nullable(),
});

/** Use the same endpoint and revision in every report. An absent or refused snapshot has no revision. */
export function ollamaSnapshotState(
  address: string, snapshot: Result<OllamaSnapshot, ReadFault>,
): z.infer<typeof OllamaSnapshotStateSchema> {
  return { endpointId: endpointIdFor(address), snapshotRevision: snapshot.ok ? snapshot.value.revision : null };
}

function evaluateSnapshot(input: unknown, location: SnapshotLocation, expectedVersion?: string): Result<OllamaSnapshot, "invalid"> {
  const parsed = snapshotSchema.safeParse(input);
  if (!parsed.success) return err("invalid");
  const { address, endpointId, serverVersion, subswitchVersion, revision, evidence } = parsed.data;
  if (address !== location.address || endpointId !== location.endpointId || !parseOllamaVersion(serverVersion).ok ||
      (expectedVersion !== undefined && serverVersion !== expectedVersion)) return err("invalid");

  const rows: SnapshotRow[] = [];
  const seen = new Set<string>();
  for (const row of evidence) {
    const { key, runner, runnerKind, trainedContext } = row;
    if (key.address !== address || key.serverVersion !== serverVersion) return err("invalid");
    const facts = { ...row, runner, runnerKind, trainedContext };
    const result = ollamaModelRoutability(facts);
    if (!result.ok && result.error === "invalid_id") return err("invalid");
    const name = ollamaLookupName(key.canonicalName);
    if (seen.has(name)) return err("invalid");
    seen.add(name);
    rows.push({ evidence: facts, verdict: result.ok ? { routable: true, numCtx: result.value.numCtx }
      : { routable: false, reason: result.error } });
  }
  return ok({ endpointId, serverVersion, subswitchVersion, revision, rows });
}

function decodeSnapshot(bytes: Buffer, location: SnapshotLocation, expectedVersion?: string): Result<OllamaSnapshot, "invalid"> {
  try {
    const input: unknown = JSON.parse(strictUtf8.decode(bytes));
    return evaluateSnapshot(input, location, expectedVersion);
  } catch {
    return err("invalid");
  }
}

function sameNode(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function sameFile(before: Stats, after: Stats): boolean {
  return isPrivateFile(after) && (after.mode & 0o7777) === PRIVATE_FILE_MODE && sameNode(before, after) &&
    before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
}

function parentStillPrivate(directory: string, parent: Stats): boolean {
  const current = lstatSync(directory, { throwIfNoEntry: false });
  return current !== undefined && isPrivateFolder(current) && sameNode(parent, current);
}

/** The reader uses one descriptor. It does not open a socket or create a folder or file. */
function readBytes(location: SnapshotLocation, requiredParent?: Stats): Result<Buffer, ReadFault> {
  const { directory, path } = location;
  try {
    const parent = lstatSync(directory, { throwIfNoEntry: false });
    if (parent === undefined) return err(requiredParent === undefined ? "absent" : "unsafe");
    if (!isPrivateFolder(parent) || (requiredParent !== undefined && !sameNode(parent, requiredParent))) return err("unsafe");
    const before = lstatSync(path, { throwIfNoEntry: false });
    if (before === undefined) return err(parentStillPrivate(directory, parent) ? "absent" : "unsafe");
    if (!isPrivateFile(before) || (before.mode & 0o7777) !== PRIVATE_FILE_MODE) return err("unsafe");

    const fd = openSync(path, READ_FLAGS);
    try {
      const opened = fstatSync(fd);
      if (!sameFile(before, opened)) return err("unsafe");
      const buffer = Buffer.alloc(MAX_BYTES + 1);
      let size = 0;
      // Each call adds a byte or reaches EOF. The buffer bounds the call count.
      for (let reads = 0; reads < buffer.length && size < buffer.length; reads++) {
        const count = readSync(fd, buffer, size, buffer.length - size, size);
        if (count === 0) break;
        size += count;
      }
      const after = fstatSync(fd);
      const current = lstatSync(path);
      if (size !== Math.min(opened.size, buffer.length) || !sameFile(opened, after) || !sameFile(after, current) ||
          !parentStillPrivate(directory, parent)) return err("unsafe");
      return size > MAX_BYTES ? err("invalid") : ok(buffer.subarray(0, size));
    } finally {
      closeSync(fd);
    }
  } catch {
    return err("unsafe");
  }
}

/** A stopped server has no live version to supply. Pass a known version to require an exact match. */
export function readOllamaSnapshot(directory: string, address: string, expectedVersion?: string): Result<OllamaSnapshot, ReadFault> {
  const location = ollamaSnapshotLocation(directory, address);
  if (!location.ok) return location;
  const bytes = readBytes(location.value);
  return bytes.ok ? decodeSnapshot(bytes.value, location.value, expectedVersion) : bytes;
}

function encodeSnapshot(snapshot: OllamaSnapshotInput, location: SnapshotLocation): Result<string, "invalid"> {
  if (snapshot.evidence.length > MAX_ROWS) return err("invalid");
  // Keep only the S5 projection. Do not serialize capabilities, verdicts or reply text.
  const evidence = snapshot.evidence.map(({ key, locality, hasUnverifiedKeys, hasTools, runner, runnerKind, trainedContext }) => ({
    key: { canonicalName: key.canonicalName, address: key.address, serverVersion: key.serverVersion, digest: key.digest },
    locality, hasUnverifiedKeys, hasTools, runner, runnerKind, trainedContext,
  }));
  const record = { schemaVersion: SCHEMA_VERSION, address: location.address, endpointId: location.endpointId,
    serverVersion: snapshot.serverVersion, subswitchVersion: SUBSWITCH_VERSION, revision: snapshot.revision, evidence };
  if (!evaluateSnapshot(record, location).ok) return err("invalid");
  const text = JSON.stringify(record);
  return Buffer.byteLength(text, "utf8") <= MAX_BYTES ? ok(text) : err("invalid");
}

function checkCurrent(location: SnapshotLocation, parent: Stats, revision: number): Result<void, StageFault> {
  const bytes = readBytes(location, parent);
  if (!bytes.ok) return bytes.error === "unsafe" ? err("unsafe") : ok(undefined);
  // A version change does not reset the revision for this address.
  const current = decodeSnapshot(bytes.value, location);
  return current.ok && current.value.revision >= revision ? err("stale") : ok(undefined);
}

/** Stage in an existing private folder. The active relay owns publication for this address. */
export async function stageOllamaSnapshot(
  directory: string, address: string, snapshot: OllamaSnapshotInput, allowed: () => boolean = () => true,
): Promise<Result<StagedOllamaSnapshot, StageFault>> {
  const target = ollamaSnapshotLocation(directory, address);
  if (!target.ok) return target;
  const location = target.value;
  const revision = snapshot.revision;
  const contents = encodeSnapshot(snapshot, location);
  if (!contents.ok) return contents;
  let parent: Stats;
  try {
    parent = lstatSync(location.directory);
    if (!isPrivateFolder(parent)) return err("unsafe");
  } catch {
    return err("unsafe");
  }
  const staged = await stagePrivateWrite(location.path, contents.value, () => "write_failed" as const, allowed);
  if (!staged.ok) return staged;
  const { publish, discard } = staged.value;
  return ok({
    discard,
    async publish(allowed) {
      let fault: StageFault | undefined;
      const published = publish(() => {
        // The epoch and on-disk revision checks share the same synchronous turn as rename.
        const check = allowed() ? checkCurrent(location, parent, revision) : err("stale" as const);
        if (!check.ok) fault = check.error;
        return check.ok;
      });
      if (published.ok) return published;
      await discard();
      return err(fault ?? published.error);
    },
  });
}
