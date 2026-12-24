# Bidirectional parity scope — 2026-09-07

This record describes the original parity scope. Shared follow-ups are
[#45](https://github.com/dean0x/subswitch/issues/45), [#46](https://github.com/dean0x/subswitch/issues/46),
[#47](https://github.com/dean0x/subswitch/issues/47), and [#48](https://github.com/dean0x/subswitch/issues/48).

| Area | Existing Claude Code → Codex |
| --- | --- |
| Routing | Canonical registry, aliases, model-based selection; unmatched Anthropic traffic passes through |
| Native ownership | Claude Code owns agents/tools/permissions |
| Authentication | Existing subscription store, refresh, one 401 refresh retry; no API billing fallback |
| Translation | Text/instructions, function tools/results, effort, SSE/non-streaming and errors |
| State | Bounded process-local reasoning cache |
| Setup | Init, preview/non-interactive modes, preserve unrelated settings; no undo |
| Diagnostics | Doctor, model listing, startup/health, content-free logs |
| Not in this change | Durable restart/resume, translated compaction, setup undo, API-key auth for translation, broad content/hosted-tool extensions |

No native binaries are patched or downgraded. No production setup on this machine
is changed by development tests; native runs use separate directories and ports.
