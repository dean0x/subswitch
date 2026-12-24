import fs from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";

const src = new URL("../../src/", import.meta.url).href;
let parserLoads = 0;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "toml-eslint-parser") parserLoads++;
    const fromSource = context.parentURL?.startsWith(src) && specifier.startsWith(".") && specifier.endsWith(".js");
    return nextResolve(fromSource ? `${specifier.slice(0, -3)}.ts` : specifier, context);
  },
});
const { prepare } = await import(new URL("codex-config-repair.ts", src).href);
let { HOME: home, CODEX_HOME: folder, SUBSWITCH_CONFIG: settings } = process.env;
const [action, parameter] = process.argv.slice(2);
const stop = Number(parameter);
const filesByFd = new Map();
let recorded = [];
const real = { ...fs };
let inRun = false;
let projectReads = 0;
let metPeer = false;

function waitForPeer() {
  if (metPeer) return;
  const first = parameter === "a";
  const mine = join(home, first ? "ready-a" : "ready-b");
  const peer = join(home, first ? "ready-b" : "ready-a");
  real.writeFileSync(mine, "ready");
  const wait = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 5000;
  for (let i = 0; i < 2500 && Date.now() < deadline; i++) {
    if (real.existsSync(peer)) { metPeer = true; return; }
    Atomics.wait(wait, 0, 0, 2);
  }
  process.exitCode = 1;
  throw new Error("Repair peer did not reach copy creation.");
}

function tag(path) {
  if (path === folder) return "folder";
  if (path === settings) return "settings";
  if (path === join(folder, "config.toml")) return "config";
  if (path.startsWith(`${folder}/config.toml.subswitch-backup-`)) return "copy";
  if (path.startsWith(`${folder}/config.toml.subswitch-`) && path.endsWith(".tmp")) return "stage";
  return "parent";
}

for (const name of ["openSync", "closeSync", "fstatSync", "lstatSync", "readSync", "writeSync", "fchmodSync", "fchownSync", "fsyncSync", "renameSync", "unlinkSync"]) {
  fs[name] = (...args) => {
    if (name === "openSync" && args[0] === join(home, "subswitch.config.json")) projectReads++;
    if (!inRun) return real[name](...args);
    const path = typeof args[0] === "string" ? args[0] : filesByFd.get(args[0]);
    if (!path) throw new Error(`Unexpected repair descriptor for ${name}`);
    const file = tag(path);
    if (name === "openSync" && file === "copy" && (args[1] & fs.constants.O_CREAT) !== 0 && action === "pair") waitForPeer();
    const partial = recorded.length + 1 === stop && action === "partial" && name === "writeSync" && file === "copy";
    try {
      const result = partial ? real.writeSync(args[0], args[1], 0, Math.floor(args[3] / 2), 0) : real[name](...args);
      if (name === "openSync") filesByFd.set(result, path);
      if (name === "closeSync") filesByFd.delete(args[0]);
      return result;
    } finally {
      recorded.push(`${name}:${file}`);
      if ((action === "sweep" && recorded.length === stop) || partial) {
        real.writeSync(1, `${recorded.length}:${name}:${file}\n`);
        process.kill(process.pid, "SIGKILL");
      }
    }
  };
}
syncBuiltinESMExports();

async function repair() {
  const env = { ...process.env, HOME: home, CODEX_HOME: folder, SUBSWITCH_CONFIG: settings };
  const run = await prepare({ port: 4321, env, home });
  recorded = [];
  inRun = true;
  try {
    const results = run();
    return { results, recorded, parserLoads, projectReads, metPeer };
  } finally { inRun = false; }
}

if (action === "recover") {
  if (!Number.isInteger(stop) || stop < 1 || stop > 96) throw new Error("Invalid recovery case count.");
  const root = dirname(home);
  const reports = [];
  for (let n = 1; n <= stop; n++) {
    home = join(root, `case-${n}`);
    folder = join(home, ".codex");
    settings = join(home, "settings.json");
    reports.push(await repair());
  }
  process.stdout.write(JSON.stringify(reports));
} else process.stdout.write(JSON.stringify(await repair()));