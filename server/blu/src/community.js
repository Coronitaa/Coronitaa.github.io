// Coronas Studio Community: compatibility scoring, D1 report storage, and GitHub issue routing.

import { getGitHubToken, sendIssueCreatedEmail } from "./email-bridge.js";

export const MAX_REPORT_BODY = 256 * 1024;   // 256 KB cap for log attachments (keeps D1 & GitHub API lightweight)

const SOURCES = new Set(["own", "bluestar_explore", "bluestar_import"]);
const EMULATORS = new Set(["refix_mixed", "refix_lan", "refix_legacy", "other"]);
const ACTIVE_REFIX_EMULATORS = new Set(["refix_mixed", "refix_lan"]);
const REFIX_OUTCOMES = new Set(["perfect", "issues", "broken"]);
const BLUESTAR_OUTCOMES = new Set(["perfect", "issues"]);
const OUTCOME_POINTS = { perfect: 100, issues: 45, broken: 0 };
const RANK_WEIGHTS = [1.0, 0.35, 0.12];
const MIN_RANK_WEIGHT = 0.04;

const GITHUB_HANDLE_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const MAX_LOG_CHARS = 16000;
const MAX_TOTAL_LOG_CHARS = 32000;
const MAX_D1_DETAILS_CHARS = 12000;

// In-isolate caches & write throttling to protect Cloudflare Free Tier / D1 row reads / GitHub API quota.
const SUMMARY_CACHE_TTL_MS = 300 * 1000;
const GAME_CACHE_TTL_MS = 120 * 1000;
const GAME_COOLDOWN_SEC = 6 * 3600; // 1 report per 6 hours per game per IP
const MAX_REPORTS_PER_IP_HOUR = 6;

let summaryCache = null; // { expiresMs, data }
const gameCache = new Map(); // appId -> { expiresMs, data }
const ipWriteLog = new Map(); // ipKey -> { ts, appId }[]
const cooldownMem = new Map(); // limitKey -> expiresSec

const enc = new TextEncoder();
async function hashLimitKey(salt, clientIp, appId) {
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", enc.encode(`${salt}:${clientIp}:${appId}`))
  );
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function clearCommunityCaches(appId = null) {
  summaryCache = null;
  if (appId != null) gameCache.delete(Number(appId));
  else gameCache.clear();
}

function checkWriteThrottle(clientIp, appId, now) {
  if (!clientIp || clientIp === "test-bypass") return;
  const hourCutoff = now - 3600;
  const key = String(clientIp).slice(0, 64);
  const recent = (ipWriteLog.get(key) ?? []).filter((e) => e.ts > hourCutoff);
  if (recent.length >= MAX_REPORTS_PER_IP_HOUR) {
    throw new CommunityError("rate_limited", 429);
  }
  recent.push({ ts: now, appId });
  ipWriteLog.set(key, recent);
  if (ipWriteLog.size > 2000) {
    for (const [k, list] of ipWriteLog.entries()) {
      if (!list.some((e) => e.ts > hourCutoff)) ipWriteLog.delete(k);
    }
  }
}

async function checkAndRecordGameCooldown(env, clientIp, appId, now) {
  if (!clientIp || clientIp === "test-bypass") return null;
  const limitKey = await hashLimitKey(env.CODE_KEY || "coronas-community-v1", clientIp, appId);
  const memExp = cooldownMem.get(limitKey) ?? 0;
  if (memExp > now) throw new CommunityError("recent_game_report", 429);

  try {
    const row = await env.DB.prepare("SELECT expires FROM community_rate_limits WHERE key = ?").bind(limitKey).first();
    if (row && Number(row.expires) > now) {
      cooldownMem.set(limitKey, Number(row.expires));
      throw new CommunityError("recent_game_report", 429);
    }
  } catch (e) {
    if (e instanceof CommunityError) throw e;
    // Non-fatal if table not migrated yet; memory guard still protects the isolate.
  }
  return limitKey;
}

export async function communityBanner(rawAppId) {
  if (!/^\d{1,10}$/.test(String(rawAppId ?? ""))) throw new CommunityError("bad_app_id");
  const appId = parseInt(rawAppId, 10);
  if (appId < 1) throw new CommunityError("bad_app_id");
  try {
    const res = await fetch(`https://store.steampowered.com/api/appdetails?appids=${appId}&filters=basic`, {
      headers: { "User-Agent": "coronas-community/1.0" },
    });
    if (!res.ok) return null;
    const data = await res.json();
    const entry = data?.[String(appId)];
    const header = entry?.success ? entry?.data?.header_image : null;
    if (typeof header === "string" && /^https:\/\/[a-z0-9.-]*steamstatic\.com\//i.test(header)) {
      return header;
    }
    return null;
  } catch {
    return null;
  }
}

export class CommunityError extends Error {
  constructor(error, status = 400) {
    super(error);
    this.error = error;
    this.status = status;
  }
}

// ---- pure semver & scoring helpers ----

export function parseSemver(v) {
  if (typeof v !== "string") return null;
  const raw = v.trim();
  if (!raw) return null;
  const cleaned = raw.replace(/^[vV]/, "");
  const m = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/.exec(cleaned);
  if (!m) return null;
  return {
    major: parseInt(m[1], 10),
    minor: m[2] != null ? parseInt(m[2], 10) : 0,
    patch: m[3] != null ? parseInt(m[3], 10) : 0,
    prerelease: m[4] ?? "",
    raw,
  };
}

function comparePrerelease(a, b) {
  if (!a && !b) return 0;
  if (!a) return 1;    // release > prerelease
  if (!b) return -1;
  const pa = a.split(".");
  const pb = b.split(".");
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    if (i >= pa.length) return -1;
    if (i >= pb.length) return 1;
    const x = pa[i], y = pb[i];
    if (x === y) continue;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx && ny) return parseInt(x, 10) - parseInt(y, 10);
    if (nx) return -1;
    if (ny) return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

export function compareSemver(a, b) {
  const pa = typeof a === "object" && a !== null && "major" in a ? a : parseSemver(a);
  const pb = typeof b === "object" && b !== null && "major" in b ? b : parseSemver(b);
  if (pa && !pb) return 1;
  if (!pa && pb) return -1;
  if (!pa && !pb) {
    const sa = String(a ?? ""), sb = String(b ?? "");
    return sa === sb ? 0 : sa < sb ? -1 : 1;
  }
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  return comparePrerelease(pa.prerelease, pb.prerelease);
}

function safeParseJson(val) {
  if (!val) return null;
  if (typeof val === "object") return val;
  if (typeof val !== "string") return null;
  try { return JSON.parse(val); } catch { return null; }
}

function verdictFromScore(score) {
  if (score === null || score === undefined) return "unreported";
  if (score >= 75) return "verified";
  if (score >= 40) return "mixed";
  return "broken";
}

export function scoreGame(reports) {
  const list = Array.isArray(reports) ? reports : [];
  const versionBuckets = new Map();
  let refixReports = 0;

  let bsPerfect = 0;
  let bsIssues = 0;
  const bsCategoryCounts = new Map();
  const presetBuckets = new Map();

  for (const r of list) {
    if (!r || typeof r !== "object") continue;

    // Active ReFix reports: exclude refix_legacy (unsupported) and other emulators.
    const emulator = r.emulator ?? null;
    const isExcludedEmulator = emulator === "refix_legacy" || emulator === "other";
    const refixOutcome = r.refix_outcome ?? r.refixOutcome ?? null;
    if (!isExcludedEmulator && REFIX_OUTCOMES.has(refixOutcome)) {
      const rawVer = String(r.refix_version ?? r.refixVersion ?? "").trim();
      const verKey = rawVer || "unknown";
      let bucket = versionBuckets.get(verKey);
      if (!bucket) {
        bucket = { version: verKey, perfect: 0, issues: 0, broken: 0, total: 0 };
        versionBuckets.set(verKey, bucket);
      }
      bucket[refixOutcome] += 1;
      bucket.total += 1;
      refixReports += 1;

      const presetId = String(r.preset_id ?? r.presetId ?? "").trim();
      if (presetId) {
        const presetName = String(r.preset_name ?? r.presetName ?? presetId).trim();
        let pb = presetBuckets.get(presetId);
        if (!pb) {
          pb = { presetId, presetName, perfect: 0, issues: 0, broken: 0, total: 0 };
          presetBuckets.set(presetId, pb);
        }
        pb[refixOutcome] += 1;
        pb.total += 1;
      }
    }

    // BlueStar reports
    const bsOutcome = r.bluestar_outcome ?? r.bluestarOutcome ?? null;
    if (BLUESTAR_OUTCOMES.has(bsOutcome)) {
      if (bsOutcome === "perfect") bsPerfect += 1;
      else bsIssues += 1;

      if (bsOutcome === "issues") {
        const bsDetails = safeParseJson(r.bluestar_details_json ?? r.bluestar_details ?? r.bluestarDetails);
        const cats = Array.isArray(bsDetails?.categories) ? bsDetails.categories : [];
        for (const cat of cats) {
          if (typeof cat === "string" && cat.trim()) {
            const k = cat.trim();
            bsCategoryCounts.set(k, (bsCategoryCounts.get(k) ?? 0) + 1);
          }
        }
      }
    }
  }

  // Sort distinct ReFix versions descending by semver (latest first).
  const sortedBuckets = [...versionBuckets.values()].sort((a, b) => compareSemver(b.version, a.version));

  let weightedSum = 0;
  let weightTotal = 0;
  const versionBreakdown = sortedBuckets.map((b, rank) => {
    const weight = rank < RANK_WEIGHTS.length ? RANK_WEIGHTS[rank] : MIN_RANK_WEIGHT;
    const exactAvg = (b.perfect * OUTCOME_POINTS.perfect + b.issues * OUTCOME_POINTS.issues + b.broken * OUTCOME_POINTS.broken) / b.total;
    weightedSum += exactAvg * weight;
    weightTotal += weight;
    return {
      version: b.version,
      weight,
      score: Math.round(exactAvg),
      perfect: b.perfect,
      issues: b.issues,
      broken: b.broken,
      total: b.total,
    };
  });

  const refixScore = weightTotal > 0 ? Math.round(weightedSum / weightTotal) : null;
  const latestRefixVersion = versionBreakdown.length > 0 ? versionBreakdown[0].version : null;

  const recentlyFixed =
    versionBreakdown.length >= 2 &&
    versionBreakdown[0].score >= 75 &&
    versionBreakdown.slice(1).some((v) => v.score < 50);

  const bluestarReports = bsPerfect + bsIssues;
  const bluestarScore = bluestarReports > 0
    ? Math.round((bsPerfect * OUTCOME_POINTS.perfect + bsIssues * OUTCOME_POINTS.issues) / bluestarReports)
    : null;

  const topCategories = [...bsCategoryCounts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, 5)
    .map(([category, count]) => ({ category, count }));

  let score = null;
  if (refixScore !== null && bluestarScore !== null) {
    score = Math.round(refixScore * 0.85 + bluestarScore * 0.15);
  } else if (refixScore !== null) {
    score = refixScore;
  } else if (bluestarScore !== null) {
    score = bluestarScore;
  }

  const presetBreakdown = [...presetBuckets.values()]
    .map((pb) => ({
      presetId: pb.presetId,
      presetName: pb.presetName,
      score: Math.round((pb.perfect * OUTCOME_POINTS.perfect + pb.issues * OUTCOME_POINTS.issues + pb.broken * OUTCOME_POINTS.broken) / pb.total),
      perfect: pb.perfect,
      issues: pb.issues,
      broken: pb.broken,
      total: pb.total,
    }))
    .sort((a, b) => b.total - a.total || b.score - a.score);

  return {
    score,
    refixScore,
    bluestarScore,
    verdict: verdictFromScore(score),
    totalReports: list.length,
    refixReports,
    bluestarReports,
    recentlyFixed,
    latestRefixVersion,
    versionBreakdown,
    presetBreakdown,
    bluestarBreakdown: {
      perfect: bsPerfect,
      issues: bsIssues,
      total: bluestarReports,
      topCategories,
    },
  };
}

// ---- GitHub issue formatting ----

const SOURCE_LABELS = {
  own: "Own copy / Steam / Other launcher",
  bluestar_explore: "BlueStar Explore",
  bluestar_import: "BlueStar Import",
};

const EMULATOR_LABELS = {
  refix_mixed: "ReFix (Mixed: Online + LAN)",
  refix_lan: "ReFix (LAN)",
  refix_legacy: "ReFix Online Legacy (unsupported)",
  other: "Other emulator",
};

const REFIX_QUESTION_LABELS = [
  ["launch", "Game launch"],
  ["main_menu", "Main menu"],
  ["overlay", "ReFix overlay"],
  ["lobby", "Room / lobby creation"],
  ["lan_mp", "LAN multiplayer"],
  ["online_mp", "Online multiplayer"],
  ["achievements", "Achievements"],
  ["sync", "Profile & cloud sync"],
  ["performance", "Performance"],
];

const BLUESTAR_CATEGORY_LABELS = {
  depots_explore: "Depots / manifests (Explore)",
  download_install: "Download / installation",
  updates_version: "Updates / version detection",
  mod_manager: "Mod Manager",
  prerequisites: "Prerequisites (DirectX / VC++ / .NET)",
  deploy_launch: "ReFix deployment / launch",
  other_bluestar: "Other BlueStar issue",
};

function escCell(s) {
  return String(s ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

function sanitizeLogText(raw, budget) {
  const cleaned = String(raw ?? "")
    .replace(/\u0000/g, "")
    .replace(/[\x01-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    .replace(/```/g, "` ` `");
  if (cleaned.length <= budget) return { text: cleaned, truncated: false };
  return { text: cleaned.slice(0, budget) + "\n... [truncated]", truncated: true };
}

function renderLogsSection(logs) {
  if (!Array.isArray(logs) || logs.length === 0) return "";
  let remaining = MAX_TOTAL_LOG_CHARS;
  const blocks = [];
  for (const log of logs) {
    if (!log || typeof log !== "object") continue;
    const name = String(log.name ?? "attachment.log").replace(/[<>\r\n]/g, "").slice(0, 120) || "attachment.log";
    const content = typeof log.content === "string" ? log.content : "";
    if (!content.trim() || remaining <= 0) continue;
    const budget = Math.min(MAX_LOG_CHARS, remaining);
    const { text, truncated } = sanitizeLogText(content, budget);
    remaining -= text.length;
    const suffix = truncated ? " (truncated)" : "";
    blocks.push(`<details>\n<summary>${name}${suffix}</summary>\n\n\`\`\`text\n${text}\n\`\`\`\n\n</details>`);
  }
  return blocks.length ? `### Logs\n\n${blocks.join("\n\n")}\n` : "";
}

// A diagnostic answer only counts as a failure when it says something actually
// broke. "other" (e.g. "I haven't tested it", "Steam Cloud not supported") and
// unanswered checks are not failures and must not open a GitHub issue on their own.
const REFIX_FAILURE_VALUES = {
  launch: new Set(["no", "crashed"]),
  main_menu: new Set(["no", "crashed"]),
  overlay: new Set(["no", "crashed"]),
  lobby: new Set(["no", "crashed"]),
  lan_mp: new Set(["no", "crashed"]),
  online_mp: new Set(["no", "crashed"]),
  achievements: new Set(["no", "no_save"]),
  sync: new Set(["no", "cloud_failed"]),
  performance: new Set(["overlay_only", "game_only", "both"]),
};

function refixFailedChecks(details) {
  const rx = safeParseJson(details) ?? {};
  const answers = rx.answers ?? rx;
  const failed = [];
  for (const [key] of REFIX_QUESTION_LABELS) {
    const val = typeof answers[key] === "object" && answers[key] !== null ? answers[key].value : answers[key];
    if (val && REFIX_FAILURE_VALUES[key]?.has(val)) failed.push(key);
  }
  return failed;
}

function hasLogAttachment(details) {
  const parsed = safeParseJson(details) ?? {};
  return Array.isArray(parsed.logs) && parsed.logs.some((l) => l && typeof l.content === "string" && l.content.trim());
}

// An "issues"/"broken" report is only worth a GitHub issue when it names a real
// failure, describes the problem, or attaches a log. Otherwise it is a positive
// report with a suggestion and gets normalized to "perfect" so it neither opens
// an issue nor drags the compatibility score down.
export function refixReportIsActionable(details) {
  if (refixFailedChecks(details).length > 0) return true;
  const rx = safeParseJson(details) ?? {};
  const extra = String(rx.extra_comments ?? rx.extraComments ?? rx.comments ?? "").trim();
  return extra.length >= 20 || hasLogAttachment(details);
}

export function bluestarReportIsActionable(details) {
  const bs = safeParseJson(details) ?? {};
  const text = String(bs.details ?? bs.comments ?? "").trim();
  return text.length >= 20 || hasLogAttachment(details);
}

export function inferIssueCategory(report, targetRepo) {
  if (targetRepo === "BlueStar") {
    const bs = safeParseJson(report.bluestar_details ?? report.bluestar_details_json ?? report.bluestarDetails) ?? {};
    const cats = Array.isArray(bs.categories) ? bs.categories.filter((c) => typeof c === "string" && c.trim()) : [];
    return cats[0] ?? "other_bluestar";
  }
  const outcome = report.refix_outcome ?? report.refixOutcome;
  const failed = refixFailedChecks(report.refix_details ?? report.refix_details_json ?? report.refixDetails);
  if (failed.includes("launch") || failed.includes("main_menu")) return "crash-launch";
  if (failed.includes("overlay")) return "overlay";
  if (failed.includes("online_mp") || failed.includes("lan_mp") || failed.includes("lobby")) return "multiplayer";
  if (failed.includes("sync")) return "profile-sync";
  if (failed.includes("achievements")) return "achievements";
  if (failed.includes("performance")) return "performance";
  return outcome === "broken" ? "broken" : "compatibility";
}

export function buildIssueTitle(report, targetRepo) {
  const gameName = String(report.game_name ?? report.gameName ?? "Unknown game").trim().slice(0, 120);
  const appId = report.app_id ?? report.appId ?? "?";
  const category = inferIssueCategory(report, targetRepo);
  if (targetRepo === "BlueStar") {
    const label = BLUESTAR_CATEGORY_LABELS[category] ?? category;
    return `[Community] ${gameName} (${appId}) - BlueStar: ${label}`;
  }
  const outcome = report.refix_outcome ?? report.refixOutcome ?? "issues";
  const ver = report.refix_version ?? report.refixVersion;
  const verTag = ver ? ` [${ver}]` : "";
  return `[Community] ${gameName} (${appId}) - ${outcome}: ${category}${verTag}`;
}

export function formatGitHubIssue(report, targetRepo, crossLinkUrl = null) {
  const gameName = String(report.game_name ?? report.gameName ?? "Unknown game").trim();
  const appId = report.app_id ?? report.appId ?? "";
  const source = report.source ?? "";
  const platform = report.platform ?? "";
  const emulator = report.emulator ?? "";
  const emulatorOther = report.emulator_other ?? report.emulatorOther ?? "";
  const refixVersion = report.refix_version ?? report.refixVersion ?? "";
  const refixOutcome = report.refix_outcome ?? report.refixOutcome ?? "";
  const bluestarVersion = report.bluestar_version ?? report.bluestarVersion ?? "";
  const bluestarOutcome = report.bluestar_outcome ?? report.bluestarOutcome ?? "";
  const presetId = report.preset_id ?? report.presetId ?? "";
  const presetName = report.preset_name ?? report.presetName ?? "";
  const contactGithub = String(report.contact_github ?? report.contactGithub ?? "").replace(/^@/, "").trim();
  const contactEmail = String(report.contact_email ?? report.contactEmail ?? "").trim();

  const refixDetails = safeParseJson(report.refix_details ?? report.refix_details_json ?? report.refixDetails) ?? {};
  const bluestarDetails = safeParseJson(report.bluestar_details ?? report.bluestar_details_json ?? report.bluestarDetails) ?? {};

  const lines = [];
  lines.push(`## ${escCell(gameName)} (Steam AppID: \`${escCell(appId)}\`)`);
  lines.push("");
  lines.push("| Field | Value |");
  lines.push("| --- | --- |");
  lines.push(`| **Target Repo** | \`${escCell(targetRepo)}\` |`);
  lines.push(`| **Steam AppID** | \`${escCell(appId)}\` |`);
  if (source) lines.push(`| **Game Source** | ${escCell(SOURCE_LABELS[source] ?? source)} |`);
  if (platform) lines.push(`| **Platform / Store** | ${escCell(platform)} |`);
  if (emulator) {
    const emuLabel = emulator === "other" && emulatorOther
      ? `Other (${emulatorOther})`
      : (EMULATOR_LABELS[emulator] ?? emulator);
    lines.push(`| **Emulator** | ${escCell(emuLabel)} |`);
  }
  if (refixVersion) lines.push(`| **ReFix Version** | \`${escCell(refixVersion)}\` |`);
  if (targetRepo === "ReFix" && refixOutcome) lines.push(`| **ReFix Outcome** | \`${escCell(refixOutcome)}\` |`);
  if (bluestarVersion) lines.push(`| **BlueStar Version** | \`${escCell(bluestarVersion)}\` |`);
  if (presetId || presetName) {
    const presetDisplay = presetName && presetId && presetName !== presetId
      ? `${presetName} (\`${presetId}\`)`
      : (presetName || presetId);
    lines.push(`| **Curated Preset** | ${escCell(presetDisplay)} |`);
  }
  if (targetRepo === "BlueStar" && bluestarOutcome) lines.push(`| **BlueStar Outcome** | \`${escCell(bluestarOutcome)}\` |`);
  lines.push("");

  if (targetRepo === "ReFix") {
    const answers = refixDetails.answers ?? refixDetails;
    const rows = [];
    for (const [key, label] of REFIX_QUESTION_LABELS) {
      const entry = answers?.[key];
      if (entry == null || entry === "") continue;
      if (typeof entry === "object") {
        const val = entry.value ?? "";
        const comment = entry.comment ?? "";
        if (!val && !comment) continue;
        rows.push(`| ${label} | \`${escCell(val)}\` | ${escCell(comment)} |`);
      } else {
        const comment = answers?.[`${key}_comment`] ?? "";
        rows.push(`| ${label} | \`${escCell(entry)}\` | ${escCell(comment)} |`);
      }
    }
    if (rows.length) {
      lines.push("### ReFix Diagnostics");
      lines.push("");
      lines.push("| Check | Result | Notes |");
      lines.push("| --- | --- | --- |");
      lines.push(...rows);
      lines.push("");
    }

    const cloudService = refixDetails.cloud_service ?? refixDetails.cloudService ?? answers?.cloud_service ?? answers?.cloudService ?? "";
    const cloudProblem = refixDetails.cloud_problem ?? refixDetails.cloudProblem ?? answers?.cloud_problem ?? answers?.cloudProblem ?? "";
    if (cloudService || cloudProblem) {
      lines.push("### Cloud Sync Details");
      lines.push("");
      if (cloudService) lines.push(`- **Cloud service:** ${escCell(cloudService)}`);
      if (cloudProblem) lines.push(`- **Problem:** ${escCell(cloudProblem)}`);
      lines.push("");
    }

    const extraComments = String(refixDetails.extra_comments ?? refixDetails.extraComments ?? refixDetails.comments ?? "").trim();
    if (extraComments) {
      lines.push("### Additional Comments");
      lines.push("");
      lines.push(extraComments);
      lines.push("");
    }

    const logsBlock = renderLogsSection(refixDetails.logs);
    if (logsBlock) lines.push(logsBlock);

    if (Array.isArray(refixDetails.screenshots) && refixDetails.screenshots.length > 0) {
      lines.push(`> Screenshots noted by reporter (${refixDetails.screenshots.length}): ${refixDetails.screenshots.map((s) => `\`${escCell(typeof s === "string" ? s : s?.name)}\``).join(", ")}. Attach directly on GitHub if needed.`);
      lines.push("");
    }
  } else {
    const categories = Array.isArray(bluestarDetails.categories) ? bluestarDetails.categories : [];
    if (categories.length) {
      lines.push("### BlueStar Issue Categories");
      lines.push("");
      for (const cat of categories) {
        lines.push(`- ${BLUESTAR_CATEGORY_LABELS[cat] ?? escCell(cat)} (\`${escCell(cat)}\`)`);
      }
      lines.push("");
    }

    const modSubs = Array.isArray(bluestarDetails.mod_subcategories ?? bluestarDetails.modSubcategories)
      ? (bluestarDetails.mod_subcategories ?? bluestarDetails.modSubcategories)
      : [];
    if (modSubs.length) {
      lines.push("### Mod Manager Details");
      lines.push("");
      for (const sub of modSubs) lines.push(`- ${escCell(sub)}`);
      lines.push("");
    }

    const detailsText = String(bluestarDetails.details ?? bluestarDetails.comments ?? "").trim();
    if (detailsText) {
      lines.push("### Description");
      lines.push("");
      lines.push(detailsText);
      lines.push("");
    }

    const logsBlock = renderLogsSection(bluestarDetails.logs);
    if (logsBlock) lines.push(logsBlock);

    if (Array.isArray(bluestarDetails.screenshots) && bluestarDetails.screenshots.length > 0) {
      lines.push(`> Screenshots noted by reporter (${bluestarDetails.screenshots.length}): ${bluestarDetails.screenshots.map((s) => `\`${escCell(typeof s === "string" ? s : s?.name)}\``).join(", ")}. Attach directly on GitHub if needed.`);
      lines.push("");
    }
  }

  if (crossLinkUrl) {
    lines.push(`### Related Issue`);
    lines.push("");
    lines.push(`Companion report: ${crossLinkUrl}`);
    lines.push("");
  }

  lines.push("---");
  const footerParts = ["Submitted via Corøna's Studios Community Compatibility."];
  if (contactGithub && GITHUB_HANDLE_RE.test(contactGithub)) {
    footerParts.push(`Reported by @${contactGithub}.`);
  }
  if (contactEmail) {
    footerParts.push("Reporter provided a private email address (stored privately, omitted from public issue).");
  }
  lines.push(footerParts.join(" "));

  return lines.join("\n").trim() + "\n";
}

// ---- Validation ----

function stripLogsForStorage(details) {
  if (!details || typeof details !== "object") return null;
  const clone = { ...details };
  if (Array.isArray(clone.logs)) {
    clone.logs = clone.logs
      .filter((l) => l && typeof l === "object")
      .slice(0, 10)
      .map((l) => ({
        name: String(l.name ?? "log.txt").slice(0, 120),
        size: typeof l.content === "string" ? l.content.length : Number(l.size) || 0,
      }));
  }
  const serialized = JSON.stringify(clone);
  if (serialized.length <= MAX_D1_DETAILS_CHARS) return serialized;
  return JSON.stringify({ truncated: true, categories: Array.isArray(clone.categories) ? clone.categories.slice(0, 10) : undefined });
}

export function validateReportPayload(body) {
  if (!body || typeof body !== "object") throw new CommunityError("bad_request");

  // Silent bot honeypot: real users never fill hidden trap fields.
  const trap = body._hp ?? body.website ?? "";
  if (typeof trap === "string" && trap.trim() !== "") throw new CommunityError("bad_request");

  const rawAppId = body.app_id ?? body.appId;
  const app_id = typeof rawAppId === "number" ? rawAppId : parseInt(String(rawAppId ?? ""), 10);
  if (!Number.isInteger(app_id) || app_id < 1 || app_id > 99999999) throw new CommunityError("bad_app_id");

  const game_name = String(body.game_name ?? body.gameName ?? "").trim().slice(0, 200);
  if (!game_name) throw new CommunityError("bad_game_name");

  const source = String(body.source ?? "").trim();
  if (!SOURCES.has(source)) throw new CommunityError("bad_source");

  const platform = body.platform == null ? null : (String(body.platform).trim().slice(0, 64) || null);

  const emulator = String(body.emulator ?? "").trim();
  if (!EMULATORS.has(emulator)) throw new CommunityError("bad_emulator");

  const emulator_other = (body.emulator_other ?? body.emulatorOther) == null
    ? null
    : (String(body.emulator_other ?? body.emulatorOther).trim().slice(0, 100) || null);

  const refix_version = (body.refix_version ?? body.refixVersion) == null
    ? null
    : (String(body.refix_version ?? body.refixVersion).trim().slice(0, 40) || null);

  const rawRefixOutcome = body.refix_outcome ?? body.refixOutcome ?? null;
  let refix_outcome = rawRefixOutcome === "" || rawRefixOutcome == null ? null : String(rawRefixOutcome).trim();
  if (refix_outcome !== null && !REFIX_OUTCOMES.has(refix_outcome)) throw new CommunityError("bad_refix_outcome");

  const bluestar_version = (body.bluestar_version ?? body.bluestarVersion) == null
    ? null
    : (String(body.bluestar_version ?? body.bluestarVersion).trim().slice(0, 40) || null);

  const rawBsOutcome = body.bluestar_outcome ?? body.bluestarOutcome ?? null;
  let bluestar_outcome = rawBsOutcome === "" || rawBsOutcome == null ? null : String(rawBsOutcome).trim();
  if (bluestar_outcome !== null && !BLUESTAR_OUTCOMES.has(bluestar_outcome)) throw new CommunityError("bad_bluestar_outcome");

  if (ACTIVE_REFIX_EMULATORS.has(emulator) && !refix_outcome && !bluestar_outcome) {
    throw new CommunityError("missing_outcome");
  }

  let rating = null;
  if (body.rating !== undefined && body.rating !== null && body.rating !== "") {
    const r = Number(body.rating);
    if (!Number.isInteger(r) || r < 1 || r > 5) throw new CommunityError("bad_rating");
    rating = r;
  }

  const suggestion = body.suggestion == null ? null : (String(body.suggestion).trim().slice(0, 2000) || null);

  let contact_github = null;
  const rawGh = body.contact_github ?? body.contactGithub;
  if (rawGh != null && String(rawGh).trim() !== "") {
    const cleaned = String(rawGh).trim().replace(/^@/, "");
    if (!GITHUB_HANDLE_RE.test(cleaned)) throw new CommunityError("bad_github_handle");
    contact_github = cleaned;
  }

  let contact_email = null;
  const rawEmail = body.contact_email ?? body.contactEmail;
  if (rawEmail != null && String(rawEmail).trim() !== "") {
    const cleaned = String(rawEmail).trim().slice(0, 200);
    if (!EMAIL_RE.test(cleaned)) throw new CommunityError("bad_email");
    contact_email = cleaned;
  }

  const att = body.attachments && typeof body.attachments === "object" ? body.attachments : null;
  let refix_details = body.refix_details ?? body.refixDetails ?? null;
  let bluestar_details = body.bluestar_details ?? body.bluestarDetails ?? null;
  if (att) {
    if (att.refixLogs || att.refixScreenshots) {
      refix_details = { ...(refix_details && typeof refix_details === "object" ? refix_details : {}) };
      if (Array.isArray(att.refixLogs) && !refix_details.logs) refix_details.logs = att.refixLogs;
      if (Array.isArray(att.refixScreenshots) && !refix_details.screenshots) refix_details.screenshots = att.refixScreenshots;
    }
    if (att.bluestarLogs || att.bluestarScreenshots) {
      bluestar_details = { ...(bluestar_details && typeof bluestar_details === "object" ? bluestar_details : {}) };
      if (Array.isArray(att.bluestarLogs) && !bluestar_details.logs) bluestar_details.logs = att.bluestarLogs;
      if (Array.isArray(att.bluestarScreenshots) && !bluestar_details.screenshots) bluestar_details.screenshots = att.bluestarScreenshots;
    }
  }

  const preset_id = (body.preset_id ?? body.presetId) == null
    ? null
    : (String(body.preset_id ?? body.presetId).trim().slice(0, 80) || null);
  const preset_name = (body.preset_name ?? body.presetName) == null
    ? null
    : (String(body.preset_name ?? body.presetName).trim().slice(0, 160) || null);

  // Gate GitHub issue creation (and the score) on actionable detail: an
  // "issues"/"broken" outcome whose diagnostics all pass, were not tested, or
  // only carry a suggestion is a positive report, not a bug.
  if ((refix_outcome === "issues" || refix_outcome === "broken") && !refixReportIsActionable(refix_details)) {
    refix_outcome = "perfect";
  }
  if (bluestar_outcome === "issues" && !bluestarReportIsActionable(bluestar_details)) {
    bluestar_outcome = "perfect";
  }

  const lang = String(body.lang ?? "").toLowerCase().startsWith("es") ? "es" : "en";

  return {
    app_id,
    game_name,
    lang,
    source,
    platform,
    emulator,
    emulator_other,
    refix_version,
    refix_outcome,
    refix_details,
    refix_details_json: stripLogsForStorage(refix_details),
    bluestar_version,
    bluestar_outcome,
    bluestar_details,
    bluestar_details_json: stripLogsForStorage(bluestar_details),
    preset_id,
    preset_name,
    rating,
    suggestion,
    contact_github,
    contact_email,
  };
}

// ---- GitHub REST API ----

async function createGitHubIssue(env, token, repo, { title, body, labels }) {
  const owner = env.ADMIN_LOGIN || "Coronitaa";
  const url = `https://api.github.com/repos/${owner}/${repo}/issues`;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "coronas-community",
    "Content-Type": "application/json",
    "X-GitHub-Api-Version": "2022-11-28",
  };

  let res = await fetch(url, { method: "POST", headers, body: JSON.stringify({ title, body, labels }) });
  if (res.status === 422 && labels.length > 1) {
    res = await fetch(url, { method: "POST", headers, body: JSON.stringify({ title, body, labels: ["community-report"] }) });
  }
  if (!res.ok) return null;
  const data = await res.json();
  if (!data?.html_url || !data?.number) return null;
  return { number: data.number, url: data.html_url, title: data.title ?? title };
}

function buildPrefilledTemplate(env, repo, report, crossLinkUrl = null) {
  const owner = env.ADMIN_LOGIN || "Coronitaa";
  const title = buildIssueTitle(report, repo);
  const body = formatGitHubIssue(report, repo, crossLinkUrl);
  const category = inferIssueCategory(report, repo);
  const labels = ["community-report"];
  const params = new URLSearchParams({
    title,
    body: body.slice(0, 6000),
    labels: labels.join(","),
  });
  return {
    repo: `${owner}/${repo}`,
    title,
    body,
    labels,
    category,
    newIssueUrl: `https://github.com/${owner}/${repo}/issues/new?${params.toString()}`,
  };
}

// ---- HTTP handlers ----

export async function communitySummary(env, now) {
  const nowMs = Date.now();
  if (summaryCache && summaryCache.expiresMs > nowMs) {
    return summaryCache.data;
  }

  // Fast O(games) path: read pre-aggregated rows from community_game_stats.
  let statsRows = null;
  try {
    statsRows = (await env.DB.prepare(
      "SELECT app_id, game_name, last_reported, total_reports, summary_json FROM community_game_stats ORDER BY total_reports DESC, last_reported DESC"
    ).all()).results ?? [];
  } catch {
    statsRows = null;
  }

  const games = {};
  const list = [];
  let totalReports = 0;

  if (statsRows && statsRows.length > 0) {
    for (const r of statsRows) {
      const scored = safeParseJson(r.summary_json);
      if (!scored) continue;
      const item = {
        appId: r.app_id,
        gameName: r.game_name,
        lastReported: r.last_reported,
        ...scored,
      };
      games[String(r.app_id)] = item;
      list.push(item);
      totalReports += Number(r.total_reports) || Number(scored.totalReports) || 0;
    }
  } else {
    // Fallback for fresh/migrating DBs where community_game_stats has not been populated yet.
    const rows = (await env.DB.prepare(
      "SELECT app_id, game_name, created, emulator, refix_version, refix_outcome, bluestar_version, bluestar_outcome, bluestar_details_json, preset_id, preset_name " +
      "FROM community_reports ORDER BY created DESC LIMIT 5000"
    ).all()).results ?? [];

    const byApp = new Map();
    for (const r of rows) {
      let entry = byApp.get(r.app_id);
      if (!entry) {
        entry = { appId: r.app_id, gameName: r.game_name, lastReported: r.created, rows: [] };
        byApp.set(r.app_id, entry);
      }
      if (!entry.gameName && r.game_name) entry.gameName = r.game_name;
      if (r.created > entry.lastReported) entry.lastReported = r.created;
      entry.rows.push(r);
    }

    for (const [appId, entry] of byApp.entries()) {
      const scored = scoreGame(entry.rows);
      const item = {
        appId,
        gameName: entry.gameName,
        lastReported: entry.lastReported,
        ...scored,
      };
      games[String(appId)] = item;
      list.push(item);
    }
    totalReports = rows.length;
  }

  // IDs only: the full objects already live in `games` (avoids duplicating the payload).
  const recentlyFixed = list
    .filter((g) => g.recentlyFixed)
    .sort((a, b) => b.lastReported - a.lastReported)
    .slice(0, 24)
    .map((g) => g.appId);

  const result = {
    updatedAt: now,
    games,
    recentlyFixed,
    totalReports,
  };
  summaryCache = { expiresMs: nowMs + SUMMARY_CACHE_TTL_MS, data: result };
  return result;
}

// Publish the summary as a static file on GitHub Pages so normal page views
// cost zero Worker requests. Best-effort: the frontend falls back to the
// Worker endpoint when the snapshot is missing or older than a day.
async function recordSnapshotResult(env, now, result) {
  try {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS worker_meta (key TEXT PRIMARY KEY, value TEXT)").run();
    await env.DB.prepare("INSERT INTO worker_meta (key, value) VALUES ('snapshot_last', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .bind(JSON.stringify({ at: now, ...result })).run();
  } catch {}
  return result;
}

export async function snapshotStatus(env) {
  try {
    const row = await env.DB.prepare("SELECT value FROM worker_meta WHERE key = 'snapshot_last'").first();
    return row ? JSON.parse(row.value) : { ok: false, reason: "never_attempted" };
  } catch { return { ok: false, reason: "never_attempted" }; }
}

export async function publishSummarySnapshot(env, now) {
  const token = await getGitHubToken(env).catch(() => null);
  if (!token) return recordSnapshotResult(env, now, { ok: false, reason: "no_token" });
  const owner = env.ADMIN_LOGIN || "Coronitaa";
  const api = `https://api.github.com/repos/${owner}/${owner}.github.io/contents/community/summary.json`;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "refix-blu-worker",
  };
  clearCommunityCaches();
  const summary = await communitySummary(env, now);
  const body = JSON.stringify({ ...summary, generatedAt: now });
  const bytes = new TextEncoder().encode(body);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
  const getRes = await fetch(`${api}?ref=main`, { headers }).catch(() => null);
  const sha = getRes?.ok ? (await getRes.json().catch(() => null))?.sha : undefined;
  const putRes = await fetch(api, {
    method: "PUT",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({
      message: "chore(community): update summary snapshot",
      content: btoa(bin),
      branch: "main",
      ...(sha && { sha }),
    }),
  }).catch(() => null);
  const errBody = putRes && !putRes.ok ? await putRes.json().catch(() => null) : null;
  return recordSnapshotResult(env, now, {
    ok: Boolean(putRes?.ok),
    status: putRes?.status ?? 0,
    ...(errBody?.message && { message: String(errBody.message).slice(0, 200) }),
  });
}

export async function communityGame(env, rawAppId) {
  if (!/^\d{1,10}$/.test(String(rawAppId ?? ""))) throw new CommunityError("bad_app_id");
  const appId = parseInt(rawAppId, 10);
  if (appId < 1) throw new CommunityError("bad_app_id");

  const nowMs = Date.now();
  const cached = gameCache.get(appId);
  if (cached && cached.expiresMs > nowMs) return cached.data;

  // Fast path: pre-aggregated stats row + only the 25 recent reports shown in the UI.
  // Falls back to scoring up to 500 rows when stats have not been populated yet.
  const [statsRow, recentRows, issues] = await Promise.all([
    env.DB.prepare("SELECT game_name, summary_json FROM community_game_stats WHERE app_id = ?")
      .bind(appId).first().catch(() => null),
    env.DB.prepare(
      "SELECT id, app_id, game_name, created, source, platform, emulator, emulator_other, refix_version, refix_outcome, " +
      "bluestar_version, bluestar_outcome, bluestar_details_json, preset_id, preset_name, rating, contact_github, refix_issue_url, bluestar_issue_url " +
      "FROM community_reports WHERE app_id = ? ORDER BY created DESC LIMIT 25"
    ).bind(appId).all().then((r) => r.results ?? []),
    env.DB.prepare(
      "SELECT id, app_id, repo, issue_number, issue_url, title, category, state, created, report_id " +
      "FROM community_issues WHERE app_id = ? ORDER BY created DESC LIMIT 50"
    ).bind(appId).all().then((r) => r.results ?? []),
  ]);

  let rows = recentRows;
  let summary = statsRow ? safeParseJson(statsRow.summary_json) : null;
  if (!summary) {
    rows = (await env.DB.prepare(
      "SELECT id, app_id, game_name, created, source, platform, emulator, emulator_other, refix_version, refix_outcome, " +
      "bluestar_version, bluestar_outcome, bluestar_details_json, preset_id, preset_name, rating, contact_github, refix_issue_url, bluestar_issue_url " +
      "FROM community_reports WHERE app_id = ? ORDER BY created DESC LIMIT 500"
    ).bind(appId).all()).results ?? [];
    summary = scoreGame(rows);
  }
  const gameName = statsRow?.game_name ?? rows[0]?.game_name ?? null;

  const issuesByRepo = { ReFix: [], BlueStar: [] };
  const issuesByCategory = {};
  for (const iss of issues) {
    if (iss.repo === "ReFix") issuesByRepo.ReFix.push(iss);
    else if (iss.repo === "BlueStar") issuesByRepo.BlueStar.push(iss);
    const key = `${iss.repo}:${iss.category}`;
    if (!issuesByCategory[key]) issuesByCategory[key] = [];
    issuesByCategory[key].push(iss);
  }

  // Strictly anonymized: never return contact_email.
  const recentReports = rows.slice(0, 25).map((r) => ({
    id: r.id,
    created: r.created,
    source: r.source,
    platform: r.platform,
    emulator: r.emulator,
    emulator_other: r.emulator_other,
    refix_version: r.refix_version,
    refix_outcome: r.refix_outcome,
    bluestar_version: r.bluestar_version,
    bluestar_outcome: r.bluestar_outcome,
    preset_id: r.preset_id ?? null,
    preset_name: r.preset_name ?? null,
    rating: r.rating,
    contact_github: r.contact_github,
    refix_issue_url: r.refix_issue_url,
    bluestar_issue_url: r.bluestar_issue_url,
  }));

  const result = {
    appId,
    gameName,
    summary,
    issues,
    issuesByRepo,
    issuesByCategory,
    recentReports,
  };
  if (gameCache.size > 500) gameCache.clear();
  gameCache.set(appId, { expiresMs: nowMs + GAME_CACHE_TTL_MS, data: result });
  return result;
}

export async function communityReport(env, body, now, clientIp = null) {
  const data = validateReportPayload(body);
  const cooldownKey = await checkAndRecordGameCooldown(env, clientIp, data.app_id, now);
  checkWriteThrottle(clientIp, data.app_id, now);
  const id = crypto.randomUUID();

  const needsRefixIssue =
    (data.refix_outcome === "issues" || data.refix_outcome === "broken") &&
    ACTIVE_REFIX_EMULATORS.has(data.emulator);
  const needsBluestarIssue = data.bluestar_outcome === "issues";

  let refixIssue = null;
  let bluestarIssue = null;
  let issueWarning = null;
  let issueTemplates = null;

  let refixMd = null;
  let bluestarMd = null;
  if (needsRefixIssue || needsBluestarIssue) {
    const token = await getGitHubToken(env);
    if (!token) {
      issueWarning = "github_token_unconfigured";
      issueTemplates = {
        refix: needsRefixIssue ? buildPrefilledTemplate(env, "ReFix", data) : null,
        bluestar: needsBluestarIssue ? buildPrefilledTemplate(env, "BlueStar", data) : null,
      };
    } else {
      let apiFailed = false;
      if (needsRefixIssue) {
        const category = inferIssueCategory(data, "ReFix");
        const title = buildIssueTitle(data, "ReFix");
        refixMd = formatGitHubIssue(data, "ReFix", null);
        const created = await createGitHubIssue(env, token, "ReFix", { title, body: refixMd, labels: ["community-report", category] }).catch(() => null);
        if (created) refixIssue = { ...created, category };
        else apiFailed = true;
      }
      if (needsBluestarIssue) {
        const category = inferIssueCategory(data, "BlueStar");
        const title = buildIssueTitle(data, "BlueStar");
        bluestarMd = formatGitHubIssue(data, "BlueStar", refixIssue?.url ?? null);
        const created = await createGitHubIssue(env, token, "BlueStar", { title, body: bluestarMd, labels: ["community-report", category] }).catch(() => null);
        if (created) bluestarIssue = { ...created, category };
        else apiFailed = true;
      }
      if (apiFailed) {
        issueWarning = "github_api_error";
        issueTemplates = {
          refix: needsRefixIssue && !refixIssue ? buildPrefilledTemplate(env, "ReFix", data) : null,
          bluestar: needsBluestarIssue && !bluestarIssue ? buildPrefilledTemplate(env, "BlueStar", data, refixIssue?.url ?? null) : null,
        };
      }
    }
  }

  const stmts = [
    env.DB.prepare(
      "INSERT INTO community_reports (" +
      "id, app_id, game_name, created, source, platform, emulator, emulator_other, " +
      "refix_version, refix_outcome, refix_details_json, bluestar_version, bluestar_outcome, bluestar_details_json, " +
      "preset_id, preset_name, rating, suggestion, contact_github, contact_email, refix_issue_url, bluestar_issue_url" +
      ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).bind(
      id, data.app_id, data.game_name, now, data.source, data.platform, data.emulator, data.emulator_other,
      data.refix_version, data.refix_outcome, data.refix_details_json, data.bluestar_version, data.bluestar_outcome, data.bluestar_details_json,
      data.preset_id, data.preset_name, data.rating, data.suggestion, data.contact_github, data.contact_email, refixIssue?.url ?? null, bluestarIssue?.url ?? null
    ),
  ];

  if (refixIssue) {
    stmts.push(
      env.DB.prepare(
        "INSERT INTO community_issues (app_id, repo, issue_number, issue_url, title, category, state, created, report_id) " +
        "VALUES (?, 'ReFix', ?, ?, ?, ?, 'open', ?, ?)"
      ).bind(data.app_id, refixIssue.number, refixIssue.url, refixIssue.title, refixIssue.category, now, id)
    );
  }
  if (bluestarIssue) {
    stmts.push(
      env.DB.prepare(
        "INSERT INTO community_issues (app_id, repo, issue_number, issue_url, title, category, state, created, report_id) " +
        "VALUES (?, 'BlueStar', ?, ?, ?, ?, 'open', ?, ?)"
      ).bind(data.app_id, bluestarIssue.number, bluestarIssue.url, bluestarIssue.title, bluestarIssue.category, now, id)
    );
  }

  await env.DB.batch(stmts);

  const rows = (await env.DB.prepare(
    "SELECT emulator, refix_version, refix_outcome, bluestar_version, bluestar_outcome, bluestar_details_json, preset_id, preset_name " +
    "FROM community_reports WHERE app_id = ? ORDER BY created DESC LIMIT 500"
  ).bind(data.app_id).all()).results ?? [];
  const summary = scoreGame(rows);

  // Upsert pre-aggregated per-game stats row so future /community/summary reads stay O(games).
  try {
    await env.DB.prepare(
      "INSERT INTO community_game_stats (app_id, game_name, last_reported, total_reports, summary_json, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(app_id) DO UPDATE SET game_name = excluded.game_name, last_reported = excluded.last_reported, " +
      "total_reports = excluded.total_reports, summary_json = excluded.summary_json, updated_at = excluded.updated_at"
    ).bind(data.app_id, data.game_name, now, summary.totalReports, JSON.stringify(summary), now).run();
  } catch {
    // Non-fatal if pre-aggregated table has not been migrated yet.
  }

  // Record 6-hour per-game per-IP cooldown in D1 + isolate memory and prune expired entries.
  if (cooldownKey) {
    const exp = now + GAME_COOLDOWN_SEC;
    cooldownMem.set(cooldownKey, exp);
    try {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM community_rate_limits WHERE expires <= ?").bind(now),
        env.DB.prepare(
          "INSERT INTO community_rate_limits (key, expires) VALUES (?, ?) " +
          "ON CONFLICT(key) DO UPDATE SET expires = excluded.expires"
        ).bind(cooldownKey, exp),
      ]);
    } catch {
      // Non-fatal if table not migrated yet.
    }
  }

  clearCommunityCaches(data.app_id);

  // Send polite confirmation email with a copy of the created issue(s) if reporter provided an email.
  if (data.contact_email) {
    if (refixIssue && refixMd) {
      await sendIssueCreatedEmail(env, {
        to: data.contact_email,
        repo: "ReFix",
        issueNumber: refixIssue.number,
        issueUrl: refixIssue.url,
        gameName: data.game_name,
        issueBody: refixMd,
        lang: data.lang,
      });
    }
    if (bluestarIssue && bluestarMd) {
      await sendIssueCreatedEmail(env, {
        to: data.contact_email,
        repo: "BlueStar",
        issueNumber: bluestarIssue.number,
        issueUrl: bluestarIssue.url,
        gameName: data.game_name,
        issueBody: bluestarMd,
        lang: data.lang,
      });
    }
  }

  return {
    ok: true,
    id,
    appId: data.app_id,
    issues: {
      refix: refixIssue,
      bluestar: bluestarIssue,
    },
    ...(issueWarning ? { issueWarning, issueTemplates } : {}),
    summary,
  };
}


// ---- Admin moderation handlers (requireAdmin enforced by worker.js) ----

export async function adminCommunityStats(env, now) {
  const one = async (sql, ...a) => (await env.DB.prepare(sql).bind(...a).first()) ?? {};
  const totalReports = Number((await one("SELECT COUNT(*) n FROM community_reports")).n ?? 0);
  const uniqueGames = Number((await one("SELECT COUNT(DISTINCT app_id) n FROM community_reports")).n ?? 0);
  const totalIssues = Number((await one("SELECT COUNT(*) n FROM community_issues")).n ?? 0);
  const openIssues = Number((await one("SELECT COUNT(*) n FROM community_issues WHERE state = 'open'")).n ?? 0);
  const suggestionsCount = Number((await one("SELECT COUNT(*) n FROM community_reports WHERE suggestion IS NOT NULL AND TRIM(suggestion) != ''")).n ?? 0);
  const ratingRow = await one("SELECT AVG(rating) avg, COUNT(rating) cnt FROM community_reports WHERE rating IS NOT NULL");
  let activeCooldowns = 0;
  try {
    activeCooldowns = Number((await one("SELECT COUNT(*) n FROM community_rate_limits WHERE expires > ?", now)).n ?? 0);
  } catch { /* ignore if not migrated */ }
  return {
    totalReports,
    uniqueGames,
    totalIssues,
    openIssues,
    suggestionsCount,
    avgRating: ratingRow.cnt ? Math.round(Number(ratingRow.avg) * 10) / 10 : null,
    ratingCount: Number(ratingRow.cnt ?? 0),
    activeCooldowns,
  };
}

export async function adminCommunityReports(env, url) {
  const q = (url.searchParams.get("q") ?? "").trim().slice(0, 100);
  const outcome = (url.searchParams.get("outcome") ?? "").trim();
  const emulator = (url.searchParams.get("emulator") ?? "").trim();
  const source = (url.searchParams.get("source") ?? "").trim();
  const hasIssue = url.searchParams.get("hasIssue") === "1";
  const hasSuggestion = url.searchParams.get("hasSuggestion") === "1";
  const limit = Math.min(Math.max(parseInt(url.searchParams.get("limit") ?? "40", 10) || 40, 1), 100);
  const offset = Math.max(parseInt(url.searchParams.get("offset") ?? "0", 10) || 0, 0);

  const where = [];
  const params = [];
  if (q) {
    const like = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
    where.push("(game_name LIKE ? ESCAPE '\\' OR CAST(app_id AS TEXT) LIKE ? ESCAPE '\\' OR COALESCE(contact_github, '') LIKE ? ESCAPE '\\' OR COALESCE(contact_email, '') LIKE ? ESCAPE '\\' OR COALESCE(preset_name, '') LIKE ? ESCAPE '\\')");
    params.push(like, like, like, like, like);
  }
  if (REFIX_OUTCOMES.has(outcome)) {
    where.push("refix_outcome = ?");
    params.push(outcome);
  } else if (outcome === "bs_issues") {
    where.push("bluestar_outcome = 'issues'");
  }
  if (EMULATORS.has(emulator)) {
    where.push("emulator = ?");
    params.push(emulator);
  }
  if (SOURCES.has(source)) {
    where.push("source = ?");
    params.push(source);
  }
  if (hasIssue) {
    where.push("(refix_issue_url IS NOT NULL OR bluestar_issue_url IS NOT NULL)");
  }
  if (hasSuggestion) {
    where.push("(suggestion IS NOT NULL AND TRIM(suggestion) != '')");
  }

  const clause = where.length ? "WHERE " + where.join(" AND ") : "";
  const rows = (await env.DB.prepare(
    `SELECT * FROM community_reports ${clause} ORDER BY created DESC LIMIT ? OFFSET ?`
  ).bind(...params, limit + 1, offset).all()).results ?? [];

  const page = rows.slice(0, limit);
  const reportIds = page.map((r) => r.id);
  const issuesByReport = new Map();
  if (reportIds.length) {
    const placeholders = reportIds.map(() => "?").join(",");
    const issRows = (await env.DB.prepare(
      `SELECT id, app_id, repo, issue_number, issue_url, title, category, state, created, report_id FROM community_issues WHERE report_id IN (${placeholders})`
    ).bind(...reportIds).all()).results ?? [];
    for (const iss of issRows) {
      if (!issuesByReport.has(iss.report_id)) issuesByReport.set(iss.report_id, []);
      issuesByReport.get(iss.report_id).push(iss);
    }
  }

  const items = page.map((r) => ({
    ...r,
    refix_details: safeParseJson(r.refix_details_json),
    bluestar_details: safeParseJson(r.bluestar_details_json),
    issues: issuesByReport.get(r.id) ?? [],
  }));

  return {
    items,
    hasMore: rows.length > limit,
    nextOffset: rows.length > limit ? offset + limit : null,
  };
}

export async function adminDeleteReport(env, reportId, now) {
  const existing = await env.DB.prepare("SELECT app_id, game_name FROM community_reports WHERE id = ?").bind(reportId).first();
  if (!existing) throw new CommunityError("not_found", 404);
  const appId = existing.app_id;

  await env.DB.batch([
    env.DB.prepare("DELETE FROM community_issues WHERE report_id = ?").bind(reportId),
    env.DB.prepare("DELETE FROM community_reports WHERE id = ?").bind(reportId),
  ]);

  const remaining = (await env.DB.prepare(
    "SELECT game_name, created, emulator, refix_version, refix_outcome, bluestar_version, bluestar_outcome, bluestar_details_json, preset_id, preset_name " +
    "FROM community_reports WHERE app_id = ? ORDER BY created DESC LIMIT 500"
  ).bind(appId).all()).results ?? [];

  try {
    if (!remaining.length) {
      await env.DB.prepare("DELETE FROM community_game_stats WHERE app_id = ?").bind(appId).run();
    } else {
      const summary = scoreGame(remaining);
      const lastReported = remaining[0].created ?? now;
      const gameName = remaining[0].game_name || existing.game_name;
      await env.DB.prepare(
        "INSERT INTO community_game_stats (app_id, game_name, last_reported, total_reports, summary_json, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(app_id) DO UPDATE SET game_name = excluded.game_name, last_reported = excluded.last_reported, " +
        "total_reports = excluded.total_reports, summary_json = excluded.summary_json, updated_at = excluded.updated_at"
      ).bind(appId, gameName, lastReported, summary.totalReports, JSON.stringify(summary), now).run();
    }
  } catch { /* ignore if stats table missing */ }

  clearCommunityCaches(appId);
  return { ok: true, appId };
}

export async function adminSetIssueState(env, issueId, body) {
  const state = body?.state === "closed" ? "closed" : body?.state === "open" ? "open" : null;
  if (!state) throw new CommunityError("bad_request");
  const existing = await env.DB.prepare("SELECT app_id FROM community_issues WHERE id = ?").bind(issueId).first();
  if (!existing) throw new CommunityError("not_found", 404);
  await env.DB.prepare("UPDATE community_issues SET state = ? WHERE id = ?").bind(state, issueId).run();
  clearCommunityCaches(existing.app_id);
  return { ok: true, id: issueId, state, appId: existing.app_id };
}

export async function adminClearCooldowns(env) {
  cooldownMem.clear();
  try {
    await env.DB.prepare("DELETE FROM community_rate_limits").run();
  } catch { /* ignore */ }
  return { ok: true };
}

const REVIEW_STATUSES = new Set(["pending", "approved", "dismissed"]);

export async function adminCommunityReviews(env, url, now) {
  const q = (url.searchParams.get("q") ?? "").trim().slice(0, 100);
  const status = (url.searchParams.get("status") ?? "").trim();
  const period = (url.searchParams.get("period") ?? "").trim();
  const ratingFilter = parseInt(url.searchParams.get("rating") ?? "", 10);
  const limit = Math.min(Math.max(parseInt(url.searchParams.get("limit") ?? "60", 10) || 60, 1), 150);
  const offset = Math.max(parseInt(url.searchParams.get("offset") ?? "0", 10) || 0, 0);

  // Compute time-window satisfaction averages (app satisfaction, independent of game outcome).
  const avgQuery = async (sinceSec) => {
    const sql = sinceSec > 0
      ? "SELECT AVG(rating) avg, COUNT(rating) cnt FROM community_reports WHERE rating IS NOT NULL AND created >= ?"
      : "SELECT AVG(rating) avg, COUNT(rating) cnt FROM community_reports WHERE rating IS NOT NULL";
    const row = sinceSec > 0
      ? await env.DB.prepare(sql).bind(sinceSec).first()
      : await env.DB.prepare(sql).first();
    return {
      avg: row?.cnt ? Math.round(Number(row.avg) * 100) / 100 : null,
      count: Number(row?.cnt ?? 0),
    };
  };

  const pendingRow = await env.DB.prepare(
    "SELECT COUNT(*) n FROM community_reports WHERE (rating IS NOT NULL OR (suggestion IS NOT NULL AND TRIM(suggestion) != '')) AND COALESCE(review_status, 'pending') = 'pending'"
  ).first();

  const [overall, recent7d, month30d, quarter90d, year365d] = await Promise.all([
    avgQuery(0),
    avgQuery(now - 7 * 86400),
    avgQuery(now - 30 * 86400),
    avgQuery(now - 90 * 86400),
    avgQuery(now - 365 * 86400),
  ]);

  const where = ["(rating IS NOT NULL OR (suggestion IS NOT NULL AND TRIM(suggestion) != ''))"];
  const params = [];
  if (REVIEW_STATUSES.has(status)) {
    where.push("COALESCE(review_status, 'pending') = ?");
    params.push(status);
  }
  const periodDays = { "7d": 7, "30d": 30, "90d": 90, "365d": 365 }[period];
  if (periodDays) {
    where.push("created >= ?");
    params.push(now - periodDays * 86400);
  }
  if (Number.isInteger(ratingFilter) && ratingFilter >= 1 && ratingFilter <= 5) {
    where.push("rating = ?");
    params.push(ratingFilter);
  }
  if (q) {
    const like = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
    where.push("(COALESCE(suggestion, '') LIKE ? ESCAPE '\\' OR game_name LIKE ? ESCAPE '\\' OR COALESCE(contact_github, '') LIKE ? ESCAPE '\\' OR COALESCE(contact_email, '') LIKE ? ESCAPE '\\')");
    params.push(like, like, like, like);
  }

  const rows = (await env.DB.prepare(
    `SELECT id, app_id, game_name, created, source, emulator, refix_version, bluestar_version, rating, suggestion, contact_github, contact_email, COALESCE(review_status, 'pending') AS review_status ` +
    `FROM community_reports WHERE ${where.join(" AND ")} ORDER BY created DESC LIMIT ? OFFSET ?`
  ).bind(...params, limit + 1, offset).all()).results ?? [];

  return {
    averages: {
      overall,
      recent7d,
      month30d,
      quarter90d,
      year365d,
      pendingCount: Number(pendingRow?.n ?? 0),
    },
    items: rows.slice(0, limit),
    hasMore: rows.length > limit,
    nextOffset: rows.length > limit ? offset + limit : null,
  };
}

export async function adminSetReviewStatus(env, reportId, body) {
  const status = String(body?.status ?? "").trim();
  if (!REVIEW_STATUSES.has(status)) throw new CommunityError("bad_request");
  const existing = await env.DB.prepare("SELECT id FROM community_reports WHERE id = ?").bind(reportId).first();
  if (!existing) throw new CommunityError("not_found", 404);
  await env.DB.prepare("UPDATE community_reports SET review_status = ? WHERE id = ?").bind(status, reportId).run();
  return { ok: true, id: reportId, review_status: status };
}
