// BLU page: buy, renew and check a membership code against the BLU Worker (contract v2).
// The code is the identity. It is shown once and never stored here; only a pending PayPal order id is kept in
// localStorage until the buyer confirms the code was saved, so closing the tab mid-payment loses nothing.
"use strict";
(() => {
  const MIN_USD = 5;
  const MAX_USD = 500;
  const MAX_SLOTS = 2;
  const DAY = 86400;
  const PENDING_KEY = "refix-blu-pending";
  const PENDING_TTL_MS = 3 * DAY * 1000;
  const CODE_RE = /^BLU-[0-9A-HJKMNP-TV-Z]{4}(?:-[0-9A-HJKMNP-TV-Z]{4}){3}$/;

  const MESSAGES = {
    not_configured: "The BLU server is not connected on this site yet, so nothing can be bought or checked for now.",
    no_paypal: "PayPal is not enabled on this site yet, so nothing can be paid for now.",
    paypal_blocked: "PayPal could not be loaded. Disable any blocker for this page and try again.",
    network: "Could not reach the BLU server. Check your connection and try again.",
    unknown: "That code does not exist. Check it for typos.",
    revoked: "This code was cancelled (for example after a refund). It cannot be renewed.",
    expired: "This membership has ended. Renew it with the same code to start again.",
    invalid_amount: "The amount must be between 5.00 and 500.00 USD.",
    payment_not_completed: "PayPal has not confirmed the payment yet. If you paid, reload this page in a few minutes: your order is remembered.",
    payment_unavailable: "The payment service is not available right now. Try again later.",
    payment_pending: "MercadoPago has not confirmed the payment yet. If you paid, reload this page in a few minutes: your payment is remembered.",
    bad_amount: "That amount is outside the allowed range.",
    mp_failed: "The payment was not completed. Nothing was charged.",
    default: "Something went wrong. Try again in a few minutes."
  };

  const $ = (id) => document.getElementById(id);
  const config = () => window.SITE_CONFIG || {};
  const apiBase = () => String(config().workerUrl || "").trim().replace(/\/+$/, "");
  const isHttpsUrl = (url) => /^https:\/\/[^\s<>]+$/.test(url);
  const isMercadoPagoUrl = (url) => /^https:\/\/([a-z0-9-]+\.)*mercadopago\.com(\.[a-z]{2})?\//.test(url);
  const mpEnabled = () => config().mpEnabled === true;
  const mpMinArs = () => Number(config().mpMinArs) || 0;
  const methodOf = (kind) => (mpEnabled() && document.querySelector(`input[name="method-${kind}"]:checked`)?.value) || "paypal";

  const alreadyClaimedText = (orderId) =>
    t("Your payment is already registered. If you did not save the code, write to {0} with this order number: {1}", config().contact || t("(contact pending)"), orderId);

  function say(kind, text, isError = false) {
    const node = $("status-" + kind);
    node.textContent = t(text);
    node.classList.toggle("is-error", isError);
  }
  function fail(kind, err) {
    say(kind, MESSAGES[err && err.message] || MESSAGES.default, true);
  }

  async function api(path, body) {
    const base = apiBase();
    if (!isHttpsUrl(base)) throw new Error("not_configured");
    let res;
    try {
      res = await fetch(base + path, { method: "POST", headers: { "Content-Type": "text/plain" }, body: JSON.stringify(body) }); // text/plain: no CORS preflight
    } catch {
      throw new Error("network");
    }
    let data = {};
    try { data = await res.json(); } catch { /* an empty or non-JSON error body falls back to the default message */ }
    if (!res.ok) throw new Error(data.error || "default");
    return data;
  }

  // Accepts the code with or without dashes, any case; Crockford look-alikes (O, I, L) are corrected.
  function normaliseCode(raw) {
    let body = String(raw).toUpperCase().replace(/[^0-9A-Z]/g, "");
    if (body.startsWith("BLU")) body = body.slice(3);
    body = body.replace(/O/g, "0").replace(/[IL]/g, "1");
    if (body.length !== 16) return null;
    const code = "BLU-" + body.match(/.{4}/g).join("-");
    return CODE_RE.test(code) ? code : null;
  }

  function parseAmount(raw) {
    const value = Number(raw);
    if (!Number.isFinite(value) || value < MIN_USD || value > MAX_USD) return null;
    return value.toFixed(2);
  }

  // Whole or 2-decimal pesos, at least the configured minimum (the Worker enforces the maximum).
  function parseArs(raw) {
    const text = String(raw).trim();
    return /^\d{1,9}(\.\d{1,2})?$/.test(text) && Number(text) >= mpMinArs() ? text : null;
  }

  const formatDate = (unix) => new Intl.DateTimeFormat(document.documentElement.lang, { dateStyle: "long" }).format(new Date(unix * 1000));
  const daysLeft = (unix) => Math.ceil((unix - Date.now() / 1000) / DAY);
  const daysText = (n) => (n === 1 ? t("1 day") : t("{0} days", n));

  // ---- Pending order (only the PayPal order id, never the code)
  function setPending(orderId) {
    try { localStorage.setItem(PENDING_KEY, JSON.stringify({ orderId, at: Date.now() })); } catch { /* storage blocked: the code is still shown now */ }
  }
  function getPending() {
    try {
      const saved = JSON.parse(localStorage.getItem(PENDING_KEY));
      if (saved && typeof saved.orderId === "string" && Date.now() - saved.at < PENDING_TTL_MS) return saved.orderId;
    } catch { /* ignore */ }
    clearPending();
    return null;
  }
  function clearPending() {
    try { localStorage.removeItem(PENDING_KEY); } catch { /* ignore */ }
  }

  // ---- PayPal checkout (SDK loaded on demand, never blocks the page)
  let paypalLoad = null;
  function loadPayPal() {
    if (window.paypal) return Promise.resolve(window.paypal);
    const clientId = String(config().paypalClientId || "").trim();
    if (!clientId) return Promise.reject(new Error("no_paypal"));
    paypalLoad ??= new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "https://www.paypal.com/sdk/js?client-id=" + encodeURIComponent(clientId) + "&currency=USD&components=buttons";
      script.async = true;
      script.onload = () => resolve(window.paypal);
      script.onerror = () => { paypalLoad = null; reject(new Error("paypal_blocked")); };
      document.head.append(script);
    });
    return paypalLoad;
  }

  async function startPayment(kind, amount, renewCode) {
    const holder = $("pp-" + kind);
    holder.replaceChildren();
    say(kind, "Loading PayPal...");
    let paypal;
    try { paypal = await loadPayPal(); } catch (err) { return fail(kind, err); }
    try {
      await paypal.Buttons({
        style: { layout: "vertical", shape: "rect", label: "pay" },
        createOrder: async () => (await api("/order", { amount })).id,
        onApprove: (data) => finishPayment(kind, data.orderID, renewCode),
        onCancel: () => say(kind, "Payment cancelled. Nothing was charged."),
        onError: (err) => fail(kind, err instanceof Error ? err : new Error("payment_unavailable"))
      }).render(holder);
      say(kind, "Pay with PayPal below. Nothing is charged until you confirm there.");
    } catch (err) {
      fail(kind, err instanceof Error ? err : new Error("payment_unavailable"));
    }
  }

  // Pending ids "mp:<payment id>" are MercadoPago payments, anything else is a PayPal order.
  const claimCall = (orderId, renewCode) =>
    orderId.startsWith("mp:") ? api("/mp/claim", { payment_id: orderId.slice(3) }) : api("/claim", renewCode ? { orderId, renewCode } : { orderId });

  // ---- MercadoPago: redirect to Checkout Pro, claim when it sends the buyer back
  async function startMercadoPago(kind, amount, renewCode) {
    say(kind, "Opening MercadoPago...");
    try {
      const { init_point } = await api("/mp/preference", renewCode ? { amount_ars: amount, renewCode } : { amount_ars: amount });
      if (!isMercadoPagoUrl(init_point)) throw new Error("payment_unavailable");
      location.assign(init_point);
    } catch (err) {
      fail(kind, err);
    }
  }

  // Back from MercadoPago (?mp=return&payment_id=...&status=...). A new code is shown in "Get BLU", a renewal in "Renew".
  async function returnFromMercadoPago(params, selectTab) {
    history.replaceState(null, "", location.pathname);   // a reload must not claim again
    const paymentId = params.get("payment_id") || "";
    const status = params.get("status") || "";
    selectTab($("tab-new"));
    if (!/^\d{1,20}$/.test(paymentId) || status === "rejected" || status === "failure") return say("new", MESSAGES.mp_failed, true);
    setPending("mp:" + paymentId);
    say("new", "Confirming your payment...");
    try {
      const result = await api("/mp/claim", { payment_id: paymentId });
      if (result.already_claimed) return say("new", alreadyClaimedText(result.order_id));
      if (result.code) {
        showNewCode(result.code, result.member_exp);
        return say("new", "Payment received. Thank you.");
      }
      clearPending();
      selectTab($("tab-renew"));
      showRenewed(result.member_exp);
      say("renew", "Payment received. Thank you.");
    } catch (err) {
      fail("new", err);
    }
  }

  async function finishPayment(kind, orderId, renewCode) {
    say(kind, "Confirming your payment...");
    if (kind === "new") setPending(orderId);
    try {
      const result = await claimCall(orderId, renewCode);
      $("pp-" + kind).replaceChildren();
      if (kind === "new") {
        if (result.already_claimed) return say("new", alreadyClaimedText(result.order_id));
        if (!result.code) throw new Error("default");
        showNewCode(result.code, result.member_exp);
      } else {
        showRenewed(result.member_exp);
      }
      say(kind, "Payment received. Thank you.");
    } catch (err) {
      fail(kind, err);
    }
  }

  // ---- Result: new code (shown once)
  let unsavedCode = false;
  const guardUnload = (event) => { event.preventDefault(); event.returnValue = ""; };

  function showNewCode(code, memberExp) {
    $("code").textContent = code;
    $("new-expiry").textContent = t("Valid until {0} ({1}).", formatDate(memberExp), daysText(daysLeft(memberExp)));
    $("saved").checked = false;
    $("saved").disabled = false;
    $("result-new").hidden = false;
    $("result-new").focus();
    unsavedCode = true;
    window.addEventListener("beforeunload", guardUnload);
  }

  async function copyText(text, button) {
    const label = button.textContent;
    try { await navigator.clipboard.writeText(text); button.textContent = t("Copied"); }
    catch { button.textContent = t("Select it and copy by hand"); }
    setTimeout(() => { button.textContent = label; }, 2200);
  }

  function downloadCode() {
    const text = [
      t("ReFix BLU membership code"),
      "",
      $("code").textContent,
      "",
      t("Keep this file private. Anyone with the code can use your membership, and a lost code cannot be recovered."),
      t("In the game: open the overlay (Shift+Tab) > Settings > BLU membership, paste the code and press Activate."),
      t("Check the days left or renew at {0}", location.origin + "/blu/"),
      ""
    ].join("\n");
    const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "refix-blu-code.txt";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function markSaved() {
    clearPending();
    unsavedCode = false;
    window.removeEventListener("beforeunload", guardUnload);
    $("saved").disabled = true;
    say("new", "Done. The order is cleared from this browser; you can close the page.");
  }

  // ---- Result: renewal and status
  function showRenewed(memberExp) {
    $("renew-out").textContent = t("Renewed. The membership now ends on {0} ({1} left). Time you already had is kept.", formatDate(memberExp), daysText(daysLeft(memberExp)));
    $("result-renew").hidden = false;
  }

  function showStatus(result) {
    const left = daysLeft(result.member_exp);
    const ended = left <= 0;
    $("st-status").textContent = t(result.revoked ? "Cancelled" : ended ? "Expired" : "Active");
    $("st-days").textContent = ended || result.revoked ? "0" : String(left);
    $("st-ends").textContent = t(ended ? "Ended {0}" : "Ends {0}", formatDate(result.member_exp));
    $("st-slots").textContent = t("{0} of {1}", result.slots_used, MAX_SLOTS);
    $("result-check").hidden = false;
  }

  // ---- Wiring
  function setupTabs() {
    const tabs = [...document.querySelectorAll('[role="tab"]')];
    const select = (tab) => tabs.forEach((t) => {
      const on = t === tab;
      t.setAttribute("aria-selected", String(on));
      t.tabIndex = on ? 0 : -1;
      $(t.getAttribute("aria-controls")).hidden = !on;
    });
    tabs.forEach((tab, i) => {
      tab.addEventListener("click", () => select(tab));
      tab.addEventListener("keydown", (event) => {
        const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
        const next = event.key === "Home" ? tabs[0] : event.key === "End" ? tabs.at(-1) : step ? tabs[(i + step + tabs.length) % tabs.length] : null;
        if (!next) return;
        event.preventDefault();
        next.focus();
        select(next);
      });
    });
    const wanted = tabs.find((t) => t.id === "tab-" + location.hash.slice(1));
    if (wanted) select(wanted);
    return select;
  }

  // PayPal (USD) or MercadoPago (ARS): the second one changes the amount field and the button.
  function setupMethods(kind) {
    const amount = $("amount-" + kind), hint = $("hint-" + kind), label = document.querySelector(`label[for="amount-${kind}"]`);
    const button = $("form-" + kind).querySelector('button[type="submit"]');
    const paypal = { label: label.textContent, hint: hint.textContent, button: button.textContent };
    const usdField = { min: amount.min, max: amount.max, step: amount.step, value: amount.value };
    const arsHint = t("Paid in Argentine pesos through MercadoPago (Argentina only). Minimum {0} ARS for one year; anything above it is a donation.", mpMinArs());
    $("methods-" + kind).hidden = false;
    $("form-" + kind).addEventListener("change", (event) => {
      if (event.target.name !== "method-" + kind) return;
      const ars = event.target.value === "mercadopago";
      label.textContent = ars ? t("Amount in ARS") : paypal.label;
      hint.textContent = ars ? arsHint : paypal.hint;
      button.textContent = ars ? t("Continue to MercadoPago") : paypal.button;
      Object.assign(amount, ars ? { min: String(mpMinArs()), max: "", step: "1", value: String(mpMinArs()) } : usdField);
      say(kind, "");
    });
  }

  function setupForms() {
    const needAmount = (kind) => {
      const ars = methodOf(kind) === "mercadopago";
      const amount = (ars ? parseArs : parseAmount)($("amount-" + kind).value);
      if (!amount) say(kind, ars ? t("The amount must be at least {0} ARS.", mpMinArs()) : MESSAGES.invalid_amount, true);
      return amount;
    };
    const pay = (kind, amount, code) => (methodOf(kind) === "mercadopago" ? startMercadoPago : startPayment)(kind, amount, code);
    const needCode = (kind) => {
      const code = normaliseCode($("code-" + kind).value);
      if (!code) say(kind, "That does not look like a BLU code. It has the form BLU-XXXX-XXXX-XXXX-XXXX.", true);
      else $("code-" + kind).value = code;
      return code;
    };

    $("form-new").addEventListener("submit", (event) => {
      event.preventDefault();
      const amount = needAmount("new");
      if (amount) pay("new", amount, null);
    });
    $("form-renew").addEventListener("submit", (event) => {
      event.preventDefault();
      $("result-renew").hidden = true;
      const code = needCode("renew");
      const amount = code && needAmount("renew");
      if (code && amount) pay("renew", amount, code);
    });
    $("form-check").addEventListener("submit", async (event) => {
      event.preventDefault();
      $("result-check").hidden = true;
      const code = needCode("check");
      if (!code) return;
      say("check", "Checking...");
      try {
        showStatus(await api("/status", { code }));
        say("check", "");
      } catch (err) {
        fail("check", err);
      }
    });

    // Changing the amount or code invalidates PayPal buttons that were built for the old values.
    ["new", "renew"].forEach((kind) => {
      $("form-" + kind).addEventListener("input", () => { $("pp-" + kind).replaceChildren(); });
    });
    if (mpEnabled()) ["new", "renew"].forEach(setupMethods);
    $("copy").addEventListener("click", (event) => copyText($("code").textContent, event.currentTarget));
    $("download").addEventListener("click", downloadCode);
    $("saved").addEventListener("change", (event) => { if (event.currentTarget.checked) markSaved(); });
  }

  async function resumePending(selectTab) {
    const orderId = getPending();
    if (!orderId) return;
    selectTab(document.getElementById("tab-new"));
    say("new", "Recovering your code...");
    try {
      const result = await claimCall(orderId, null);
      if (result.already_claimed) {
        clearPending();
        say("new", alreadyClaimedText(result.order_id));
      } else if (result.code) {
        showNewCode(result.code, result.member_exp);
        say("new", "Your earlier payment was found. Here is the code again: save it this time.");
      } else {
        clearPending();
        say("new", "");
      }
    } catch (err) {
      fail("new", err);
    }
  }

  const selectTab = setupTabs();
  setupForms();
  if (!isHttpsUrl(apiBase())) {
    $("config-notice").textContent = t(MESSAGES.not_configured);
    $("config-notice").hidden = false;
  }
  const query = new URLSearchParams(location.search);
  if (query.get("mp") === "return") returnFromMercadoPago(query, selectTab);
  else if (query.has("cancelled")) say("new", "Payment cancelled. Nothing was charged.");
  else resumePending(selectTab);
})();
