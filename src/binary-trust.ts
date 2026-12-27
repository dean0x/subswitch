import type { Stats } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, normalize, sep } from "node:path";
import { readBoundedRegularFile } from "./bounded-file.js";
import { err, ok, type Result } from "./result.js";

export const MAX_BINARY_PARENT_DEPTH = 1024;
const MAX_SYMLINKS = 40;
const APP_BUNDLE_SUFFIX = ".app";
const MAC_ADMIN_GID = 80;
const PASSWD_FILE = "/etc/passwd";
const GROUP_FILE = "/etc/group";
const MAX_ACCOUNT_FILE_BYTES = 1024 * 1024;
const ACCOUNT_ID = /^(?:0|[1-9][0-9]{0,9})$/;
export const HOMEBREW_PREFIXES = ["/opt/homebrew", "/usr/local"] as const;
export type HomebrewPrefix = typeof HOMEBREW_PREFIXES[number];
type BinaryStat = Pick<Stats, "isFile" | "isDirectory" | "uid" | "mode"> & Partial<Pick<Stats, "gid">>;

export type BinaryTrustError = "missing_path" | "untrusted_path";

export interface BinaryTrustOptions {
  readonly allowMacApplications?: boolean;
}

export interface ExecutableTrustOptions {
  /** Accept the standard macOS Homebrew Cellar folder as a parent. Users in the admin group can write to it. */
  readonly allowHomebrewCellar?: boolean;
  /** Accept the standard macOS Homebrew Caskroom parent for this package only. */
  readonly allowHomebrewCaskroom?: string;
}

export interface FileTrustOptions {
  /** Accept the standard macOS Homebrew `lib` folder as a parent. Users in the admin group can write to it. */
  readonly allowHomebrewLib?: boolean;
}

export interface BinaryTrustFs {
  readonly realpath: (path: string) => string;
  readonly lstat: (path: string) => BinaryStat;
  readonly checkExecutable: (path: string) => void;
  readonly uid: number | undefined;
  readonly platform?: NodeJS.Platform;
  /** The gid of the private group of the user, or undefined. Only the Linux checks call it. */
  readonly privateGroup?: () => number | undefined;
}

export interface LinkedBinaryTrustFs extends BinaryTrustFs {
  readonly lstat: (path: string) => BinaryStat & Pick<Stats, "isSymbolicLink">;
  readonly readlink: (path: string) => string;
}

export interface AppBundleTrustFs extends LinkedBinaryTrustFs {
  // Read CFBundleExecutable from the checked file. Return undefined if it is not a string.
  readonly readBundleExecutable: (infoPlist: string) => string | undefined;
}

export interface TrustedAppBundle {
  readonly bundle: string;
  readonly executable: string;
}

const ownedByUserOrRoot = (stat: Pick<BinaryStat, "uid">, uid: number): boolean => stat.uid === uid || stat.uid === 0;
const sharedWrite = (stat: Pick<BinaryStat, "mode">): boolean => (stat.mode & 0o022) !== 0;

type GroupTrust = Pick<BinaryTrustFs, "platform" | "privateGroup">;
// On Linux, the private group of the user can write to a file or folder that the user owns. Root and all other users cannot.
const privateGroupWrite = (stat: Pick<BinaryStat, "uid" | "gid" | "mode">, uid: number, fs: GroupTrust): boolean =>
  fs.platform === "linux" && (stat.mode & 0o022) === 0o020 && stat.uid === uid && stat.uid !== 0
  && stat.gid !== undefined && stat.gid === fs.privateGroup?.();

/** Without `fs`, no group can write to the file. */
export const isTrustedBinaryFile = (
  stat: Pick<BinaryStat, "isFile" | "uid" | "gid" | "mode">, uid: number, fs: GroupTrust = {},
): boolean => stat.isFile() && ownedByUserOrRoot(stat, uid) && (!sharedWrite(stat) || privateGroupWrite(stat, uid, fs));

// The fields of each entry of a passwd or group file. Undefined if one line is not clear.
const accountEntries = (text: string, fields: number): readonly (readonly string[])[] | undefined => {
  const entries = text.split("\n").filter((line) => line !== "" && !line.startsWith("#")).map((line) => line.split(":"));
  // A name cannot be empty, start with a space, or start a compat line with `+` or `-`.
  return entries.every((entry) => entry.length === fields && /^[^\s+-]/.test(entry[0] ?? "")) ? entries : undefined;
};

/**
 * The gid of the private group of `uid`: its primary group, with the name of the user, and with no other user in it.
 * Undefined if a fact is missing or not clear.
 */
export const privateGroupOf = (uid: number, passwd: string, group: string): number | undefined => {
  const users = accountEntries(passwd, 7)?.map(([name = "", , id = "", gid = ""]) => ({ name, id, gid }));
  const groups = accountEntries(group, 4)?.map(([name = "", , gid = "", members = ""]) => ({ name, gid, members }));
  if (users === undefined || groups === undefined || !users.every((entry) => ACCOUNT_ID.test(entry.id))
    || ![...users, ...groups].every((entry) => ACCOUNT_ID.test(entry.gid))) return undefined;
  const [user, ...sameUid] = users.filter((entry) => Number(entry.id) === uid);
  if (user === undefined || sameUid.length > 0) return undefined;
  const { name, gid } = user;
  const sameUser = users.filter((entry) => entry.name === name || entry.gid === gid);
  const [own, ...sameGroup] = groups.filter((entry) => entry.name === name || entry.gid === gid);
  if (sameUser.length !== 1 || own === undefined || sameGroup.length > 0) return undefined;
  return own.name === name && own.gid === gid && (own.members === "" || own.members === name) ? Number(gid) : undefined;
};

/** Undefined if the file is missing, too large or not readable. */
export const readAccountFile = (path: string): string | undefined => {
  const read = readBoundedRegularFile(path, MAX_ACCOUNT_FILE_BYTES);
  // One character for each byte: two different names stay different.
  return read.ok ? read.value?.toString("latin1") : undefined;
};

/** Each call reads the two files again, so a new member of the group has an effect with no restart. */
export const livePrivateGroup = (
  uid: number | undefined, read: (path: string) => string | undefined = readAccountFile,
) => (): number | undefined => {
  if (uid === undefined) return undefined;
  const passwd = read(PASSWD_FILE);
  const group = read(GROUP_FILE);
  return passwd === undefined || group === undefined ? undefined : privateGroupOf(uid, passwd, group);
};

const isMissingPath = (cause: unknown): boolean =>
  cause instanceof Error && "code" in cause && (cause.code === "ENOENT" || cause.code === "ENOTDIR");

// CLI paths permit sticky shared ancestors. Each macOS exception applies only to the policy that names it.
interface ParentPolicy extends BinaryTrustOptions {
  readonly allowSticky?: boolean;
  readonly homebrewFolders?: readonly string[];
  readonly strictBelow?: string;
}
const CLI_POLICY: ParentPolicy = { allowSticky: true };
const homebrewPolicy = (folder: "Cellar" | "lib" | "Caskroom") =>
  ({ ...CLI_POLICY, homebrewFolders: HOMEBREW_PREFIXES.map((prefix) => `${prefix}/${folder}`) });
const CELLAR_POLICY = homebrewPolicy("Cellar");
const LIB_POLICY = homebrewPolicy("lib");
const CASKROOM_POLICY = homebrewPolicy("Caskroom");

const under = (path: string, root: string): boolean => path.startsWith(`${root}${sep}`);
export const homebrewCaskroomFor = (path: string): string | undefined =>
  CASKROOM_POLICY.homebrewFolders.find((root) => under(path, root));
const standardAdminMode = (stat: BinaryStat, fs: BinaryTrustFs): boolean =>
  fs.platform === "darwin" && stat.gid === MAC_ADMIN_GID && (stat.mode & 0o7777) === 0o775;

const allowsSharedParent = (parent: string, stat: BinaryStat, fs: BinaryTrustFs, policy: ParentPolicy): boolean => {
  if (policy.strictBelow !== undefined && under(parent, policy.strictBelow)) return false;
  if (policy.allowSticky === true && (stat.mode & 0o1000) !== 0) return true;
  if (!standardAdminMode(stat, fs)) return false;
  // A link target can keep dot segments. The caller refuses a parent that is a link, so this gives the actual path.
  if (policy.homebrewFolders?.includes(normalize(parent)) === true) return true;
  return policy.allowMacApplications === true && parent === "/Applications" && stat.uid === 0;
};

const trustedParent = (path: string, stat: BinaryStat, fs: BinaryTrustFs, uid: number, policy: ParentPolicy): boolean =>
  stat.isDirectory() && ownedByUserOrRoot(stat, uid)
  && (!sharedWrite(stat) || allowsSharedParent(path, stat, fs, policy) || privateGroupWrite(stat, uid, fs));

const checkBinaryParents = (
  directory: string, fs: BinaryTrustFs, uid: number, policy: ParentPolicy,
): boolean => {
  let parent = directory;
  for (let depth = 0; depth < MAX_BINARY_PARENT_DEPTH; depth++) {
    const stat = fs.lstat(parent);
    if (!trustedParent(parent, stat, fs, uid, policy)) return false;
    const next = dirname(parent);
    if (next === parent) return true;
    parent = next;
  }
  return false;
};

const checkedCaskroom = (root: string, stat: BinaryStat, fs: BinaryTrustFs, uid: number, real: string, pkg: string): boolean =>
  isExecutableName(pkg) && under(real, join(root, pkg)) && stat.isDirectory() && ownedByUserOrRoot(stat, uid)
  && standardAdminMode(stat, fs);

const checkFile = (
  candidate: string, fs: BinaryTrustFs, policy: ParentPolicy, executable: boolean, caskPackage?: string,
): Result<string, BinaryTrustError> => {
  const uid = fs.uid;
  if (!isAbsolute(candidate) || uid === undefined) return err("untrusted_path");
  let real: string;
  try {
    real = fs.realpath(candidate);
  } catch (cause) {
    return err(isMissingPath(cause) ? "missing_path" : "untrusted_path");
  }
  try {
    const directory = dirname(real);
    if (!isAbsolute(real) || directory.includes(delimiter) || !isTrustedBinaryFile(fs.lstat(real), uid, fs)) {
      return err("untrusted_path");
    }
    const caskroom = caskPackage === undefined ? undefined : homebrewCaskroomFor(real);
    if (caskroom !== undefined && caskPackage !== undefined
      && !checkedCaskroom(caskroom, fs.lstat(caskroom), fs, uid, real, caskPackage)) return err("untrusted_path");
    const parents = caskroom === undefined ? policy : { ...CASKROOM_POLICY, strictBelow: caskroom };
    if (!checkBinaryParents(directory, fs, uid, parents)) return err("untrusted_path");
    if (executable) fs.checkExecutable(real);
    return ok(real);
  } catch {
    return err("untrusted_path");
  }
};

const checkExecutable = (
  candidate: string, fs: BinaryTrustFs, policy: ParentPolicy,
): Result<string, "untrusted_path"> => {
  const result = checkFile(candidate, fs, policy, true);
  return result.ok ? result : err("untrusted_path");
};

export const resolveTrustedExecutable = (
  candidate: string, fs: BinaryTrustFs, options: ExecutableTrustOptions = {},
): Result<string, BinaryTrustError> =>
  checkFile(candidate, fs, options.allowHomebrewCellar === true ? CELLAR_POLICY : CLI_POLICY, true, options.allowHomebrewCaskroom);

/** Check each parent and link of the selected path before use of the canonical executable. */
export const checkExecutableLinks = (
  candidate: string, real: string, fs: LinkedBinaryTrustFs, options: ExecutableTrustOptions = {},
): boolean => {
  const uid = fs.uid;
  if (uid === undefined || !isAbsolute(candidate) || !isAbsolute(real)) return false;
  const pkg = options.allowHomebrewCaskroom;
  const caskroom = pkg === undefined ? undefined : homebrewCaskroomFor(real);
  const bin = caskroom === undefined ? undefined : join(dirname(caskroom), "bin");
  const policy: ParentPolicy = caskroom === undefined ? CLI_POLICY : { ...CASKROOM_POLICY, strictBelow: caskroom };
  // Only the initial executable link may use the shared bin parent of its own prefix.
  const binPolicy: ParentPolicy = bin === undefined ? policy : { homebrewFolders: [bin] };
  const segments = (path: string): string[] => path.split(/\/+/, MAX_BINARY_PARENT_DEPTH + 1).reverse();
  const pending = segments(candidate);
  if (pending.length > MAX_BINARY_PARENT_DEPTH) return false;
  let parent: string = sep;
  let links = 0;
  try {
    if (!trustedParent(sep, fs.lstat(sep), fs, uid, policy)) return false;
    for (let i = 0; i < MAX_BINARY_PARENT_DEPTH && pending.length > 0; i++) {
      const part = pending.pop();
      if (!part || part === ".") continue;
      if (part === "..") { parent = dirname(parent); continue; }
      const path = join(parent, part);
      const stat = fs.lstat(path);
      if (pkg !== undefined && CASKROOM_POLICY.homebrewFolders.includes(path)
        && (stat.isSymbolicLink() || !checkedCaskroom(path, stat, fs, uid, real, pkg))) return false;
      if (stat.isSymbolicLink()) {
        if (!ownedByUserOrRoot(stat, uid) || ++links > MAX_SYMLINKS) return false;
        const target = fs.readlink(path);
        const next = segments(target);
        if (target.length === 0 || pending.length + next.length > MAX_BINARY_PARENT_DEPTH) return false;
        if (isAbsolute(target)) parent = sep;
        for (const segment of next) pending.push(segment);
      } else if (pending.length === 0) {
        return path === real && isTrustedBinaryFile(stat, uid, fs);
      } else {
        const allowBin = path === bin && candidate === `${bin}${sep}${pending[0]}` && pending.length === 1;
        if (!trustedParent(path, stat, fs, uid, allowBin ? binPolicy : policy)) return false;
        parent = path;
      }
    }
  } catch {
    return false;
  }
  return false;
};

/** Check a file that another program reads. It does not have to be executable. */
export const resolveTrustedFile = (
  candidate: string, fs: BinaryTrustFs, options: FileTrustOptions = {},
): Result<string, BinaryTrustError> =>
  checkFile(candidate, fs, options.allowHomebrewLib === true ? LIB_POLICY : CLI_POLICY, false);

// Check each launch path link and its parents, not just the final path. Each link target must be below `within`, if given.
const checkAppLinks = (
  candidate: string, real: string, fs: AppBundleTrustFs, uid: number, policy: ParentPolicy, within?: string,
): boolean => {
  let entry = candidate;
  for (let hop = 0; hop <= MAX_SYMLINKS; hop++) {
    const parent = dirname(entry);
    if (!checkBinaryParents(parent, fs, uid, policy)) return false;
    const stat = fs.lstat(entry);
    if (!stat.isSymbolicLink()) return fs.realpath(entry) === real;
    if (!ownedByUserOrRoot(stat, uid)) return false;
    const target = fs.readlink(entry);
    // Keep dot segments until the parent check sees the actual path to the link target.
    // Remove empty segments: lstat follows a link that has a slash at its end.
    entry = (isAbsolute(target) ? target : `${parent}${sep}${target}`).replace(/\/{2,}/g, sep);
    if (within !== undefined && !normalize(entry).startsWith(`${within}${sep}`)) return false;
  }
  return false;
};

const isExecutableName = (name: string): boolean => name.length > 0 && name !== "." && name !== ".."
  && basename(name) === name && !name.includes(delimiter) && !name.includes("\0");

export const resolveTrustedAppBundle = (
  candidate: string, fs: AppBundleTrustFs, options: BinaryTrustOptions = {},
): Result<TrustedAppBundle, "untrusted_path"> => {
  const uid = fs.uid;
  if (!isAbsolute(candidate) || uid === undefined) return err("untrusted_path");
  try {
    const bundle = fs.realpath(candidate);
    if (!isAbsolute(bundle) || !bundle.endsWith(APP_BUNDLE_SUFFIX) || !checkAppLinks(candidate, bundle, fs, uid, options)) {
      return err("untrusted_path");
    }
    const stat = fs.lstat(bundle);
    if (!stat.isDirectory() || !ownedByUserOrRoot(stat, uid) || sharedWrite(stat)) return err("untrusted_path");
    const contents = join(bundle, "Contents");
    const plist = join(contents, "Info.plist");
    if (!checkBinaryParents(contents, fs, uid, options) || !isTrustedBinaryFile(fs.lstat(plist), uid)) {
      return err("untrusted_path");
    }
    const name = fs.readBundleExecutable(plist);
    if (name === undefined || !isExecutableName(name)) return err("untrusted_path");
    const launchPath = join(contents, "MacOS", name);
    const executable = checkExecutable(launchPath, fs, options);
    if (!executable.ok || !executable.value.startsWith(`${bundle}${sep}`)) return err("untrusted_path");
    if (executable.value !== launchPath && !checkAppLinks(launchPath, executable.value, fs, uid, options)) {
      return err("untrusted_path");
    }
    return ok({ bundle, executable: executable.value });
  } catch {
    return err("untrusted_path");
  }
};

export const resolveTrustedAppCli = (
  candidate: string, fs: AppBundleTrustFs, options: BinaryTrustOptions = {},
): Result<string, "untrusted_path"> => {
  const uid = fs.uid;
  if (uid === undefined) return err("untrusted_path");
  const executable = checkExecutable(candidate, fs, options);
  if (!executable.ok) return executable;
  try {
    if (!checkAppLinks(candidate, executable.value, fs, uid, options)) return err("untrusted_path");
    const bundleEnd = executable.value.indexOf(`${APP_BUNDLE_SUFFIX}${sep}`);
    if (bundleEnd !== -1) {
      const bundle = executable.value.slice(0, bundleEnd + APP_BUNDLE_SUFFIX.length);
      if (!resolveTrustedAppBundle(bundle, fs, options).ok) return err("untrusted_path");
    }
    return executable;
  } catch {
    return err("untrusted_path");
  }
};

/** Check a Homebrew program: the link in the `bin` folder, and each path that it leads to in the Cellar folder of its formula. */
export const resolveTrustedHomebrewCli = (
  prefix: HomebrewPrefix, formula: string, fs: AppBundleTrustFs,
): Result<string, "untrusted_path"> => {
  const uid = fs.uid;
  if (uid === undefined) return err("untrusted_path");
  const link = `${prefix}/bin/${formula}`;
  const cellar = `${prefix}/Cellar`;
  const keg = `${cellar}/${formula}`;
  const policy: ParentPolicy = { homebrewFolders: [`${prefix}/bin`, cellar] };
  const executable = checkExecutable(link, fs, policy);
  if (!executable.ok || !executable.value.startsWith(`${keg}/`)) return err("untrusted_path");
  try {
    return checkAppLinks(link, executable.value, fs, uid, policy, keg) ? executable : err("untrusted_path");
  } catch {
    return err("untrusted_path");
  }
};
