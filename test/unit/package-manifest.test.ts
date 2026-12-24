import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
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
