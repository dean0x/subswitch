# GPT, on your ChatGPT plan

1. Sign in with `codex login`.
2. Put `model: sol` in a Claude Code agent file. [Models and effort](../models.md) lists the names and the effort values.

## How the Codex leg works

- **Auth**: reads `~/.codex/auth.json`, proactively refreshes the OAuth access
  token when it expires within 120 s, and writes back atomically while
  preserving unknown keys. If the Codex CLI rotates tokens concurrently, the
  newer file wins. On a 401 mid-flight, subswitch force-refreshes and retries
  exactly once.
- **Request**: Anthropic Messages → OpenAI Responses (`system` →
  `instructions`, tools → function tools, `tool_use`/`tool_result` →
  `function_call`/`function_call_output`). Always streams upstream with
  `store: false` and `include: ["reasoning.encrypted_content"]`.
- **Reasoning round-trip**: encrypted reasoning items are held in a bounded
  in-memory LRU keyed by tool `call_id` and re-injected directly before the
  matching `function_call` on the follow-up request. A cache miss degrades
  (logged as `reasoning_cache_miss`) rather than breaks.
- **Response**: Responses SSE is translated to the Anthropic SSE event
  sequence, with pings during upstream silence; non-streaming clients get an
  aggregated JSON message.

Codex sign-in errors include these messages:

- “Subswitch did not find the Codex sign-in. Run `codex login` in your own Terminal.”
- “Subswitch cannot read the Codex sign-in. Run `codex login` in your own Terminal.”
- “The Codex sign-in has ended. Run `codex login` in your own Terminal.”
- “Subswitch cannot write the Codex sign-in.”

### Pictures on the Codex route

The relay sends pictures to OpenAI on a direct request, a redirect to Codex, or a fallback to Codex.
This includes pictures from earlier Claude turns. The relay sends inline PNG, JPEG, GIF and WebP pictures in user messages and tool results.
If it cannot send a picture or document in those positions, it gives the model a short reason instead.
Configured routing groups still refuse pictures.

- **Limits:** The default request body limit is 32 MiB. Each picture data URL can have at most 20,971,520 characters.
  The public API limit is 1,500 pictures per request. The relay does not count pictures against that limit.
  More than 1,500 replaced blocks in one request cause HTTP 400. The limits of the Codex plan are not confirmed.
- **Cost:** Each turn sends the pictures again. The prompt cache can serve pictures from earlier turns.
  Public API rules give a cost of at most 3,000 tokens per high-detail picture. No public row confirms this for the newest models.
- **Recovery:** A damaged picture or an animated GIF can fail on each turn. The error starts with `codex upstream error (400)`.
  In the main session, go back to a turn before the picture or use `/clear`.
  A Claude model can also work, if it is not at its limit and no rule sends it to Codex.
  In a subagent, these steps are not available and the run can end. Start a new subagent and tell it not to read that picture.
  After a fallback, the error does not give the reason. If the conversation has a picture, the picture can be the cause.

On 2026-12-23, a live check with `gpt-6.3-astra` and two requests passed for pictures in a user message and in an error tool result.

### Token counting on the Codex leg

The Codex leg answers `/v1/messages/count_tokens` locally. It estimates one token per four request bytes, with the result rounded up.
It excludes base64 data in picture and document blocks in messages and tool results.
It adds 3,000 tokens for each picture, even if the relay cannot send it. Other routes do not use this rule.
