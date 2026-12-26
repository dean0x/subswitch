import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const PRELOAD = "deny-exec-file";
const SOURCES = [PRELOAD, "network-recorder", "fs-path-recorder", "host-programs"] as const;
let preloadUrl: string | undefined;

/**
 * The URL of deny-exec-file.ts as plain JavaScript. A built child and its workers load it without
 * tsx, so no compile time uses part of a product deadline. The folder exists until this process ends.
 */
export const plainPreload = (): string => {
  if (preloadUrl !== undefined) return preloadUrl;
  const folder = mkdtempSync(join(tmpdir(), "subswitch-preload-"));
  process.once("exit", () => rmSync(folder, { recursive: true, force: true }));
  writeFileSync(join(folder, "package.json"), '{"type":"module"}');
  for (const name of SOURCES) {
    writeFileSync(join(folder, `${name}.js`), stripTypeScriptTypes(readFileSync(new URL(`./${name}.ts`, import.meta.url), "utf8")));
  }
  return preloadUrl = pathToFileURL(join(folder, `${PRELOAD}.js`)).href;
};
