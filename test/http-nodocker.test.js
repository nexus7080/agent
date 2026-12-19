import test from "node:test";
import assert from "node:assert/strict";

import { contentDisposition } from "../src/http.js";

/** Node throws on header values outside Latin-1 — the exact 500 this guards. */
function assertHeaderSafe(value) {
  for (const ch of value) {
    assert.ok(ch.charCodeAt(0) <= 0xff, `header value must be Latin-1 safe, got ${JSON.stringify(ch)}`);
    assert.ok(ch !== "\r" && ch !== "\n", "header value must not contain CR/LF");
  }
}

test("contentDisposition - plain ASCII names are unchanged in the fallback", () => {
  const value = contentDisposition("hello.txt");
  assert.match(value, /^attachment; filename="hello\.txt"; filename\*=UTF-8''hello\.txt$/);
  assertHeaderSafe(value);
});

test("contentDisposition - non-ASCII names stay header-safe and roundtrip", () => {
  const name = "café-日本語-Ünïcodé.txt";
  const value = contentDisposition(name);
  assertHeaderSafe(value);

  const star = value.match(/filename\*=UTF-8''(.+)$/)[1];
  assert.equal(decodeURIComponent(star), name, "filename* must decode back to the original");
  assert.match(value, /filename="[\x20-\x7e]+"/, "the ASCII fallback must be pure ASCII");
});

test("contentDisposition - quotes and backslashes cannot break out of the fallback", () => {
  const value = contentDisposition('ev"il\\name.txt');
  assertHeaderSafe(value);
  const fallback = value.match(/^attachment; filename="([^"]*)"/)[1];
  assert.ok(!fallback.includes('"') && !fallback.includes("\\"), "fallback must not contain quote or backslash");
  assert.equal(decodeURIComponent(value.match(/filename\*=UTF-8''(.+)$/)[1]), 'ev"il\\name.txt');
});

test("contentDisposition - CR/LF in a name cannot inject a header", () => {
  const value = contentDisposition("bad\r\nX-Injected: yes.txt");
  assertHeaderSafe(value);
  assert.ok(!value.includes("X-Injected: yes.txt\r"), "no raw CRLF may survive");
});

test("contentDisposition - chars outside attr-char are percent-encoded in filename*", () => {
  const star = contentDisposition("a'b(c)d*e.txt").match(/filename\*=UTF-8''(.+)$/)[1];
  for (const ch of ["'", "(", ")", "*"]) {
    assert.ok(!star.includes(ch), `${ch} is not a valid attr-char and must be encoded`);
  }
  assert.equal(decodeURIComponent(star), "a'b(c)d*e.txt");
});
