import { test } from "node:test";
import assert from "node:assert/strict";
import { captureIdOf, DAY, YEAR, corsOrigin, makeCode, normalizeCode, parseAmount, renewedExpiry, slotDecision, tokenExp, tokenPayload } from "../src/worker.js";

test("makeCode has the BLU-XXXX x4 Crockford format and normalizes to itself", () => {
  const c = makeCode();
  assert.match(c, /^BLU-[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
  assert.equal(normalizeCode(c), c);
  assert.notEqual(makeCode(), c);
});

test("normalizeCode tolerates case, spaces, O/I/L and rejects junk", () => {
  assert.equal(normalizeCode("blu oooo-iiii-llll-0000"), "BLU-0000-1111-1111-0000");
  assert.equal(normalizeCode("BLU-0000-0000-0000"), "");
  assert.equal(normalizeCode("XYZ-0000-0000-0000-0000"), "");
  assert.equal(normalizeCode("BLU-UUUU-0000-0000-0000"), "");   // U is not in the alphabet
});

test("token payload and expiry", () => {
  assert.equal(tokenExp(1000, 1000 + 30 * DAY), 1000 + 7 * DAY);
  assert.equal(tokenExp(1000, 1000 + 2 * DAY), 1000 + 2 * DAY);
  assert.equal(tokenPayload("ab12", 1000, 1000 + 2 * DAY), `2|ab12|1000|${1000 + 2 * DAY}|${1000 + 2 * DAY}`);
});

test("slotDecision evicts the oldest first_seen only when full and new", () => {
  const d = [{ device: "a", first_seen: 20 }, { device: "b", first_seen: 10 }];
  assert.deepEqual(slotDecision(d, "a"), { known: true, evict: null, lost: false });
  assert.deepEqual(slotDecision(d, "c"), { known: false, evict: "b", lost: false });
  assert.deepEqual(slotDecision([d[0]], "c"), { known: false, evict: null, lost: false });
  assert.deepEqual(slotDecision(d, "c", true), { known: false, evict: null, lost: true });   // refresh never evicts
  assert.equal(slotDecision(d, "a", true).known, true);
});

test("additive renewal", () => {
  assert.equal(renewedExpiry(100, 100 + 10 * DAY), 100 + 10 * DAY + YEAR);   // time left is kept
  assert.equal(renewedExpiry(100 + 50 * DAY, 100), 100 + 50 * DAY + YEAR);   // expired: from now
});

test("parseAmount accepts 5.00..500.00 only", () => {
  assert.equal(parseAmount("5.00"), 500);
  assert.equal(parseAmount("7"), 700);
  assert.equal(parseAmount("500.00"), 50000);
  for (const bad of ["4.99", "500.01", "-5", "abc", "5.001", 5, null]) assert.equal(parseAmount(bad), null);
});

test("CORS origins", () => {
  const env = { SITE: "https://coronitaa.github.io" };
  assert.equal(corsOrigin("https://coronitaa.github.io", env), "https://coronitaa.github.io");
  assert.equal(corsOrigin("http://localhost:8080", env), "http://localhost:8080");
  assert.equal(corsOrigin("https://evil.test", env), null);
  assert.equal(corsOrigin("http://localhost.evil.test", env), null);
});

test("captureIdOf finds the capture for refunds and reversals only", () => {
  const refund = { event_type: "PAYMENT.CAPTURE.REFUNDED", resource: { id: "R1", links: [{ rel: "up", href: "https://api.paypal.com/v2/payments/captures/CAP123" }] } };
  assert.equal(captureIdOf(refund), "CAP123");
  assert.equal(captureIdOf({ event_type: "PAYMENT.CAPTURE.REVERSED", resource: { id: "CAP9" } }), "CAP9");
  assert.equal(captureIdOf({ event_type: "PAYMENT.CAPTURE.COMPLETED", resource: { id: "X" } }), null);
});
