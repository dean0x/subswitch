import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createNotSentWriter, hasOllamaModelLiteral, readBase64Picture, sniffLeadingModel, sniffLeadingModelHead, MODEL_SNIFF_BYTES,
} from "../../src/anthropic-parse.js";

describe("readBase64Picture", () => {
  const source = { type: "base64", media_type: "image/png", data: "Zg==" };

  it("returns unchanged data at the supplied length limit", () => {
    assert.deepEqual(readBase64Picture(source, 4), { ok: true, value: { mediaType: "image/png", data: "Zg==" } });
  });

  for (const [input, reason] of [
    [{ ...source, type: "url", media_type: "bad", data: "bad!" }, "source"],
    [{ ...source, media_type: "bad", data: "bad!" }, "type"],
    [{ ...source, data: "bad!" }, "size"],
    [{ ...source, data: "a!" }, "data"],
  ] as const) {
    it(`gives the ${reason} reason before any later check`, () => {
      assert.deepEqual(readBase64Picture(input, 3), { ok: false, error: reason });
    });
  }
});

describe("createNotSentWriter", () => {
  it("gives fixed document text and the block warning", () => {
    const warnings: string[] = [];
    const write = createNotSentWriter((warning) => warnings.push(warning));
    assert.deepEqual(write("unsupported"), { ok: true, value: "content not sent: type not supported" });
    assert.deepEqual(warnings, ["unsupported_block_dropped"]);
  });

  it("adds no warning after the replacement limit", () => {
    const warnings: string[] = [];
    const write = createNotSentWriter((warning) => warnings.push(warning));
    for (let i = 0; i < 1500; i++) assert.ok(write("source").ok, `replacement ${i + 1}`);
    assert.equal(write("unsupported").ok, false);
    assert.equal(warnings.length, 1500);
  });
});

describe("sniffLeadingModelHead", () => {
  it("returns at most 16 units from a first-key value that does not close in the byte window", () => {
    const body = Buffer.from(`{"model":"kimi:${"x".repeat(MODEL_SNIFF_BYTES)}"}`);
    assert.equal(sniffLeadingModelHead(body), "kimi:xxxxxxxxxxx");
  });

  it("decodes an escaped first key and the complete escapes in the value head", () => {
    const prefix = Buffer.from(String.raw` {"mo\u0064el":"k\u0069mi\u003aé\u00`);
    assert.equal(sniffLeadingModelHead(prefix), "kimi:é");
  });

  it("does not add a character when the byte window cuts a UTF-8 unit", () => {
    const body = Buffer.from(`${" ".repeat(MODEL_SNIFF_BYTES - 16)}{"model":"kimi:é"}`);
    assert.equal(sniffLeadingModelHead(body), "kimi:");
  });

  it("does not return a head for a later or nested model key", () => {
    for (const body of ['{"pad":"x","model":"kimi:example', '{"pad":{"model":"kimi:example']) {
      assert.equal(sniffLeadingModelHead(Buffer.from(body)), undefined);
    }
  });

  it("does not read a value head beyond the byte window", () => {
    const prefix = Buffer.from(`${" ".repeat(MODEL_SNIFF_BYTES)}{"model":"kimi:example"}`);
    assert.equal(sniffLeadingModelHead(prefix), undefined);
  });
});

// ---------------------------------------------------------------------------
// sniffLeadingModel — behavioural table
// ---------------------------------------------------------------------------
//
// The contract:
//   - Returns the unescaped model name and its byte span when "model" is the first key.
//   - Returns undefined when the model is not the first key, when an unqualified
//     value exceeds 200 chars, or when the prefix is truncated mid-value.
//   - Delegates escape handling to JSON.parse so escape sequences are resolved
//     correctly rather than re-implemented.
//
// Non-vacuity: RED against code that always returns undefined — every "returns it"
// assertion would fail.  RED against code that ignores the anchoring and matches a
// nested "model" key — the "nested model" assertion would fail.

describe("Ollama guard prefix", () => {
  const valueStart = '{"model":"ollama:';
  const bodyAtEdge = (bytesBeforeEdge: number): Buffer =>
    Buffer.from(`${" ".repeat(8192 - valueStart.length + bytesBeforeEdge)}${valueStart}gemma4"}`);

  it("TP-42: finds the complete literal at byte 8192 without a complete value", () => {
    const body = bodyAtEdge(0);
    assert.equal(sniffLeadingModel(body), undefined);
    assert.equal(hasOllamaModelLiteral(body), true);
  });

  it("finds an inexact qualifier at the byte limit without a closing quote", () => {
    const start = '{"model":"   OlLaMa:';
    const body = Buffer.from(`${" ".repeat(8192 - start.length)}${start}fixture"}`);
    assert.equal(hasOllamaModelLiteral(body), true);
  });

  it("TP-43: does not count a literal split at byte 8192", () => {
    const body = bodyAtEdge(1);
    assert.equal(sniffLeadingModel(body), undefined);
    assert.equal(hasOllamaModelLiteral(body), false);
  });
});

describe("sniffLeadingModel", () => {
  it("returns the byte span of the quoted model value", () => {
    const buf = Buffer.from(' {"model" : "é\\u0067",');
    assert.deepEqual(sniffLeadingModel(buf), { name: "ég", start: 12, end: 22 });
  });

  it("counts an escaped leading model key", () => {
    const buf = Buffer.from('{"mo\\u0064el":"review-agent",');
    assert.deepEqual(sniffLeadingModel(buf), { name: "review-agent", start: 14, end: 28 });
  });

  it("returns the model name when 'model' is the first key", () => {
    const buf = Buffer.from('{"model":"claude-sonnet-4-6","messages":[]}');
    assert.equal(sniffLeadingModel(buf)?.name, "claude-sonnet-4-6");
  });

  it("returns the model name with leading whitespace and newlines before the opening brace", () => {
    const buf = Buffer.from('  \n\t{ "model" : "gpt-5.6-sol" , "messages":[] }');
    assert.equal(sniffLeadingModel(buf)?.name, "gpt-5.6-sol");
  });

  it("returns the unescaped value when the model name contains a JSON escape sequence", () => {
    // \"A\" in the JSON string → "A" as the JavaScript value.
    const buf = Buffer.from('{"model":"\\\"A\\\"","messages":[]}');
    assert.equal(sniffLeadingModel(buf)?.name, '"A"');
  });

  it("returns undefined when 'model' is a nested key inside messages, not the first top-level key", () => {
    // Anchored regex: the leading part is NOT `{"model": ...` so it must not match.
    const buf = Buffer.from('{"messages":[{"role":"user","model":"nested"}],"model":"top-level"}');
    // The "model" key appears, but it is NOT the first top-level key (messages is).
    assert.equal(sniffLeadingModel(buf), undefined);
  });

  it("returns undefined when 'model' is present but not the first top-level key", () => {
    const buf = Buffer.from('{"pad":"xxxx","model":"codex:gpt-5.6-sol"}');
    assert.equal(sniffLeadingModel(buf), undefined);
  });

  it("returns undefined when the model value exceeds 200 characters", () => {
    const longName = "a".repeat(201);
    const buf = Buffer.from(`{"model":"${longName}","messages":[]}`);
    assert.equal(sniffLeadingModel(buf), undefined);
  });

  it("TP-39: reads an overlong qualified Ollama name for local refusal", () => {
    const name = `ollama:${"a".repeat(201)}`;
    assert.equal(sniffLeadingModel(Buffer.from(`{"model":"${name}"}`))?.name, name);
  });

  it("TP-41: reads the leading Ollama model but not a second key", () => {
    assert.equal(sniffLeadingModel(Buffer.from('{"model":"ollama:gemma4","messages":['))?.name, "ollama:gemma4");
    assert.equal(sniffLeadingModel(Buffer.from('{"messages":[],"model":"ollama:gemma4",')), undefined);
  });

  it("returns undefined for a prefix truncated mid-value", () => {
    // Truncated in the middle of the string — the closing " never arrives.
    const buf = Buffer.from('{"model":"claude-sonnet');
    assert.equal(sniffLeadingModel(buf), undefined);
  });

  it("returns undefined for a non-JSON prefix", () => {
    const buf = Buffer.from("not json at all");
    assert.equal(sniffLeadingModel(buf), undefined);
  });

  it("returns undefined for an empty buffer", () => {
    assert.equal(sniffLeadingModel(Buffer.alloc(0)), undefined);
  });

  it("returns undefined for a buffer containing only whitespace", () => {
    assert.equal(sniffLeadingModel(Buffer.from("   ")), undefined);
  });

  it("correctly handles Unicode escape sequences in model values", () => {
    const buf = Buffer.from('{"model":"\\u0067pt-5","messages":[]}');
    // g = 'g', so the model name is "gpt-5"
    assert.equal(sniffLeadingModel(buf)?.name, "gpt-5");
  });

  // ---------------------------------------------------------------------------
  // Equivalence property: for bodies where model is the first key and the value
  // is ≤ 200 characters, sniffLeadingModel must agree with JSON.parse.
  // ---------------------------------------------------------------------------

  it("equivalence: sniffLeadingModel matches JSON.parse for typical Anthropic model names", () => {
    const corpus = [
      '{"model":"claude-sonnet-4-6","messages":[]}',
      '{"model":"claude-opus-4-5","max_tokens":1024}',
      '{"model":"claude-haiku-3","stream":true}',
    ];
    for (const body of corpus) {
      const parsed = (JSON.parse(body) as { model: string }).model;
      const sniffed = sniffLeadingModel(Buffer.from(body))?.name;
      assert.equal(sniffed, parsed, `sniffLeadingModel must agree with JSON.parse for: ${body}`);
    }
  });

  it("equivalence: sniffLeadingModel matches JSON.parse for Codex model names", () => {
    const corpus = [
      '{"model":"codex:gpt-5.6-sol","messages":[]}',
      '{"model":"gpt-5.6-sol","stream":false}',
      '{"model":"codex:gpt-5.6-luna","output_config":{"effort":"high"}}',
    ];
    for (const body of corpus) {
      const parsed = (JSON.parse(body) as { model: string }).model;
      const sniffed = sniffLeadingModel(Buffer.from(body))?.name;
      assert.equal(sniffed, parsed, `sniffLeadingModel must agree with JSON.parse for: ${body}`);
    }
  });

  it("only considers the first MODEL_SNIFF_BYTES of the prefix", () => {
    // Build a prefix where 'model' appears only AFTER MODEL_SNIFF_BYTES bytes.
    // The function must not see it — it only reads up to MODEL_SNIFF_BYTES.
    const pad = "x".repeat(MODEL_SNIFF_BYTES + 10);
    const buf = Buffer.from(`{"pad":"${pad}","model":"claude-sonnet-4-6"}`);
    // The model key is well beyond the sniff window.
    assert.equal(sniffLeadingModel(buf), undefined);
  });
});
