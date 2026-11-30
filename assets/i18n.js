// Spanish translation. The pages stay written in English; assets/es.js maps each English block to Spanish.
// A string with no entry stays in English, so editing English text means updating its key in es.js.
"use strict";
(() => {
  const KEY = "site-lang";
  let saved = null;
  try { saved = localStorage.getItem(KEY); } catch { /* storage blocked: follow the browser language */ }
  const lang = saved || (/^es\b/i.test(navigator.language) ? "es" : "en");
  const dict = lang === "es" ? window.ES || {} : {};

  // For text built by scripts: t("Ends {0}", date).
  window.t = (text, ...values) => (dict[text] || text).replace(/\{(\d)\}/g, (_, i) => values[i]);

  const INLINE = new Set("A ABBR B BR CODE EM I KBD MARK SMALL SPAN STRONG SUB SUP TIME".split(" "));
  const ATTRS = ["alt", "aria-label", "title", "placeholder"];
  const clean = (s) => s.replace(/\s+/g, " ").trim();
  const swap = (s, set) => {
    const key = clean(s);
    if (/[A-Za-z]/.test(key)) set(key);
  };

  // Calls visit(key, apply) for every translatable string under root.
  function walk(root, visit) {
    if (/^(SCRIPT|STYLE|PRE)$/i.test(root.tagName)) return;
    for (const name of ATTRS) {
      if (root.hasAttribute(name)) swap(root.getAttribute(name), (k) => visit(k, (v) => root.setAttribute(name, v)));
    }
    const texts = [...root.childNodes].filter((n) => n.nodeType === 3 && clean(n.data));
    // A sentence with inline markup is translated as one block, so word order can change.
    if (texts.length && [...root.querySelectorAll("*")].every((e) => INLINE.has(e.tagName))) {
      swap(root.innerHTML, (k) => visit(k, (v) => { root.innerHTML = v; }));
      return;
    }
    for (const n of texts) {
      swap(n.data, (k) => visit(k, (v) => { n.data = n.data.match(/^\s*/)[0] + v + n.data.match(/\s*$/)[0]; }));
    }
    [...root.children].forEach((child) => walk(child, visit));
  }

  function walkPage(visit) {
    swap(document.title, (k) => visit(k, (v) => { document.title = v; }));
    const meta = document.querySelector('meta[name="description"]');
    if (meta) swap(meta.content, (k) => visit(k, (v) => { meta.content = v; }));
    walk(document.body, visit);
  }
  window.i18nWalk = walkPage;

  if (lang === "es") {
    document.documentElement.lang = "es";
    walkPage((key, apply) => { if (Object.hasOwn(dict, key)) apply(dict[key]); });
  }

  // Language switch under the footer text. The choice is saved and wins over the browser language.
  const home = document.querySelector(".footer-grid > div");
  if (!home) return;
  const group = document.createElement("div");
  group.className = "lang-switch";
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", lang === "es" ? "Idioma" : "Language");
  for (const [code, name] of [["es", "Español"], ["en", "English"]]) {
    const button = document.createElement("button");
    button.type = "button";
    button.lang = code;
    button.textContent = name;
    button.setAttribute("aria-pressed", String(code === lang));
    button.addEventListener("click", () => {
      if (code === lang) return;
      try { localStorage.setItem(KEY, code); } catch { return; }
      location.reload();
    });
    group.append(button);
  }
  home.append(group);
})();
