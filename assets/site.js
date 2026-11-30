// Shared page script: the donation block (from SITE_CONFIG; nothing is shown for empty entries) and the site navigation.
"use strict";
(() => {
  const donations = (window.SITE_CONFIG && window.SITE_CONFIG.donations) || {};
  const isHttps = (v) => typeof v === "string" && /^https:\/\/[^\s<>]+$/.test(v.trim());
  const text = (v) => (typeof v === "string" ? v.trim() : "");

  function el(tag, className, content) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (content) node.textContent = content;
    return node;
  }

  function linkRow(label, url) {
    const a = el("a", "btn btn--ghost", t("Open {0}", label));
    a.href = url.trim();
    a.rel = "noopener noreferrer";
    a.target = "_blank";
    const li = el("li");
    li.append(el("strong", "", label), a);
    return li;
  }

  function addressRow(label, network, address) {
    const copy = el("button", "btn btn--ghost", t("Copy address"));
    copy.type = "button";
    copy.addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(address); copy.textContent = t("Copied"); }
      catch { copy.textContent = t("Select it and copy by hand"); }
      setTimeout(() => { copy.textContent = t("Copy address"); }, 2200);
    });
    const wrap = el("div", "addr");
    wrap.append(el("span", "", t("Network: {0}", network)), el("code", "", address), copy);
    const li = el("li");
    li.append(el("strong", "", label), wrap);
    return li;
  }

  // Fresh nodes per call so every block on a page gets working buttons.
  function buildRows() {
    const rows = [];
    if (isHttps(donations.githubSponsors)) rows.push(linkRow("GitHub Sponsors", donations.githubSponsors));
    if (isHttps(donations.paypal)) rows.push(linkRow("PayPal", donations.paypal));
    if (isHttps(donations.mercadoPago)) rows.push(linkRow("MercadoPago", donations.mercadoPago));
    const usdt = donations.usdt || {};
    if (text(usdt.address) && text(usdt.network)) rows.push(addressRow("USDT", text(usdt.network), text(usdt.address)));
    return rows;
  }

  document.querySelectorAll("[data-donations]").forEach((root) => {
    const rows = buildRows();
    root.querySelector("[data-donations-list]").replaceChildren(...rows);
    root.hidden = rows.length === 0;
  });
})();

// Navigation: the menu below 900px is a disclosure (button + aria-expanded). Escape closes it and returns focus to
// the button; widening the window resets it. The CSS only collapses the list when scripting is on.
(() => {
  const toggle = document.querySelector(".nav-toggle");
  const nav = document.getElementById("site-nav");
  if (toggle && nav) {
    const label = toggle.firstElementChild;
    const setOpen = (open, refocus) => {
      toggle.setAttribute("aria-expanded", String(open));
      nav.classList.toggle("is-open", open);
      if (label) label.textContent = t(open ? "Close" : "Menu");
      if (!open && refocus) toggle.focus();
    };
    toggle.addEventListener("click", () => setOpen(toggle.getAttribute("aria-expanded") !== "true"));
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && nav.classList.contains("is-open")) setOpen(false, true);
    });
    window.matchMedia("(max-width: 899px)").addEventListener("change", () => setOpen(false));
  }

  // The product sections used to be anchors on the home page; send old links to the pages they became.
  const moved = { "#refix": "refix/", "#bluestar": "bluestar/", "#interfaces": "bluestar/#interfaces", "#blu": "blu/" };
  if (document.documentElement.hasAttribute("data-home") && Object.hasOwn(moved, location.hash)) {
    location.replace(new URL(moved[location.hash], location.href));
  }
})();
