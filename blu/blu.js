// Buying BLU: this browser makes a secret, PayPal only sees its hash, and the secret collects the code afterwards.
// The pending order stays in localStorage until the code was shown, so closing the tab loses nothing.
"use strict";
const API = "https://refix-blu.coronitaa.workers.dev";
const KEY = "refix-blu-order";
const $ = (id) => document.getElementById(id);
const say = (text) => { $("status").textContent = text; };

const MESSAGES = {
  payment_not_completed: "PayPal has not confirmed the payment yet. If you paid, reload this page in a few minutes.",
  payment_unavailable: "PayPal is not available right now. Try again later.",
};

async function api(path, body) {
  const res = await fetch(API + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}

const hex = (bytes) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
const saved = () => { try { return JSON.parse(localStorage.getItem(KEY)); } catch { return null; } };

function show(code) {
  $("code").textContent = code;
  $("result").hidden = false;
}

async function claim() {
  const order = saved();
  if (!order) return;
  if (order.code) return show(order.code);
  try {
    say("Checking your payment...");
    const { code } = await api("/claim", { orderId: order.orderId, secret: order.secret });
    localStorage.setItem(KEY, JSON.stringify({ ...order, code }));
    show(code);
    say("Payment received. Thank you!");
  } catch (e) {
    say(MESSAGES[e.message] ?? "We could not check the payment. Reload the page to try again.");
  }
}

$("buy").addEventListener("click", async () => {
  $("buy").disabled = true;
  try {
    say("Opening PayPal...");
    const secret = hex(crypto.getRandomValues(new Uint8Array(32)));
    const claimHash = hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret)));
    const { orderId, approve } = await api("/order", { claim: claimHash });
    localStorage.setItem(KEY, JSON.stringify({ orderId, secret }));
    location.href = approve;
  } catch (e) {
    say(MESSAGES[e.message] ?? "The store is not reachable right now. Try again later.");
    $("buy").disabled = false;
  }
});

$("copy").addEventListener("click", () => navigator.clipboard.writeText($("code").textContent));

if (new URLSearchParams(location.search).has("cancelled")) say("Payment cancelled. Nothing was charged.");
else claim();
