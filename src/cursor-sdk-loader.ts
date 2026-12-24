import { closeSync, constants, fstatSync, lstatSync, opendirSync, openSync, readSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import { isTrustedBinaryFile, resolveTrustedTreePath, type TreeTrustFs } from "./binary-trust.js";
import { err, ok, type Result } from "./result.js";

const SDK = "@cursor/sdk";
const SDK_ENTRY = "./dist/esm/index.js";
const REVIEWED_VERSIONS = ["1.6.1"] as const;
type SdkVersion = typeof REVIEWED_VERSIONS[number];
const MAX_MANIFEST_BYTES = 32 * 1024;
const MAX_PACKAGES = 32;
const MAX_DEPTH = 4;
const MAX_ANCESTORS = 64;
const MAX_PACKAGE_ENTRIES = 4096;
const NPM_CACHE_HASH = /^[0-9a-f]{16}$/;
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const PLATFORM_PACKAGES = new Set([
  "@cursor/sdk-darwin-arm64", "@cursor/sdk-darwin-x64", "@cursor/sdk-linux-arm64", "@cursor/sdk-linux-x64", "@cursor/sdk-win32-x64",
]);

export const CURSOR_SDK_ERRORS = {
  sdk_missing: "The Cursor SDK is missing. To add it, reinstall Subswitch with optional dependencies.",
  sdk_incompatible: `The Cursor SDK is not compatible. Subswitch supports version ${REVIEWED_VERSIONS.join(", ")}. Reinstall Subswitch with optional dependencies.`,
} as const;
export type CursorSdkFault = keyof typeof CURSOR_SDK_ERRORS;

export interface CursorSdkLocation {
  readonly root: string;
  readonly entryUrl: URL;
  readonly version: SdkVersion;
}

interface KeyOptions {
  readonly apiKey: string;
  readonly [name: string]: unknown;
}

type SdkErrorClass = abstract new (...args: never[]) => Error;

/** Results from the SDK remain unknown until the caller checks them. */
export interface CursorSdk {
  readonly Agent: { create(options: KeyOptions): Promise<unknown>; disposeLocalStores(): Promise<unknown> };
  readonly Cursor: {
    readonly auth: { login(options?: unknown): Promise<unknown> };
    readonly models: { list(options: KeyOptions): Promise<unknown> };
  };
  readonly FileCredentialStore: new (path: string) => { load(): Promise<unknown> };
  readonly JsonlLocalAgentStore: new (folder: string) => object;
  readonly AuthenticationError: SdkErrorClass;
  readonly RateLimitError: SdkErrorClass;
  readonly NetworkError: SdkErrorClass;
  readonly RunLimitReachedError: SdkErrorClass;
  emptyFs(): unknown;
  tool(options: unknown): unknown;
}

interface InstallOptions {
  readonly installRoot: string;
  readonly fs: TreeTrustFs;
  readonly arch: string;
}

export interface CursorSdkLocateOptions extends InstallOptions {
  readonly cwd: string | (() => string);
  readonly homedir: () => string;
}

export interface CursorSdkLoadOptions extends InstallOptions {
  readonly importModule: (url: URL) => Promise<unknown>;
}

const SYSTEM_INSTALL: InstallOptions = {
  installRoot: dirname(dirname(fileURLToPath(import.meta.url))),
  fs: { lstat: lstatSync, realpath: realpathSync, uid: process.getuid?.(), platform: process.platform },
  arch: process.arch,
};

const SYSTEM_LOCATE: CursorSdkLocateOptions = {
  ...SYSTEM_INSTALL, cwd: process.cwd, homedir: () => userInfo().homedir,
};

const SYSTEM_LOAD: CursorSdkLoadOptions = { ...SYSTEM_INSTALL, importModule: (url) => import(url.href) };
const missing = err<"sdk_missing">("sdk_missing");
const incompatible = err<"sdk_incompatible">("sdk_incompatible");

const sdkExportSchema = z.object({ ".": z.object({ import: z.literal(SDK_ENTRY) }) });
const manifestSchema = z.object({
  name: z.string(), version: z.string(), type: z.unknown().optional(), main: z.string().optional(), exports: z.unknown().optional(),
  dependencies: z.unknown().optional(), peerDependencies: z.unknown().optional(), optionalDependencies: z.unknown().optional(),
});
type Manifest = z.infer<typeof manifestSchema>;

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const callable = (value: unknown): boolean => typeof value === "function";
const member = (value: unknown, key: string): unknown =>
  object(value) ? value[key] : typeof value === "function" ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined;

const SDK_CLASSES = [
  "FileCredentialStore", "JsonlLocalAgentStore", "AuthenticationError", "RateLimitError", "NetworkError", "RunLimitReachedError",
] as const;

const sdkExports = (value: unknown): value is CursorSdk => {
  if (!object(value)) return false;
  const { Agent, Cursor, emptyFs, tool } = value;
  return callable(member(Agent, "create")) && callable(member(Agent, "disposeLocalStores"))
    && SDK_CLASSES.every((name) => callable(value[name])) && callable(member(member(Cursor, "auth"), "login"))
    && callable(member(member(Cursor, "models"), "list")) && callable(emptyFs) && callable(tool);
};

const sdkVersion = (version: string): version is SdkVersion => {
  if (!/^1\.6\.(?:0|[1-9][0-9]*)$/.test(version) || version === "1.6.0") return false;
  return REVIEWED_VERSIONS.some((reviewed) => version === reviewed);
};

const within = (parent: string, child: string): boolean => {
  const path = relative(parent, child);
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
};

interface Layout {
  readonly root: string;
  readonly projectCheckFrom: string;
}

const installLayout = (installRoot: string): Layout | undefined => {
  if (!isAbsolute(installRoot) || normalize(installRoot) !== installRoot || basename(installRoot) !== "subswitch") return undefined;
  const modules = dirname(installRoot);
  if (basename(modules) !== "node_modules") return undefined;
  const prefix = dirname(modules);
  if (basename(prefix) === "lib") return { root: join(installRoot, "node_modules"), projectCheckFrom: prefix };
  const cache = dirname(prefix);
  if (basename(cache) === "_npx" && NPM_CACHE_HASH.test(basename(prefix))) {
    // npm writes its own package manifest in the hash folder.
    return { root: modules, projectCheckFrom: cache };
  }
  return undefined;
};

const isAbsent = (cause: unknown): boolean =>
  cause instanceof Error && "code" in cause && cause.code === "ENOENT";

const outsideProject = (start: string, fs: TreeTrustFs): boolean => {
  for (const dir of [start, dirname(start)]) {
    try {
      fs.lstat(join(dir, "package.json"));
      return false;
    } catch (cause) {
      if (!isAbsent(cause)) return false;
    }
  }
  return true;
};

const readManifest = (folder: string, name: string, fs: TreeTrustFs): Manifest | undefined => {
  const file = resolveTrustedTreePath(join(folder, "package.json"), "file", fs);
  if (!file.ok || fs.uid === undefined) return undefined;
  try {
    const fd = openSync(file.value, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!isTrustedBinaryFile(stat, fs.uid) || stat.size > MAX_MANIFEST_BYTES) return undefined;
      const bytes = Buffer.alloc(stat.size + 1);
      const size = readSync(fd, bytes, 0, bytes.length, 0);
      if (size !== stat.size) return undefined;
      const manifest = manifestSchema.safeParse(JSON.parse(bytes.toString("utf8", 0, size)));
      if (!manifest.success || manifest.data.name !== name) return undefined;
      const main = manifest.data.main;
      if (main !== undefined && (isAbsolute(main) || !within(folder, join(folder, main)))) return undefined;
      return manifest.data;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
};

type Dependency = { readonly name: string; readonly optional: boolean };
const dependencies = (manifest: Manifest): readonly Dependency[] | undefined => {
  const found = new Map<string, Dependency>();
  for (const [group, optional] of [
    [manifest.optionalDependencies, true], [manifest.dependencies, false], [manifest.peerDependencies, false],
  ] as const) {
    if (group === undefined) continue;
    if (!object(group)) return undefined;
    const names = Object.keys(group);
    if (names.length > MAX_PACKAGES) return undefined;
    for (const name of names) {
      if (name.length > 214 || !PACKAGE_NAME.test(name) || typeof group[name] !== "string") return undefined;
      found.set(name, { name, optional });
    }
  }
  return found.size <= MAX_PACKAGES ? [...found.values()] : undefined;
};

const findDependency = (
  root: string, from: string, name: string, fs: TreeTrustFs,
): Result<string, CursorSdkFault> => {
  let dir = from;
  for (let depth = 0; depth < MAX_ANCESTORS; depth++) {
    if (dir === root || basename(dir) !== "node_modules") {
      const modules = dir === root ? root : join(dir, "node_modules");
      const match = resolveTrustedTreePath(join(modules, name), "directory", fs);
      if (match.ok) return within(root, match.value) ? match : incompatible;
      if (match.error !== "missing_path") return incompatible;
    }
    if (dir === root) return missing;
    dir = dirname(dir);
  }
  return incompatible;
};

// Relative imports and export subpaths can load files other than the package entry.
// Check those files too. Nested node_modules folders are checked by dependency resolution.
const checkPackageFiles = (folder: string, fs: TreeTrustFs, budget: number): number | undefined => {
  const directories = [folder];
  let used = 0;
  try {
    for (let index = 0; index <= budget && index < directories.length; index++) {
      const path = directories[index];
      if (path === undefined) return undefined;
      const dir = opendirSync(path);
      try {
        for (let count = 0; count <= budget; count++) {
          const entry = dir.readSync();
          if (entry === null) break;
          if (++used > budget) return undefined;
          const child = join(path, entry.name);
          if (entry.isDirectory()) {
            if (!resolveTrustedTreePath(child, "directory", fs).ok) return undefined;
            if (entry.name !== "node_modules") directories.push(child);
          } else if (!entry.isFile() || !resolveTrustedTreePath(child, "file", fs).ok) {
            return undefined;
          }
        }
      } finally {
        dir.closeSync();
      }
    }
    return used;
  } catch {
    return undefined;
  }
};

const checkTree = (root: string, folder: string, sdk: Manifest, options: InstallOptions): boolean => {
  const { arch, fs } = options;
  const queue = [{ folder, manifest: sdk, depth: 0 }];
  const seen = new Set([folder]);
  let budget = MAX_PACKAGE_ENTRIES;
  for (let index = 0; index < MAX_PACKAGES && index < queue.length; index++) {
    const pkg = queue[index];
    if (pkg === undefined) return false;
    const used = checkPackageFiles(pkg.folder, fs, budget);
    const refs = dependencies(pkg.manifest);
    if (used === undefined || refs === undefined) return false;
    budget -= used;
    for (const { name, optional } of refs) {
      const next = findDependency(root, pkg.folder, name, fs);
      if (!next.ok) {
        if (next.error === "sdk_missing" && index === 0 && optional && PLATFORM_PACKAGES.has(name)
          && name !== `${SDK}-${fs.platform}-${arch}`) continue;
        return false;
      }
      if (seen.has(next.value)) continue;
      if (pkg.depth >= MAX_DEPTH || seen.size >= MAX_PACKAGES) return false;
      const manifest = readManifest(next.value, name, fs);
      if (manifest === undefined) return false;
      seen.add(next.value);
      queue.push({ folder: next.value, manifest, depth: pkg.depth + 1 });
    }
  }
  return true;
};

const inspect = (layout: Layout, options: InstallOptions, cwd?: string): Result<CursorSdkLocation, CursorSdkFault> => {
  const { fs } = options;
  const root = resolveTrustedTreePath(layout.root, "directory", fs);
  if (!root.ok) return root.error === "missing_path" ? missing : incompatible;
  if ((cwd !== undefined && within(cwd, root.value)) || !outsideProject(layout.projectCheckFrom, fs)) return incompatible;
  const sdk = resolveTrustedTreePath(join(root.value, SDK), "directory", fs);
  if (!sdk.ok) return sdk.error === "missing_path" ? missing : incompatible;
  const manifest = readManifest(sdk.value, SDK, fs);
  if (manifest === undefined || !sdkVersion(manifest.version) || manifest.type !== "module"
    || !sdkExportSchema.safeParse(manifest.exports).success) return incompatible;
  const entry = resolveTrustedTreePath(join(sdk.value, SDK_ENTRY), "file", fs);
  if (!entry.ok || !checkTree(root.value, sdk.value, manifest, options)) return incompatible;
  return ok({ root: root.value, version: manifest.version, entryUrl: pathToFileURL(entry.value) });
};

/** Validate the install and account paths in the relay. Do not evaluate SDK code. */
export const locateCursorSdk = (options: CursorSdkLocateOptions = SYSTEM_LOCATE): Result<CursorSdkLocation, CursorSdkFault> => {
  const layout = installLayout(options.installRoot);
  if (layout === undefined) return missing;
  try {
    const work = typeof options.cwd === "string" ? options.cwd : options.cwd();
    const home = options.homedir();
    if (!isAbsolute(work) || !isAbsolute(home)) return incompatible;
    const cwd = options.fs.realpath(work);
    const accountHome = options.fs.realpath(home);
    return inspect(layout, options, within(cwd, accountHome) ? undefined : cwd);
  } catch {
    return incompatible;
  }
};

/** Use the root the relay checked. Recheck it in the host before evaluating the module. */
export const loadCursorSdk = async (
  roots: readonly string[], options: CursorSdkLoadOptions = SYSTEM_LOAD,
): Promise<Result<CursorSdk, CursorSdkFault>> => {
  if (roots.length === 0) return missing;
  const layout = installLayout(options.installRoot);
  if (layout === undefined || roots.length !== 1 || roots[0] !== layout.root) return incompatible;
  try {
    const found = inspect(layout, options);
    if (!found.ok) return found;
    const sdk = await options.importModule(found.value.entryUrl);
    return sdkExports(sdk) ? ok(sdk) : incompatible;
  } catch {
    return incompatible;
  }
};
