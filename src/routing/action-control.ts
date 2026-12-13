import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, unlinkSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { isPrivateFile, stagePrivateWrite, type StagedPrivateWrite } from "../private-file.js";
import { err, ok, type Result } from "../result.js";
import { RoutingError } from "./routing-types.js";
import { isPrivateFolder } from "./state-dir.js";

const MAX_BYTES = 4096;
export const actionDirectory = (home = homedir()): string => join(home, ".cache", "subswitch", "actions");
export const actionControlPath = (port: number, directory = actionDirectory()): string => join(directory, String(port), "control.json");
export const ActionCapabilitySchema = z.string().regex(/^[a-f0-9]{64}$/);
const OwnerSchema = z.strictObject({ pid: z.int().positive(), capability: ActionCapabilitySchema });
const ControlSchema = OwnerSchema.extend({ schemaVersion: z.literal(1), port: z.int().min(1).max(65_535) });
export type ActionControlOwner = Readonly<z.infer<typeof OwnerSchema>>;

const hasCode = (error: unknown, code: string): boolean => error instanceof Error && "code" in error && error.code === code;
const matches = (a: ActionControlOwner | undefined, b: ActionControlOwner | undefined): boolean =>
  a?.pid === b?.pid && a?.capability === b?.capability;

function readControlAt(port: number, path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) return undefined;
  const refused = () => new RoutingError("action_control_file_not_private", 503);
  if (!isPrivateFile(stat) || stat.size > MAX_BYTES) throw refused();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const openStat = fstatSync(fd);
    if (!isPrivateFile(openStat) || openStat.size > MAX_BYTES || openStat.ino !== stat.ino || openStat.dev !== stat.dev) throw refused();
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    if (bytes > MAX_BYTES || bytes !== fstatSync(fd).size) throw refused();
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, bytes)));
    const parsed = ControlSchema.safeParse(value);
    if (!parsed.success || parsed.data.port !== port) throw new RoutingError("invalid_action_control_file", 503);
    return parsed.data;
  } finally {
    closeSync(fd);
  }
}

function verifyDirectory(directory: string, path: string): void {
  for (const folder of [directory, join(path, "..")]) {
    if (!isPrivateFolder(lstatSync(folder))) throw new RoutingError("action_control_directory_not_private", 503);
  }
}

async function prepareDirectory(directory: string, path: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!isPrivateFolder(lstatSync(directory))) throw new RoutingError("action_control_directory_not_private", 503);
  await mkdir(join(path, ".."), { recursive: true, mode: 0o700 });
  verifyDirectory(directory, path);
}

const unchanged = (port: number, directory: string, path: string, owner: ActionControlOwner | undefined): boolean => {
  verifyDirectory(directory, path);
  const current = readControlAt(port, path);
  return current === undefined || matches(current, owner);
};

export async function publishActionControl(
  port: number, capability: string, actionsDirectory = actionDirectory(), pid = process.pid,
): Promise<() => Promise<void>> {
  const path = actionControlPath(port, actionsDirectory);
  await prepareDirectory(actionsDirectory, path);
  const record = ControlSchema.parse({ schemaVersion: 1, pid, port, capability });
  const staged = await stagePrivateWrite(path, JSON.stringify(record), (cause) => cause);
  if (!staged.ok) throw staged.error;
  const published = staged.value.publish(() => { verifyDirectory(actionsDirectory, path); return true; });
  await staged.value.discard();
  if (!published.ok) throw published.error;
  return async () => { removeOwnActionControl(port, record, actionsDirectory); };
}

/** Exit cleanup does not remove an unreadable or replaced file. */
export function removeOwnActionControl(port: number, owner: ActionControlOwner, actionsDirectory = actionDirectory()): void {
  try {
    const path = actionControlPath(port, actionsDirectory);
    verifyDirectory(actionsDirectory, path);
    if (matches(readControlAt(port, path), owner)) unlinkSync(path);
  } catch {
    // Exit cleanup is best effort.
  }
}

export interface StagedActionControl extends StagedPrivateWrite {
  restore(): Result<void, "unsafe_path">;
}

/** Stage the child value and, if present, the old relay's value before either is published. */
export async function stageActionControl(
  port: number, old: ActionControlOwner | undefined, next: ActionControlOwner | undefined, actionsDirectory = actionDirectory(),
): Promise<Result<StagedActionControl, "unsafe_path">> {
  const path = actionControlPath(port, actionsDirectory);
  const failure = (): "unsafe_path" => "unsafe_path";
  if (old === undefined && next === undefined) {
    // Version 1 does not use a control file. In particular, do not remove another owner's file.
    return ok({ publish: () => ok(undefined), restore: () => ok(undefined), discard: async () => {} });
  }
  const stage = async (owner: ActionControlOwner | undefined): Promise<Result<StagedPrivateWrite, "unsafe_path">> => {
    if (owner === undefined) return ok({
      discard: async () => {},
      publish(allowed = () => true) {
        // Only a missing file at unlink is harmless. A missing parent during the guard is not.
        try { if (!allowed()) return err(failure()); }
        catch { return err(failure()); }
        try { unlinkSync(path); return ok(undefined); }
        catch (cause) { return hasCode(cause, "ENOENT") ? ok(undefined) : err(failure()); }
      },
    });
    const record = ControlSchema.safeParse({ ...owner, schemaVersion: 1, port });
    return record.success ? stagePrivateWrite(path, JSON.stringify(record.data), failure) : err(failure());
  };
  try { await prepareDirectory(actionsDirectory, path); }
  catch { return err(failure()); }
  const [child, parent] = await Promise.all([stage(next), stage(old)]);
  const discard = async (): Promise<void> => {
    await Promise.all([child.ok && child.value.discard(), parent.ok && parent.value.discard()]);
  };
  if (!child.ok || !parent.ok) { await discard(); return err(failure()); }
  return ok({
    discard,
    publish: (allowed = () => true) => child.value.publish(() => unchanged(port, actionsDirectory, path, old) && allowed()),
    restore: () => parent.value.publish(() => unchanged(port, actionsDirectory, path, next)),
  });
}

export function readActionControlOwner(
  port: number, directory = actionDirectory(),
): Result<ActionControlOwner | undefined, "unsafe_path"> {
  try {
    const path = actionControlPath(port, directory);
    const owner = readControlAt(port, path);
    if (owner !== undefined) verifyDirectory(directory, path);
    return ok(owner === undefined ? undefined : { pid: owner.pid, capability: owner.capability });
  } catch { return err("unsafe_path"); }
}

export async function readActionControl(
  port: number, actionsDirectory?: string,
): Promise<{ port: number; capability: string } | undefined> {
  const value = readControlAt(port, actionControlPath(port, actionsDirectory));
  if (value === undefined) return undefined;
  try {
    process.kill(value.pid, 0);
  } catch (cause) {
    if (hasCode(cause, "ESRCH")) return undefined;
    throw new RoutingError("action_control_owner_unavailable", 503);
  }
  return { port, capability: value.capability };
}
