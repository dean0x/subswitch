# Contributing to subswitch

Thanks for your interest in improving subswitch. By participating you agree to the
[Code of Conduct](CODE_OF_CONDUCT.md).

## Prerequisites

- **Node 22+** — the only runtime. Check with `node --version`.
- **git**.
- For end-to-end work: Claude Code, a claude.ai subscription login, and the
  Codex CLI logged in (`codex login` → `~/.codex/auth.json`). Unit and
  integration tests need none of these — they run against fake upstreams with no
  network.

## Setup

```bash
npm ci
```

## Quality gates (must all pass before pushing)

These run verbatim in CI:

```bash
npm run typecheck   # tsc --noEmit, strict
npm test            # unit + integration, fake upstreams, no network
```

Or both at once:

```bash
npm run check
```

Zero-warnings policy: the TypeScript config is strict (`noUnusedLocals`,
`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, and more). Do not
introduce new warnings.

### Test harness notes

`npm test` runs:

```bash
node --import tsx --import ./test/helpers/keychain-guard.mjs --import ./test/helpers/network-guard.mjs \
  --import ./test/helpers/exit-guard.mjs --test --test-timeout=30000 "test/unit/*.test.ts" "test/integration/*.test.ts"
```

- **Globs are flat and non-recursive.** A file placed in a subdirectory of
  `test/unit/` or `test/integration/` silently never runs. Keep test files
  directly inside those two directories.
- **30 s hard timeout per test.** Some integration tests assert on real elapsed
  time (keepalive socket eviction, drain bounds). Fake timers are not used.
- **A test file must end by itself.** If it stays alive for 10 s after its last test,
  the run stops it and fails. Close each server and timer in a clean-up step.
- **A test process has no network except this machine.** `network-guard.mjs` refuses each other
  address and name query, and the test file then fails. Give each provider of a test relay a local
  address, `anthropic.baseUrl` too. Load the same preloads when you run one test file.
- **Run the suite alone.** Several tests assert on wall-clock behavior.
  Running `npm test` concurrently with other resource-intensive processes causes
  spurious failures. There is no `--parallel` flag; run the suite by itself.
- **No `lint` script.** `npm run check` = `typecheck && test` — no separate lint
  step. The zero-warnings policy is enforced through `typecheck` only.
- **`test/tools/*.bench.ts` are benchmarks, not tests.** They are excluded from
  `npm test` by directory (`test/tools/` is outside the test globs) and by suffix
  (`.bench.ts`, not `.test.ts`). Each has an npm script: `npm run bench:sse` and
  `npm run bench:memory`. The memory bench runs the relay in a child process, parks
  concurrent uploads at a fake origin, samples peak in-flight memory, and exits
  non-zero if peak per-request RSS exceeds its ceiling. It defaults to
  `limits.maxBufferedBodyBytes` bodies and takes the `CONCURRENCY`, `BODY_MIB` and
  `CEILING_MIB_PER_REQ` env knobs, e.g.
  `CONCURRENCY=16 BODY_MIB=8 npm run bench:memory`.
  At its defaults it allocates several GiB; it is not part of CI.

## End-to-end verification

Changes that touch the wire protocol (request/response translation, auth,
routing) should be verified against the real CLI and real upstreams. See
[`e2e/README.md`](e2e/README.md) for the runbook.

## Repo layout

| Path | Contents |
|------|----------|
| `docs/` | User docs. The README links to them |
| `src/` | Proxy source — router, Anthropic passthrough, Codex leg (auth, request/response translation), reasoning cache, config, logger, CLI |
| `test/unit/` | Unit tests |
| `test/integration/` | Integration tests against fake upstreams |
| `test/fixtures/` | Recorded request/response fixtures |
| `e2e/` | End-to-end runbook and the example `gpt-worker` agent |

## Commit message convention

Lowercase `type: subject` — for example:

```
feat: forward reasoning effort on the Codex leg
fix: preserve unknown keys when rewriting auth.json
docs: clarify per-subagent routing in the CLI guide
ci: pin actions to commit SHAs
chore: bump zod to 4.4.3
```

Types: `feat`, `fix`, `docs`, `ci`, `chore`, `refactor`, `test`, `perf`.

## Pull requests

- Add or update tests for any behaviour change.
- `npm run check` must pass with no new warnings.
- Keep changes focused — one logical change per PR.

By contributing, you agree that your contributions are licensed under the
project's [MIT License](LICENSE).
