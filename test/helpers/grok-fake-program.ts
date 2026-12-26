import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Write a program with the name `grok`. It runs the fake below in its own process, as the real one does. */
export const writeFakeGrok = async (folder: string, scenario: string): Promise<string> => {
  const bin = join(folder, `fake-bin-${scenario}`), path = join(bin, "grok");
  await mkdir(bin, { recursive: true, mode: 0o700 });
  const url = new URL("./grok-fake-acp.mjs", import.meta.url);
  url.searchParams.set("scenario", scenario);
  url.searchParams.set("helpers", join(bin, "helpers"));
  await writeFile(path, `#!${process.execPath}\nimport(${JSON.stringify(url.href)});\n`, { mode: 0o700 });
  return path;
};
