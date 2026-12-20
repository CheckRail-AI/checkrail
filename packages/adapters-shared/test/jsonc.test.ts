import { test } from "node:test";
import assert from "node:assert/strict";
import { parseJsonc, stableStringify } from "../src/index.js";

test("parseJsonc: comments and trailing commas, strings untouched", () => {
  const text = `{
    // line comment
    "a": "http://x/*not a comment*/", /* block */
    "b": ["//, ]", 2,], // after
    "c": { "d": "q\\"uote", },
  }`;
  assert.deepEqual(parseJsonc(text), { a: "http://x/*not a comment*/", b: ["//, ]", 2], c: { d: 'q"uote' } });
});

test("parseJsonc: strict JSON unchanged, invalid still throws", () => {
  assert.deepEqual(parseJsonc('{"a":[1,2]}'), { a: [1, 2] });
  assert.throws(() => parseJsonc('{"a":}'));
});

test("stableStringify: preserves __proto__ as an own key without mutating prototypes", () => {
  const parsed = JSON.parse('{"b":1,"__proto__":{"polluted":true},"a":2}');
  const out = stableStringify(parsed);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.ok(out.includes('"__proto__"'));
  const reparsed = JSON.parse(out);
  assert.equal(Object.hasOwn(reparsed, "__proto__"), true);
  assert.deepEqual(reparsed["__proto__"], { polluted: true });
});
