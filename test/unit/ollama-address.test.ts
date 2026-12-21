import assert from "node:assert/strict";
import { it } from "node:test";
import { parseOllamaAddress } from "../../src/ollama-address.js";

it("parses only numeric IPv4 and bracketed IPv6 loopback endpoints", () => {
  const vectors = [
    ["127.0.0.1:11434", "127.0.0.1", 11434, 4],
    ["127.5.6.7:8080", "127.5.6.7", 8080, 4],
    ["127.0.0.0:1", "127.0.0.0", 1, 4],
    ["127.255.255.255:65535", "127.255.255.255", 65535, 4],
    ["[::1]:11434", "::1", 11434, 6],
  ] as const;
  for (const [input, host, port, family] of vectors) {
    assert.deepEqual(parseOllamaAddress(input), { ok: true, value: { host, port, family } }, input);
  }
});

it("refuses alternate host forms and octets outside the allowed range", () => {
  for (const input of [
    "localhost:11434", "127.0.0.1.example.test:11434", "127.example.test:11434",
    "0.0.0.0:11434", "128.0.0.1:11434", "127.256.0.1:11434", "127.0.256.1:11434", "127.0.0.256:11434",
    "127.01.0.1:11434", "127.0.0.1.:11434", "127.1:11434", "127.0.1:11434",
    "0x7f000001:11434", "2130706433:11434", "0177.0.0.1:11434", "127.0x0.0.1:11434",
    "::1:11434", "[::]:11434", "[0:0:0:0:0:0:0:1]:11434", "[::ffff:127.0.0.1]:11434", "[::1%25lo0]:11434",
  ]) {
    assert.deepEqual(parseOllamaAddress(input), { ok: false, error: "invalid_address" }, input);
  }
});

for (const input of ["127.0.0.1:0080", "127.0.0.1:00080", "[::1]:08080"]) {
  it(`refuses a port with leading zeros in ${input}`, () => {
    assert.deepEqual(parseOllamaAddress(input), { ok: false, error: "invalid_address" });
  });
}

it("refuses non-decimal ports and anything outside host and port", () => {
  for (const input of [
    "127.0.0.1", "[::1]", "127.0.0.1:", "127.0.0.1:0", "127.0.0.1:65536", "127.0.0.1:-1",
    "127.0.0.1:+1", "127.0.0.1:0x50", "127.0.0.1:8e1", "127.0.0.1:８０", "127.0.0.1:80:81",
    "127.0.0.1:80/", "127.0.0.1:80?x=1", "127.0.0.1:80#x", "http://127.0.0.1:80", "u:p@127.0.0.1:80",
    "127.0.0.1 :80", " 127.0.0.1:80", "127.0.0.1:80\n", "127.0.0.1:80\u0000", "", undefined, 80,
  ]) {
    assert.deepEqual(parseOllamaAddress(input), { ok: false, error: "invalid_address" }, JSON.stringify(input));
  }
});
