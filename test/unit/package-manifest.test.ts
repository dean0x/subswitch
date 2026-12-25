import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cpSync, globSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { it } from "node:test";
import { z } from "zod";

const SDK = "@cursor/sdk";
const VERSION = "1.6.1";
const names = z.record(z.string(), z.string()).default({});
const manifest = z.object({
  dependencies: names, devDependencies: names, peerDependencies: names, optionalDependencies: names,
  bundledDependencies: z.unknown().optional(), bundleDependencies: z.unknown().optional(),
});
const entry = manifest.extend({
  version: z.string().optional(), resolved: z.string().optional(), integrity: z.string().optional(),
  hasInstallScript: z.boolean().optional(),
});
const readJson = (name: string): unknown => JSON.parse(readFileSync(new URL(`../../${name}`, import.meta.url), "utf8"));

it("declares the reviewed SDK as an exact optional dependency only", () => {
  const pkg = manifest.parse(readJson("package.json"));
  assert.equal(pkg.optionalDependencies[SDK], VERSION);
  assert.equal(pkg.dependencies[SDK], undefined);
  assert.equal(pkg.devDependencies[SDK], undefined);
  assert.equal(pkg.peerDependencies[SDK], undefined);
  assert.equal(pkg.bundledDependencies, undefined);
  assert.equal(pkg.bundleDependencies, undefined);
});

it("packs only the modules of the source, also with an old file in dist, and no SDK file", { timeout: 60_000 }, async (t) => {
  const repo = fileURLToPath(new URL("../../", import.meta.url));
  const base = mkdtempSync(join(realpathSync(tmpdir()), "package-contents-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const copy = join(base, "package");
  mkdirSync(join(copy, "dist/nested"), { recursive: true });
  for (const name of ["package.json", "tsconfig.json", "tsconfig.build.json", "src"]) cpSync(join(repo, name), join(copy, name), { recursive: true });
  symlinkSync(join(repo, "node_modules"), join(copy, "node_modules"));
  for (const name of ["old-module.js", "nested/old-module.js"]) writeFileSync(join(copy, "dist", name), "export {};\n");
  // The dry run writes no package. It installs nothing and does not contact the registry.
  const { stdout } = await promisify(execFile)("npm", ["pack", "--dry-run", "--json", "--offline"], {
    cwd: copy, timeout: 50_000, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024,
    env: { PATH: process.env["PATH"], HOME: base, npm_config_cache: join(base, "npm-cache"), npm_config_update_notifier: "false" },
  });
  const [pack] = z.array(z.object({ files: z.array(z.object({ path: z.string() })) })).parse(JSON.parse(stdout));
  const files = pack?.files.map(({ path }) => path) ?? [];
  const modules = globSync("**/*.ts", { cwd: join(repo, "src") }).map((name) => `dist/${name.replace(/\.ts$/, ".js")}`);
  assert.deepEqual(files.filter((path) => path.startsWith("dist/")).sort(), modules.sort());
  assert.ok(files.includes("dist/cursor-sdk-host.js"));
  assert.deepEqual(files.filter((path) => /node_modules|@cursor/.test(path)), []);
});

it("locks the SDK tree to registry tarballs with integrity and no install scripts", () => {
  const { packages } = z.object({ packages: z.record(z.string(), entry) }).parse(readJson("package-lock.json"));
  const root = `node_modules/${SDK}`;
  assert.equal(packages[""]?.optionalDependencies[SDK], VERSION);
  assert.equal(packages[root]?.version, VERSION);
  const queue = new Set([root]);
  for (const path of queue) {
    assert.ok(queue.size <= 32, "SDK lock tree exceeds the loader cap");
    const pkg = packages[path];
    assert.ok(pkg, path);
    assert.match(pkg.resolved ?? "", /^https:\/\/registry\.npmjs\.org\//, path);
    assert.match(pkg.integrity ?? "", /^sha512-[A-Za-z0-9+/]+={0,2}$/, path);
    assert.equal(pkg.hasInstallScript, undefined, path);
    for (const name of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies })) {
      let cursor = path;
      for (let depth = 0; depth <= path.split("/").length; depth++) {
        const candidate = `${cursor === "." ? "" : `${cursor}/`}node_modules/${name}`;
        if (packages[candidate] !== undefined) {
          queue.add(candidate);
          break;
        }
        assert.notEqual(cursor, ".", `Missing lock entry for ${name} from ${path}`);
        cursor = posix.dirname(cursor);
      }
    }
  }
});
