import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** A private executable fixture. Its only child is another copy of the fixture. */
export const writeFakeCursorAgent = async (dir: string): Promise<string> => {
  const path = join(dir, "fake-cursor-agent");
  await writeFile(path, `#!${process.execPath}
// FAKE-CURSOR
const { readFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'fixture-descendant') {
  process.on('SIGTERM', () => process.exit(0));
  console.log('descendant ready');
  process.stdin.resume();
} else {
  const stdin = readFileSync(0, 'utf8');
  if (stdin === 'fixture-group') {
    process.on('SIGTERM', () => {});
    setTimeout(() => process.exit(2), 7000);
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, [__filename, 'fixture-descendant'], { stdio: ['pipe', 'inherit', 'ignore'] });
    child.on('exit', (code, signal) => console.log(JSON.stringify({ code, signal })));
  } else {
    const env = { ...process.env };
    // Node on macOS adds this value after exec, even when spawn passes an empty env.
    if (process.platform === 'darwin' && /^0x[0-9a-f]+:0x[0-9a-f]+:0x[0-9a-f]+$/i.test(env.__CF_USER_TEXT_ENCODING ?? '')) {
      delete env.__CF_USER_TEXT_ENCODING;
    }
    console.log(JSON.stringify({ argv: args, cwd: process.cwd(), env, stdin }));
  }
}
`, { flag: "wx", mode: 0o700 });
  await chmod(path, 0o700);
  return path;
};
