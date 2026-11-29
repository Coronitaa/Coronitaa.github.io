import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker, { activate, claimOrder, codeFor, createOrder, normalizeCode, sha256 } from "../src/worker.js";

const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const jwk = JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey));

function makeEnv() {
  const db = new DatabaseSync(":memory:");
  db.exec(schema);
  const DB = { prepare: (sql) => ({ bind: (...a) => ({
    first: async () => db.prepare(sql).get(...a) ?? null,
    run: async () => db.prepare(sql).run(...a),
  }) }) };
  return { DB, db, SITE: "https://site.test", PAYPAL_API: "https://pp.test", PAYPAL_CLIENT_ID: "id", PAYPAL_SECRET: "s",
           BLU_CODE_KEY: "k", BLU_PRIVATE_JWK: jwk };
}

const DAY = 86400, NOW = 1_800_000_000;
const A = "a".repeat(64), B = "b".repeat(64), C = "c".repeat(64), D = "d".repeat(64);
const refused = (error) => (e) => e.error === error;

async function sold(env) {
  const code = await codeFor("ORDER1", env.BLU_CODE_KEY);
  env.db.prepare("INSERT INTO licences (code_hash) VALUES (?)").run(await sha256(code));
  return code;
}

test("codes are well formed and forgiving to type", async () => {
  const code = await codeFor("X", "k");
  assert.match(code, /^BLU(-[0-9A-HJKMNP-TV-Z]{5}){4}$/);
  assert.equal(normalizeCode(code.toLowerCase().replace(/-/g, " ")), code);
  assert.equal(normalizeCode("BLU-123"), "");
});

test("first activation starts the year and signs a verifiable licence", async () => {
  const env = makeEnv(), code = await sold(env);
  const { token, expires } = await activate(env, { code, device: A }, NOW);
  assert.equal(expires, NOW + 365 * DAY);
  const [v, payload, sig] = token.split(".");
  assert.equal(Buffer.from(payload, "base64url").toString(), `1|${A}|${NOW}|${expires}`);
  assert.ok(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pair.publicKey, Buffer.from(sig, "base64url"),
                                       Buffer.from(v + "." + payload)));
});

test("one PC at a time: same PC re-issues, moves are limited and spaced", async () => {
  const env = makeEnv(), code = await sold(env);
  const { expires } = await activate(env, { code, device: A }, NOW);
  assert.equal((await activate(env, { code, device: A }, NOW + DAY)).expires, expires);
  assert.equal((await activate(env, { code, device: B }, NOW + 2 * DAY)).expires, expires);   // moving keeps the date
  await assert.rejects(activate(env, { code, device: C }, NOW + 3 * DAY), refused("transfer_wait"));
  await activate(env, { code, device: C }, NOW + 40 * DAY);
  await assert.rejects(activate(env, { code, device: D }, NOW + 100 * DAY), refused("transfer_limit"));
  await assert.rejects(activate(env, { code, device: C }, expires), refused("expired"));
});

test("unknown, revoked and malformed requests are refused", async () => {
  const env = makeEnv(), code = await sold(env);
  await assert.rejects(activate(env, { code: await codeFor("other", "k"), device: A }, NOW), refused("unknown_code"));
  await assert.rejects(activate(env, { code, device: "zz" }, NOW), refused("bad_request"));
  env.db.exec("UPDATE licences SET revoked = 1");
  await assert.rejects(activate(env, { code, device: A }, NOW), refused("revoked"));
});

test("a code is only given for a completed 5 USD payment, to whoever started it", async () => {
  const env = makeEnv(), secret = "buyer-secret";
  let status = "CREATED", amount = "5.00", claim = "", captured = "COMPLETED";
  globalThis.fetch = async (url, init = {}) => {
    const json = (o) => new Response(JSON.stringify(o));
    if (url.endsWith("/oauth2/token")) return json({ access_token: "t" });
    if (url.endsWith("/v2/checkout/orders")) {
      claim = JSON.parse(init.body).purchase_units[0].custom_id;
      return json({ id: "ORDER9", links: [{ rel: "payer-action", href: "https://pp.test/approve" }] });
    }
    if (url.endsWith("/capture")) { status = "COMPLETED"; return json({}); }
    return json({ status, purchase_units: [{ custom_id: claim,
      payments: status === "COMPLETED" ? { captures: [{ status: captured, amount: { currency_code: "USD", value: amount } }] } : undefined }] });
  };
  const { orderId } = await createOrder(env, { claim: await sha256(secret) });
  await assert.rejects(claimOrder(env, { orderId, secret }), refused("payment_not_completed"));
  await assert.rejects(claimOrder(env, { orderId, secret: "thief" }), refused("not_yours"));
  status = "APPROVED";
  const { code } = await claimOrder(env, { orderId, secret });
  assert.equal((await claimOrder(env, { orderId, secret })).code, code);   // asking again: same code, one row
  assert.equal(env.db.prepare("SELECT COUNT(*) n FROM licences").get().n, 1);
  amount = "0.01";
  await assert.rejects(claimOrder(env, { orderId, secret }), refused("payment_not_completed"));
  amount = "5.00"; captured = "REFUNDED";
  await assert.rejects(claimOrder(env, { orderId, secret }), refused("payment_not_completed"));
});

test("the HTTP layer rejects junk and never leaks details", async () => {
  const env = makeEnv();
  const call = (path, body, method = "POST") =>
    worker.fetch(new Request("https://api.test" + path, { method, body: method === "POST" ? body : undefined }), env);
  assert.equal((await call("/nope", "{}")).status, 404);
  assert.equal((await call("/activate", "not json")).status, 400);
  assert.equal((await call("/activate", "x".repeat(5000))).status, 413);
  const broken = await worker.fetch(new Request("https://api.test/activate", { method: "POST",
    body: JSON.stringify({ code: "BLU-00000-00000-00000-00000", device: A }) }), { ...env, DB: null });
  assert.deepEqual(await broken.json(), { error: "server" });
});
