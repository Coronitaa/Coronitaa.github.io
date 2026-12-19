// Community Compatibility & Reporting UI controller.
// Merges the Steam explore index, BlueStar curated catalog, and live Worker reports,
// renders Recently Fixed, filters/sorts/paginates the catalog, and drives the Game Detail modal.

import { initReportForm } from "./report-form.js";

const tr = (text, ...values) =>
  typeof window.t === "function"
    ? window.t(text, ...values)
    : text.replace(/\{(\d)\}/g, (_, i) => values[i] ?? "");

const PAGE_SIZE = 24;

const CATEGORY_LABELS = {
  depots_explore: "Depots / manifests (Explore)",
  download_install: "Download or install",
  updates_version: "Updates / wrong version",
  mod_manager: "Mod Manager",
  prerequisites: "Prerequisites",
  deploy_launch: "Deployment or launch",
  other_bluestar: "Other BlueStar issue",
  startup: "Startup",
  launch: "Startup",
  main_menu: "Main menu",
  overlay: "Overlay",
  lobby: "Match / lobby",
  lan_mp: "LAN multiplayer",
  online_mp: "Online multiplayer",
  achievements: "Achievements",
  sync: "Profile sync",
  performance: "Performance",
  general: "General"
};

function getWorkerUrl() {
  const raw = window.SITE_CONFIG && typeof window.SITE_CONFIG.workerUrl === "string"
    ? window.SITE_CONFIG.workerUrl.trim()
    : "";
  return raw.replace(/\/+$/, "");
}

function getBluestarApiUrl() {
  const raw = window.SITE_CONFIG && typeof window.SITE_CONFIG.bluestarApiUrl === "string"
    ? window.SITE_CONFIG.bluestarApiUrl.trim()
    : "https://bluestar-api-worker.blustar.workers.dev";
  return raw.replace(/\/+$/, "");
}

function getSteamHeaderUrl(appId) {
  return `https://shared.cloudflare.steamstatic.com/store_item_assets/steam/apps/${appId}/header.jpg`;
}

function getSteamBannerCandidates(appId, primaryUrl) {
  const urls = [];
  const workerUrl = getWorkerUrl();
  if (primaryUrl) urls.push(primaryUrl);
  urls.push(
    `https://shared.cloudflare.steamstatic.com/store_item_assets/steam/apps/${appId}/header.jpg`,
    `https://cdn.cloudflare.steamstatic.com/steam/apps/${appId}/header.jpg`
  );
  if (workerUrl) {
    urls.push(`${workerUrl}/community/banner/${appId}`);
  }
  urls.push(
    `https://shared.cloudflare.steamstatic.com/store_item_assets/steam/apps/${appId}/capsule_616x353.jpg`,
    `https://shared.cloudflare.steamstatic.com/store_item_assets/steam/apps/${appId}/capsule_231x87.jpg`,
    `https://cdn.cloudflare.steamstatic.com/steam/apps/${appId}/capsule_231x87.jpg`,
    `https://cdn.akamai.steamstatic.com/steam/apps/${appId}/header.jpg`
  );
  return [...new Set(urls)];
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function formatNumber(n) {
  try {
    return new Intl.NumberFormat(document.documentElement.lang || "en").format(n);
  } catch {
    return String(n);
  }
}

function buildHeaderMedia(game, wrapperClass) {
  const wrap = el("div", wrapperClass);
  const candidates = getSteamBannerCandidates(game.appId, game.headerImageUrl);
  let idx = 0;
  const img = document.createElement("img");
  img.src = candidates[idx];
  img.alt = game.name;
  img.width = 460;
  img.height = 215;
  img.loading = "lazy";
  img.decoding = "async";
  img.referrerPolicy = "no-referrer";
  img.addEventListener("error", () => {
    idx += 1;
    if (idx < candidates.length) {
      img.src = candidates[idx];
      return;
    }
    img.remove();
    const fb = el("div", "comm-card-fallback");
    fb.append(document.createTextNode(game.name), el("span", "", `AppID ${game.appId}`));
    wrap.prepend(fb);
  });
  wrap.append(img);
  return wrap;
}

function makeVerdictBadge(summary, curated) {
  if (summary && summary.totalReports > 0 && summary.score !== null && summary.score !== undefined) {
    if (summary.verdict === "verified") {
      return el("span", "comm-badge comm-badge--verified", tr("{0}% Verified", String(summary.score)));
    }
    if (summary.verdict === "mixed") {
      return el("span", "comm-badge comm-badge--mixed", tr("{0}% With issues", String(summary.score)));
    }
    if (summary.verdict === "broken") {
      return el("span", "comm-badge comm-badge--broken", tr("{0}% Broken", String(summary.score)));
    }
  }
  if (curated) {
    return el("span", "comm-badge comm-badge--curated", tr("BlueStar Preset"));
  }
  return el("span", "comm-badge comm-badge--unreported", tr("Unreported"));
}

function getPresetNote(curatedGame) {
  if (!curatedGame || !Array.isArray(curatedGame.presets) || !curatedGame.presets.length) return "";
  const isEs = (document.documentElement.lang || "en").toLowerCase().startsWith("es");
  const preset = curatedGame.presets[0];
  if (isEs) {
    return preset.note || preset.translations?.en?.note || "";
  }
  return preset.translations?.en?.note || preset.note || "";
}

function categoryLabel(key) {
  return tr(CATEGORY_LABELS[key] || key);
}

// Application state
const detailCache = new Map(); // appId -> game detail payload (session cache)
const state = {
  exploreIndex: [], // Array of [appId, name]
  exploreLoaded: false,
  curatedMap: new Map(), // appId -> catalog.json game object
  recentSupportMap: new Map(), // appId -> { appId, name, headerImageUrl, rank }
  mostPlayedMap: new Map(), // appId -> { appId, name, headerImageUrl, rank }
  summaryMap: new Map(), // appId -> Worker game summary
  recentlyFixed: [],
  totalReports: 0,
  workerLoaded: false,
  workerError: false,

  query: "",
  status: "all", // all | verified | mixed | broken | curated
  sort: "priority", // priority | score | reports | fixed | az
  popularOnly: false,
  visibleCount: PAGE_SIZE,
  filteredItems: []
};

// DOM references
const heroStatsEl = document.getElementById("hero-stats");
const heroSearchForm = document.getElementById("hero-search-form");
const heroSearchInput = document.getElementById("hero-search-input");
const openReportHeroBtn = document.getElementById("open-report-hero");
const openReportToolbarBtn = document.getElementById("open-report-toolbar");

const recentlyFixedRegion = document.getElementById("recently-fixed-region");
const catalogSearchInput = document.getElementById("catalog-search");
const catalogSearchClear = document.getElementById("catalog-search-clear");
const catalogSortSelect = document.getElementById("catalog-sort");
const popularToggleBtn = document.getElementById("popular-toggle");
const statusPills = Array.from(document.querySelectorAll(".comm-pills .comm-pill"));
const workerErrorBanner = document.getElementById("worker-error");
const retryWorkerBtn = document.getElementById("retry-worker-btn");
const catalogStatusEl = document.getElementById("catalog-status");
const catalogGrid = document.getElementById("catalog-grid");
const catalogPager = document.getElementById("catalog-pager");
const loadMoreBtn = document.getElementById("load-more-btn");
const pagerInfoEl = document.getElementById("pager-info");

const gameModal = document.getElementById("game-modal");
const detailAppIdEl = document.getElementById("detail-appid");
const detailTitleEl = document.getElementById("detail-title");
const detailBodyEl = document.getElementById("detail-body");
const reportModal = document.getElementById("report-modal");
const thanksModal = document.getElementById("thanks-modal");

let detailLastTrigger = null;

function getGameRecord(appId, fallbackName) {
  const id = Number(appId);
  const curated = state.curatedMap.get(id) || null;
  const recent = state.recentSupportMap.get(id) || null;
  const played = state.mostPlayedMap.get(id) || null;
  const summary = state.summaryMap.get(id) || null;
  return {
    appId: id,
    name: curated?.name || summary?.gameName || recent?.name || played?.name || fallbackName || `AppID ${id}`,
    headerImageUrl: curated?.headerImageUrl || recent?.headerImageUrl || played?.headerImageUrl || null,
    curated,
    recentSupport: recent,
    mostPlayed: played,
    summary
  };
}

function searchGamesForPicker(query, limit = 12) {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const isDigits = /^\d+$/.test(q);
  const results = [];
  const seen = new Set();

  const pushMatch = (appId, name, priority) => {
    if (seen.has(appId)) return;
    seen.add(appId);
    const rec = getGameRecord(appId, name);
    results.push({ ...rec, _p: priority });
  };

  // Check curated and reported games first
  for (const [appId, curated] of state.curatedMap.entries()) {
    const idStr = String(appId);
    const lower = curated.name.toLowerCase();
    const kwMatch = Array.isArray(curated.keywords) && curated.keywords.some((kw) => String(kw).toLowerCase().includes(q));
    if (isDigits && idStr === q) pushMatch(appId, curated.name, 0);
    else if (isDigits && idStr.startsWith(q)) pushMatch(appId, curated.name, 1);
    else if (lower.startsWith(q)) pushMatch(appId, curated.name, 2);
    else if (lower.includes(q) || kwMatch) pushMatch(appId, curated.name, 3);
  }
  for (const [appId, summary] of state.summaryMap.entries()) {
    const idStr = String(appId);
    const name = summary.gameName || `AppID ${appId}`;
    const lower = name.toLowerCase();
    if (isDigits && idStr === q) pushMatch(appId, name, 0);
    else if (isDigits && idStr.startsWith(q)) pushMatch(appId, name, 1);
    else if (lower.startsWith(q)) pushMatch(appId, name, 2);
    else if (lower.includes(q)) pushMatch(appId, name, 3);
  }

  // Scan the full Steam explore index
  const cap = limit * 4;
  for (let i = 0; i < state.exploreIndex.length; i++) {
    const pair = state.exploreIndex[i];
    const appId = pair[0];
    if (seen.has(appId)) continue;
    const name = pair[1];
    if (isDigits) {
      const idStr = String(appId);
      if (idStr === q) pushMatch(appId, name, 0);
      else if (idStr.startsWith(q)) pushMatch(appId, name, 4);
    } else {
      const lower = name.toLowerCase();
      if (lower === q) pushMatch(appId, name, 1);
      else if (lower.startsWith(q)) pushMatch(appId, name, 4);
      else if (lower.includes(q)) pushMatch(appId, name, 5);
    }
    if (results.length >= cap) break;
  }

  results.sort((a, b) => a._p - b._p || a.name.localeCompare(b.name));
  return results.slice(0, limit);
}

const reportController = initReportForm({
  dialog: reportModal,
  thanksDialog: thanksModal,
  getWorkerUrl,
  searchGames: searchGamesForPicker,
  getSteamHeaderUrl,
  ensureExploreLoaded: () => ensureExploreIndexLoaded(),
  onSubmitted: async () => {
    await loadWorkerSummary();
    refreshUI();
  }
});

function updateHeroStats() {
  const indexCount = state.exploreLoaded
    ? state.exploreIndex.length
    : new Set([
        ...state.curatedMap.keys(),
        ...state.recentSupportMap.keys(),
        ...state.mostPlayedMap.keys(),
        ...state.summaryMap.keys()
      ]).size;

  if (!state.exploreLoaded && !state.workerLoaded) {
    heroStatsEl.textContent = tr("Loading game index and community reports...");
    return;
  }

  if (state.workerError) {
    heroStatsEl.textContent = tr(
      "{0} games indexed. Live community reports are currently unavailable.",
      formatNumber(indexCount)
    );
    return;
  }

  if (state.totalReports === 0) {
    heroStatsEl.textContent = tr(
      "{0} games indexed. No community reports submitted yet.",
      formatNumber(indexCount)
    );
  } else if (state.totalReports === 1) {
    heroStatsEl.textContent = tr(
      "{0} games indexed. 1 community report submitted.",
      formatNumber(indexCount)
    );
  } else {
    heroStatsEl.textContent = tr(
      "{0} games indexed. {1} community reports submitted.",
      formatNumber(indexCount),
      formatNumber(state.totalReports)
    );
  }
}

function renderRecentlyFixed() {
  recentlyFixedRegion.replaceChildren();

  if (!state.workerLoaded && !state.workerError) {
    const box = el("div", "comm-state comm-state--dark");
    box.append(el("p", "", tr("Loading recently fixed games...")));
    recentlyFixedRegion.append(box);
    return;
  }

  if (state.workerError) {
    const box = el("div", "comm-state comm-state--dark");
    box.append(
      el("p", "", tr("Could not check recently fixed games because the community server is unreachable.")),
      (() => {
        const b = el("button", "btn btn--ghost", tr("Retry"));
        b.type = "button";
        b.addEventListener("click", () => retryWorker());
        return b;
      })()
    );
    recentlyFixedRegion.append(box);
    return;
  }

  if (!state.recentlyFixed.length) {
    const box = el("div", "comm-state comm-state--dark");
    const msg = el(
      "p",
      "",
      tr("No recently fixed games yet. When a title fails on an older ReFix build and works on a newer release, it will appear here.")
    );
    const btn = el("button", "btn", tr("Submit a report"));
    btn.type = "button";
    btn.addEventListener("click", () => reportController.open(null, btn));
    box.append(msg, btn);
    recentlyFixedRegion.append(box);
    return;
  }

  const grid = el("div", "comm-fixed-grid");
  for (const item of state.recentlyFixed.slice(0, 6)) {
    const rec = getGameRecord(item.appId, item.gameName);
    const card = el("article", "comm-fixed-card");

    const top = el("div", "comm-fixed-card-top");
    const titleWrap = el("div");
    titleWrap.append(
      el("h3", "", rec.name),
      el("span", "comm-appid", `AppID ${rec.appId}`)
    );
    const scoreBadge = el("span", "comm-fixed-score", `${item.score}%`);
    top.append(titleWrap, scoreBadge);

    const prevFailing = (item.versionBreakdown || []).find((v) => v.version !== item.latestRefixVersion && v.score < 50);
    const metaText = prevFailing && item.latestRefixVersion
      ? tr("Working on {0} (previously {1}% on {2}).", item.latestRefixVersion, String(prevFailing.score), prevFailing.version)
      : tr("Working on {0}.", item.latestRefixVersion || "latest ReFix");
    const meta = el("p", "comm-fixed-meta", metaText);

    const actions = el("div", "comm-fixed-actions");
    const detailsBtn = el("button", "btn", tr("Details & breakdown"));
    detailsBtn.type = "button";
    detailsBtn.addEventListener("click", () => openGameDetail(rec.appId, rec.name, detailsBtn));
    const repBtn = el("button", "btn btn--ghost", tr("Report"));
    repBtn.type = "button";
    repBtn.addEventListener("click", () => reportController.open(rec, repBtn));
    actions.append(detailsBtn, repBtn);

    card.append(top, meta, actions);
    grid.append(card);
  }
  recentlyFixedRegion.append(grid);
}

function buildFilteredList() {
  const q = state.query.trim().toLowerCase();
  const isDigits = /^\d+$/.test(q);
  const status = state.status;
  const sort = state.sort;
  const popularOnly = state.popularOnly;

  const needsOnlyReported =
    popularOnly ||
    status === "verified" ||
    status === "mixed" ||
    status === "broken" ||
    sort === "fixed";

  const matchesFilter = (appId, name, summary, curated) => {
    if (popularOnly && !(summary && summary.totalReports > 0)) return false;
    if (status === "verified" && summary?.verdict !== "verified") return false;
    if (status === "mixed" && summary?.verdict !== "mixed") return false;
    if (status === "broken" && summary?.verdict !== "broken") return false;
    if (status === "curated" && !curated) return false;
    if (sort === "fixed" && !summary?.recentlyFixed) return false;

    if (q) {
      const kwMatch = Array.isArray(curated?.keywords) && curated.keywords.some((kw) => String(kw).toLowerCase().includes(q));
      if (isDigits) {
        if (!String(appId).includes(q) && !name.toLowerCase().includes(q) && !kwMatch) return false;
      } else if (!name.toLowerCase().includes(q) && !kwMatch) {
        return false;
      }
    }
    return true;
  };

  const items = [];
  const seen = new Set();

  // 1. Add all reported games
  for (const [appId, summary] of state.summaryMap.entries()) {
    const curated = state.curatedMap.get(appId) || null;
    const name = curated?.name || summary.gameName || `AppID ${appId}`;
    if (matchesFilter(appId, name, summary, curated)) {
      items.push({ appId, name, summary, curated });
    }
    seen.add(appId);
  }

  // 2. Add curated games that weren't in summaryMap
  if (!needsOnlyReported) {
    for (const [appId, curated] of state.curatedMap.entries()) {
      if (seen.has(appId)) continue;
      if (matchesFilter(appId, curated.name, null, curated)) {
        items.push({ appId, name: curated.name, summary: null, curated });
      }
      seen.add(appId);
    }
  }

  // 2b. Add recently-added support games from BlueStar feed
  if (!needsOnlyReported && status !== "curated") {
    for (const [appId, rec] of state.recentSupportMap.entries()) {
      if (seen.has(appId)) continue;
      if (matchesFilter(appId, rec.name, null, null)) {
        items.push({ appId, name: rec.name, summary: null, curated: null, recentSupport: rec });
      }
      seen.add(appId);
    }
  }

  // 2c. Add most-played & trending BlueStar games
  if (!needsOnlyReported && status !== "curated") {
    for (const [appId, played] of state.mostPlayedMap.entries()) {
      if (seen.has(appId)) continue;
      if (matchesFilter(appId, played.name, null, null)) {
        items.push({ appId, name: played.name, summary: null, curated: null, mostPlayed: played });
      }
      seen.add(appId);
    }
  }

  // 3. Add explore index games when allowed by filters
  if (!needsOnlyReported && status !== "curated" && state.exploreLoaded) {
    if (q) {
      for (let i = 0; i < state.exploreIndex.length; i++) {
        const pair = state.exploreIndex[i];
        const appId = pair[0];
        if (seen.has(appId)) continue;
        const name = pair[1];
        if (matchesFilter(appId, name, null, null)) {
          items.push({ appId, name, summary: null, curated: null });
          if (items.length >= 2000) break;
        }
      }
    } else if (sort === "az") {
      // For A-Z without search, take a fast alphabetical sample of priority + first 1500 index entries
      const limit = Math.min(state.exploreIndex.length, 1500);
      for (let i = 0; i < limit; i++) {
        const pair = state.exploreIndex[i];
        if (seen.has(pair[0])) continue;
        items.push({ appId: pair[0], name: pair[1], summary: null, curated: null });
      }
    } else {
      // Priority / score / reports without search: append index entries lazily up to a generous window
      const windowLimit = Math.min(state.exploreIndex.length, Math.max(480, state.visibleCount + 240));
      for (let i = 0; i < windowLimit; i++) {
        const pair = state.exploreIndex[i];
        if (seen.has(pair[0])) continue;
        items.push({ appId: pair[0], name: pair[1], summary: null, curated: null });
      }
    }
  }

  // Sorting
  items.sort((a, b) => {
    const aRep = a.summary?.totalReports || 0;
    const bRep = b.summary?.totalReports || 0;
    const aCur = a.curated ? 1 : 0;
    const bCur = b.curated ? 1 : 0;
    const aScore = a.summary?.refixScore ?? a.summary?.score ?? -1;
    const bScore = b.summary?.refixScore ?? b.summary?.score ?? -1;

    if (q && isDigits) {
      const aExact = String(a.appId) === q ? 1 : 0;
      const bExact = String(b.appId) === q ? 1 : 0;
      if (aExact !== bExact) return bExact - aExact;
    }

    if (sort === "score") {
      if (bScore !== aScore) return bScore - aScore;
      if (bRep !== aRep) return bRep - aRep;
      return a.name.localeCompare(b.name);
    }
    if (sort === "reports") {
      if (bRep !== aRep) return bRep - aRep;
      if (bScore !== aScore) return bScore - aScore;
      return a.name.localeCompare(b.name);
    }
    if (sort === "fixed") {
      if (bScore !== aScore) return bScore - aScore;
      return bRep - aRep;
    }
    if (sort === "az") {
      return a.name.localeCompare(b.name);
    }

    // Default: community priority (reported -> curated -> recently added support -> most played in BlueStar -> Steam index)
    if ((bRep > 0) !== (aRep > 0)) return bRep > 0 ? 1 : -1;
    if (bRep !== aRep) return bRep - aRep;
    if (bCur !== aCur) return bCur - aCur;
    const aRec = state.recentSupportMap.get(a.appId);
    const bRec = state.recentSupportMap.get(b.appId);
    if (!!bRec !== !!aRec) return bRec ? 1 : -1;
    if (aRec && bRec && aRec.rank !== bRec.rank) return aRec.rank - bRec.rank;
    const aPop = state.mostPlayedMap.get(a.appId);
    const bPop = state.mostPlayedMap.get(b.appId);
    if (!!bPop !== !!aPop) return bPop ? 1 : -1;
    if (aPop && bPop && aPop.rank !== bPop.rank) return aPop.rank - bPop.rank;
    if (bScore !== aScore) return bScore - aScore;
    return a.appId - b.appId;
  });

  state.filteredItems = items;
}

function renderCatalog() {
  buildFilteredList();
  catalogGrid.replaceChildren();

  const totalMatches = state.filteredItems.length;
  const slice = state.filteredItems.slice(0, state.visibleCount);

  // Status text
  if (state.query.trim()) {
    catalogStatusEl.textContent = tr(
      "Showing {0} of {1} matching games",
      formatNumber(slice.length),
      formatNumber(totalMatches)
    );
  } else if (state.status === "all" && !state.popularOnly && state.sort !== "fixed" && state.exploreLoaded) {
    catalogStatusEl.textContent = tr(
      "Showing {0} of {1} indexed games",
      formatNumber(slice.length),
      formatNumber(state.exploreIndex.length)
    );
  } else {
    catalogStatusEl.textContent = tr(
      "Showing {0} of {1} games",
      formatNumber(slice.length),
      formatNumber(totalMatches)
    );
  }

  if (!slice.length) {
    catalogPager.hidden = true;
    const empty = el("div", "comm-state");
    const isEmptyReportsFilter =
      state.totalReports === 0 &&
      (state.popularOnly || state.status === "verified" || state.status === "mixed" || state.status === "broken" || state.sort === "fixed");

    const msgText = isEmptyReportsFilter
      ? tr("No reports yet. Submit the first compatibility report.")
      : tr("No games match the current search and filters.");
    empty.append(el("p", "", msgText));

    const actions = el("div", "rf-actions");
    if (isEmptyReportsFilter) {
      const repBtn = el("button", "btn btn--blue", tr("Submit a report"));
      repBtn.type = "button";
      repBtn.addEventListener("click", () => reportController.open(null, repBtn));
      actions.append(repBtn);
    }
    const clearBtn = el("button", "btn btn--ghost", tr("Clear filters"));
    clearBtn.type = "button";
    clearBtn.addEventListener("click", resetFilters);
    actions.append(clearBtn);

    empty.append(actions);
    catalogGrid.append(empty);
    return;
  }

  const frag = document.createDocumentFragment();
  for (const item of slice) {
    const rec = getGameRecord(item.appId, item.name);
    const card = el("article", "comm-card");

    const media = buildHeaderMedia(rec, "comm-card-media");
    const badges = el("div", "comm-card-badges");
    badges.append(makeVerdictBadge(item.summary, item.curated));
    if (item.summary?.recentlyFixed) {
      badges.append(el("span", "comm-badge comm-badge--fixed", tr("Recently fixed")));
    }
    media.append(badges);

    const body = el("div", "comm-card-body");
    body.append(
      el("h3", "comm-card-title", rec.name),
      el("span", "comm-appid", `AppID ${rec.appId}`)
    );

    const meta = el("div", "comm-card-meta");
    if (item.summary && item.summary.totalReports > 0) {
      const repLabel = item.summary.totalReports === 1
        ? tr("1 report")
        : tr("{0} reports", String(item.summary.totalReports));
      meta.append(el("span", "", repLabel));
    }
    if (item.summary?.latestRefixVersion) {
      const verSpan = el("span");
      verSpan.append(document.createTextNode(tr("Latest ReFix: ")), el("strong", "", item.summary.latestRefixVersion));
      meta.append(verSpan);
    }
    if (item.curated && item.summary && item.summary.totalReports > 0) {
      meta.append(el("span", "comm-card-curated-tag", tr("BlueStar curated")));
    } else if (!item.curated && state.recentSupportMap.has(item.appId)) {
      meta.append(el("span", "comm-card-curated-tag", tr("Recent support")));
    } else if (!item.curated && state.mostPlayedMap.has(item.appId)) {
      meta.append(el("span", "", tr("Popular in BlueStar")));
    }
    if (meta.childNodes.length) {
      body.append(meta);
    }

    const actions = el("div", "comm-card-actions");
    const detailBtn = el("button", "btn btn--ghost", tr("Details & breakdown"));
    detailBtn.type = "button";
    detailBtn.addEventListener("click", () => openGameDetail(rec.appId, rec.name, detailBtn));

    const reportBtn = el("button", "btn", tr("Report"));
    reportBtn.type = "button";
    reportBtn.addEventListener("click", () => reportController.open(rec, reportBtn));

    actions.append(detailBtn, reportBtn);
    body.append(actions);
    card.append(media, body);
    frag.append(card);
  }
  catalogGrid.append(frag);

  // Pagination controls
  const hasMore =
    slice.length < totalMatches ||
    (!state.exploreLoaded && !state.query.trim() && state.status === "all" && !state.popularOnly && state.sort !== "fixed") ||
    (!state.query.trim() && state.status === "all" && !state.popularOnly && state.sort !== "fixed" && state.exploreLoaded && slice.length < state.exploreIndex.length);

  if (hasMore) {
    catalogPager.hidden = false;
    loadMoreBtn.textContent = !state.exploreLoaded
      ? tr("Browse full Steam catalog")
      : tr("Load more games");
    pagerInfoEl.textContent = !state.exploreLoaded
      ? tr("Showing {0} curated & reported games", formatNumber(slice.length))
      : tr("Loaded {0} games", formatNumber(slice.length));
  } else {
    catalogPager.hidden = true;
  }
}

function renderGameDetailContent(rec, detailData, loadingIssues, issuesError) {
  detailBodyEl.replaceChildren();
  const summary = detailData?.summary || rec.summary || null;

  // Top row: header image + overall verdict
  const top = el("div", "gd-top");
  top.append(buildHeaderMedia(rec, "gd-media"));

  const verdictBox = el("div", "gd-verdict-box");
  const scoreRow = el("div", "gd-score-row");
  if (summary && summary.totalReports > 0 && summary.score !== null && summary.score !== undefined) {
    scoreRow.append(
      el("span", "gd-score-num", `${summary.score}%`),
      makeVerdictBadge(summary, rec.curated)
    );
    if (summary.recentlyFixed) {
      scoreRow.append(el("span", "comm-badge comm-badge--fixed", tr("Recently fixed")));
    }
    verdictBox.append(scoreRow);
    const countsText = summary.totalReports === 1
      ? tr("Based on 1 community report.")
      : tr("Based on {0} community reports.", String(summary.totalReports));
    verdictBox.append(el("p", "gd-explain", countsText));
  } else {
    scoreRow.append(makeVerdictBadge(null, rec.curated));
    verdictBox.append(scoreRow);
    verdictBox.append(el("p", "gd-explain", tr("No reports yet. Submit the first compatibility report.")));
  }
  verdictBox.append(
    el(
      "p",
      "gd-explain",
      tr("ReFix compatibility makes up the majority of the score (85% when both ReFix and BlueStar reports exist), and newer ReFix releases carry much more weight than older versions.")
    )
  );
  top.append(verdictBox);
  detailBodyEl.append(top);

  // BlueStar preset note if curated
  const presetNote = getPresetNote(rec.curated);
  if (presetNote) {
    const pNote = el("p", "gd-preset-note");
    pNote.append(el("strong", "", tr("BlueStar preset note: ")), document.createTextNode(presetNote));
    detailBodyEl.append(pNote);
  }

  // Get this game action block
  const getBox = el("div", "gd-get-box");
  getBox.append(el("h3", "", tr("Get this game")));
  const getActions = el("div", "gd-get-actions");

  const openBsLink = el("a", "btn btn--bluestar", tr("Open in BlueStar"));
  openBsLink.href = `bluestar://explore/${rec.appId}`;

  const steamLink = el("a", "btn btn--ghost", tr("View on Steam"));
  steamLink.href = `https://store.steampowered.com/app/${rec.appId}/`;
  steamLink.target = "_blank";
  steamLink.rel = "noopener noreferrer";

  const copyBtn = el("button", "btn btn--ghost", tr("Copy AppID"));
  copyBtn.type = "button";
  copyBtn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(String(rec.appId));
      copyBtn.textContent = tr("Copied");
    } catch {
      copyBtn.textContent = String(rec.appId);
    }
    setTimeout(() => { copyBtn.textContent = tr("Copy AppID"); }, 2000);
  });

  const releaseLink = el("a", "btn btn--ghost", tr("Download latest release"));
  releaseLink.href = "https://github.com/Coronitaa/BlueStar/releases/latest";
  releaseLink.target = "_blank";
  releaseLink.rel = "noopener noreferrer";

  const msStoreLink = el("a", "btn btn--ghost", tr("Microsoft Store"));
  msStoreLink.href = "https://apps.microsoft.com/detail/9N9HHDBXT4PW";
  msStoreLink.target = "_blank";
  msStoreLink.rel = "noopener noreferrer";

  const getNote = el(
    "p",
    "gd-get-note",
    tr("If BlueStar does not open automatically, download the latest release from GitHub or install it from the Microsoft Store, then paste the AppID into Explore.")
  );

  openBsLink.addEventListener("click", () => {
    let blurred = false;
    const onBlur = () => { blurred = true; };
    window.addEventListener("blur", onBlur, { once: true });
    setTimeout(() => {
      window.removeEventListener("blur", onBlur);
      if (!blurred) {
        getNote.textContent = tr("BlueStar did not respond to the bluestar:// link. Make sure you have the latest version installed (GitHub or Microsoft Store), or copy the AppID and paste it in BlueStar Explore.");
      }
    }, 1400);
  });

  getActions.append(openBsLink, steamLink, releaseLink, msStoreLink, copyBtn);
  getBox.append(getActions, getNote);
  detailBodyEl.append(getBox);

  // Score breakdown by ReFix version
  const refixSec = el("section", "gd-section");
  refixSec.append(el("h3", "", tr("Score breakdown by ReFix version")));
  const breakdown = summary?.versionBreakdown || [];
  if (!breakdown.length) {
    refixSec.append(el("p", "gd-explain", tr("No active ReFix version reports recorded for this game yet.")));
  } else {
    const tableWrap = el("div", "table-wrap");
    const table = document.createElement("table");
    const thead = document.createElement("thead");
    const headRow = document.createElement("tr");
    for (const h of ["ReFix version", "Weight", "Score", "Perfect", "Issues", "Broken"]) {
      headRow.append(el("th", "", tr(h)));
    }
    thead.append(headRow);
    const tbody = document.createElement("tbody");
    for (const row of breakdown) {
      const trEl = document.createElement("tr");
      const weightPct = typeof row.weight === "number" ? `${Math.round(row.weight * 100)}%` : "-";
      trEl.append(
        el("th", "", row.version),
        el("td", "", weightPct),
        el("td", "", `${row.score}%`),
        el("td", "", String(row.perfect || 0)),
        el("td", "", String(row.issues || 0)),
        el("td", "", String(row.broken || 0))
      );
      tbody.append(trEl);
    }
    table.append(thead, tbody);
    tableWrap.append(table);
    refixSec.append(tableWrap);
  }
  detailBodyEl.append(refixSec);

  // BlueStar experience summary
  const bsSec = el("section", "gd-section");
  bsSec.append(el("h3", "", tr("BlueStar experience summary")));
  const bs = summary?.bluestarBreakdown;
  if (!bs || !bs.total) {
    bsSec.append(el("p", "gd-explain", tr("No BlueStar reports recorded for this game yet.")));
  } else {
    bsSec.append(
      el(
        "p",
        "gd-explain",
        tr("Worked cleanly: {0} | Had issues: {1}", String(bs.perfect || 0), String(bs.issues || 0))
      )
    );
    if (Array.isArray(bs.topCategories) && bs.topCategories.length) {
      const catNames = bs.topCategories
        .map((c) => (typeof c === "string" ? categoryLabel(c) : `${categoryLabel(c.category)} (${c.count})`))
        .join(", ");
      bsSec.append(el("p", "gd-explain", tr("Top reported BlueStar categories: {0}", catNames)));
    }
  }
  detailBodyEl.append(bsSec);

  // Categorized GitHub issues
  const issuesSec = el("section", "gd-section");
  issuesSec.append(el("h3", "", tr("Categorized GitHub issues")));

  if (loadingIssues) {
    issuesSec.append(el("p", "gd-explain", tr("Loading linked GitHub issues...")));
  } else if (issuesError) {
    issuesSec.append(el("p", "gd-explain", tr("Could not load linked GitHub issues from the community server right now.")));
  } else {
    const refixIssues = detailData?.issuesByRepo?.ReFix || [];
    const bsIssues = detailData?.issuesByRepo?.BlueStar || [];
    if (!refixIssues.length && !bsIssues.length) {
      issuesSec.append(el("p", "gd-explain", tr("No community GitHub issues have been opened for this game yet.")));
    } else {
      const renderGroup = (heading, list) => {
        if (!list.length) return;
        const grp = el("div", "gd-issues-group");
        grp.append(el("h4", "", heading));
        const ul = el("ul", "gd-issue-list");
        for (const iss of list) {
          const li = el("li");
          const a = el("a", "gd-issue-link", iss.title || `#${iss.issueNumber || iss.issue_number || ""}`);
          a.href = iss.issueUrl || iss.issue_url || iss.url || "#";
          a.target = "_blank";
          a.rel = "noopener noreferrer";

          const tags = el("div", "gd-issue-tags");
          if (iss.category) {
            tags.append(el("span", "gd-tag-sm", categoryLabel(iss.category)));
          }
          const st = (iss.state || "open").toLowerCase();
          tags.append(
            el(
              "span",
              `gd-tag-sm ${st === "closed" ? "gd-tag-sm--closed" : "gd-tag-sm--open"}`,
              st === "closed" ? tr("Closed") : tr("Open")
            )
          );
          li.append(a, tags);
          ul.append(li);
        }
        grp.append(ul);
        issuesSec.append(grp);
      };

      renderGroup(tr("ReFix issues"), refixIssues);
      renderGroup(tr("BlueStar issues"), bsIssues);
    }
  }
  detailBodyEl.append(issuesSec);

  // Footer CTA
  const footerCta = el("div", "gd-footer-cta");
  const submitForGameBtn = el("button", "btn btn--blue", tr("Submit a report for this game"));
  submitForGameBtn.type = "button";
  submitForGameBtn.addEventListener("click", () => {
    const trigger = detailLastTrigger;
    if (gameModal.open) gameModal.close();
    reportController.open(rec, trigger);
  });
  footerCta.append(submitForGameBtn);
  detailBodyEl.append(footerCta);
}

async function openGameDetail(appId, fallbackName, triggerEl) {
  detailLastTrigger = triggerEl || document.activeElement;
  const rec = getGameRecord(appId, fallbackName);
  detailAppIdEl.textContent = `Steam AppID ${rec.appId}`;
  detailTitleEl.textContent = rec.name;

  const workerUrl = getWorkerUrl();
  renderGameDetailContent(rec, null, Boolean(workerUrl), !workerUrl);

  if (typeof gameModal.showModal === "function") {
    gameModal.showModal();
  } else {
    gameModal.setAttribute("open", "");
  }
  detailBodyEl.scrollTop = 0;

  if (!workerUrl) return;

  const cachedDetail = detailCache.get(rec.appId);
  if (cachedDetail) {
    if (gameModal.open) renderGameDetailContent(rec, cachedDetail, false, false);
    return;
  }
  try {
    const res = await fetch(`${workerUrl}/community/game/${rec.appId}`);
    if (!res.ok) throw new Error(String(res.status));
    const data = await res.json();
    detailCache.set(rec.appId, data);
    if (data?.summary) {
      state.summaryMap.set(rec.appId, data.summary);
    }
    if (gameModal.open) {
      renderGameDetailContent(rec, data, false, false);
    }
  } catch {
    if (gameModal.open) {
      renderGameDetailContent(rec, null, false, true);
    }
  }
}

function resetFilters() {
  state.query = "";
  state.status = "all";
  state.sort = "priority";
  state.popularOnly = false;
  state.visibleCount = PAGE_SIZE;

  catalogSearchInput.value = "";
  heroSearchInput.value = "";
  catalogSearchClear.hidden = true;
  catalogSortSelect.value = "priority";
  popularToggleBtn.setAttribute("aria-pressed", "false");
  statusPills.forEach((p) => p.setAttribute("aria-pressed", String(p.dataset.status === "all")));
  renderCatalog();
}

function refreshUI() {
  workerErrorBanner.hidden = !state.workerError;
  updateHeroStats();
  renderRecentlyFixed();
  renderCatalog();
}

async function loadCuratedCatalog() {
  try {
    const res = await fetch("../bluestar/catalog.json");
    if (!res.ok) return;
    const data = await res.json();
    if (Array.isArray(data?.games)) {
      for (const g of data.games) {
        if (g && g.appId) state.curatedMap.set(Number(g.appId), g);
      }
    }
  } catch {
    // Non-fatal: explore index and Worker summary still work.
  }
}

async function loadExploreIndex() {
  try {
    const res = await fetch("../bluestar/explore-index.json");
    if (!res.ok) return;
    const data = await res.json();
    if (Array.isArray(data)) {
      state.exploreIndex = data;
      state.exploreLoaded = true;
    }
  } catch {
    // Non-fatal: curated and reported titles remain browsable.
  }
}

const SUMMARY_CACHE_KEY = "coronas_summary_v2";
const SUMMARY_TTL_MS = 5 * 60 * 1000;

function applySummary(data) {
  state.summaryMap.clear();
  if (data?.games && typeof data.games === "object") {
    for (const [idKey, summary] of Object.entries(data.games)) {
      state.summaryMap.set(Number(idKey), summary);
    }
  }
  // recentlyFixed arrives as appIds; older cached payloads may carry full objects.
  state.recentlyFixed = (Array.isArray(data?.recentlyFixed) ? data.recentlyFixed : [])
    .map((g) => (typeof g === "number" ? state.summaryMap.get(g) : g))
    .filter(Boolean);
  state.totalReports = Number(data?.totalReports || 0);
  state.workerError = false;
  state.workerLoaded = true;
}

async function loadWorkerSummary() {
  const workerUrl = getWorkerUrl();
  if (!workerUrl) {
    state.workerError = true;
    state.workerLoaded = true;
    return;
  }
  try {
    const raw = localStorage.getItem(SUMMARY_CACHE_KEY);
    if (raw) {
      const cached = JSON.parse(raw);
      if (cached?.data && Date.now() - cached.ts < SUMMARY_TTL_MS) {
        applySummary(cached.data);
        return;
      }
    }
  } catch { /* ignore storage errors */ }
  // Static snapshot on GitHub Pages first (zero Worker requests); fall back to
  // the Worker only when it is missing or older than a day.
  let data = null;
  try {
    const res = await fetch("summary.json");
    if (res.ok) {
      const snap = await res.json();
      if (snap?.games && Date.now() / 1000 - Number(snap.generatedAt || 0) < 86400) data = snap;
    }
  } catch { /* fall through to Worker */ }
  if (!data) {
    try {
      const res = await fetch(`${workerUrl}/community/summary`);
      if (!res.ok) throw new Error(String(res.status));
      data = await res.json();
    } catch {
      state.workerError = true;
      state.workerLoaded = true;
      return;
    }
  }
  applySummary(data);
  try { localStorage.setItem(SUMMARY_CACHE_KEY, JSON.stringify({ ts: Date.now(), data })); } catch { /* ignore */ }
}

async function retryWorker() {
  state.workerError = false;
  state.workerLoaded = false;
  refreshUI();
  await loadWorkerSummary();
  refreshUI();
}

// Event listeners
let searchTimer = null;
function applySearch(val, scrollToCatalog = false) {
  state.query = val;
  state.visibleCount = PAGE_SIZE;
  catalogSearchClear.hidden = !val.trim();
  if (catalogSearchInput.value !== val) catalogSearchInput.value = val;
  if (heroSearchInput.value !== val) heroSearchInput.value = val;
  renderCatalog();
  if (scrollToCatalog) {
    document.getElementById("catalog")?.scrollIntoView({ behavior: "smooth" });
  }
}

// Lazy-load the 6.2 MB Steam explore index only on user demand (search focus/input, browse all, or report picker).
let exploreLoadPromise = null;
async function ensureExploreIndexLoaded() {
  if (state.exploreLoaded) return;
  if (!exploreLoadPromise) {
    exploreLoadPromise = loadExploreIndex().then(() => {
      refreshUI();
    });
  }
  await exploreLoadPromise;
}

heroSearchInput.addEventListener("focus", () => { ensureExploreIndexLoaded(); }, { once: true });
catalogSearchInput.addEventListener("focus", () => { ensureExploreIndexLoaded(); }, { once: true });

heroSearchForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  await ensureExploreIndexLoaded();
  applySearch(heroSearchInput.value, true);
});

catalogSearchInput.addEventListener("input", () => {
  const val = catalogSearchInput.value;
  catalogSearchClear.hidden = !val.trim();
  if (val.trim()) ensureExploreIndexLoaded();
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => applySearch(val, false), 120);
});

catalogSearchClear.addEventListener("click", () => {
  applySearch("", false);
  catalogSearchInput.focus();
});

catalogSortSelect.addEventListener("change", () => {
  state.sort = catalogSortSelect.value;
  state.visibleCount = PAGE_SIZE;
  renderCatalog();
});

popularToggleBtn.addEventListener("click", () => {
  state.popularOnly = !state.popularOnly;
  popularToggleBtn.setAttribute("aria-pressed", String(state.popularOnly));
  state.visibleCount = PAGE_SIZE;
  renderCatalog();
});

statusPills.forEach((pill) => {
  pill.addEventListener("click", () => {
    state.status = pill.dataset.status || "all";
    state.visibleCount = PAGE_SIZE;
    statusPills.forEach((p) => p.setAttribute("aria-pressed", String(p === pill)));
    renderCatalog();
  });
});

loadMoreBtn.addEventListener("click", async () => {
  if (!state.exploreLoaded) {
    loadMoreBtn.disabled = true;
    loadMoreBtn.textContent = tr("Loading full Steam index...");
    await ensureExploreIndexLoaded();
    loadMoreBtn.disabled = false;
    return;
  }
  state.visibleCount += PAGE_SIZE;
  renderCatalog();
});

retryWorkerBtn.addEventListener("click", retryWorker);
openReportHeroBtn.addEventListener("click", () => reportController.open(null, openReportHeroBtn));
openReportToolbarBtn.addEventListener("click", () => reportController.open(null, openReportToolbarBtn));

// Game detail modal close + focus return
function closeDetailModal() {
  if (gameModal.open) gameModal.close();
}
gameModal.querySelectorAll("[data-close-dialog]").forEach((btn) => {
  btn.addEventListener("click", closeDetailModal);
});
gameModal.addEventListener("click", (e) => {
  if (e.target === gameModal) closeDetailModal();
});
gameModal.addEventListener("close", () => {
  if (detailLastTrigger && typeof detailLastTrigger.focus === "function") {
    detailLastTrigger.focus();
    detailLastTrigger = null;
  }
});

async function fetchJsonWithTimeout(url, timeoutMs = 5000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function loadBluestarFeeds() {
  const cacheKey = "coronas_bs_feeds_v1";
  const TTL_MS = 60 * 60 * 1000;
  const applyFeeds = (addedList, playedList) => {
    state.recentSupportMap.clear();
    state.mostPlayedMap.clear();
    (addedList || []).forEach((g, idx) => {
      const id = Number(g?.appId);
      if (!id || !g?.name || state.recentSupportMap.has(id)) return;
      state.recentSupportMap.set(id, { appId: id, name: String(g.name), headerImageUrl: g.headerImageUrl || null, rank: idx });
    });
    (playedList || []).forEach((g, idx) => {
      const id = Number(g?.appId);
      if (!id || !g?.name || state.mostPlayedMap.has(id)) return;
      state.mostPlayedMap.set(id, { appId: id, name: String(g.name), headerImageUrl: g.headerImageUrl || null, rank: idx });
    });
  };

  try {
    const raw = localStorage.getItem(cacheKey);
    if (raw) {
      const cached = JSON.parse(raw);
      if (cached && Date.now() - cached.ts < TTL_MS && (cached.added?.length || cached.played?.length)) {
        applyFeeds(cached.added, cached.played);
        return;
      }
    }
  } catch { /* ignore storage errors */ }

  const base = getBluestarApiUrl();
  if (!base) return;
  const [addedRes, playedRes, trendingRes] = await Promise.all([
    fetchJsonWithTimeout(`${base}/api/feed/depotbox/added`, 5000),
    fetchJsonWithTimeout(`${base}/api/stats/most-played`, 4500),
    fetchJsonWithTimeout(`${base}/api/stats/trending`, 5000)
  ]);

  const added = Array.isArray(addedRes?.results) ? addedRes.results : [];
  const played = [
    ...(Array.isArray(playedRes?.results) ? playedRes.results : []),
    ...(Array.isArray(trendingRes?.results) ? trendingRes.results : [])
  ];
  applyFeeds(added, played);
  if (added.length || played.length) {
    try { localStorage.setItem(cacheKey, JSON.stringify({ ts: Date.now(), added: added.slice(0, 60), played: played.slice(0, 100) })); } catch { /* ignore */ }
  }
}

// Boot: load fast curated catalog, BlueStar feeds, and Worker summary immediately; defer 6.2 MB Steam explore index until needed.
async function init() {
  await Promise.all([loadCuratedCatalog(), loadBluestarFeeds(), loadWorkerSummary()]);
  refreshUI();
}

init();
