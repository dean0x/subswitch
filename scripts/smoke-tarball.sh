#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

# The script installs packages from the npm registry. Only CI runs it.
# The SDK loader accepts an install only if no other user can write to a parent
# folder. A shared temporary folder is not such a parent, so use the home folder.
SCRATCH="$(mktemp -d "${HOME}/.subswitch-smoke.XXXXXX")"
SCRATCH="$(cd "${SCRATCH}" && pwd -P)"
SERVE_PID=""
umask 022

fail() {
  echo "Smoke: $1" >&2
  exit 1
}

stop_serve() {
  local pid="${SERVE_PID}" attempt
  kill "${pid}" 2>/dev/null || true
  for ((attempt = 0; attempt < 40; attempt++)); do
    if ! kill -0 "${pid}" 2>/dev/null; then break; fi
    sleep 0.2
  done
  if kill -0 "${pid}" 2>/dev/null; then
    kill -KILL "${pid}" 2>/dev/null || true
  fi
  SERVE_PID=""
  wait "${pid}"
}

cleanup() {
  if [ -n "${SERVE_PID}" ]; then stop_serve || true; fi
  rm -rf "${SCRATCH}"
}
trap cleanup EXIT

node - "${SCRATCH}" <<'NODE' || fail "a parent of the scratch folder is not safe for the install test"
const { lstatSync } = require("node:fs");
const { dirname } = require("node:path");
for (let folder = process.argv[2], depth = 0; depth < 64; depth++, folder = dirname(folder)) {
  const stat = lstatSync(folder);
  if ((stat.mode & 0o022) !== 0 || (stat.uid !== 0 && stat.uid !== process.getuid())) {
    console.error(`Smoke: other users can write to ${folder}`);
    process.exit(1);
  }
  if (dirname(folder) === folder) break;
}
NODE

# Each command uses scratch folders. Only the two SDK checks use a fixture key.
WORK="${SCRATCH}/work"
mkdir -m 700 "${WORK}" "${SCRATCH}/home" "${SCRATCH}/native-codex" "${SCRATCH}/user-config" \
  "${SCRATCH}/cache" "${SCRATCH}/state" "${SCRATCH}/data" "${SCRATCH}/npm-cache"
export HOME="${SCRATCH}/home" CODEX_HOME="${SCRATCH}/native-codex" \
  XDG_CONFIG_HOME="${SCRATCH}/user-config" XDG_CACHE_HOME="${SCRATCH}/cache" \
  XDG_STATE_HOME="${SCRATCH}/state" XDG_DATA_HOME="${SCRATCH}/data" \
  npm_config_cache="${SCRATCH}/npm-cache" NO_COLOR=1
unset CURSOR_API_KEY
unset FORCE_COLOR
CURSOR_FIXTURE_KEY="fixture-not-a-real-key"

cd "${REPO_ROOT}"
npm pack --pack-destination "${SCRATCH}" --json > "${SCRATCH}/pack.json" 2> "${SCRATCH}/pack.log" ||
  { cat "${SCRATCH}/pack.log" >&2; fail "npm can not pack the package"; }
TARBALL="$(node - "${SCRATCH}/pack.json" <<'NODE'
const assert = require("node:assert/strict");
const [pack] = JSON.parse(require("node:fs").readFileSync(process.argv[2], "utf8"));
const files = pack.files.map(({ path }) => path);
assert.ok(files.includes("dist/cursor-sdk-host.js"), "the package must have the program that loads the SDK");
assert.deepEqual(files.filter((path) => /node_modules|@cursor/.test(path)), [], "the package must have no SDK file");
console.log(pack.filename);
NODE
)"

# Start each installed program from this folder. The loader refuses an install below the current folder.
cd "${WORK}"

install_package() {
  local prefix="$1"
  shift
  echo "Smoke: installing ${TARBALL} into ${prefix} $*"
  mkdir -m 755 "${prefix}"
  npm install -g --prefix "${prefix}" --no-audit --no-fund "$@" "${SCRATCH}/${TARBALL}" > "${SCRATCH}/install.log" 2>&1 ||
    { cat "${SCRATCH}/install.log" >&2; fail "npm can not install the package. The test needs the npm registry."; }
}

install_package "${SCRATCH}/default"
PACKAGE_ROOT="${SCRATCH}/default/lib/node_modules/subswitch"
SUBSWITCH="${SCRATCH}/default/bin/subswitch"
if [ ! -d "${PACKAGE_ROOT}/node_modules/@cursor/sdk" ]; then
  fail "the default install has no Cursor SDK. npm skips an optional package that it can not get from the npm registry."
fi

# Verify that the packaged binary resolves and prints its version.
VERSION_OUT="$("${SUBSWITCH}" --version)"
echo "  subswitch version: ${VERSION_OUT}"

# Check route discovery with the example from the installed package.
node - "${PACKAGE_ROOT}" <<'NODE'
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const packageRoot = process.argv[2];
const examplePath = join(packageRoot, "subswitch.wave1.example.json");
const example = JSON.parse(readFileSync(examplePath, "utf8"));
assert.equal(example.configVersion, 2);
const discovery = JSON.parse(execFileSync(process.execPath, [
  join(packageRoot, "dist/cli.js"), "models", "--schema-version", "3", "--client", "claude-code", "--json",
], { encoding: "utf8", env: { ...process.env, SUBSWITCH_CONFIG: examplePath } }));
assert.equal(discovery.schemaVersion, 3);
const route = discovery.routes.find(route => route.id === "subscription-work");
assert.ok(route, "the installed example must expose its documented route");
assert.deepEqual(route.targets, [example.routes[route.id].primary, ...example.routes[route.id].fallbacks]);
for (const target of route.targets) {
  const profile = discovery.profiles.find(profile => profile.id === target.profile);
  assert.ok(profile, "each route target must expose its subscription profile");
  assert.equal(profile.billing, "subscription");
  assert.equal(example.accessProfiles[profile.id].credential.kind, "native-oauth");
  assert.equal(discovery.providers.find(provider => provider.id === profile.provider).compatibility, "existing-translators");
}
assert.equal(discovery.lifecycle.nativeCertification, "unverified");
console.log("  packaged Wave1 example: valid subscription config and route discovery (native-unverified)");
NODE

# Ask the OS for an available port; never assume a developer port is unused.
SMOKE_PORT="$(node -e 'const net=require("node:net"); const s=net.createServer(); s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close();});')"
# Each address of a provider is a closed port on this machine.
export SUBSWITCH_CONFIG="${WORK}/subswitch.config.json"
node - "${SMOKE_PORT}" "${SUBSWITCH_CONFIG}" <<'NODE'
const [, , port, file] = process.argv;
const closed = "http://127.0.0.1:9";
require("node:fs").writeFileSync(file, JSON.stringify({
  port: Number(port), anthropic: { baseUrl: closed },
  providers: {
    codex: { authFile: `${process.cwd()}/unused-auth.json`, baseUrl: `${closed}/backend-api/codex` },
    ollama: { enabled: false }, cursor: {},
  },
}), { mode: 0o600 });
NODE

# The doctor ends with a failure, because no sign-in is stored. Only the SDK rows count here.
"${SUBSWITCH}" doctor > "${SCRATCH}/doctor.txt" 2>&1 || true
if ! grep -Eq '^ *cursor SDK: +1\.6\.1$' "${SCRATCH}/doctor.txt" ||
   ! grep -Eq '^ *cursor sign-in: .*Subswitch has no valid Cursor sign-in' "${SCRATCH}/doctor.txt"; then
  grep -i cursor "${SCRATCH}/doctor.txt" >&2 || true
  fail "the default install does not accept the Cursor SDK"
fi

# The host must load the SDK before it can report the key source.
CURSOR_API_KEY="${CURSOR_FIXTURE_KEY}" "${SUBSWITCH}" doctor > "${SCRATCH}/doctor-key.txt" 2>&1 || true
if ! grep -Eq '^ *cursor sign-in: +CURSOR_API_KEY \(from this shell; Cursor did not check it\)$' "${SCRATCH}/doctor-key.txt"; then
  grep -i cursor "${SCRATCH}/doctor-key.txt" >&2 || true
  fail "the default install does not load the Cursor SDK"
fi
echo "  default install: the Cursor host loaded the SDK"

(
  umask 077
  printf '%s\n' "openai_base_url = \"http://127.0.0.1:${SMOKE_PORT}/codex/v1\"" 'model = "gpt-5"' > "${CODEX_HOME}/config.toml"
)
"${SUBSWITCH}" serve &
SERVE_PID="$!"

wait_for_health() {
  # Poll up to 50 × 0.2 s = 10 s for the health endpoint
  ATTEMPTS=0
  MAX=50
  until BODY="$(curl --noproxy '*' --max-time 1 -sf "http://127.0.0.1:${SMOKE_PORT}/__subswitch/health" 2>/dev/null)"; do
    if ! kill -0 "${SERVE_PID}" 2>/dev/null; then
      fail "the isolated server exited before becoming healthy"
    fi
    ATTEMPTS=$((ATTEMPTS + 1))
    if [ "${ATTEMPTS}" -ge "${MAX}" ]; then
      fail "health endpoint did not respond after ${MAX} attempts"
    fi
    sleep 0.2
  done

  if ! kill -0 "${SERVE_PID}" 2>/dev/null; then
    fail "the health response was not from the running test server"
  fi

  if ! printf '%s\n' "${BODY}" | grep -q '"name":"subswitch"' ||
     ! printf '%s\n' "${BODY}" | grep -Eq '"pid":'"${SERVE_PID}"'[,}]'; then
    fail "unexpected health response: ${BODY}"
  fi

  echo "Smoke: OK — ${BODY}"
}

wait_for_health

# Check the repair and the local reply from the installed relay.
node --input-type=module - "${SMOKE_PORT}" "${CODEX_HOME}/config.toml" <<'NODE'
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
const [, , port, file] = process.argv;
const copy = `${file}.subswitch-backup-1`;
const kept = 'model = "gpt-5"\n';
assert.equal(readFileSync(file, "utf8"), kept);
assert.equal(readFileSync(copy, "utf8"), `openai_base_url = "http://127.0.0.1:${port}/codex/v1"\n${kept}`);
assert.equal(statSync(copy).mode & 0o777, 0o600);
const reply = await fetch(`http://127.0.0.1:${port}/codex/v1/responses`, {
  method: "POST", body: "{}", signal: AbortSignal.timeout(5_000),
});
assert.equal(reply.status, 400);
assert.equal(reply.headers.get("x-subswitch-synthesized"), "1");
assert.equal((await reply.json()).error.code, "subswitch_codex_client_removed");
NODE

stop_serve

"${SUBSWITCH}" serve &
SERVE_PID="$!"
wait_for_health
stop_serve

# An install with no optional package keeps each other route. A Cursor request gets one fixed reply.
install_package "${SCRATCH}/no-optional" --omit=optional
CURSOR_SCOPE="${SCRATCH}/no-optional/lib/node_modules/subswitch/node_modules/@cursor"
if [ -d "${CURSOR_SCOPE}" ]; then
  FIRST_CURSOR_ENTRY="$(find "${CURSOR_SCOPE}" -mindepth 1 -maxdepth 1 -print -quit)"
  if [ -n "${FIRST_CURSOR_ENTRY}" ]; then
    fail "the install with no optional package has a Cursor entry: ${FIRST_CURSOR_ENTRY}"
  fi
fi
SUBSWITCH="${SCRATCH}/no-optional/bin/subswitch"
"${SUBSWITCH}" doctor --json > "${SCRATCH}/doctor.json"
CURSOR_API_KEY="${CURSOR_FIXTURE_KEY}" "${SUBSWITCH}" serve &
SERVE_PID="$!"
wait_for_health
node --input-type=module - "${SMOKE_PORT}" "${SCRATCH}/doctor.json" <<'NODE'
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const [, , port, file] = process.argv;
const { providers } = JSON.parse(readFileSync(file, "utf8"));
assert.equal(providers.find(({ id }) => id === "cursor").sdk, "absent");
const reply = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
  method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(5_000),
  body: JSON.stringify({ model: "cursor:composer-2.5", max_tokens: 16, messages: [{ role: "user", content: "Hello" }] }),
});
assert.equal(reply.status, 503);
assert.deepEqual((await reply.json()).error, {
  type: "api_error", message: "The Cursor SDK is missing. To add it, reinstall Subswitch with optional dependencies.",
});
console.log("  install with no optional package: a Cursor request gets the fixed reply");
NODE
stop_serve
