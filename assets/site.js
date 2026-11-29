// Shared page script: renders the donation block from SITE_CONFIG. Nothing is shown for empty entries.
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
    const a = el("a", "btn btn--ghost", "Open " + label);
    a.href = url.trim();
    a.rel = "noopener noreferrer";
    a.target = "_blank";
    const li = el("li");
    li.append(el("strong", "", label), a);
    return li;
  }

  function addressRow(label, network, address) {
    const copy = el("button", "btn btn--ghost", "Copy address");
    copy.type = "button";
    copy.addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(address); copy.textContent = "Copied"; }
      catch { copy.textContent = "Select it and copy by hand"; }
      setTimeout(() => { copy.textContent = "Copy address"; }, 2200);
    });
    const wrap = el("div", "addr");
    wrap.append(el("span", "", "Network: " + network), el("code", "", address), copy);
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
