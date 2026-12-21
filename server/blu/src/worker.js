// ReFix BLU server: sells/renews memberships (PayPal, MercadoPago), signs BLU2 device tokens, GitHub-gated admin.
// Privacy: no accounts, no cookies except the short OAuth state, no logs. The database keeps only HMAC(code),
// device tags and dates.

import {
  communityBanner,
  communityGame,
  communityReport,
  communitySummary,
  adminCommunityStats,
  adminCommunityReports,
  adminCommunityReviews,
  adminDeleteReport,
  adminSetIssueState,
  adminSetReviewStatus,
  adminClearCooldowns,
  clearCommunityCaches,
  publishSummarySnapshot,
  snapshotStatus,
  MAX_REPORT_BODY,
} from "./community.js";
import { handleGitHubWebhook, handleInboundEmail } from "./email-bridge.js";

export const DAY = 86400;
export const YEAR = 365 * DAY;
export const TOKEN_TTL = 7 * DAY;
export const MAX_SLOTS = 2;
export const MIN_CENTS = 500, MAX_CENTS = 50000;
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";   // Crockford base32
const MAX_BODY = 2048;
const ORDER_TAG = "refix-blu";   // custom_id of every order we create; /claim refuses anything else
const DEVICE_RE = /^[0-9a-f]{16,64}$/;

const text = new TextEncoder();
const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
export const sha256 = async (s) => hex(new Uint8Array(await crypto.subtle.digest("SHA-256", text.encode(s))));

class Refusal extends Error {
  constructor(error, status = 400) { super(error); this.error = error; this.status = status; }
}

// ---- pure helpers (tested) ----

// 80 random bits -> BLU-XXXX-XXXX-XXXX-XXXX
export function makeCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));   // low 5 bits of each byte are uniform
  const body = [...bytes].map((b) => ALPHABET[b & 31]).join("");
  return "BLU-" + body.match(/.{4}/g).join("-");
}

export function normalizeCode(typed) {
  const s = String(typed ?? "").toUpperCase().replace(/[\s-]/g, "");
  if (s.length !== 19 || !s.startsWith("BLU")) return "";
  const body = s.slice(3).replace(/O/g, "0").replace(/[IL]/g, "1");
  if ([...body].some((c) => !ALPHABET.includes(c))) return "";
  return "BLU-" + body.match(/.{4}/g).join("-");
}

export const tokenExp = (issued, memberExp) => Math.min(memberExp, issued + TOKEN_TTL);
export const tokenPayload = (device, issued, memberExp) => `2|${device}|${issued}|${tokenExp(issued, memberExp)}|${memberExp}`;

// Additive renewal: the year is added to whatever is left.
export const renewedExpiry = (now, expires) => Math.max(now, expires) + YEAR;

// devices = [{device, first_seen}]. evict = the oldest first_seen when the slots are full and the device is new.
// refresh (automatic, not typed by the user) never adds or evicts: an unknown device is lost.
export function slotDecision(devices, device, refresh = false, max = MAX_SLOTS) {
  if (devices.some((d) => d.device === device)) return { known: true, evict: null, lost: false };
  if (refresh) return { known: false, evict: null, lost: true };
  if (devices.length < max) return { known: false, evict: null, lost: false };
  return { known: false, lost: false, evict: [...devices].sort((a, b) => a.first_seen - b.first_seen)[0].device };
}

// "7.00" -> 700; null if malformed or outside 5.00..500.00
export function parseAmount(s) {
  if (typeof s !== "string" || !/^\d{1,3}(\.\d{1,2})?$/.test(s)) return null;
  const cents = Math.round(parseFloat(s) * 100);
  return cents >= MIN_CENTS && cents <= MAX_CENTS ? cents : null;
}
const fmtCents = (c) => (c / 100).toFixed(2);

// ---- MercadoPago pure helpers (tested) ----

// ARS amount ("7000", "7000.50") -> cents; null if malformed or outside min..max (whole pesos from env vars).
export function parseArs(value, min, max) {
  const s = String(value ?? "");
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(s) || !Number.isFinite(min) || !Number.isFinite(max)) return null;
  const cents = Math.round(parseFloat(s) * 100);
  return cents >= Math.round(min * 100) && cents <= Math.round(max * 100) ? cents : null;
}

// Signed string per MercadoPago docs: id:<data.id from the URL, lowercased>;request-id:<x-request-id>;ts:<ts>;
// A value that is absent is left out together with its key.
export function mpManifest({ dataId, requestId, ts }) {
  return (dataId ? `id:${String(dataId).toLowerCase()};` : "") + (requestId ? `request-id:${requestId};` : "") + (ts ? `ts:${ts};` : "");
}

// x-signature = "ts=<ts>,v1=<hex HMAC-SHA256(secret, manifest)>". subtle.verify compares in constant time.
export async function mpSignatureOk(secret, header, requestId, dataId) {
  const parts = Object.fromEntries(String(header ?? "").split(",").map((kv) => kv.trim().split("=")));
  if (!secret || !parts.ts || !/^[0-9a-f]{64}$/i.test(parts.v1 ?? "")) return false;
  const key = await crypto.subtle.importKey("raw", text.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const sig = Uint8Array.from(parts.v1.match(/../g), (h) => parseInt(h, 16));
  return crypto.subtle.verify("HMAC", key, sig, text.encode(mpManifest({ dataId, requestId, ts: parts.ts })));
}

// null = pay out; otherwise the error code. pending = the mp_pending row of payment.external_reference (or null).
export function mpClaimDecision(payment, { userId, minArs }, pending) {
  if (!payment || !pending) return "payment_not_completed";
  if (["pending", "in_process", "authorized"].includes(payment.status)) return "payment_pending";
  const ours = /^\d+$/.test(String(userId ?? "")) && String(payment.collector_id) === String(userId);
  const paid = payment.status === "approved" && payment.currency_id === "ARS" && Number(payment.transaction_amount) >= minArs;
  return ours && paid ? null : "payment_not_completed";
}

// ---- crypto ----

async function hashCode(env, code) {
  const key = await crypto.subtle.importKey("raw", text.encode(env.CODE_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(new Uint8Array(await crypto.subtle.sign("HMAC", key, text.encode(code))));
}
export { hashCode };

async function sign(env, payload) {
  const k = env.SIGNING_KEY.trim();
  const alg = { name: "ECDSA", namedCurve: "P-256" };
  const key = k.startsWith("{")
    ? await crypto.subtle.importKey("jwk", JSON.parse(k), alg, false, ["sign"])
    : await crypto.subtle.importKey("pkcs8", Uint8Array.from(atob(k), (c) => c.charCodeAt(0)), alg, false, ["sign"]);
  const head = "BLU2." + b64url(text.encode(payload));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, text.encode(head)));
  return head + "." + b64url(sig);
}

// ---- PayPal ----

async function paypal(env, path, init = {}) {
  const base = env.PAYPAL_API;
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

async function createOrder(env, body) {
  const cents = parseAmount(body.amount);
  if (cents === null) throw new Refusal("bad_amount");
  const order = await paypal(env, "/v2/checkout/orders", {
    method: "POST",
    body: JSON.stringify({
      intent: "CAPTURE",
      purchase_units: [{ custom_id: ORDER_TAG, amount: { currency_code: "USD", value: fmtCents(cents) }, description: "ReFix BLU membership" }],
    }),
  });
  if (!order.id) throw new Refusal("payment_unavailable", 502);
  return { id: order.id };
}

const getLicence = (env, hash) => env.DB.prepare("SELECT * FROM licences WHERE code_hash = ?").bind(hash).first();
const getOrder = (env, id) => env.DB.prepare("SELECT code_hash FROM orders WHERE order_id = ?").bind(id).first();

// Replay: already collected. The code is not stored, so only the end date and the order number come back.
const replayOf = async (env, row, orderId) => ({ member_exp: (await getLicence(env, row.code_hash)).expires, already_claimed: true, order_id: orderId });

// Typed renewal code -> hash of an existing, non-revoked licence; null when there is none (new membership).
async function renewHashOf(env, renewCode) {
  if (renewCode == null) return null;
  const code = normalizeCode(renewCode);
  if (!code) throw new Refusal("bad_code");
  const hash = await hashCode(env, code);
  const row = await getLicence(env, hash);
  if (!row) throw new Refusal("unknown", 404);
  if (row.revoked) throw new Refusal("revoked", 403);
  return hash;
}

// Shared by PayPal and MercadoPago: one order row (idempotency) + new licence or additive renewal, atomically.
async function recordPurchase(env, { orderId, renewHash, cents, arsCents = 0, captureId, source }, now) {
  const code = renewHash ? null : makeCode();
  const codeTail = code ? code.slice(-4) : null;
  const hash = renewHash ?? await hashCode(env, code);
  const orderStmt = env.DB.prepare(
    "INSERT INTO orders (order_id, code_hash, amount_cents, created, capture_id, amount_ars_cents) VALUES (?, ?, ?, ?, ?, ?)"
  ).bind(orderId, hash, cents, now, captureId, arsCents);
  const licenceStmt = renewHash
    ? env.DB.prepare("UPDATE licences SET expires = MAX(?, expires) + ? WHERE code_hash = ?").bind(now, YEAR, hash)
    : env.DB.prepare("INSERT INTO licences (code_hash, expires, created, source, code_tail) VALUES (?, ?, ?, ?, ?)").bind(hash, now + YEAR, now, source, codeTail);
  try {
    await env.DB.batch([orderStmt, licenceStmt]);   // orders first: a concurrent claim of the same order aborts both
  } catch {
    const again = await getOrder(env, orderId);
    if (!again) throw new Refusal("server", 500);
    return replayOf(env, again, orderId);
  }
  const member_exp = (await getLicence(env, hash)).expires;
  return code ? { code, member_exp } : { member_exp };
}

async function claim(env, body, now) {
  const orderId = body.orderId;
  if (!/^[A-Z0-9]{5,40}$/i.test(orderId ?? "")) throw new Refusal("bad_request");
  const done = await getOrder(env, orderId);
  if (done) return replayOf(env, done, orderId);
  const renewHash = await renewHashOf(env, body.renewCode);   // checked before capturing any money

  const path = "/v2/checkout/orders/" + orderId;
  let order = await paypal(env, path);
  if (order.status === "APPROVED") {
    await paypal(env, path + "/capture", { method: "POST", body: "{}", headers: { "PayPal-Request-Id": "capture-" + orderId } });
    order = await paypal(env, path);
  }
  const capture = order.purchase_units?.[0]?.payments?.captures?.[0];
  if (order.purchase_units?.[0]?.custom_id !== ORDER_TAG) throw new Refusal("payment_not_completed", 402);
  const cents = capture ? parseAmount(capture.amount?.value) : null;
  if (order.status !== "COMPLETED" || capture?.status !== "COMPLETED" || capture.amount?.currency_code !== "USD" || cents === null)
    throw new Refusal("payment_not_completed", 402);
  return recordPurchase(env, { orderId, renewHash, cents, captureId: capture.id ?? null, source: "paypal" }, now);
}

// ---- MercadoPago (Checkout Pro, ARS) ----

// null on 404 (unknown payment); any other failure is a 502.
async function mp(env, path, init = {}) {
  const res = await fetch("https://api.mercadopago.com" + path, {
    ...init,
    headers: { Authorization: "Bearer " + env.MP_ACCESS_TOKEN, "Content-Type": "application/json", ...init.headers },
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Refusal("payment_unavailable", 502);
  return res.json();
}

const MP_PENDING_TTL = 30 * DAY;
const mpLimits = (env) => ({ min: Number(env.MP_MIN_ARS), max: Number(env.MP_MAX_ARS) });

async function mpPreference(env, body, now, url) {
  const { min, max } = mpLimits(env);
  const cents = parseArs(body.amount_ars, min, max);
  if (cents === null) throw new Refusal("bad_amount");
  const renewHash = await renewHashOf(env, body.renewCode);   // unknown/revoked: nothing is created
  const ref = hex(crypto.getRandomValues(new Uint8Array(16)));
  await env.DB.batch([
    env.DB.prepare("DELETE FROM mp_pending WHERE created < ?").bind(now - MP_PENDING_TTL),
    env.DB.prepare("INSERT INTO mp_pending (ref, renew_hash, amount, created) VALUES (?, ?, ?, ?)").bind(ref, renewHash, cents, now),
  ]);
  const back = env.SITE + "/blu/?mp=return";
  const pref = await mp(env, "/checkout/preferences", {
    method: "POST",
    body: JSON.stringify({
      items: [{ id: ORDER_TAG, title: "ReFix BLU - 1 año", quantity: 1, currency_id: "ARS", unit_price: cents / 100 }],
      external_reference: ref,
      back_urls: { success: back, pending: back, failure: back },
      auto_return: "approved",
      notification_url: url.origin + "/mp/webhook",
    }),
  });
  if (!/^https:\/\//.test(pref?.init_point ?? "")) throw new Refusal("payment_unavailable", 502);
  return { init_point: pref.init_point };
}

async function mpClaim(env, body, now) {
  const paymentId = String(body.payment_id ?? "");
  if (!/^\d{1,20}$/.test(paymentId)) throw new Refusal("bad_request");
  const orderId = "mp:" + paymentId;
  const done = await getOrder(env, orderId);
  if (done) return replayOf(env, done, orderId);

  const payment = await mp(env, "/v1/payments/" + paymentId);
  const ref = /^[0-9a-f]{32}$/.test(payment?.external_reference ?? "") ? payment.external_reference : null;
  const pending = ref && await env.DB.prepare("SELECT renew_hash, amount FROM mp_pending WHERE ref = ?").bind(ref).first();
  const refusal = mpClaimDecision(payment, { userId: env.MP_USER_ID, minArs: mpLimits(env).min }, pending || null);
  if (refusal) throw new Refusal(refusal, 402);

  if (pending.renew_hash) {   // revoked between payment and claim: the money is in, an admin decides
    const row = await getLicence(env, pending.renew_hash);
    if (!row || row.revoked) throw new Refusal("revoked", 403);
  }
  const arsCents = Math.round(Number(payment?.transaction_amount ?? 0) * 100) || Number(pending.amount ?? 0);
  // amount_cents stays 0: it feeds the USD revenue stat and this payment is in pesos.
  return recordPurchase(env, { orderId, renewHash: pending.renew_hash, cents: 0, arsCents, captureId: paymentId, source: "mercadopago" }, now);
}

// Refund or chargeback revokes the licence of that payment. A partial refund leaves the payment "approved": revoke by hand.
async function mpWebhook(request, env, url) {
  const raw = await request.text();
  if (raw.length > 65536) throw new Refusal("bad_request", 413);
  let event = {};
  try { event = JSON.parse(raw) ?? {}; } catch { /* the id comes from the URL */ }
  const dataId = url.searchParams.get("data.id");
  if (!await mpSignatureOk(env.MP_WEBHOOK_SECRET, request.headers.get("x-signature"), request.headers.get("x-request-id"), dataId))
    throw new Refusal("unauthorized", 401);
  const id = String(dataId ?? event.data?.id ?? "");
  if ((url.searchParams.get("type") ?? event.type) !== "payment" || !/^\d{1,20}$/.test(id)) return { ok: true };
  const payment = await mp(env, "/v1/payments/" + id);   // lookup failure -> 502 so MercadoPago retries
  if (["refunded", "charged_back"].includes(payment?.status))
    await env.DB.prepare("UPDATE licences SET revoked = 1 WHERE code_hash = (SELECT code_hash FROM orders WHERE order_id = ?)").bind("mp:" + id).run();
  return { ok: true };
}

// ---- device activation ----

async function lookup(env, rawCode, allowRevoked = false) {
  const code = normalizeCode(rawCode);
  if (!code) throw new Refusal("bad_code");
  const hash = await hashCode(env, code);
  const row = await getLicence(env, hash);
  if (!row) throw new Refusal("unknown", 404);
  if (row.revoked && !allowRevoked) throw new Refusal("revoked", 403);
  return { hash, row };
}

const listDevices = async (env, hash) =>
  (await env.DB.prepare("SELECT device, first_seen, last_seen FROM devices WHERE code_hash = ?").bind(hash).all()).results;

async function activate(env, body, now) {
  if (!DEVICE_RE.test(body.device ?? "")) throw new Refusal("bad_request");
  const { hash, row } = await lookup(env, body.code);
  if (now >= row.expires) throw new Refusal("expired", 403);
  const devices = await listDevices(env, hash);
  const { known, lost } = slotDecision(devices, body.device, body.refresh === true);
  if (lost) throw new Refusal("slot_lost", 409);
  if (known) await env.DB.prepare("UPDATE devices SET last_seen = ? WHERE code_hash = ? AND device = ?").bind(now, hash, body.device).run();
  else {
    // Atomic: free the oldest slot only if both are taken, then insert only if a slot is free (two PCs racing cannot exceed 2).
    await env.DB.batch([
      env.DB.prepare("DELETE FROM devices WHERE code_hash = ?1 AND device = (SELECT device FROM devices WHERE code_hash = ?1 ORDER BY first_seen LIMIT 1) AND (SELECT COUNT(*) FROM devices WHERE code_hash = ?1) >= ?2")
        .bind(hash, MAX_SLOTS),
      env.DB.prepare("INSERT OR IGNORE INTO devices (code_hash, device, first_seen, last_seen) SELECT ?1, ?2, ?3, ?3 WHERE (SELECT COUNT(*) FROM devices WHERE code_hash = ?1) < ?4")
        .bind(hash, body.device, now, MAX_SLOTS),
    ]);
  }
  const slots_used = (await listDevices(env, hash)).length;
  return { token: await sign(env, tokenPayload(body.device, now, row.expires)), member_exp: row.expires, slots_used };
}

async function status(env, body) {
  const { hash, row } = await lookup(env, body.code, true);
  return { member_exp: row.expires, slots_used: (await listDevices(env, hash)).length, revoked: !!row.revoked };
}

// ---- GitHub OAuth + admin ----

const adminCache = new Map();   // sha256(token) -> expiry ms. Only successes; losing it costs one GitHub call.
const ADMIN_TTL_MS = 5 * 60 * 1000;
const ghHeaders = (token) => ({ Authorization: "Bearer " + token, "User-Agent": "refix-blu", Accept: "application/vnd.github+json" });
const isAdmin = (u, env) => String(u?.login).toLowerCase() === env.ADMIN_LOGIN.toLowerCase() && String(u?.id) === String(env.ADMIN_ID);

async function requireAdmin(request, env) {
  const m = /^Bearer (\S+)$/.exec(request.headers.get("Authorization") ?? "");
  if (!m) throw new Refusal("unauthorized", 401);
  const key = await sha256(m[1]);
  if ((adminCache.get(key) ?? 0) > Date.now()) return;
  adminCache.delete(key);
  const res = await fetch("https://api.github.com/user", { headers: ghHeaders(m[1]) });
  if (!res.ok) throw new Refusal("unauthorized", 401);
  if (!isAdmin(await res.json(), env)) throw new Refusal("forbidden", 403);
  adminCache.set(key, Date.now() + ADMIN_TTL_MS);
}

const STATE_COOKIE = "blu_state";
const COOKIE_ATTRS = "HttpOnly; Secure; SameSite=Lax; Path=/auth/github";
const redirect = (url, cookie) =>
  new Response(null, { status: 302, headers: { Location: url, "Cache-Control": "no-store", ...(cookie && { "Set-Cookie": cookie }) } });

function githubLogin(env) {
  const state = hex(crypto.getRandomValues(new Uint8Array(16)));
  const url = new URL("https://github.com/login/oauth/authorize");
  url.search = new URLSearchParams({ client_id: env.GITHUB_CLIENT_ID, scope: "public_repo", state }).toString();
  return redirect(url.toString(), `${STATE_COOKIE}=${state}; Max-Age=600; ${COOKIE_ATTRS}`);
}

async function githubCallback(request, env) {
  const url = new URL(request.url);
  const state = url.searchParams.get("state") ?? "";
  const cookie = /(?:^|; )blu_state=([0-9a-f]+)/.exec(request.headers.get("Cookie") ?? "")?.[1];
  const clear = `${STATE_COOKIE}=; Max-Age=0; ${COOKIE_ATTRS}`;
  const fail = (why) => redirect(env.ADMIN_URL + "#error=" + why, clear);
  if (!cookie || cookie !== state || !url.searchParams.get("code")) return fail("state");
  const tok = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": "refix-blu" },
    body: JSON.stringify({ client_id: env.GITHUB_CLIENT_ID, client_secret: env.GITHUB_CLIENT_SECRET, code: url.searchParams.get("code") }),
  });
  const access = tok.ok ? (await tok.json()).access_token : null;
  if (!access) return fail("github");
  const user = await fetch("https://api.github.com/user", { headers: ghHeaders(access) });
  if (!user.ok || !isAdmin(await user.json(), env)) return fail("forbidden");   // token discarded
  return redirect(env.ADMIN_URL + "#token=" + encodeURIComponent(access), clear);
}

const likeEscape = (s) => s.replace(/[\\%_]/g, "\\$&");

async function adminList(env, url) {
  const q = (url.searchParams.get("q") ?? "").trim().slice(0, 100);
  const limit = Math.min(Math.max(parseInt(url.searchParams.get("limit") ?? "50", 10) || 50, 1), 100);
  const cursor = url.searchParams.get("cursor") ?? "";
  const like = q ? "%" + likeEscape(q) + "%" : "%";
  const prefix = q ? likeEscape(q.toLowerCase()) + "%" : "%";
  const tailQ = q ? "%" + likeEscape(q.toUpperCase().replace(/[^0-9A-Z]/g, "")) + "%" : "%";
  const rows = (await env.DB.prepare(
    "SELECT l.code_hash, l.expires, l.created, l.revoked, l.source, l.note, l.code_tail, " +
    "COALESCE((SELECT SUM(o.amount_cents) FROM orders o WHERE o.code_hash = l.code_hash), 0) AS paid_usd_cents, " +
    "COALESCE((SELECT SUM(o.amount_ars_cents) FROM orders o WHERE o.code_hash = l.code_hash), 0) AS paid_ars_cents, " +
    "COALESCE((SELECT COUNT(*) FROM orders o WHERE o.code_hash = l.code_hash), 0) AS order_count " +
    "FROM licences l " +
    "WHERE (l.code_hash LIKE ? ESCAPE '\\' OR COALESCE(l.note, '') LIKE ? ESCAPE '\\' OR UPPER(COALESCE(l.code_tail, '')) LIKE ? ESCAPE '\\') " +
    "AND l.code_hash > ? ORDER BY l.code_hash LIMIT ?"
  ).bind(prefix, like, tailQ, cursor, limit + 1).all()).results;
  const page = rows.slice(0, limit);
  const items = [];
  for (const r of page) items.push({ ...r, devices: await listDevices(env, r.code_hash) });
  return { items, next: rows.length > limit ? page[page.length - 1].code_hash : null };
}

function daysOf(body) {
  if (!Number.isInteger(body.days) || body.days < 1 || body.days > 3650) throw new Refusal("bad_days");
  return body.days;
}

async function adminMint(env, body, now) {
  const days = daysOf(body);
  const note = body.note == null ? null : String(body.note).slice(0, 200);
  const code = makeCode();
  const codeTail = code.slice(-4);
  const member_exp = now + days * DAY;
  await env.DB.prepare("INSERT INTO licences (code_hash, expires, created, source, note, code_tail) VALUES (?, ?, ?, 'manual', ?, ?)")
    .bind(await hashCode(env, code), member_exp, now, note, codeTail).run();
  return { code, code_tail: codeTail, member_exp };
}

async function adminDeleteLicence(env, hash) {
  const row = await getLicence(env, hash);
  if (!row) throw new Refusal("unknown", 404);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM devices WHERE code_hash = ?").bind(hash),
    env.DB.prepare("DELETE FROM licences WHERE code_hash = ?").bind(hash),
  ]);
  return { ok: true };
}

async function adminAction(env, request, hash, action, now) {
  const row = await getLicence(env, hash);
  if (!row) throw new Refusal("unknown", 404);
  if (action === "extend") {
    const expires = Math.max(now, row.expires) + daysOf(await readJson(request)) * DAY;
    await env.DB.prepare("UPDATE licences SET expires = ? WHERE code_hash = ?").bind(expires, hash).run();
    return { ok: true, expires };
  }
  await env.DB.prepare("UPDATE licences SET revoked = ? WHERE code_hash = ?").bind(action === "revoke" ? 1 : 0, hash).run();
  return { ok: true, expires: row.expires };
}

async function adminStats(env, now) {
  const n = async (sql, ...a) => (await env.DB.prepare(sql).bind(...a).first()).n;
  return {
    active: await n("SELECT COUNT(*) n FROM licences WHERE revoked = 0 AND expires > ?", now),
    expired: await n("SELECT COUNT(*) n FROM licences WHERE revoked = 0 AND expires <= ?", now),
    revoked: await n("SELECT COUNT(*) n FROM licences WHERE revoked = 1"),
    devices: await n("SELECT COUNT(*) n FROM devices"),
    revenue_cents_30d: await n("SELECT COALESCE(SUM(amount_cents), 0) n FROM orders WHERE created > ?", now - 30 * DAY),
    revenue_ars_cents_30d: await n("SELECT COALESCE(SUM(amount_ars_cents), 0) n FROM orders WHERE created > ?", now - 30 * DAY),
  };
}

async function admin(request, env, url, now, ctx) {
  await requireAdmin(request, env);
  const p = url.pathname, m = request.method;
  if (p === "/admin/stats" && m === "GET") return adminStats(env, now);
  if (p === "/admin/licences" && m === "GET") return adminList(env, url);
  if (p === "/admin/licences" && m === "POST") return adminMint(env, await readJson(request), now);
  const delLic = /^\/admin\/licences\/([0-9a-f]{64})$/.exec(p);
  if (delLic && m === "DELETE") return adminDeleteLicence(env, delLic[1]);
  const act = /^\/admin\/licences\/([0-9a-f]{64})\/(extend|revoke|unrevoke)$/.exec(p);
  if (act && m === "POST") return adminAction(env, request, act[1], act[2], now);
  const dev = /^\/admin\/licences\/([0-9a-f]{64})\/devices\/([0-9a-f]{16,64})$/.exec(p);
  if (dev && m === "DELETE") {
    await env.DB.prepare("DELETE FROM devices WHERE code_hash = ? AND device = ?").bind(dev[1], dev[2]).run();
    return { ok: true };
  }
  // Community moderation endpoints
  if (p === "/admin/community/stats" && m === "GET") return adminCommunityStats(env, now);
  if (p === "/admin/community/reports" && m === "GET") return adminCommunityReports(env, url);
  if (p === "/admin/community/reviews" && m === "GET") return adminCommunityReviews(env, url, now);
  const revStatus = /^\/admin\/community\/reviews\/([0-9a-f-]{10,64})\/status$/.exec(p);
  if (revStatus && m === "POST") return adminSetReviewStatus(env, revStatus[1], await readJson(request));
  const delRep = /^\/admin\/community\/reports\/([0-9a-f-]{10,64})$/.exec(p);
  if (delRep && m === "DELETE") {
    const out = await adminDeleteReport(env, delRep[1], now);
    await purgeCommunityEdgeCache(url, out.appId ?? "");
    ctx?.waitUntil(publishSummarySnapshot(env, now).catch(() => {}));
    return out;
  }
  const issState = /^\/admin\/community\/issues\/(\d+)\/state$/.exec(p);
  if (issState && m === "POST") {
    const out = await adminSetIssueState(env, Number(issState[1]), await readJson(request));
    await purgeCommunityEdgeCache(url, out.appId ?? "");
    ctx?.waitUntil(publishSummarySnapshot(env, now).catch(() => {}));
    return out;
  }
  if (p === "/admin/community/cooldowns" && m === "DELETE") return adminClearCooldowns(env);
  throw new Refusal("not_found", 404);
}

// ---- PayPal webhook: refunds and reversals revoke the code of that order ----

// REFUNDED: resource is the refund, the capture is behind its "up" link. REVERSED: resource is the capture.
export function captureIdOf(event) {
  if (event?.event_type === "PAYMENT.CAPTURE.REVERSED") return event.resource?.id ?? null;
  if (event?.event_type === "PAYMENT.CAPTURE.REFUNDED")
    return /\/captures\/([A-Z0-9]+)$/i.exec(event.resource?.links?.find((l) => l.rel === "up")?.href ?? "")?.[1] ?? null;
  return null;
}

async function paypalWebhook(request, env) {
  const raw = await request.text();
  if (raw.length > 65536) throw new Refusal("bad_request", 413);
  let event;
  try { event = JSON.parse(raw); } catch { throw new Refusal("bad_request"); }
  const h = (n) => request.headers.get("paypal-" + n);
  const check = await paypal(env, "/v1/notifications/verify-webhook-signature", {
    method: "POST",
    body: JSON.stringify({
      auth_algo: h("auth-algo"), cert_url: h("cert-url"), transmission_id: h("transmission-id"),
      transmission_sig: h("transmission-sig"), transmission_time: h("transmission-time"),
      webhook_id: env.PAYPAL_WEBHOOK_ID, webhook_event: event,
    }),
  }).catch(() => null);
  if (check?.verification_status !== "SUCCESS") throw new Refusal("unauthorized", 401);
  const captureId = captureIdOf(event);
  if (captureId)   // a partial refund also revokes: decide by hand if that is not wanted (admin: unrevoke)
    await env.DB.prepare("UPDATE licences SET revoked = 1 WHERE code_hash = (SELECT code_hash FROM orders WHERE capture_id = ?)").bind(captureId).run();
  return { ok: true };
}

// ---- HTTP ----

async function readJson(request, maxBody = MAX_BODY) {
  const raw = await request.text();
  if (raw.length > maxBody) throw new Refusal("bad_request", 413);
  if (!raw) return {};
  try { return JSON.parse(raw) ?? {}; } catch { throw new Refusal("bad_request"); }
}

const PUBLIC = { "/order": createOrder, "/claim": claim, "/mp/preference": mpPreference, "/mp/claim": mpClaim, "/activate": activate, "/status": status };
const ALLOWED_ORIGINS = new Set(["https://coronas.studio", "https://www.coronas.studio"]);

export function corsOrigin(origin, env) {
  if (!origin) return null;
  if (origin === env?.SITE || ALLOWED_ORIGINS.has(origin)) return origin;
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return origin;
  return null;
}

const COMMUNITY_CACHE_CONTROL = "public, max-age=300, s-maxage=900, stale-while-revalidate=3600, stale-if-error=86400";

async function cachedCommunityGet(request, url, headers, compute) {
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const cacheKey = cache ? new Request(url.origin + url.pathname, { method: "GET" }) : null;
  if (cache && cacheKey) {
    const hit = await cache.match(cacheKey);
    if (hit) {
      const etag = hit.headers.get("ETag");
      if (etag && request.headers.get("If-None-Match") === etag) {
        return new Response(null, { status: 304, headers: { ...headers, "Cache-Control": COMMUNITY_CACHE_CONTROL, ETag: etag } });
      }
      const cloned = new Response(hit.body, hit);
      if (headers["Access-Control-Allow-Origin"]) {
        cloned.headers.set("Access-Control-Allow-Origin", headers["Access-Control-Allow-Origin"]);
        cloned.headers.set("Vary", "Origin");
      }
      return cloned;
    }
  }
  const data = await compute();
  const body = JSON.stringify(data);
  let h = 0x811c9dc5;
  for (let i = 0; i < body.length; i++) { h ^= body.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  const etag = `W/"${body.length}-${(h >>> 0).toString(36)}"`;
  if (request.headers.get("If-None-Match") === etag) {
    return new Response(null, { status: 304, headers: { ...headers, "Cache-Control": COMMUNITY_CACHE_CONTROL, ETag: etag } });
  }
  const resHeaders = { ...headers, "Cache-Control": COMMUNITY_CACHE_CONTROL, ETag: etag };
  const res = new Response(body, { status: 200, headers: resHeaders });
  if (cache && cacheKey) {
    const toStore = new Response(body, {
      status: 200,
      headers: { "Content-Type": "application/json", "Cache-Control": COMMUNITY_CACHE_CONTROL, ETag: etag },
    });
    await cache.put(cacheKey, toStore).catch(() => {});
  }
  return res;
}

async function purgeCommunityEdgeCache(url, appId) {
  const cache = typeof caches !== "undefined" ? caches.default : null;
  if (!cache) return;
  await Promise.all([
    cache.delete(new Request(url.origin + "/community/summary", { method: "GET" })).catch(() => {}),
    cache.delete(new Request(url.origin + `/community/game/${appId}`, { method: "GET" })).catch(() => {}),
  ]);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = corsOrigin(request.headers.get("Origin"), env);
    const headers = { "Content-Type": "application/json", "Cache-Control": "no-store", Vary: "Origin",
      ...(origin && { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Headers": "Content-Type, Authorization",
                      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS" }) };
    const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers });
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...headers, "Access-Control-Max-Age": "86400" } });
    const now = Math.floor(Date.now() / 1000);
    try {
      if (url.pathname === "/auth/github/login" && request.method === "GET") return githubLogin(env);
      if (url.pathname === "/auth/github/callback" && request.method === "GET") return await githubCallback(request, env);
      if (url.pathname === "/paypal/webhook" && request.method === "POST") return reply(await paypalWebhook(request, env));
      if (url.pathname === "/mp/webhook" && request.method === "POST") return reply(await mpWebhook(request, env, url));
      if (url.pathname === "/github/webhook" && request.method === "POST") {
        const out = await handleGitHubWebhook(request, env, async (appId) => {
          clearCommunityCaches(appId);
          await purgeCommunityEdgeCache(url, appId);
        });
        return reply(out, out.status || 200);
      }
      if (url.pathname.startsWith("/admin/")) return reply(await admin(request, env, url, now, ctx));
      if (url.pathname === "/community/snapshot-status" && request.method === "GET") {
        return reply(await snapshotStatus(env));
      }
      if (url.pathname === "/community/snapshot-refresh" && request.method === "POST") {
        const last = await snapshotStatus(env);
        if (last.at && now - last.at < 3600) return reply({ ...last, cached: true });
        return reply(await publishSummarySnapshot(env, now));
      }
      if (url.pathname === "/community/summary" && request.method === "GET") {
        return await cachedCommunityGet(request, url, headers, () => communitySummary(env, now));
      }
      const commGame = /^\/community\/game\/([^/]+)$/.exec(url.pathname);
      if (commGame && request.method === "GET") {
        return await cachedCommunityGet(request, url, headers, () => communityGame(env, commGame[1]));
      }
      const commBanner = /^\/community\/banner\/(\d{1,10})$/.exec(url.pathname);
      if (commBanner && request.method === "GET") {
        const cache = typeof caches !== "undefined" ? caches.default : null;
        const cacheKey = cache ? new Request(url.origin + url.pathname, { method: "GET" }) : null;
        if (cache && cacheKey) {
          const hit = await cache.match(cacheKey);
          if (hit) return hit;
        }
        const target = await communityBanner(commBanner[1]);
        const bannerRes = target
          ? new Response(null, { status: 302, headers: { Location: target, "Cache-Control": "public, max-age=604800, s-maxage=2592000" } })
          : new Response(null, { status: 404, headers: { "Cache-Control": "public, max-age=3600, s-maxage=21600" } });
        if (cache && cacheKey) await cache.put(cacheKey, bannerRes.clone()).catch(() => {});
        return bannerRes;
      }
      if (url.pathname === "/community/report" && request.method === "POST") {
        const clientIp = request.headers.get("CF-Connecting-IP") ?? "unknown";
        const limit = await env.RATE_LIMIT?.limit({ key: clientIp });
        if (limit && !limit.success) throw new Refusal("rate_limited", 429);
        const result = await communityReport(env, await readJson(request, MAX_REPORT_BODY), now, clientIp);
        await purgeCommunityEdgeCache(url, result.appId ?? "");
        ctx?.waitUntil(publishSummarySnapshot(env, now).catch(() => {}));
        return reply(result);
      }
      const route = PUBLIC[url.pathname];
      if (!route || request.method !== "POST") return reply({ error: "not_found" }, 404);
      const limit = await env.RATE_LIMIT?.limit({ key: request.headers.get("CF-Connecting-IP") ?? "unknown" });
      if (limit && !limit.success) throw new Refusal("rate_limited", 429);
      return reply(await route(env, await readJson(request), now, url));
    } catch (e) {
      return e instanceof Refusal || (e && typeof e.status === "number" && typeof e.error === "string")
        ? reply({ error: e.error }, e.status)
        : reply({ error: "server" }, 500);
    }
  },
  // Daily snapshot refresh (1 invocation/day): keeps generatedAt fresh so the
  // frontend can trust the static file and skip the Worker entirely.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(publishSummarySnapshot(env, Math.floor(Date.now() / 1000)).catch(() => {}));
  },
  async email(message, env, ctx) {
    ctx.waitUntil(handleInboundEmail(message, env));
  },
};
