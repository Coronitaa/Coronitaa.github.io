import { test } from "node:test";
import assert from "node:assert/strict";
import { captureIdOf, DAY, YEAR, corsOrigin, makeCode, mpClaimDecision, mpManifest, mpSignatureOk, normalizeCode, parseAmount, parseArs, renewedExpiry, slotDecision, tokenExp, tokenPayload } from "../src/worker.js";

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

test("parseArs enforces the MP_MIN_ARS..MP_MAX_ARS range and the format", () => {
  assert.equal(parseArs("7000", 7000, 700000), 700000);
  assert.equal(parseArs("7000.50", 7000, 700000), 700050);
  assert.equal(parseArs("700000", 7000, 700000), 70000000);
  for (const bad of ["6999.99", "700000.01", "-7000", "abc", "7000.001", "", null, undefined]) assert.equal(parseArs(bad, 7000, 700000), null);
  assert.equal(parseArs("7000", NaN, 700000), null);   // missing var: refuse instead of accepting anything
});

test("mpManifest follows the documented template and drops absent parts", () => {
  assert.equal(mpManifest({ dataId: "ABC123", requestId: "req-1", ts: "170" }), "id:abc123;request-id:req-1;ts:170;");
  assert.equal(mpManifest({ dataId: "123", requestId: null, ts: "170" }), "id:123;ts:170;");
});

test("mpSignatureOk accepts only a v1 made with the secret over the manifest", async () => {
  const secret = "s3cret";
  const hmac = async (key, msg) => {
    const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return [...new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(msg)))].map((b) => b.toString(16).padStart(2, "0")).join("");
  };
  const v1 = await hmac(secret, "id:123;request-id:r1;ts:170;");
  assert.equal(await mpSignatureOk(secret, `ts=170,v1=${v1}`, "r1", "123"), true);
  assert.equal(await mpSignatureOk(secret, `ts=170, v1=${v1}`, "r1", "123"), true);
  assert.equal(await mpSignatureOk(secret, `ts=170,v1=${v1}`, "r1", "124"), false);         // other payment id
  assert.equal(await mpSignatureOk(secret, `ts=171,v1=${v1}`, "r1", "123"), false);         // other ts
  assert.equal(await mpSignatureOk("other", `ts=170,v1=${v1}`, "r1", "123"), false);        // wrong secret
  for (const bad of [null, "", "ts=170", "v1=" + v1, "ts=170,v1=zz"]) assert.equal(await mpSignatureOk(secret, bad, "r1", "123"), false);
  assert.equal(await mpSignatureOk("", `ts=170,v1=${v1}`, "r1", "123"), false);              // no secret configured
});

test("mpClaimDecision pays only approved ARS payments to our account, above the minimum, from a known preference", () => {
  const cfg = { userId: "999", minArs: 7000 };
  const ok = { status: "approved", currency_id: "ARS", transaction_amount: 7000, collector_id: 999 };
  const pending = { renew_hash: null };
  assert.equal(mpClaimDecision(ok, cfg, pending), null);
  assert.equal(mpClaimDecision({ ...ok, transaction_amount: 7500.5 }, cfg, pending), null);
  assert.equal(mpClaimDecision({ ...ok, status: "in_process" }, cfg, pending), "payment_pending");
  assert.equal(mpClaimDecision({ ...ok, status: "pending" }, cfg, pending), "payment_pending");
  for (const bad of [{ status: "rejected" }, { status: "refunded" }, { currency_id: "USD" }, { transaction_amount: 6999 }, { collector_id: 1 }, { collector_id: undefined }])
    assert.equal(mpClaimDecision({ ...ok, ...bad }, cfg, pending), "payment_not_completed");
  assert.equal(mpClaimDecision(ok, cfg, null), "payment_not_completed");                     // unknown external_reference
  assert.equal(mpClaimDecision(null, cfg, pending), "payment_not_completed");
  assert.equal(mpClaimDecision(ok, { ...cfg, userId: "" }, pending), "payment_not_completed");   // MP_USER_ID not set
  assert.equal(mpClaimDecision(ok, { ...cfg, userId: undefined }, pending), "payment_not_completed");
});
