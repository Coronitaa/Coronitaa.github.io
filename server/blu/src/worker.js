// ReFix BLU: sells one-year codes through PayPal and signs the licence that binds a code to one PC.
// Privacy: no accounts, no cookies, no logs. The database keeps only a hash of each code, the device hash the code
// is bound to, and dates. Nothing here reads the caller's address or any personal data PayPal holds.

const YEAR = 365 * 24 * 60 * 60;
const MOVE_WAIT = 30 * 24 * 60 * 60;   // between two moves to another PC
export const MAX_MOVES = 2;            // moves to another PC during the year
export const PRICE = { currency_code: "USD", value: "5.00" };
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const MAX_BODY = 2048;

const text = new TextEncoder();
const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
export const sha256 = async (s) => hex(new Uint8Array(await crypto.subtle.digest("SHA-256", text.encode(s))));

export function normalizeCode(typed) {
  const s = String(typed).toUpperCase().replace(/[\s-]/g, "");
  if (s.length !== 23 || !s.startsWith("BLU")) return "";
  const body = s.slice(3).replace(/O/g, "0").replace(/[IL]/g, "1");
  if ([...body].some((c) => !ALPHABET.includes(c))) return "";
  return "BLU-" + body.match(/.{5}/g).join("-");
}

// The code of an order is derived, never stored: the buyer can ask for it again, nobody can guess it.
export async function codeFor(orderId, secret) {
  const key = await crypto.subtle.importKey("raw", text.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, text.encode("order|" + orderId)));
  const body = [...mac.slice(0, 20)].map((b) => ALPHABET[b & 31]).join("");   // 100 bits
  return normalizeCode("BLU" + body);
}

export async function signLicence(jwk, device, issued, expires) {
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const head = "BLU1." + b64url(text.encode(`1|${device}|${issued}|${expires}`));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, text.encode(head)));
  return head + "." + b64url(sig);
}

class Refusal extends Error {
  constructor(error, status = 400) { super(error); this.error = error; this.status = status; }
}

// Binds the code to a device (first use), re-issues it to the same one, or moves it, within the fair-use limits.
export async function activate(env, { code, device }, now) {
  const clean = normalizeCode(code ?? "");
  if (!clean || !/^[0-9a-f]{64}$/.test(device ?? "")) throw new Refusal("bad_request");
  const id = await sha256(clean);
  const read = () => env.DB.prepare("SELECT * FROM licences WHERE code_hash = ?").bind(id).first();
  let row = await read();
  if (!row) throw new Refusal("unknown_code", 404);
  if (row.revoked) throw new Refusal("revoked", 403);
  if (row.expires && now >= row.expires) throw new Refusal("expired", 403);
  if (!row.device) {   // the year starts now, not at purchase
    await env.DB.prepare("UPDATE licences SET device = ?, expires = ? WHERE code_hash = ? AND device IS NULL")
      .bind(device, now + YEAR, id).run();
  } else if (row.device !== device) {
    if (row.moves >= MAX_MOVES) throw new Refusal("transfer_limit", 403);
    if (row.moved && now - row.moved < MOVE_WAIT) throw new Refusal("transfer_wait", 403);
    // Conditional on the old values: two PCs racing cannot both move the licence.
    await env.DB.prepare("UPDATE licences SET device = ?, moves = moves + 1, moved = ? WHERE code_hash = ? AND device = ? AND moves = ?")
      .bind(device, now, id, row.device, row.moves).run();
  }
  row = await read();
  if (row.device !== device) throw new Refusal("transfer_wait", 409);   // lost the race
  return { token: await signLicence(JSON.parse(env.BLU_PRIVATE_JWK), device, now, row.expires), expires: row.expires };
}

async function paypal(env, path, init = {}) {
  const base = env.PAYPAL_API;   // https://api-m.paypal.com (sandbox while testing)
  const auth = await fetch(base + "/v1/oauth2/token", {
    method: "POST",
    headers: { Authorization: "Basic " + btoa(env.PAYPAL_CLIENT_ID + ":" + env.PAYPAL_SECRET), "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials",
  });
  if (!auth.ok) throw new Refusal("payment_unavailable", 502);
  const { access_token } = await auth.json();
  const res = await fetch(base + path, {
    ...init,
    headers: { Authorization: "Bearer " + access_token, "Content-Type": "application/json", ...init.headers },
  });
  if (!res.ok) throw new Refusal("payment_not_completed", 402);
  return res.json();
}

// `claim` is the SHA-256 of a secret only the buyer's browser knows: it alone can collect the code later.
export async function createOrder(env, { claim }) {
  if (!/^[0-9a-f]{64}$/.test(claim ?? "")) throw new Refusal("bad_request");
  const order = await paypal(env, "/v2/checkout/orders", {
    method: "POST",
    body: JSON.stringify({
      intent: "CAPTURE",
      purchase_units: [{ amount: PRICE, custom_id: claim, description: "ReFix BLU: one year, one PC" }],
      payment_source: { paypal: { experience_context: {
        brand_name: "ReFix", shipping_preference: "NO_SHIPPING", user_action: "PAY_NOW",
        return_url: env.SITE + "/blu/?paid=1", cancel_url: env.SITE + "/blu/?cancelled=1",
      } } },
    }),
  });
  const approve = order.links?.find((l) => l.rel === "payer-action" || l.rel === "approve")?.href;
  if (!order.id || !approve) throw new Refusal("payment_unavailable", 502);
  return { orderId: order.id, approve };
}

export async function claimOrder(env, { orderId, secret }) {
  if (!/^[A-Z0-9]{5,40}$/i.test(orderId ?? "") || typeof secret !== "string" || secret.length > 128) throw new Refusal("bad_request");
  const path = "/v2/checkout/orders/" + orderId;
  let order = await paypal(env, path);
  const unit = order.purchase_units?.[0];
  if (!unit || unit.custom_id !== (await sha256(secret))) throw new Refusal("not_yours", 403);
  if (order.status === "APPROVED") {
    await paypal(env, path + "/capture", { method: "POST", body: "{}", headers: { "PayPal-Request-Id": "capture-" + orderId } });
    order = await paypal(env, path);
  }
  // The money must be there, in full, and not refunded or held.
  const capture = order.purchase_units?.[0]?.payments?.captures?.[0];
  if (order.status !== "COMPLETED" || capture?.status !== "COMPLETED" ||
      capture.amount?.currency_code !== PRICE.currency_code || capture.amount?.value !== PRICE.value)
    throw new Refusal("payment_not_completed", 402);
  const code = await codeFor(orderId, env.BLU_CODE_KEY);
  await env.DB.prepare("INSERT OR IGNORE INTO licences (code_hash) VALUES (?)").bind(await sha256(code)).run();
  return { code };
}

const ROUTES = { "/order": createOrder, "/claim": claimOrder, "/activate": activate };

export default {
  async fetch(request, env) {
    const headers = {
      "Access-Control-Allow-Origin": env.SITE, "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Allow-Methods": "POST", "Content-Type": "application/json", "Cache-Control": "no-store",
    };
    const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers });
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
    const route = ROUTES[new URL(request.url).pathname];
    if (!route || request.method !== "POST") return reply({ error: "not_found" }, 404);
    try {
      const raw = await request.text();
      if (raw.length > MAX_BODY) throw new Refusal("bad_request", 413);
      let body;
      try { body = JSON.parse(raw); } catch { throw new Refusal("bad_request"); }
      return reply(await route(env, body ?? {}, Math.floor(Date.now() / 1000)));
    } catch (e) {
      return e instanceof Refusal ? reply({ error: e.error }, e.status) : reply({ error: "server" }, 500);
    }
  },
};
