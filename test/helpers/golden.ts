import assert from "node:assert/strict";

export const mask = (text: string, pattern: string | RegExp, marker: string, field: string): string => {
  const masked = text.replace(pattern, marker);
  assert.ok(masked !== text, `Missing variable field: ${field}`);
  return masked;
};

export const wire = async (reply: Response): Promise<string> => {
  const headers = [...reply.headers].map(([key, value]) => `${key}: ${value}`).join("\n");
  const head = mask(`${reply.status} ${reply.statusText}\n${headers}`, /^date: [A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/m,
    "date: <time>", "HTTP date");
  const bytes = await reply.arrayBuffer();
  return `${head}\n\n${new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)}`;
};

export const pin = (name: string, actual: string, expected: string): void => {
  // Do not print full frames or catalogs on a mismatch.
  assert.ok(actual === expected, `${name} changed`);
};
