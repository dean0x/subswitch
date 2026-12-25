import type { Stats } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, normalize, sep } from "node:path";
import { err, ok, type Result } from "./result.js";

export const MAX_BINARY_PARENT_DEPTH = 1024;
const MAX_SYMLINKS = 40;
const APP_BUNDLE_SUFFIX = ".app";
const MAC_ADMIN_GID = 80;
const HOMEBREW_PREFIXES = ["/opt/homebrew", "/usr/local"] as const;
export type HomebrewPrefix = typeof HOMEBREW_PREFIXES[number];
type BinaryStat = Pick<Stats, "isFile" | "isDirectory" | "uid" | "mode"> & Partial<Pick<Stats, "gid">>;

export type BinaryTrustError = "missing_path" | "untrusted_path";

export type TreeTrustFs = Pick<BinaryTrustFs, "lstat" | "realpath" | "uid" | "platform">;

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
export const isTrustedBinaryFile = (stat: Pick<BinaryStat, "isFile" | "uid" | "mode">, uid: number): boolean =>
  stat.isFile() && ownedByUserOrRoot(stat, uid) && !sharedWrite(stat);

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
const standardAdminMode = (stat: BinaryStat, fs: TreeTrustFs): boolean =>
  fs.platform === "darwin" && stat.gid === MAC_ADMIN_GID && (stat.mode & 0o7777) === 0o775;

const STRICT_LIB_POLICY: ParentPolicy = { ...LIB_POLICY, allowSticky: false };

const allowsSharedParent = (parent: string, stat: BinaryStat, fs: TreeTrustFs, policy: ParentPolicy): boolean => {
  if (policy.strictBelow !== undefined && under(parent, policy.strictBelow)) return false;
  if (policy.allowSticky === true && (stat.mode & 0o1000) !== 0) return true;
  if (!standardAdminMode(stat, fs)) return false;
  // A link target can keep dot segments. The caller refuses a parent that is a link, so this gives the actual path.
  if (policy.homebrewFolders?.includes(normalize(parent)) === true) return true;
  return policy.allowMacApplications === true && parent === "/Applications" && stat.uid === 0;
};

const trustedParent = (path: string, stat: BinaryStat, fs: TreeTrustFs, uid: number, policy: ParentPolicy): boolean =>
  stat.isDirectory() && ownedByUserOrRoot(stat, uid) && (!sharedWrite(stat) || allowsSharedParent(path, stat, fs, policy));

const checkBinaryParents = (
  directory: string, fs: TreeTrustFs, uid: number, policy: ParentPolicy,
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

/** Check an install-tree path without following links or allowing sticky shared parents. */
export const resolveTrustedTreePath = (
  candidate: string, kind: "directory" | "file", fs: TreeTrustFs,
): Result<string, BinaryTrustError> => {
  const uid = fs.uid;
  if (uid === undefined || !isAbsolute(candidate) || normalize(candidate) !== candidate) return err("untrusted_path");
  try {
    if (!checkBinaryParents(dirname(candidate), fs, uid, STRICT_LIB_POLICY)) return err("untrusted_path");
    const stat = fs.lstat(candidate);
    const trusted = kind === "file" ? isTrustedBinaryFile(stat, uid)
      : stat.isDirectory() && ownedByUserOrRoot(stat, uid) && !sharedWrite(stat);
    if (!trusted) return err("untrusted_path");
  } catch (cause) {
    return err(isMissingPath(cause) ? "missing_path" : "untrusted_path");
  }
  try {
    return fs.realpath(candidate) === candidate ? ok(candidate) : err("untrusted_path");
  } catch {
    return err("untrusted_path");
  }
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
    if (!isAbsolute(real) || directory.includes(delimiter) || !isTrustedBinaryFile(fs.lstat(real), uid)) {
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
        return path === real && isTrustedBinaryFile(stat, uid);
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
