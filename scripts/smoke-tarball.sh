#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

# Set up a temp install directory with cleanup on all exit paths
TMPDIR_INSTALL="$(mktemp -d)"
SERVE_PID=""

cleanup() {
  if [ -n "${SERVE_PID}" ]; then
    kill "${SERVE_PID}" 2>/dev/null || true
    wait "${SERVE_PID}" || true
  fi
  rm -rf "${TMPDIR_INSTALL}"
}
trap cleanup EXIT

# Keep packaging artifacts inside this run's temporary directory too.
cd "${REPO_ROOT}"
TARBALL="$(npm pack --pack-destination "${TMPDIR_INSTALL}" --json 2>/dev/null | node -e "const d=require('fs').readFileSync('/dev/stdin','utf8'); console.log(JSON.parse(d)[0].filename)")"
TARBALL_ABS="${TMPDIR_INSTALL}/${TARBALL}"

echo "Smoke: installing ${TARBALL} into ${TMPDIR_INSTALL}"
cd "${TMPDIR_INSTALL}"
npm install --save "${TARBALL_ABS}" >/dev/null 2>&1

# Verify that the packaged binary resolves and prints its version.
# Doctor can return a nonzero exit code when a check fails.
VERSION_OUT="$(node_modules/.bin/subswitch --version)"
echo "  subswitch version: ${VERSION_OUT}"

mkdir -m 700 "${TMPDIR_INSTALL}/home" "${TMPDIR_INSTALL}/native-codex" \
  "${TMPDIR_INSTALL}/user-config" "${TMPDIR_INSTALL}/cache" \
  "${TMPDIR_INSTALL}/state" "${TMPDIR_INSTALL}/data"

# Check route discovery with the example from the installed package.
HOME="${TMPDIR_INSTALL}/home" CODEX_HOME="${TMPDIR_INSTALL}/native-codex" \
  XDG_CONFIG_HOME="${TMPDIR_INSTALL}/user-config" XDG_CACHE_HOME="${TMPDIR_INSTALL}/cache" \
  XDG_STATE_HOME="${TMPDIR_INSTALL}/state" XDG_DATA_HOME="${TMPDIR_INSTALL}/data" node <<'NODE'
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const packageRoot = dirname(require.resolve("subswitch/package.json"));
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
node -e 'const fs=require("node:fs");fs.writeFileSync("subswitch.config.json",JSON.stringify({port:Number(process.argv[1]),providers:{codex:{authFile:process.cwd()+"/unused-auth.json"}}}),{mode:0o600});' "${SMOKE_PORT}"
HOME="${TMPDIR_INSTALL}/home" CODEX_HOME="${TMPDIR_INSTALL}/native-codex" \
  XDG_CONFIG_HOME="${TMPDIR_INSTALL}/user-config" XDG_CACHE_HOME="${TMPDIR_INSTALL}/cache" \
  XDG_STATE_HOME="${TMPDIR_INSTALL}/state" XDG_DATA_HOME="${TMPDIR_INSTALL}/data" \
  SUBSWITCH_CONFIG="${TMPDIR_INSTALL}/subswitch.config.json" node_modules/.bin/subswitch serve &
SERVE_PID="$!"

wait_for_health() {
  # Poll up to 50 × 0.2 s = 10 s for the health endpoint
  ATTEMPTS=0
  MAX=50
  until BODY="$(curl --max-time 1 -sf "http://127.0.0.1:${SMOKE_PORT}/__subswitch/health" 2>/dev/null)"; do
    if ! kill -0 "${SERVE_PID}" 2>/dev/null; then
      echo "Smoke: the isolated server exited before becoming healthy" >&2
      exit 1
    fi
    ATTEMPTS=$((ATTEMPTS + 1))
    if [ "${ATTEMPTS}" -ge "${MAX}" ]; then
      echo "Smoke: health endpoint did not respond after ${MAX} attempts" >&2
      exit 1
    fi
    sleep 0.2
  done

  if ! kill -0 "${SERVE_PID}" 2>/dev/null; then
    echo "Smoke: the health response was not from the running test server" >&2
    exit 1
  fi

  if ! echo "${BODY}" | grep -q '"name":"subswitch"'; then
    echo "Smoke: unexpected health response: ${BODY}" >&2
    exit 1
  fi

  echo "Smoke: OK — ${BODY}"
}

wait_for_health

# Check the reply from the installed relay without a provider request.
node --input-type=module - "${SMOKE_PORT}" <<'NODE'
import assert from "node:assert/strict";
const reply = await fetch(`http://127.0.0.1:${process.argv[2]}/codex/v1/responses`, {
  method: "POST", body: "{}", signal: AbortSignal.timeout(5_000),
});
assert.equal(reply.status, 400);
assert.equal(reply.headers.get("x-subswitch-synthesized"), "1");
assert.equal((await reply.json()).error.code, "subswitch_codex_client_removed");
NODE

kill "${SERVE_PID}"
wait "${SERVE_PID}"
SERVE_PID=""

HOME="${TMPDIR_INSTALL}/home" CODEX_HOME="${TMPDIR_INSTALL}/native-codex" \
  XDG_CONFIG_HOME="${TMPDIR_INSTALL}/user-config" XDG_CACHE_HOME="${TMPDIR_INSTALL}/cache" \
  XDG_STATE_HOME="${TMPDIR_INSTALL}/state" XDG_DATA_HOME="${TMPDIR_INSTALL}/data" \
  SUBSWITCH_CONFIG="${TMPDIR_INSTALL}/subswitch.config.json" node_modules/.bin/subswitch serve &
SERVE_PID="$!"
wait_for_health
