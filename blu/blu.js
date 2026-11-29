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
    payment_unavailable: "PayPal is not available right now. Try again later.",
    default: "Something went wrong. Try again in a few minutes."
  };

  const $ = (id) => document.getElementById(id);
  const config = () => window.SITE_CONFIG || {};
  const apiBase = () => String(config().workerUrl || "").trim().replace(/\/+$/, "");
  const isHttpsUrl = (url) => /^https:\/\/[^\s<>]+$/.test(url);

  const alreadyClaimedText = (orderId) =>
    `Tu pago ya se registró. Si no guardaste el código, escribe a ${config().contact || "(contacto pendiente)"} con este número de orden: ${orderId}`;

  function say(kind, text, isError = false) {
    const node = $("status-" + kind);
    node.textContent = text;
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
      res = await fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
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

  const formatDate = (unix) => new Intl.DateTimeFormat(document.documentElement.lang, { dateStyle: "long" }).format(new Date(unix * 1000));
  const daysLeft = (unix) => Math.ceil((unix - Date.now() / 1000) / DAY);
  const daysText = (n) => (n === 1 ? "1 day" : n + " days");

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

  async function finishPayment(kind, orderId, renewCode) {
    say(kind, "Confirming your payment...");
    if (kind === "new") setPending(orderId);
    try {
      const result = await api("/claim", renewCode ? { orderId, renewCode } : { orderId });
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
    $("new-expiry").textContent = "Valid until " + formatDate(memberExp) + " (" + daysText(daysLeft(memberExp)) + ").";
    $("saved").checked = false;
    $("saved").disabled = false;
    $("result-new").hidden = false;
    $("result-new").focus();
    unsavedCode = true;
    window.addEventListener("beforeunload", guardUnload);
  }

  async function copyText(text, button) {
    const label = button.textContent;
    try { await navigator.clipboard.writeText(text); button.textContent = "Copied"; }
    catch { button.textContent = "Select it and copy by hand"; }
    setTimeout(() => { button.textContent = label; }, 2200);
  }

  function downloadCode() {
    const text = [
      "ReFix BLU membership code",
      "",
      $("code").textContent,
      "",
      "Keep this file private. Anyone with the code can use your membership, and a lost code cannot be recovered.",
      "In the game: open the overlay (Shift+Tab) > Settings > BLU membership, paste the code and press Activate.",
      "Check the days left or renew at " + location.origin + "/blu/",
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
    $("renew-out").textContent = "Renewed. The membership now ends on " + formatDate(memberExp) + " (" + daysText(daysLeft(memberExp)) + " left). Time you already had is kept.";
    $("result-renew").hidden = false;
  }

  function showStatus(result) {
    const left = daysLeft(result.member_exp);
    const ended = left <= 0;
    $("st-status").textContent = result.revoked ? "Cancelled" : ended ? "Expired" : "Active";
    $("st-days").textContent = ended || result.revoked ? "0" : String(left);
    $("st-ends").textContent = (ended ? "Ended " : "Ends ") + formatDate(result.member_exp);
    $("st-slots").textContent = result.slots_used + " of " + MAX_SLOTS;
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

  function setupForms() {
    const needAmount = (kind) => {
      const amount = parseAmount($("amount-" + kind).value);
      if (!amount) say(kind, MESSAGES.invalid_amount, true);
      return amount;
    };
    const needCode = (kind) => {
      const code = normaliseCode($("code-" + kind).value);
      if (!code) say(kind, "That does not look like a BLU code. It has the form BLU-XXXX-XXXX-XXXX-XXXX.", true);
      else $("code-" + kind).value = code;
      return code;
    };

    $("form-new").addEventListener("submit", (event) => {
      event.preventDefault();
      const amount = needAmount("new");
      if (amount) startPayment("new", amount, null);
    });
    $("form-renew").addEventListener("submit", (event) => {
      event.preventDefault();
      $("result-renew").hidden = true;
      const code = needCode("renew");
      const amount = code && needAmount("renew");
      if (code && amount) startPayment("renew", amount, code);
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
      const result = await api("/claim", { orderId });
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
    $("config-notice").textContent = MESSAGES.not_configured;
    $("config-notice").hidden = false;
  }
  if (new URLSearchParams(location.search).has("cancelled")) say("new", "Payment cancelled. Nothing was charged.");
  else resumePending(selectTab);
})();
