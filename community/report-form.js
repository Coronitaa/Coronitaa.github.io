// Guided 6-step compatibility report submission modal.
// Handles live GitHub release fetching, conditional ReFix/BlueStar diagnostics,
// safe text-log attachment reading, Worker submission, and prefilled GitHub issue fallback.

const tr = (text, ...values) =>
  typeof window.t === "function"
    ? window.t(text, ...values)
    : text.replace(/\{(\d)\}/g, (_, i) => values[i] ?? "");

const REFIX_FALLBACK_VERSIONS = [
  "v2.7.3", "v2.7.2", "v2.7.1", "v2.7.0",
  "v2.6.6", "v2.6.5", "v2.6.4", "v2.6.3", "v2.6.2", "v2.6.1"
];
const BLUESTAR_FALLBACK_VERSIONS = ["v1.8.0", "v1.7.0", "v1.6.6", "v1.6.5"];
const MAX_LOG_BYTES = 64 * 1024;
const MAX_LOGS_PER_SECTION = 3;
const RELEASES_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

const REFIX_QUESTIONS = [
  {
    key: "launch",
    required: true,
    title: "1. Startup: Did the game launch?",
    options: [
      ["yes", "Yes"],
      ["no", "No"],
      ["crashed", "Crashed"],
      ["other", "Other"]
    ]
  },
  {
    key: "main_menu",
    title: "2. Main menu: Did the game reach the main menu?",
    options: [
      ["yes", "Yes"],
      ["no", "No"],
      ["crashed", "Crashed"],
      ["other", "Other"]
    ]
  },
  {
    key: "overlay",
    title: "3. Overlay: Could you open and use the ReFix overlay?",
    options: [
      ["yes", "Yes"],
      ["no", "No"],
      ["crashed", "Crashed"],
      ["other", "Other"]
    ]
  },
  {
    key: "lobby",
    title: "4. Match: Could you create a room or lobby?",
    options: [
      ["yes", "Yes"],
      ["no", "No"],
      ["crashed", "Crashed"],
      ["other", "Other"]
    ]
  },
  {
    key: "lan_mp",
    title: "5. LAN multiplayer: Could another player on your LAN join your room? (physical PCs or other instances count)",
    options: [
      ["yes", "Yes"],
      ["no", "No"],
      ["crashed", "Crashed"],
      ["other", "Other"]
    ]
  },
  {
    key: "online_mp",
    title: "6. Online multiplayer: Could an external player join your room? (via Steam Online Services)",
    options: [
      ["yes", "Yes"],
      ["no", "No"],
      ["crashed", "Crashed"],
      ["other", "Other"]
    ]
  },
  {
    key: "achievements",
    title: "7. Achievements: Could you view the available achievements for this game in the overlay?",
    options: [
      ["yes", "Yes"],
      ["no", "No"],
      ["no_save", "Shown, but did not save"],
      ["other", "Other"]
    ]
  },
  {
    key: "sync",
    title: "8. Profile sync: Could you use your profiles and save progress for each?",
    options: [
      ["yes", "Yes"],
      ["no", "No"],
      ["cloud_failed", "Cloud sync failed"],
      ["other", "Other"]
    ]
  },
  {
    key: "performance",
    title: "9. Performance: Did you have performance issues?",
    options: [
      ["no", "No issues"],
      ["overlay_only", "Overlay only"],
      ["game_only", "Game only"],
      ["both", "Both overlay and game"],
      ["other", "Other"]
    ]
  }
];

// Mirror of the Worker's issue gate: "other"/not-tested answers are not
// failures. An issues/broken report needs a real failing check, a written
// description, or a log before it may open a GitHub issue.
const REFIX_FAILURE_VALUES = {
  launch: ["no", "crashed"], main_menu: ["no", "crashed"], overlay: ["no", "crashed"],
  lobby: ["no", "crashed"], lan_mp: ["no", "crashed"], online_mp: ["no", "crashed"],
  achievements: ["no", "no_save"], sync: ["no", "cloud_failed"],
  performance: ["overlay_only", "game_only", "both"]
};

function refixDetailsActionable(details) {
  if (!details) return false;
  const answers = details.answers ?? {};
  for (const [key, failures] of Object.entries(REFIX_FAILURE_VALUES)) {
    const val = answers[key]?.value ?? answers[key];
    if (val && failures.includes(val)) return true;
  }
  if ((details.extraComments ?? "").trim().length >= 20) return true;
  return Array.isArray(details.logs) && details.logs.some((l) => l?.content?.trim());
}

function bluestarDetailsActionable(details) {
  if (!details) return false;
  if ((details.details ?? "").trim().length >= 20) return true;
  return Array.isArray(details.logs) && details.logs.some((l) => l?.content?.trim());
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

async function fetchReleases(repo, fallback) {
  const cacheKey = `coronas_gh_releases_v1_${repo}`;
  try {
    const raw = localStorage.getItem(cacheKey);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.tags) && parsed.tags.length && Date.now() - parsed.ts < RELEASES_CACHE_TTL_MS) {
        return parsed.tags;
      }
    }
  } catch { /* storage unavailable */ }
  try {
    const res = await fetch(`https://api.github.com/repos/Coronitaa/${repo}/releases?per_page=20`, {
      headers: { Accept: "application/vnd.github+json" }
    });
    if (!res.ok) return fallback;
    const data = await res.json();
    if (!Array.isArray(data)) return fallback;
    const tags = data
      .filter((r) => r && !r.draft && typeof r.tag_name === "string" && r.tag_name.trim())
      .map((r) => r.tag_name.trim());
    if (tags.length) {
      try { localStorage.setItem(cacheKey, JSON.stringify({ ts: Date.now(), tags })); } catch { /* ignore */ }
      return tags;
    }
    return fallback;
  } catch {
    return fallback;
  }
}

function populateVersionSelect(selectEl, versions) {
  selectEl.replaceChildren();
  const placeholder = el("option", "", tr("Select a version..."));
  placeholder.value = "";
  selectEl.append(placeholder);
  for (const v of versions) {
    const opt = el("option", "", v);
    opt.value = v;
    selectEl.append(opt);
  }
  const other = el("option", "", tr("Other version"));
  other.value = "__other__";
  selectEl.append(other);
}

async function processAttachmentFiles(fileList) {
  const logs = [];
  const screenshots = [];
  const items = [];
  const files = Array.from(fileList || []);

  for (const file of files) {
    const name = file.name || "file";
    const lower = name.toLowerCase();
    const isTextLog = lower.endsWith(".log") || lower.endsWith(".txt");
    if (isTextLog) {
      if (logs.length >= MAX_LOGS_PER_SECTION) {
        items.push({ name, note: tr("Skipped (max {0} text logs)", String(MAX_LOGS_PER_SECTION)) });
        continue;
      }
      try {
        const sliced = file.size > MAX_LOG_BYTES ? file.slice(0, MAX_LOG_BYTES) : file;
        let content = await sliced.text();
        const truncated = file.size > MAX_LOG_BYTES;
        if (truncated) {
          content += "\n[... truncated at 128 KB ...]";
        }
        logs.push({ name, content });
        items.push({
          name,
          note: truncated
            ? tr("Log attached (trimmed to 128 KB)")
            : tr("Log attached ({0} KB)", String(Math.max(1, Math.round(file.size / 1024))))
        });
      } catch {
        items.push({ name, note: tr("Could not read file") });
      }
    } else {
      screenshots.push(name);
      items.push({
        name,
        note: tr("Note added (drop image/dump on the GitHub issue after submitting)")
      });
    }
  }
  return { logs, screenshots, items };
}

function buildFallbackIssueUrl(repo, payload) {
  const title = `[${payload.gameName} (${payload.appId})] Community compatibility report`;
  const lines = [
    `## Game`,
    `- **Title**: ${payload.gameName}`,
    `- **Steam AppID**: \`${payload.appId}\``,
    `- **Source**: ${payload.source}${payload.platform ? ` (${payload.platform})` : ""}`,
    `- **Emulator**: ${payload.emulator}${payload.emulatorOther ? ` (${payload.emulatorOther})` : ""}`
  ];

  if (payload.presetName || payload.presetId) {
    lines.push(`- **Curated Preset**: ${payload.presetName || payload.presetId}`);
  }
  if (repo === "ReFix") {
    if (payload.refixVersion) lines.push(`- **ReFix Version**: \`${payload.refixVersion}\``);
    if (payload.refixOutcome) lines.push(`- **ReFix Result**: ${payload.refixOutcome}`);
    const answers = payload.refixDetails?.answers || {};
    if (Object.keys(answers).length) {
      lines.push("", "## ReFix Diagnostics");
      for (const [k, v] of Object.entries(answers)) {
        if (typeof v === "string") {
          lines.push(`- **${k}**: ${v}`);
        } else if (v && v.value) {
          lines.push(`- **${k}**: ${v.value}${v.comment ? ` (${v.comment})` : ""}`);
        }
      }
    }
    if (payload.refixDetails?.cloudService) {
      lines.push(`- **Cloud service**: ${payload.refixDetails.cloudService}`);
    }
    if (payload.refixDetails?.cloudProblem) {
      lines.push(`- **Cloud problem**: ${payload.refixDetails.cloudProblem}`);
    }
    if (payload.refixDetails?.extraComments) {
      lines.push("", "## Extra Comments", payload.refixDetails.extraComments);
    }
  } else {
    if (payload.bluestarVersion) lines.push(`- **BlueStar Version**: \`${payload.bluestarVersion}\``);
    if (payload.bluestarDetails?.categories?.length) {
      lines.push("", "## BlueStar Categories", ...payload.bluestarDetails.categories.map((c) => `- ${c}`));
    }
    if (payload.bluestarDetails?.modSubcategories?.length) {
      lines.push("", "### Mod Manager Details", ...payload.bluestarDetails.modSubcategories.map((c) => `- ${c}`));
    }
    if (payload.bluestarDetails?.details) {
      lines.push("", "## BlueStar Details", payload.bluestarDetails.details);
    }
  }

  if (payload.contactGithub) {
    lines.push("", `Reported by @${payload.contactGithub.replace(/^@+/, "")}`);
  }

  const params = new URLSearchParams({
    title,
    labels: "community-report",
    body: lines.join("\n").slice(0, 6000)
  });
  return `https://github.com/Coronitaa/${repo}/issues/new?${params.toString()}`;
}

export function initReportForm({
  dialog,
  thanksDialog,
  getWorkerUrl,
  searchGames,
  getSteamHeaderUrl,
  ensureExploreLoaded,
  onSubmitted
}) {
  const form = dialog.querySelector("#report-form");
  const successRoot = thanksDialog || dialog;
  const successPanel = successRoot.querySelector("#rf-success-panel");
  const successMsg = successRoot.querySelector("#rf-success-msg");
  const successLinks = successRoot.querySelector("#rf-success-links");
  const doneBtn = successRoot.querySelector("#rf-done-btn");
  const anotherBtn = successRoot.querySelector("#rf-another-btn");

  const gameSelectedBox = dialog.querySelector("#rf-game-selected");
  const gameThumb = dialog.querySelector("#rf-game-thumb");
  const gameNameEl = dialog.querySelector("#rf-game-name");
  const gameAppIdEl = dialog.querySelector("#rf-game-appid-label");
  const changeGameBtn = dialog.querySelector("#rf-change-game");
  const gamePickerBox = dialog.querySelector("#rf-game-picker");
  const gameSearchInput = dialog.querySelector("#rf-game-search");
  const gameResultsBox = dialog.querySelector("#rf-game-results");
  const presetWrap = dialog.querySelector("#rf-preset-wrap");
  const presetSelect = dialog.querySelector("#rf-preset");

  const platformPanel = dialog.querySelector("#rf-platform-panel");
  const platformSelect = dialog.querySelector("#rf-platform");
  const platformOtherWrap = dialog.querySelector("#rf-platform-other-wrap");
  const platformOtherInput = dialog.querySelector("#rf-platform-other");

  const emulatorOtherWrap = dialog.querySelector("#rf-emulator-other-wrap");
  const emulatorOtherInput = dialog.querySelector("#rf-emulator-other");
  const refixVersionWrap = dialog.querySelector("#rf-refix-version-wrap");
  const refixVersionSelect = dialog.querySelector("#rf-refix-version");
  const refixVersionOtherWrap = dialog.querySelector("#rf-refix-version-other-wrap");
  const refixVersionOtherInput = dialog.querySelector("#rf-refix-version-other");
  const refixVerReqBadge = dialog.querySelector("#rf-refix-ver-req");
  const legacyDisclaimer = dialog.querySelector("#rf-legacy-disclaimer");
  const refixOutcomeWrap = dialog.querySelector("#rf-refix-outcome-wrap");
  const refixDiagnostics = dialog.querySelector("#rf-refix-diagnostics");
  const refixQuestionsRoot = dialog.querySelector("#rf-refix-questions");
  const refixFilesInput = dialog.querySelector("#rf-refix-files");
  const refixFileList = dialog.querySelector("#rf-refix-file-list");
  const refixCommentsInput = dialog.querySelector("#rf-refix-comments");

  const stepBluestar = dialog.querySelector("#rf-step-bluestar");
  const bluestarVersionSelect = dialog.querySelector("#rf-bluestar-version");
  const bluestarVersionOtherWrap = dialog.querySelector("#rf-bluestar-version-other-wrap");
  const bluestarVersionOtherInput = dialog.querySelector("#rf-bluestar-version-other");
  const bluestarDiagnostics = dialog.querySelector("#rf-bluestar-diagnostics");
  const bsModToggle = dialog.querySelector("#rf-bs-mod-toggle");
  const bsModSub = dialog.querySelector("#rf-bs-mod-sub");
  const bluestarDetailsInput = dialog.querySelector("#rf-bluestar-details");
  const bluestarFilesInput = dialog.querySelector("#rf-bluestar-files");
  const bluestarFileList = dialog.querySelector("#rf-bluestar-file-list");

  const starsGroup = dialog.querySelector("#rf-stars");
  const starLabels = Array.from(dialog.querySelectorAll(".rf-star"));
  const ratingReadout = dialog.querySelector("#rf-rating-readout");
  const clearRatingBtn = dialog.querySelector("#rf-clear-rating");
  const honeypotInput = dialog.querySelector('input[name="_hp"]');
  const suggestionInput = dialog.querySelector("#rf-suggestion");
  const githubInput = dialog.querySelector("#rf-github");
  const emailInput = dialog.querySelector("#rf-email");
  const routingPreview = dialog.querySelector("#rf-routing-preview");
  const submitErrorBox = dialog.querySelector("#rf-submit-error");
  const fallbackBox = dialog.querySelector("#rf-fallback-box");
  const submitBtn = dialog.querySelector("#rf-submit-btn");

  const errGame = dialog.querySelector("#rf-err-game");
  const errSource = dialog.querySelector("#rf-err-source");
  const errEmulator = dialog.querySelector("#rf-err-emulator");
  const errBluestar = dialog.querySelector("#rf-err-bluestar");

  let selectedGame = null;
  let lastTrigger = null;
  let versionsLoaded = false;
  let refixAttachments = { logs: [], screenshots: [], items: [] };
  let bluestarAttachments = { logs: [], screenshots: [], items: [] };

  // Render the 9 ReFix diagnostic questions once.
  function renderRefixQuestions() {
    refixQuestionsRoot.replaceChildren();
    for (const q of REFIX_QUESTIONS) {
      const item = el("div", "rf-q-item");
      item.dataset.question = q.key;

      const title = el("div", "rf-q-title", tr(q.title));
      if (q.required) {
        title.append(" ", el("span", "rf-req", tr("Required")));
      }
      item.append(title);

      const opts = el("div", "rf-q-options");
      for (const [val, labelText] of q.options) {
        const lbl = el("label", "rf-q-pill");
        const input = document.createElement("input");
        input.type = "radio";
        input.name = `rfq_${q.key}`;
        input.value = val;
        lbl.append(input, el("span", "", tr(labelText)));
        opts.append(lbl);
      }
      item.append(opts);

      const extra = el("div", "rf-q-extra");
      extra.hidden = true;
      extra.dataset.extraFor = q.key;

      if (q.key === "sync") {
        const cloudWrap = el("div", "rf-inline-field");
        cloudWrap.dataset.cloudWrap = "true";
        cloudWrap.hidden = true;
        const cLabel = el("label", "", tr("Which cloud service?"));
        cLabel.htmlFor = "rf-cloud-service";
        const cSelect = document.createElement("select");
        cSelect.id = "rf-cloud-service";
        cSelect.name = "cloudService";
        for (const [cv, cl] of [
          ["", "Select cloud service..."],
          ["Google Drive", "Google Drive"],
          ["OneDrive", "OneDrive"],
          ["USB / local folder", "USB / local folder"],
          ["Other", "Other"]
        ]) {
          const opt = el("option", "", tr(cl));
          opt.value = cv;
          cSelect.append(opt);
        }
        const pLabel = el("label", "", tr("What problem occurred?"));
        pLabel.htmlFor = "rf-cloud-problem";
        const pInput = document.createElement("input");
        pInput.type = "text";
        pInput.id = "rf-cloud-problem";
        pInput.name = "cloudProblem";
        pInput.maxLength = 300;
        pInput.placeholder = tr("Describe the sync error or missing save...");
        cloudWrap.append(cLabel, cSelect, pLabel, pInput);
        extra.append(cloudWrap);
      }

      const commentWrap = el("div", "rf-inline-field");
      commentWrap.dataset.commentWrap = "true";
      commentWrap.hidden = true;
      const cmLabel = el("label", "", tr("Details for this answer"));
      cmLabel.htmlFor = `rfq_${q.key}_comment`;
      const cmInput = document.createElement("input");
      cmInput.type = "text";
      cmInput.id = `rfq_${q.key}_comment`;
      cmInput.name = `rfq_${q.key}_comment`;
      cmInput.maxLength = 300;
      cmInput.placeholder = tr("Add brief details...");
      commentWrap.append(cmLabel, cmInput);
      extra.append(commentWrap);

      item.append(extra);
      refixQuestionsRoot.append(item);
    }
  }

  renderRefixQuestions();

  function getRadio(name) {
    const checked = form.querySelector(`input[name="${name}"]:checked`);
    return checked ? checked.value : "";
  }

  function getLocalizedPresetName(preset) {
    const isEs = (document.documentElement.lang || "en").toLowerCase().startsWith("es");
    if (isEs) return preset.name || preset.translations?.en?.name || preset.id;
    return preset.translations?.en?.name || preset.name || preset.id;
  }

  function populatePresetSelect(game) {
    if (!presetWrap || !presetSelect) return;
    const presets = Array.isArray(game?.curated?.presets) ? game.curated.presets : [];
    presetSelect.replaceChildren();
    const otherOpt = el("option", "", tr("Other / non-curated version"));
    otherOpt.value = "";
    presetSelect.append(otherOpt);
    if (!presets.length) {
      presetWrap.hidden = true;
      return;
    }
    for (const p of presets) {
      const opt = el("option", "", getLocalizedPresetName(p));
      opt.value = p.id || "";
      presetSelect.append(opt);
    }
    presetWrap.hidden = false;
  }

  function setSelectedGame(game) {
    selectedGame = game
      ? { appId: Number(game.appId), name: game.name, headerImageUrl: game.headerImageUrl, curated: game.curated || null }
      : null;
    errGame.hidden = true;
    populatePresetSelect(selectedGame);
    if (selectedGame) {
      gameThumb.src = selectedGame.headerImageUrl || getSteamHeaderUrl(selectedGame.appId);
      gameThumb.alt = selectedGame.name;
      gameNameEl.textContent = selectedGame.name;
      gameAppIdEl.textContent = `AppID ${selectedGame.appId}`;
      gameSelectedBox.hidden = false;
      gamePickerBox.hidden = true;
      gameResultsBox.hidden = true;
      gameSearchInput.value = "";
    } else {
      gameSelectedBox.hidden = true;
      gamePickerBox.hidden = false;
      gameResultsBox.hidden = true;
    }
    updateRoutingPreview();
  }

  function updateConditionalUI() {
    const source = getRadio("source");
    const emulator = getRadio("emulator");
    const refixOutcome = getRadio("refixOutcome");
    const bluestarOutcome = getRadio("bluestarOutcome");

    const needsPlatform = source === "own" || source === "bluestar_import";
    platformPanel.hidden = !needsPlatform;
    platformOtherWrap.hidden = !needsPlatform || platformSelect.value !== "Other";

    const usesBluestar = source === "bluestar_explore" || source === "bluestar_import";
    stepBluestar.hidden = !usesBluestar;
    bluestarVersionOtherWrap.hidden = bluestarVersionSelect.value !== "__other__";
    bluestarDiagnostics.hidden = !usesBluestar || bluestarOutcome !== "issues";
    bsModSub.hidden = !bsModToggle.checked;

    const isRefix = emulator === "refix_mixed" || emulator === "refix_lan" || emulator === "refix_legacy";
    const isActiveRefix = emulator === "refix_mixed" || emulator === "refix_lan";
    const isLegacy = emulator === "refix_legacy";

    emulatorOtherWrap.hidden = emulator !== "other";
    refixVersionWrap.hidden = !isRefix;
    refixVerReqBadge.hidden = !isActiveRefix;
    refixVersionOtherWrap.hidden = !isRefix || refixVersionSelect.value !== "__other__";
    legacyDisclaimer.hidden = !isLegacy;
    refixOutcomeWrap.hidden = !isActiveRefix;

    const showRefixDiag = isActiveRefix && (refixOutcome === "issues" || refixOutcome === "broken");
    refixDiagnostics.hidden = !showRefixDiag;

    // Diagnostic per-question conditional inputs
    for (const q of REFIX_QUESTIONS) {
      const val = getRadio(`rfq_${q.key}`);
      const extra = refixQuestionsRoot.querySelector(`[data-extra-for="${q.key}"]`);
      if (!extra) continue;
      const commentWrap = extra.querySelector("[data-comment-wrap]");
      const cloudWrap = extra.querySelector("[data-cloud-wrap]");
      const showComment = val === "other";
      const showCloud = q.key === "sync" && val === "cloud_failed";
      if (commentWrap) commentWrap.hidden = !showComment;
      if (cloudWrap) cloudWrap.hidden = !showCloud;
      extra.hidden = !showComment && !showCloud;
    }

    updateRoutingPreview();
  }

  function updateRoutingPreview() {
    const source = getRadio("source");
    const emulator = getRadio("emulator");
    const refixOutcome = getRadio("refixOutcome");
    const bluestarOutcome = getRadio("bluestarOutcome");

    if (!selectedGame || !source || !emulator) {
      routingPreview.textContent = tr("Complete the required steps above to preview where this report will be recorded.");
      return;
    }

    const currentAnswers = {};
    for (const q of REFIX_QUESTIONS) {
      const val = getRadio(`rfq_${q.key}`);
      if (val) currentAnswers[q.key] = { value: val };
    }
    const willRefixIssue =
      (emulator === "refix_mixed" || emulator === "refix_lan") &&
      (refixOutcome === "issues" || refixOutcome === "broken") &&
      refixDetailsActionable({
        answers: currentAnswers,
        extraComments: refixCommentsInput.value,
        logs: refixAttachments.logs
      });
    const willBluestarIssue =
      (source === "bluestar_explore" || source === "bluestar_import") &&
      bluestarOutcome === "issues" &&
      bluestarDetailsActionable({ details: bluestarDetailsInput.value, logs: bluestarAttachments.logs });

    if (emulator === "refix_legacy" && !willBluestarIssue) {
      routingPreview.textContent = tr(
        "This report will be archived as an unsupported ReFix Online Legacy entry. It will not affect active compatibility scores or open a GitHub issue."
      );
      return;
    }

    if (willRefixIssue && willBluestarIssue) {
      routingPreview.textContent = tr(
        "Submitting will save your compatibility report and open GitHub issues on both Coronitaa/ReFix and Coronitaa/BlueStar (label: community-report)."
      );
    } else if (willRefixIssue) {
      routingPreview.textContent = tr(
        "Submitting will save your compatibility report and open a GitHub issue on Coronitaa/ReFix (label: community-report)."
      );
    } else if (willBluestarIssue) {
      routingPreview.textContent = tr(
        "Submitting will save your compatibility report and open a GitHub issue on Coronitaa/BlueStar (label: community-report)."
      );
    } else {
      routingPreview.textContent = tr(
        "Submitting will record a positive compatibility report for {0}. No GitHub issue will be opened.",
        selectedGame.name
      );
    }
  }

  function renderFileList(ul, items) {
    ul.replaceChildren();
    if (!items.length) {
      ul.hidden = true;
      return;
    }
    for (const item of items) {
      const li = el("li");
      li.append(el("span", "", item.name), el("span", "", item.note));
      ul.append(li);
    }
    ul.hidden = false;
  }

  function updateStars(hoverVal = 0) {
    const val = Number(getRadio("rating") || 0);
    starLabels.forEach((lbl) => {
      const n = Number(lbl.querySelector("input").value);
      lbl.classList.toggle("is-active", val > 0 && n <= val);
      lbl.classList.toggle("is-hover", hoverVal > 0 && n <= hoverVal);
    });
    if (ratingReadout) {
      const shown = hoverVal || val;
      ratingReadout.textContent = shown > 0 ? tr("{0} / 5", String(shown)) : "";
    }
    clearRatingBtn.hidden = val === 0;
  }

  if (starsGroup) {
    starLabels.forEach((lbl) => {
      const n = Number(lbl.querySelector("input").value);
      lbl.addEventListener("mouseenter", () => updateStars(n));
    });
    starsGroup.addEventListener("mouseleave", () => updateStars(0));
  }

  function clearErrors() {
    for (const box of [errGame, errSource, errEmulator, errBluestar, submitErrorBox]) {
      box.hidden = true;
      box.textContent = "";
    }
    fallbackBox.hidden = true;
    fallbackBox.replaceChildren();
  }

  function collectPayload() {
    const source = getRadio("source");
    const emulator = getRadio("emulator");
    const usesBluestar = source === "bluestar_explore" || source === "bluestar_import";
    const isActiveRefix = emulator === "refix_mixed" || emulator === "refix_lan";
    const isRefix = isActiveRefix || emulator === "refix_legacy";

    let platform = null;
    if (source === "own" || source === "bluestar_import") {
      platform = platformSelect.value === "Other"
        ? platformOtherInput.value.trim()
        : platformSelect.value;
    }

    let refixVersion = null;
    if (isRefix) {
      refixVersion = refixVersionSelect.value === "__other__"
        ? refixVersionOtherInput.value.trim()
        : refixVersionSelect.value;
    }

    const refixOutcome = isActiveRefix ? getRadio("refixOutcome") : null;
    let refixDetails = null;
    if (isActiveRefix && (refixOutcome === "issues" || refixOutcome === "broken")) {
      const answers = {};
      for (const q of REFIX_QUESTIONS) {
        const val = getRadio(`rfq_${q.key}`);
        if (!val) continue;
        const commentEl = form.querySelector(`#rfq_${q.key}_comment`);
        const comment = val === "other" && commentEl ? commentEl.value.trim() : "";
        answers[q.key] = comment ? { value: val, comment } : { value: val };
      }
      const cloudServiceEl = form.querySelector("#rf-cloud-service");
      const cloudProblemEl = form.querySelector("#rf-cloud-problem");
      refixDetails = {
        answers,
        cloudService: answers.sync?.value === "cloud_failed" && cloudServiceEl ? cloudServiceEl.value : "",
        cloudProblem: answers.sync?.value === "cloud_failed" && cloudProblemEl ? cloudProblemEl.value.trim() : "",
        extraComments: refixCommentsInput.value.trim(),
        logs: refixAttachments.logs,
        screenshots: refixAttachments.screenshots
      };
    }

    let bluestarVersion = null;
    let bluestarOutcome = null;
    let bluestarDetails = null;
    if (usesBluestar) {
      bluestarVersion = bluestarVersionSelect.value === "__other__"
        ? bluestarVersionOtherInput.value.trim()
        : bluestarVersionSelect.value || null;
      bluestarOutcome = getRadio("bluestarOutcome") || null;
      if (bluestarOutcome === "issues") {
        const categories = Array.from(form.querySelectorAll('input[name="bsCategory"]:checked')).map((i) => i.value);
        const modSubcategories = categories.includes("mod_manager")
          ? Array.from(form.querySelectorAll('input[name="bsModSub"]:checked')).map((i) => i.value)
          : [];
        bluestarDetails = {
          categories,
          modSubcategories,
          details: bluestarDetailsInput.value.trim(),
          logs: bluestarAttachments.logs,
          screenshots: bluestarAttachments.screenshots
        };
      }
    }

    const ratingRaw = getRadio("rating");
    const rating = ratingRaw ? Number(ratingRaw) : null;

    const presetId = presetWrap && !presetWrap.hidden && presetSelect ? (presetSelect.value || null) : null;
    const presetName = presetId && presetSelect
      ? (presetSelect.options[presetSelect.selectedIndex]?.textContent?.trim() || presetId)
      : null;

    return {
      appId: selectedGame?.appId || 0,
      gameName: selectedGame?.name || "",
      lang: (document.documentElement.lang || "en").toLowerCase().startsWith("es") ? "es" : "en",
      presetId,
      presetName,
      source,
      platform: platform || null,
      emulator,
      emulatorOther: emulator === "other" ? emulatorOtherInput.value.trim() : null,
      _hp: honeypotInput ? honeypotInput.value : "",
      refixVersion: refixVersion || null,
      refixOutcome,
      refixDetails,
      bluestarVersion,
      bluestarOutcome,
      bluestarDetails,
      rating,
      suggestion: suggestionInput.value.trim() || null,
      contactGithub: githubInput.value.trim().replace(/^@+/, "") || null,
      contactEmail: emailInput.value.trim() || null
    };
  }

  function validate(payload) {
    clearErrors();
    let firstInvalid = null;
    const fail = (errBox, msg, focusEl) => {
      errBox.textContent = msg;
      errBox.hidden = false;
      if (!firstInvalid) firstInvalid = focusEl || errBox;
    };

    if (!payload.appId || !payload.gameName) {
      fail(errGame, tr("Select a game from the catalog before submitting."), gameSearchInput);
    }

    if (!payload.source) {
      fail(errSource, tr("Select where you got the game."), form.querySelector('input[name="source"]'));
    } else if ((payload.source === "own" || payload.source === "bluestar_import") && !payload.platform) {
      fail(errSource, tr("Select or specify the platform you got the game from."), platformSelect);
    }

    if (!payload.emulator) {
      fail(errEmulator, tr("Select which emulator you applied."), form.querySelector('input[name="emulator"]'));
    } else if (payload.emulator === "other" && !payload.emulatorOther) {
      fail(errEmulator, tr("Specify the emulator you used."), emulatorOtherInput);
    } else if (payload.emulator === "refix_mixed" || payload.emulator === "refix_lan") {
      if (!payload.refixVersion) {
        fail(errEmulator, tr("Select or enter the ReFix version you tested."), refixVersionSelect);
      } else if (!payload.refixOutcome) {
        fail(errEmulator, tr("Select how the game worked with ReFix."), form.querySelector('input[name="refixOutcome"]'));
      } else if (
        (payload.refixOutcome === "issues" || payload.refixOutcome === "broken") &&
        !payload.refixDetails?.answers?.launch?.value
      ) {
        fail(errEmulator, tr("Answer question 1 (Startup: Did the game launch?) to describe the problem."), form.querySelector('input[name="rfq_launch"]'));
      } else if (
        (payload.refixOutcome === "issues" || payload.refixOutcome === "broken") &&
        !refixDetailsActionable(payload.refixDetails)
      ) {
        fail(errEmulator, tr("Your answers show no actual failure. Mark the check that failed and describe it in Additional technical details, or choose Perfect and leave feature ideas in Suggestions."), refixCommentsInput);
      }
    }

    if (payload.source === "bluestar_explore" || payload.source === "bluestar_import") {
      if (!payload.bluestarOutcome) {
        fail(errBluestar, tr("Select whether BlueStar worked cleanly or had issues."), form.querySelector('input[name="bluestarOutcome"]'));
      } else if (
        payload.bluestarOutcome === "issues" &&
        !(payload.bluestarDetails?.categories?.length)
      ) {
        fail(errBluestar, tr("Select at least one BlueStar issue category."), form.querySelector('input[name="bsCategory"]'));
      } else if (
        payload.bluestarOutcome === "issues" &&
        !bluestarDetailsActionable(payload.bluestarDetails)
      ) {
        fail(errBluestar, tr("Describe the BlueStar problem in a few words (or attach a log), or choose Perfect if it worked."), bluestarDetailsInput);
      }
    }

    if (firstInvalid) {
      firstInvalid.scrollIntoView({ behavior: "smooth", block: "center" });
      if (typeof firstInvalid.focus === "function") firstInvalid.focus();
      return false;
    }
    return true;
  }

  function showFallbackIssueButtons(payload, templates) {
    fallbackBox.replaceChildren();
    const needsRefix =
      (payload.emulator === "refix_mixed" || payload.emulator === "refix_lan") &&
      (payload.refixOutcome === "issues" || payload.refixOutcome === "broken");
    const needsBluestar =
      (payload.source === "bluestar_explore" || payload.source === "bluestar_import") &&
      payload.bluestarOutcome === "issues";

    if (!needsRefix && !needsBluestar) return;

    fallbackBox.append(
      el("p", "rf-hint", tr("Your report details are ready below. Open a pre-filled GitHub issue so your work is not lost:"))
    );
    const row = el("div", "rf-actions");
    if (needsRefix) {
      const a = el("a", "btn btn--ghost", tr("Open pre-filled ReFix GitHub Issue"));
      a.href = templates?.refix?.newIssueUrl || buildFallbackIssueUrl("ReFix", payload);
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      row.append(a);
    }
    if (needsBluestar) {
      const a = el("a", "btn btn--ghost", tr("Open pre-filled BlueStar GitHub Issue"));
      a.href = templates?.bluestar?.newIssueUrl || buildFallbackIssueUrl("BlueStar", payload);
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      row.append(a);
    }
    fallbackBox.append(row);
    fallbackBox.hidden = false;
  }

  function renderSuccess(data, payload) {
    successLinks.replaceChildren();

    const refixIssue = data?.issues?.refix;
    const bsIssue = data?.issues?.bluestar;

    if (data?.issueWarning === "github_token_unconfigured") {
      successMsg.textContent = tr(
        "Your compatibility report for {0} was saved. Automatic GitHub issue creation is not configured on the server yet, so you can open the pre-filled issue directly below.",
        payload.gameName
      );
      if (data.issueTemplates?.refix?.newIssueUrl) {
        const a = el("a", "btn btn--blue", tr("Open pre-filled ReFix GitHub Issue"));
        a.href = data.issueTemplates.refix.newIssueUrl;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        successLinks.append(a);
      }
      if (data.issueTemplates?.bluestar?.newIssueUrl) {
        const a = el("a", "btn btn--bluestar", tr("Open pre-filled BlueStar GitHub Issue"));
        a.href = data.issueTemplates.bluestar.newIssueUrl;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        successLinks.append(a);
      }
    } else if (refixIssue || bsIssue) {
      successMsg.textContent = tr(
        "Your compatibility report for {0} was saved and the GitHub issue links are ready below. If you have screenshots or crash dumps, you can drag and drop them directly into the issue.",
        payload.gameName
      );
      if (refixIssue?.url) {
        const a = el("a", "btn btn--blue", tr("View ReFix issue #{0}", String(refixIssue.number || "")));
        a.href = refixIssue.url;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        successLinks.append(a);
      }
      if (bsIssue?.url) {
        const a = el("a", "btn btn--bluestar", tr("View BlueStar issue #{0}", String(bsIssue.number || "")));
        a.href = bsIssue.url;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        successLinks.append(a);
      }
    } else {
      successMsg.textContent = tr(
        "Your compatibility report for {0} has been recorded. Thank you for helping other players.",
        payload.gameName
      );
    }

    if (thanksDialog) {
      if (dialog.open) dialog.close();
      if (typeof thanksDialog.showModal === "function") {
        thanksDialog.showModal();
      } else {
        thanksDialog.setAttribute("open", "");
      }
    } else {
      form.hidden = true;
      successPanel.hidden = false;
      dialog.querySelector(".comm-dialog-body").scrollTop = 0;
    }
  }

  function resetForm(prefillGame) {
    form.reset();
    form.hidden = false;
    if (!thanksDialog) successPanel.hidden = true;
    refixAttachments = { logs: [], screenshots: [], items: [] };
    bluestarAttachments = { logs: [], screenshots: [], items: [] };
    renderFileList(refixFileList, []);
    renderFileList(bluestarFileList, []);
    clearErrors();
    setSelectedGame(prefillGame || null);
    updateStars();
    updateConditionalUI();
  }

  // Event wiring
  gameSearchInput.addEventListener("input", () => {
    const q = gameSearchInput.value.trim();
    if (!q) {
      gameResultsBox.hidden = true;
      gameResultsBox.replaceChildren();
      return;
    }
    const matches = searchGames(q, 12);
    gameResultsBox.replaceChildren();
    if (!matches.length) {
      const empty = el("div", "rf-auto-item", tr("No matching games found."));
      empty.setAttribute("role", "option");
      empty.setAttribute("aria-disabled", "true");
      gameResultsBox.append(empty);
    } else {
      for (const g of matches) {
        const btn = el("button", "rf-auto-item");
        btn.type = "button";
        btn.setAttribute("role", "option");
        btn.append(el("span", "", g.name), el("span", "", `AppID ${g.appId}`));
        btn.addEventListener("click", () => setSelectedGame(g));
        gameResultsBox.append(btn);
      }
    }
    gameResultsBox.hidden = false;
  });

  gameSearchInput.addEventListener("focus", () => {
    if (typeof ensureExploreLoaded === "function") ensureExploreLoaded();
  }, { once: true });

  changeGameBtn.addEventListener("click", () => {
    if (typeof ensureExploreLoaded === "function") ensureExploreLoaded();
    setSelectedGame(null);
    gameSearchInput.focus();
  });

  form.addEventListener("change", (e) => {
    if (e.target.name === "rating") updateStars();
    updateConditionalUI();
  });

  clearRatingBtn.addEventListener("click", () => {
    form.querySelectorAll('input[name="rating"]').forEach((r) => { r.checked = false; });
    updateStars();
  });

  refixFilesInput.addEventListener("change", async () => {
    refixAttachments = await processAttachmentFiles(refixFilesInput.files);
    renderFileList(refixFileList, refixAttachments.items);
  });

  bluestarFilesInput.addEventListener("change", async () => {
    bluestarAttachments = await processAttachmentFiles(bluestarFilesInput.files);
    renderFileList(bluestarFileList, bluestarAttachments.items);
  });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const payload = collectPayload();
    if (!validate(payload)) return;

    const workerUrl = getWorkerUrl();
    submitBtn.disabled = true;
    const prevLabel = submitBtn.textContent;
    submitBtn.textContent = tr("Submitting report...");

    if (!workerUrl) {
      submitBtn.disabled = false;
      submitBtn.textContent = prevLabel;
      submitErrorBox.textContent = tr("The community server URL is not configured on this site yet.");
      submitErrorBox.hidden = false;
      showFallbackIssueButtons(payload);
      return;
    }

    try {
      const res = await fetch(`${workerUrl}/community/report`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" }, // simple request: no CORS preflight
        body: JSON.stringify(payload)
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        if (data?.error === "recent_game_report") {
          submitErrorBox.textContent = tr("You already submitted a recent report for this game. Please try again later.");
          submitErrorBox.hidden = false;
          return;
        }
        const msg = data?.error
          ? tr("Could not submit report: {0}", data.error)
          : tr("The community server returned an error ({0}).", String(res.status));
        submitErrorBox.textContent = msg;
        submitErrorBox.hidden = false;
        showFallbackIssueButtons(payload, data?.issueTemplates);
        return;
      }

      renderSuccess(data, payload);
      if (typeof onSubmitted === "function") {
        onSubmitted(payload.appId, data.summary || null);
      }
    } catch {
      submitErrorBox.textContent = tr(
        "Could not reach the community server. Check your connection and try again, or open a pre-filled GitHub issue below."
      );
      submitErrorBox.hidden = false;
      showFallbackIssueButtons(payload);
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = prevLabel;
    }
  });

  function closeModal() {
    if (dialog.open) dialog.close();
  }

  function closeThanksModal() {
    if (thanksDialog && thanksDialog.open) thanksDialog.close();
  }

  dialog.addEventListener("close", () => {
    if ((!thanksDialog || !thanksDialog.open) && lastTrigger && typeof lastTrigger.focus === "function") {
      lastTrigger.focus();
      lastTrigger = null;
    }
  });

  if (thanksDialog) {
    thanksDialog.querySelectorAll("[data-close-thanks]").forEach((btn) => {
      btn.addEventListener("click", closeThanksModal);
    });
    thanksDialog.addEventListener("click", (e) => {
      if (e.target === thanksDialog) closeThanksModal();
    });
    thanksDialog.addEventListener("close", () => {
      if (!dialog.open && lastTrigger && typeof lastTrigger.focus === "function") {
        lastTrigger.focus();
        lastTrigger = null;
      }
    });
  }

  dialog.querySelectorAll("[data-close-dialog]").forEach((btn) => {
    btn.addEventListener("click", closeModal);
  });

  dialog.addEventListener("click", (e) => {
    if (e.target === dialog) closeModal();
  });

  doneBtn.addEventListener("click", () => {
    closeThanksModal();
    closeModal();
  });
  anotherBtn.addEventListener("click", () => {
    closeThanksModal();
    resetForm(null);
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
    dialog.querySelector(".comm-dialog-body").scrollTop = 0;
    gameSearchInput.focus();
  });

  async function ensureVersions() {
    if (versionsLoaded) return;
    versionsLoaded = true;
    populateVersionSelect(refixVersionSelect, REFIX_FALLBACK_VERSIONS);
    populateVersionSelect(bluestarVersionSelect, BLUESTAR_FALLBACK_VERSIONS);
    const [refixTags, bsTags] = await Promise.all([
      fetchReleases("ReFix", REFIX_FALLBACK_VERSIONS),
      fetchReleases("BlueStar", BLUESTAR_FALLBACK_VERSIONS)
    ]);
    const prevRefix = refixVersionSelect.value;
    const prevBs = bluestarVersionSelect.value;
    populateVersionSelect(refixVersionSelect, refixTags);
    populateVersionSelect(bluestarVersionSelect, bsTags);
    if (prevRefix) refixVersionSelect.value = prevRefix;
    if (prevBs) bluestarVersionSelect.value = prevBs;
  }

  return {
    open(game, triggerEl) {
      lastTrigger = triggerEl || document.activeElement;
      ensureVersions();
      resetForm(game || null);
      if (typeof dialog.showModal === "function") {
        dialog.showModal();
      } else {
        dialog.setAttribute("open", "");
      }
      dialog.querySelector(".comm-dialog-body").scrollTop = 0;
      if (!game) {
        gameSearchInput.focus();
      }
    }
  };
}
