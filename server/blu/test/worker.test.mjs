import { test } from "node:test";
import assert from "node:assert/strict";
import worker, { captureIdOf, DAY, YEAR, corsOrigin, makeCode, mpClaimDecision, mpManifest, mpSignatureOk, normalizeCode, parseAmount, parseArs, renewedExpiry, slotDecision, tokenExp, tokenPayload } from "../src/worker.js";
import { compareSemver, formatGitHubIssue, parseSemver, publishSummarySnapshot, scoreGame, validateReportPayload } from "../src/community.js";

test("makeCode has the BLU-XXXX x4 Crockford format and normalizes to itself", () => {
  const c = makeCode();
  assert.match(c, /^BLU-[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
  assert.equal(normalizeCode(c), c);
  assert.notEqual(makeCode(), c);
});

test("normalizeCode tolerates case, spaces, O/I/L and rejects junk", () => {
  assert.equal(normalizeCode("blu oooo-iiii-llll-0000"), "BLU-0000-1111-1111-0000");
  assert.equal(normalizeCode("BLU-0000-0000-0000"), "");
  assert.equal(normalizeCode("XYZ-0000-0000-0000-0000"), "");
  assert.equal(normalizeCode("BLU-UUUU-0000-0000-0000"), "");   // U is not in the alphabet
});

test("token payload and expiry", () => {
  assert.equal(tokenExp(1000, 1000 + 30 * DAY), 1000 + 7 * DAY);
  assert.equal(tokenExp(1000, 1000 + 2 * DAY), 1000 + 2 * DAY);
  assert.equal(tokenPayload("ab12", 1000, 1000 + 2 * DAY), `2|ab12|1000|${1000 + 2 * DAY}|${1000 + 2 * DAY}`);
});

test("slotDecision evicts the oldest first_seen only when full and new", () => {
  const d = [{ device: "a", first_seen: 20 }, { device: "b", first_seen: 10 }];
  assert.deepEqual(slotDecision(d, "a"), { known: true, evict: null, lost: false });
  assert.deepEqual(slotDecision(d, "c"), { known: false, evict: "b", lost: false });
  assert.deepEqual(slotDecision([d[0]], "c"), { known: false, evict: null, lost: false });
  assert.deepEqual(slotDecision(d, "c", true), { known: false, evict: null, lost: true });   // refresh never evicts
  assert.equal(slotDecision(d, "a", true).known, true);
});

test("additive renewal", () => {
  assert.equal(renewedExpiry(100, 100 + 10 * DAY), 100 + 10 * DAY + YEAR);   // time left is kept
  assert.equal(renewedExpiry(100 + 50 * DAY, 100), 100 + 50 * DAY + YEAR);   // expired: from now
});

test("parseAmount accepts 5.00..500.00 only", () => {
  assert.equal(parseAmount("5.00"), 500);
  assert.equal(parseAmount("7"), 700);
  assert.equal(parseAmount("500.00"), 50000);
  for (const bad of ["4.99", "500.01", "-5", "abc", "5.001", 5, null]) assert.equal(parseAmount(bad), null);
});

test("CORS origins", () => {
  const env = { SITE: "https://coronitaa.github.io" };
  assert.equal(corsOrigin("https://coronitaa.github.io", env), "https://coronitaa.github.io");
  assert.equal(corsOrigin("https://coronas.studio", env), "https://coronas.studio");
  assert.equal(corsOrigin("https://www.coronas.studio", env), "https://www.coronas.studio");
  assert.equal(corsOrigin("http://localhost:8080", env), "http://localhost:8080");
  assert.equal(corsOrigin("http://127.0.0.1:4321", env), "http://127.0.0.1:4321");
  assert.equal(corsOrigin("http://127.0.0.1", env), "http://127.0.0.1");
  assert.equal(corsOrigin("https://evil.test", env), null);
  assert.equal(corsOrigin("http://localhost.evil.test", env), null);
  assert.equal(corsOrigin("http://127.0.0.1.evil.test", env), null);
});

test("captureIdOf finds the capture for refunds and reversals only", () => {
  const refund = { event_type: "PAYMENT.CAPTURE.REFUNDED", resource: { id: "R1", links: [{ rel: "up", href: "https://api.paypal.com/v2/payments/captures/CAP123" }] } };
  assert.equal(captureIdOf(refund), "CAP123");
  assert.equal(captureIdOf({ event_type: "PAYMENT.CAPTURE.REVERSED", resource: { id: "CAP9" } }), "CAP9");
  assert.equal(captureIdOf({ event_type: "PAYMENT.CAPTURE.COMPLETED", resource: { id: "X" } }), null);
});

test("parseArs enforces the MP_MIN_ARS..MP_MAX_ARS range and the format", () => {
  assert.equal(parseArs("7000", 7000, 700000), 700000);
  assert.equal(parseArs("7000.50", 7000, 700000), 700050);
  assert.equal(parseArs("700000", 7000, 700000), 70000000);
  for (const bad of ["6999.99", "700000.01", "-7000", "abc", "7000.001", "", null, undefined]) assert.equal(parseArs(bad, 7000, 700000), null);
  assert.equal(parseArs("7000", NaN, 700000), null);   // missing var: refuse instead of accepting anything
});

test("mpManifest follows the documented template and drops absent parts", () => {
  assert.equal(mpManifest({ dataId: "ABC123", requestId: "req-1", ts: "170" }), "id:abc123;request-id:req-1;ts:170;");
  assert.equal(mpManifest({ dataId: "123", requestId: null, ts: "170" }), "id:123;ts:170;");
});

test("mpSignatureOk accepts only a v1 made with the secret over the manifest", async () => {
  const secret = "s3cret";
  const hmac = async (key, msg) => {
    const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return [...new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(msg)))].map((b) => b.toString(16).padStart(2, "0")).join("");
  };
  const v1 = await hmac(secret, "id:123;request-id:r1;ts:170;");
  assert.equal(await mpSignatureOk(secret, `ts=170,v1=${v1}`, "r1", "123"), true);
  assert.equal(await mpSignatureOk(secret, `ts=170, v1=${v1}`, "r1", "123"), true);
  assert.equal(await mpSignatureOk(secret, `ts=170,v1=${v1}`, "r1", "124"), false);         // other payment id
  assert.equal(await mpSignatureOk(secret, `ts=171,v1=${v1}`, "r1", "123"), false);         // other ts
  assert.equal(await mpSignatureOk("other", `ts=170,v1=${v1}`, "r1", "123"), false);        // wrong secret
  for (const bad of [null, "", "ts=170", "v1=" + v1, "ts=170,v1=zz"]) assert.equal(await mpSignatureOk(secret, bad, "r1", "123"), false);
  assert.equal(await mpSignatureOk("", `ts=170,v1=${v1}`, "r1", "123"), false);              // no secret configured
});

test("mpClaimDecision pays only approved ARS payments to our account, above the minimum, from a known preference", () => {
  const cfg = { userId: "999", minArs: 7000 };
  const ok = { status: "approved", currency_id: "ARS", transaction_amount: 7000, collector_id: 999 };
  const pending = { renew_hash: null };
  assert.equal(mpClaimDecision(ok, cfg, pending), null);
  assert.equal(mpClaimDecision({ ...ok, transaction_amount: 7500.5 }, cfg, pending), null);
  assert.equal(mpClaimDecision({ ...ok, status: "in_process" }, cfg, pending), "payment_pending");
  assert.equal(mpClaimDecision({ ...ok, status: "pending" }, cfg, pending), "payment_pending");
  for (const bad of [{ status: "rejected" }, { status: "refunded" }, { currency_id: "USD" }, { transaction_amount: 6999 }, { collector_id: 1 }, { collector_id: undefined }])
    assert.equal(mpClaimDecision({ ...ok, ...bad }, cfg, pending), "payment_not_completed");
  assert.equal(mpClaimDecision(ok, cfg, null), "payment_not_completed");                     // unknown external_reference
  assert.equal(mpClaimDecision(null, cfg, pending), "payment_not_completed");
  assert.equal(mpClaimDecision(ok, { ...cfg, userId: "" }, pending), "payment_not_completed");   // MP_USER_ID not set
  assert.equal(mpClaimDecision(ok, { ...cfg, userId: undefined }, pending), "payment_not_completed");
});

// ---- Community compatibility tests ----

test("parseSemver and compareSemver handle v-prefixes, partial versions, prereleases, and junk", () => {
  assert.deepEqual(parseSemver("v2.4.1"), { major: 2, minor: 4, patch: 1, prerelease: "", raw: "v2.4.1" });
  assert.deepEqual(parseSemver("1.8"), { major: 1, minor: 8, patch: 0, prerelease: "", raw: "1.8" });
  assert.deepEqual(parseSemver("2.0.0-beta.2"), { major: 2, minor: 0, patch: 0, prerelease: "beta.2", raw: "2.0.0-beta.2" });
  for (const bad of ["", "unknown", "latest", null, undefined, 123]) assert.equal(parseSemver(bad), null);

  assert.ok(compareSemver("v2.10.0", "v2.2.0") > 0);
  assert.ok(compareSemver("2.0.0", "2.0.0-rc.1") > 0);
  assert.ok(compareSemver("2.0.0-beta.10", "2.0.0-beta.2") > 0);
  assert.ok(compareSemver("v1.0.0", "unknown") > 0);
  assert.equal(compareSemver("v1.5.0", "1.5.0"), 0);
});

test("scoreGame returns unreported for empty or legacy-only reports", () => {
  const empty = scoreGame([]);
  assert.equal(empty.score, null);
  assert.equal(empty.verdict, "unreported");
  assert.equal(empty.recentlyFixed, false);

  const legacyOnly = scoreGame([
    { emulator: "refix_legacy", refix_version: "1.0.0", refix_outcome: "broken" },
    { emulator: "other", refix_version: "0.9.0", refix_outcome: "perfect" },
  ]);
  assert.equal(legacyOnly.score, null);
  assert.equal(legacyOnly.refixScore, null);
  assert.equal(legacyOnly.verdict, "unreported");
  assert.equal(legacyOnly.totalReports, 2);
  assert.equal(legacyOnly.refixReports, 0);
});

test("scoreGame applies exponential version-rank weighting and detects recentlyFixed", () => {
  const reports = [
    // Latest version v2.2.0: 1 perfect -> 100 (weight 1.0)
    { emulator: "refix_mixed", refix_version: "v2.2.0", refix_outcome: "perfect" },
    // Older version v2.1.0: 3 broken -> 0 (weight 0.35)
    { emulator: "refix_mixed", refix_version: "v2.1.0", refix_outcome: "broken" },
    { emulator: "refix_lan", refix_version: "v2.1.0", refix_outcome: "broken" },
    { emulator: "refix_mixed", refix_version: "v2.1.0", refix_outcome: "broken" },
    // Even older v2.0.0: 2 broken -> 0 (weight 0.12)
    { emulator: "refix_mixed", refix_version: "v2.0.0", refix_outcome: "broken" },
    { emulator: "refix_mixed", refix_version: "v2.0.0", refix_outcome: "broken" },
    // Legacy report should be ignored in active ReFix score
    { emulator: "refix_legacy", refix_version: "v9.9.9", refix_outcome: "broken" },
  ];
  const res = scoreGame(reports);
  // Weighted avg = (100*1.0 + 0*0.35 + 0*0.12) / (1.0 + 0.35 + 0.12) = 100 / 1.47 = 68.027 -> 68
  assert.equal(res.refixScore, 68);
  assert.equal(res.score, 68);
  assert.equal(res.verdict, "mixed");
  assert.equal(res.recentlyFixed, true);
  assert.equal(res.latestRefixVersion, "v2.2.0");
  assert.equal(res.versionBreakdown.length, 3);
  assert.deepEqual(res.versionBreakdown.map((v) => v.weight), [1.0, 0.35, 0.12]);
  assert.equal(res.versionBreakdown[0].score, 100);
  assert.equal(res.versionBreakdown[1].score, 0);
});

test("scoreGame blends 85% ReFix and 15% BlueStar, and supports BlueStar-only reports", () => {
  const blended = scoreGame([
    { emulator: "refix_mixed", refix_version: "v2.0.0", refix_outcome: "perfect", bluestar_outcome: "issues", bluestar_details_json: JSON.stringify({ categories: ["mod_manager", "depots_explore"] }) },
    { emulator: "refix_mixed", refix_version: "v2.0.0", refix_outcome: "perfect", bluestar_outcome: "issues", bluestar_details_json: JSON.stringify({ categories: ["mod_manager"] }) },
  ]);
  // refixScore = 100, bluestarScore = 45 -> 100*0.85 + 45*0.15 = 91.75 -> 92
  assert.equal(blended.refixScore, 100);
  assert.equal(blended.bluestarScore, 45);
  assert.equal(blended.score, 92);
  assert.equal(blended.verdict, "verified");
  assert.deepEqual(blended.bluestarBreakdown.topCategories, [
    { category: "mod_manager", count: 2 },
    { category: "depots_explore", count: 1 },
  ]);

  const bsOnly = scoreGame([
    { emulator: "other", bluestar_outcome: "perfect" },
  ]);
  assert.equal(bsOnly.refixScore, null);
  assert.equal(bsOnly.bluestarScore, 100);
  assert.equal(bsOnly.score, 100);
  assert.equal(bsOnly.verdict, "verified");
});

test("formatGitHubIssue includes diagnostics, cloud sync, sanitized logs, handle, and never leaks email or suggestions", () => {
  const md = formatGitHubIssue({
    app_id: 413150,
    game_name: "Stardew Valley",
    source: "bluestar_explore",
    platform: "Steam",
    emulator: "refix_mixed",
    refix_version: "v2.4.0",
    refix_outcome: "issues",
    bluestar_version: "v1.8.0",
    rating: 2,
    suggestion: "Please add dark mode to the launcher!",
    contact_github: "@coronas-tester",
    contact_email: "secret.user@example.com",
    refix_details: {
      answers: {
        launch: { value: "yes", comment: "" },
        online_mp: { value: "crashed", comment: "Crash when friend joins" },
        sync: { value: "cloud_failed", comment: "Sync failed on exit" },
      },
      cloudService: "Google Drive",
      cloudProblem: "Token expired error",
      extraComments: "Reproduced twice on Windows 11.",
      logs: [{ name: "ReFix.log", content: "INFO boot\n```evil```\nERROR crash\u0000" }],
    },
  }, "ReFix", "https://github.com/Coronitaa/BlueStar/issues/99");

  assert.match(md, /Stardew Valley.*413150/);
  assert.match(md, /ReFix Diagnostics/);
  assert.match(md, /Crash when friend joins/);
  assert.match(md, /Google Drive/);
  assert.match(md, /Token expired error/);
  assert.match(md, /<details>\n<summary>ReFix\.log<\/summary>/);
  assert.ok(!md.includes("```evil```"), "triple backticks inside logs must be neutralized");
  assert.match(md, /@coronas-tester/);
  assert.match(md, /private email address/i);
  assert.ok(!md.includes("secret.user@example.com"), "private email must never appear in public GitHub issue");
  assert.ok(!md.includes("Please add dark mode"), "suggestion must be excluded from bug issue body");
  assert.match(md, /https:\/\/github\.com\/Coronitaa\/BlueStar\/issues\/99/);
});

test("validateReportPayload and POST /community/report validate fields and handle missing GITHUB_ISSUES_TOKEN honestly", async () => {
  assert.throws(() => validateReportPayload({ appId: 0, gameName: "X", source: "own", emulator: "refix_mixed", refixOutcome: "perfect" }), /bad_app_id/);
  assert.throws(() => validateReportPayload({ appId: 123, gameName: "", source: "own", emulator: "refix_mixed", refixOutcome: "perfect" }), /bad_game_name/);
  assert.throws(() => validateReportPayload({ appId: 123, gameName: "Test", source: "invalid", emulator: "refix_mixed", refixOutcome: "perfect" }), /bad_source/);
  assert.throws(() => validateReportPayload({ appId: 123, gameName: "Test", source: "own", emulator: "refix_mixed" }), /missing_outcome/);
  assert.throws(() => validateReportPayload({ appId: 123, gameName: "Test", source: "own", emulator: "refix_mixed", refixOutcome: "perfect", rating: 6 }), /bad_rating/);
  assert.throws(() => validateReportPayload({ appId: 123, gameName: "Test", source: "own", emulator: "refix_mixed", refixOutcome: "perfect", contactEmail: "not-an-email" }), /bad_email/);
  assert.throws(() => validateReportPayload({ appId: 123, gameName: "Test", source: "own", emulator: "refix_mixed", refixOutcome: "perfect", _hp: "bot-spam" }), /bad_request/);

  // Issue gate: "issues" with every check passing / not tested / only a
  // suggestion (the ETS2 community report) normalizes to perfect, no issue.
  const ets2 = validateReportPayload({
    appId: 227300, gameName: "Euro Truck Simulator 2", source: "own", emulator: "refix_mixed",
    refixVersion: "v2.7.6", refixOutcome: "issues",
    refixDetails: { answers: {
      launch: { value: "yes" }, main_menu: { value: "yes" }, overlay: { value: "yes" },
      lobby: { value: "yes" }, lan_mp: { value: "other", comment: "I haven't tested it" },
      online_mp: { value: "other", comment: "I haven't tested it" },
      achievements: { value: "yes" },
      sync: { value: "other", comment: "Not support steam cloud" },
      performance: { value: "no" },
    } },
  });
  assert.equal(ets2.refix_outcome, "perfect");

  // A real failing check, a written description, or a log stays actionable.
  const crashed = validateReportPayload({
    appId: 227300, gameName: "ETS2", source: "own", emulator: "refix_mixed",
    refixOutcome: "issues", refixDetails: { answers: { launch: { value: "yes" }, overlay: { value: "crashed" } } },
  });
  assert.equal(crashed.refix_outcome, "issues");
  const described = validateReportPayload({
    appId: 227300, gameName: "ETS2", source: "own", emulator: "refix_mixed",
    refixOutcome: "broken",
    refixDetails: { answers: { launch: { value: "yes" } }, extraComments: "Desyncs after ten minutes in convoy, every time." },
  });
  assert.equal(described.refix_outcome, "broken");

  // BlueStar: a category alone is not an issue; a description is.
  const bsEmpty = validateReportPayload({
    appId: 570, gameName: "Dota 2", source: "bluestar_explore", emulator: "other",
    bluestarOutcome: "issues", bluestarDetails: { categories: ["download_install"], details: "" },
  });
  assert.equal(bsEmpty.bluestar_outcome, "perfect");
  const bsDescribed = validateReportPayload({
    appId: 570, gameName: "Dota 2", source: "bluestar_explore", emulator: "other",
    bluestarOutcome: "issues",
    bluestarDetails: { categories: ["download_install"], details: "Download stalls at 99% and never installs." },
  });
  assert.equal(bsDescribed.bluestar_outcome, "issues");

  // Minimal in-memory D1 mock for POST /community/report
  const storedReports = [];
  const statsTable = new Map();
  const db = {
    prepare(sql) {
      return {
        bind(...args) {
          return {
            _sql: sql,
            _args: args,
            async all() {
              if (sql.includes("FROM community_reports WHERE app_id = ?")) {
                return { results: storedReports.filter((r) => r.app_id === args[0]) };
              }
              return { results: [] };
            },
            async run() {
              if (sql.includes("INSERT INTO community_game_stats")) {
                statsTable.set(args[0], { app_id: args[0], game_name: args[1], total_reports: args[3], summary_json: args[4] });
              }
              return { success: true };
            },
          };
        },
      };
    },
    async batch(stmts) {
      for (const s of stmts) {
        if (s._sql.startsWith("INSERT INTO community_reports")) {
          const [id, app_id, game_name, created, source, platform, emulator, emulator_other, refix_version, refix_outcome, refix_details_json, bluestar_version, bluestar_outcome, bluestar_details_json, preset_id, preset_name] = s._args;
          storedReports.push({ id, app_id, game_name, created, source, platform, emulator, emulator_other, refix_version, refix_outcome, refix_details_json, bluestar_version, bluestar_outcome, bluestar_details_json, preset_id, preset_name });
        }
      }
      return [];
    },
  };

  const req = new Request("https://refix-blu.coronitaa.workers.dev/community/report", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://coronas.studio" },
    body: JSON.stringify({
      appId: 570,
      gameName: "Dota 2",
      presetId: "cs-go-con-refix",
      presetName: "CS:GO actual",
      source: "bluestar_explore",
      emulator: "refix_mixed",
      refixVersion: "v2.4.0",
      refixOutcome: "issues",
      bluestarVersion: "v1.8.0",
      bluestarOutcome: "perfect",
      refixDetails: { answers: { launch: "yes", overlay: "crashed" } },
    }),
  });

  const res = await worker.fetch(req, { DB: db, SITE: "https://coronitaa.github.io", ADMIN_LOGIN: "Coronitaa" });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), "https://coronas.studio");
  const json = await res.json();
  assert.equal(json.ok, true);
  assert.equal(storedReports.length, 1);
  assert.equal(statsTable.size, 1);
  assert.equal(json.issueWarning, "github_token_unconfigured");
  assert.ok(json.issueTemplates.refix.newIssueUrl.includes("Coronitaa/ReFix/issues/new"));
  assert.ok(json.issueTemplates.refix.body.includes("Curated Preset"));
  assert.equal(json.issueTemplates.bluestar, null);
  assert.equal(json.summary.refixScore, 45);
  assert.equal(json.summary.bluestarScore, 100);
  assert.equal(json.summary.presetBreakdown.length, 1);
  assert.equal(json.summary.presetBreakdown[0].presetId, "cs-go-con-refix");

  // Second report for the same appId from the same IP within 6 hours is rejected with recent_game_report (429).
  const dupReq = new Request("https://refix-blu.coronitaa.workers.dev/community/report", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://coronas.studio" },
    body: JSON.stringify({
      appId: 570,
      gameName: "Dota 2",
      source: "own",
      emulator: "refix_mixed",
      refixVersion: "v2.4.0",
      refixOutcome: "perfect",
    }),
  });
  const dupRes = await worker.fetch(dupReq, { DB: db, SITE: "https://coronitaa.github.io", ADMIN_LOGIN: "Coronitaa" });
  assert.equal(dupRes.status, 429);
  const dupJson = await dupRes.json();
  assert.equal(dupJson.error, "recent_game_report");
});

import { parseSimpleMime, handleInboundEmail } from "../src/email-bridge.js";

test("parseSimpleMime & handleInboundEmail parse Gmail multipart reply with RFC-2047 subject and attachment", async () => {
  const raw = [
    "From: Valen <thevalen96@gmail.com>",
    "To: issues@coronas.studio",
    "Subject: =?UTF-8?Q?Re:_[ReFix_#58]_Big_Walk_-_Reporte_recibido?=",
    'Content-Type: multipart/mixed; boundary="b1"',
    "",
    "--b1",
    'Content-Type: multipart/alternative; boundary="b2"',
    "",
    "--b2",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: quoted-printable",
    "",
    "Probando respuesta con acent=C3=B3!",
    "",
    "El s=C3=A1b, 12 dic 2026 escribi=C3=B3:",
    "> texto citado anterior",
    "--b2--",
    "--b1",
    'Content-Type: text/plain; name="ReFix.log"',
    'Content-Disposition: attachment; filename="ReFix.log"',
    "",
    "[INFO] boot ok",
    "--b1--",
  ].join("\r\n");

  const parsed = parseSimpleMime(raw);
  assert.equal(parsed.text, "Probando respuesta con acentó!");
  assert.equal(parsed.attachments.length, 1);
  assert.equal(parsed.attachments[0].filename, "ReFix.log");

  let postedBody = null;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    assert.ok(String(url).includes("/repos/Coronitaa/ReFix/issues/58/comments"));
    postedBody = JSON.parse(init.body).body;
    return new Response(JSON.stringify({ id: 1 }), { status: 201 });
  };
  try {
    const db = {
      prepare() {
        return {
          bind() {
            return {
              async first() {
                return { app_id: 1478500, game_name: "Big Walk", contact_email: "thevalen96@gmail.com" };
              },
            };
          },
        };
      },
    };
    const headers = new Headers({
      from: "Valen <thevalen96@gmail.com>",
      subject: "=?UTF-8?Q?Re:_[ReFix_#58]_Big_Walk_-_Reporte_recibido?=",
    });
    const out = await handleInboundEmail(
      { to: "issues@coronas.studio", from: "srs-bounce@gmail.com", headers, raw: new Response(raw).body },
      { DB: db, ADMIN_LOGIN: "Coronitaa", GITHUB_ISSUES_TOKEN: "ghp_test" }
    );
    assert.equal(out.ok, true);
    assert.ok(postedBody.includes("Probando respuesta con acentó!"));
    assert.ok(postedBody.includes("Attachment: <code>ReFix.log</code>"));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("parseSimpleMime strips 2-line wrapped Gmail quotes and preserves UTF-8 & ISO-8859-1 accents/symbols", () => {
  const wrappedGmail = [
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: quoted-printable",
    "",
    "=C2=BFPod=C3=A9s revisar =C3=A9sto? Cor=C3=B8na's Studios =C2=A1gracias! =C3=B1and=C3=BA",
    "",
    "El dom, 13 dic 2026 a las 15:00, Coronas Studio Issues",
    "(issues@coronas.studio) escribi=C3=B3:",
    "> mensaje anterior citado",
  ].join("\r\n");

  const parsedUtf8 = parseSimpleMime(new TextEncoder().encode(wrappedGmail));
  assert.equal(parsedUtf8.text, "¿Podés revisar ésto? Corøna's Studios ¡gracias! ñandú");

  const latin1Email = [
    'Content-Type: text/plain; charset="iso-8859-1"',
    "Content-Transfer-Encoding: quoted-printable",
    "",
    "Camion=F3n con =F1o=F1o y =BFqu=E9 pasa?",
    "",
    "On Sun, Dec 13, 2026 at 3:00 PM Corøna's Studios - Issues",
    "<issues@coronas.studio> wrote:",
    "> old text",
  ].join("\r\n");

  const parsedLatin1 = parseSimpleMime(new TextEncoder().encode(latin1Email));
  assert.equal(parsedLatin1.text, "Camionón con ñoño y ¿qué pasa?");
});

test("publishSummarySnapshot commits summary.json to the Pages repo", async () => {
  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method || "GET", body: init?.body });
    if (!init?.method) return new Response(JSON.stringify({ sha: "abc123" }), { status: 200 });
    return new Response(JSON.stringify({ commit: { sha: "def456" } }), { status: 200 });
  };
  try {
    const db = { prepare: () => ({ bind: () => ({ all: async () => ({ results: [] }) }), all: async () => ({ results: [] }) }) };
    const out = await publishSummarySnapshot({ DB: db, ADMIN_LOGIN: "Coronitaa", GITHUB_ISSUES_TOKEN: "ghp_test" }, 1797663590);
    assert.equal(out.ok, true);
    assert.equal(calls.length, 2);
    assert.ok(calls[0].url.includes("/repos/Coronitaa/Coronitaa.github.io/contents/community/summary.json"));
    const put = JSON.parse(calls[1].body);
    assert.equal(put.sha, "abc123");
    assert.equal(put.branch, "main");
    const snap = JSON.parse(Buffer.from(put.content, "base64").toString("utf8"));
    assert.equal(snap.generatedAt, 1797663590);
    assert.deepEqual(snap.games, {});
  } finally {
    globalThis.fetch = origFetch;
  }
});
