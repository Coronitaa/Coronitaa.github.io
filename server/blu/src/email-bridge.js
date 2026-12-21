// Bidirectional Email <-> GitHub Issues bridge (issues@coronas.studio) + optional GitHub App bot auth.
// Outbound: Resend HTTP API (free tier: 3,000 emails/month) when RESEND_API_KEY is configured.
// Inbound: Cloudflare Email Routing -> Worker email() handler.
// GitHub Updates: GitHub Webhook -> POST /github/webhook (HMAC-SHA256 verified with GITHUB_WEBHOOK_SECRET).

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: false });
const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

export const BRIDGE_MARKER = "<!-- coronas-email-bridge -->";
const FROM_ADDR = "Corøna's Studios - Issues <issues@coronas.studio>";

// ---- GitHub App bot token (optional: replaces @Coronitaa with <app-name>[bot] as issue author) ----

let cachedAppToken = null; // { token, expiresMs }

function pemToDer(pem) {
  const b64 = String(pem ?? "")
    .replace(/-----BEGIN [A-Z ]+-----/g, "")
    .replace(/-----END [A-Z ]+-----/g, "")
    .replace(/\s+/g, "");
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

export async function getGitHubToken(env) {
  if (env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY && env.GITHUB_APP_INSTALLATION_ID) {
    if (cachedAppToken && cachedAppToken.expiresMs > Date.now() + 60_000) {
      return cachedAppToken.token;
    }
    try {
      const now = Math.floor(Date.now() / 1000);
      const header = b64url(enc.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
      const payload = b64url(enc.encode(JSON.stringify({ iat: now - 60, exp: now + 540, iss: String(env.GITHUB_APP_ID).trim() })));
      const signingInput = `${header}.${payload}`;
      const key = await crypto.subtle.importKey(
        "pkcs8",
        pemToDer(env.GITHUB_APP_PRIVATE_KEY),
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["sign"]
      );
      const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, enc.encode(signingInput)));
      const jwt = `${signingInput}.${b64url(sig)}`;
      const res = await fetch(
        `https://api.github.com/app/installations/${String(env.GITHUB_APP_INSTALLATION_ID).trim()}/access_tokens`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${jwt}`,
            Accept: "application/vnd.github+json",
            "User-Agent": "coronas-community",
            "X-GitHub-Api-Version": "2022-11-28",
          },
        }
      );
      if (res.ok) {
        const data = await res.json();
        if (data?.token) {
          cachedAppToken = { token: data.token, expiresMs: Date.now() + 50 * 60 * 1000 };
          return data.token;
        }
      }
    } catch {
      // Fall back to PAT if GitHub App signing fails.
    }
  }
  const pat = typeof env.GITHUB_ISSUES_TOKEN === "string" ? env.GITHUB_ISSUES_TOKEN.trim() : "";
  return pat || null;
}

// ---- Signed Reply-To addressing: issues+<repo>-<number>-<sig>@coronas.studio ----

export async function replyTokenFor(env, repo, issueNumber) {
  const secret = env.CODE_KEY || env.GITHUB_WEBHOOK_SECRET || "coronas-issues-bridge";
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(`${repo.toLowerCase()}:${issueNumber}`)));
  return hex(mac).slice(0, 16);
}

export async function buildReplyAddress(env, repo, issueNumber) {
  const sig = await replyTokenFor(env, repo, issueNumber);
  return `issues+${repo.toLowerCase()}-${issueNumber}-${sig}@coronas.studio`;
}

export function threadMessageId(repo, issueNumber) {
  return `<issue-${repo.toLowerCase()}-${issueNumber}@coronas.studio>`;
}

// ---- HTML email builder (Coronas Studio Swiss-poster aesthetic) ----

function escHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function inlineMdToHtml(s) {
  return escHtml(s)
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/`([^`]+)`/g, '<code style="font-family:Consolas,monospace;font-size:13px;background:#e6e8e1;padding:1px 5px;border-radius:2px;">$1</code>');
}

function markdownToEmailHtml(md) {
  const lines = String(md ?? "").split(/\r?\n/);
  const out = [];
  let inTable = false;
  let inList = false;
  let inCode = false;
  let skipDetails = false;

  const closeOpen = () => {
    if (inTable) { out.push("</tbody></table>"); inTable = false; }
    if (inList) { out.push("</ul>"); inList = false; }
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (trimmed.startsWith("<details>")) { closeOpen(); skipDetails = true; out.push('<p style="margin:10px 0;font-size:13px;color:#4b505c;"><em>[Log adjunto disponible en el issue de GitHub]</em></p>'); continue; }
    if (trimmed.startsWith("</details>")) { skipDetails = false; continue; }
    if (skipDetails) continue;
    if (trimmed.startsWith("```")) { inCode = !inCode; continue; }
    if (inCode || trimmed === "---" || !trimmed) { continue; }
    if (trimmed.startsWith("Submitted via ")) { continue; }

    if (trimmed.startsWith("|")) {
      if (/^\|[\s-:|]+\|$/.test(trimmed)) continue;
      const cells = trimmed.slice(1, -1).split("|").map((c) => c.trim());
      if (!inTable) {
        if (inList) { out.push("</ul>"); inList = false; }
        inTable = true;
        out.push('<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:12px 0 18px;font-size:14px;">');
        out.push("<thead><tr>" + cells.map((c) => `<th align="left" style="padding:8px 10px;border-bottom:2px solid #0a0c12;color:#0a0c12;font-weight:700;background:#f2f3ef;">${inlineMdToHtml(c)}</th>`).join("") + "</tr></thead><tbody>");
      } else {
        out.push("<tr>" + cells.map((c, idx) => `<td style="padding:8px 10px;border-bottom:1px solid #d8dad3;color:${idx === 0 ? "#0a0c12" : "#2b303a"};vertical-align:top;">${inlineMdToHtml(c)}</td>`).join("") + "</tr>");
      }
      continue;
    }

    closeOpen();
    if (trimmed.startsWith("### ")) {
      out.push(`<h3 style="margin:20px 0 8px;font-size:15px;font-weight:800;color:#0a0c12;">${inlineMdToHtml(trimmed.slice(4))}</h3>`);
    } else if (trimmed.startsWith("## ")) {
      out.push(`<h2 style="margin:0 0 12px;font-size:18px;font-weight:800;color:#0a0c12;">${inlineMdToHtml(trimmed.slice(3))}</h2>`);
    } else if (trimmed.startsWith("- ")) {
      if (!inList) { inList = true; out.push('<ul style="margin:8px 0 14px;padding-left:20px;color:#2b303a;font-size:14px;line-height:1.55;">'); }
      out.push(`<li style="margin:4px 0;">${inlineMdToHtml(trimmed.slice(2))}</li>`);
    } else if (trimmed.startsWith("> ")) {
      out.push(`<p style="margin:10px 0;padding:10px 12px;background:#f2f3ef;border-left:3px solid #1f43ff;font-size:13px;color:#4b505c;">${inlineMdToHtml(trimmed.slice(2))}</p>`);
    } else {
      out.push(`<p style="margin:8px 0;font-size:14px;line-height:1.6;color:#2b303a;">${inlineMdToHtml(trimmed)}</p>`);
    }
  }
  closeOpen();
  return out.join("\n");
}

function wrapEmailLayout({ accent = "#1f43ff", lang = "en", eyebrow, title, introHtml, bodyHtml, ctaLabel, ctaUrl }) {
  const isEs = lang === "es";
  const footerLine1 = isEs
    ? `<strong style="color:#ffffff;">Corøna's Studios</strong> · Comunidad de ReFix y BlueStar`
    : `<strong style="color:#ffffff;">Corøna's Studios</strong> · ReFix &amp; BlueStar Community`;
  const footerLine2 = isEs
    ? `Podés responder directamente a este correo (<span style="color:#d4ff3f;">issues@coronas.studio</span>) para agregar comentarios, logs o capturas al issue.`
    : `You can reply directly to this email (<span style="color:#d4ff3f;">issues@coronas.studio</span>) to add comments, logs, or screenshots to the issue.`;
  const defaultCta = isEs ? "Ver issue en GitHub" : "View issue on GitHub";
  return `<!doctype html>
<html lang="${isEs ? "es" : "en"}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
</head>
<body style="margin:0;padding:0;background:#f2f3ef;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0a0c12;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f2f3ef;padding:28px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border:2px solid #0a0c12;border-top:8px solid ${accent};">
          <tr>
            <td style="padding:24px 28px 18px;border-bottom:1px solid #d8dad3;">
              <div style="font-size:12px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:${accent};margin-bottom:6px;">${escHtml(eyebrow)}</div>
              <h1 style="margin:0;font-size:22px;line-height:1.2;font-weight:800;color:#0a0c12;">${escHtml(title)}</h1>
            </td>
          </tr>
          <tr>
            <td style="padding:22px 28px;">
              ${introHtml}
              ${ctaUrl ? `<div style="margin:20px 0 24px;"><a href="${escHtml(ctaUrl)}" style="display:inline-block;padding:12px 20px;background:${accent};color:#ffffff;text-decoration:none;font-weight:700;font-size:14px;border:2px solid #0a0c12;border-radius:2px;">${escHtml(ctaLabel || defaultCta)}</a></div>` : ""}
              ${bodyHtml || ""}
            </td>
          </tr>
          <tr>
            <td style="padding:16px 28px;background:#0a0c12;color:#d6dae3;font-size:12px;line-height:1.5;">
              ${footerLine1}<br>
              ${footerLine2}
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

// ---- Outbound Email via Resend ----

export async function sendEmail(env, { to, subject, text, html, replyTo, inReplyTo, references }) {
  const apiKey = typeof env.RESEND_API_KEY === "string" ? env.RESEND_API_KEY.trim() : "";
  if (!apiKey || !to) return { sent: false, reason: "unconfigured" };
  const headers = {};
  if (inReplyTo) headers["In-Reply-To"] = inReplyTo;
  if (references) headers["References"] = references;
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: FROM_ADDR,
      to: [String(to).trim()],
      reply_to: replyTo || "issues@coronas.studio",
      subject,
      text,
      ...(html ? { html } : {}),
      ...(Object.keys(headers).length ? { headers } : {}),
    }),
  });
  return { sent: res.ok, status: res.status };
}

export async function sendIssueCreatedEmail(env, { to, repo, issueNumber, issueUrl, gameName, issueBody, lang = "en" }) {
  if (!to || !env.RESEND_API_KEY) return;
  const isEs = lang === "es";
  const accent = repo === "BlueStar" ? "#006f68" : "#1f43ff";
  const subject = isEs
    ? `[${repo} #${issueNumber}] ${gameName} - Reporte recibido`
    : `[${repo} #${issueNumber}] ${gameName} - Report received`;
  const tid = threadMessageId(repo, issueNumber);
  const html = wrapEmailLayout({
    accent,
    lang: isEs ? "es" : "en",
    eyebrow: `${repo} · Issue #${issueNumber}`,
    title: isEs ? `Recibimos tu reporte sobre ${gameName}` : `We received your report for ${gameName}`,
    introHtml: isEs
      ? `<p style="margin:0 0 12px;font-size:15px;line-height:1.6;color:#2b303a;">Hola, gracias por tomarte el tiempo de reportar este problema. Ya creamos el issue <strong>#${issueNumber}</strong> en <strong>${escHtml(repo)}</strong> para darle seguimiento.</p><p style="margin:0;font-size:14px;line-height:1.55;color:#4b505c;">Te avisaremos por este mismo hilo cuando un desarrollador responda, cambie el estado del issue o se vincule un commit. Si querés sumar más datos o archivos, simplemente respondé este correo.</p>`
      : `<p style="margin:0 0 12px;font-size:15px;line-height:1.6;color:#2b303a;">Hi, thank you for taking the time to report this issue. We created issue <strong>#${issueNumber}</strong> on <strong>${escHtml(repo)}</strong> to track it.</p><p style="margin:0;font-size:14px;line-height:1.55;color:#4b505c;">We will notify you in this thread when a developer replies, the issue status changes, or a commit references it. To add more details, logs, or screenshots, simply reply to this email.</p>`,
    ctaLabel: isEs ? `Ver issue #${issueNumber} en GitHub` : `View issue #${issueNumber} on GitHub`,
    ctaUrl: issueUrl,
    bodyHtml: `<div style="border-top:2px solid #0a0c12;padding-top:18px;margin-top:8px;">${markdownToEmailHtml(issueBody)}</div>`,
  });
  const text = isEs
    ? `Hola,\n\nGracias por enviar tu reporte sobre ${gameName}. Creamos el issue #${issueNumber} en ${repo}:\n${issueUrl}\n\nTe avisaremos por este mismo correo cuando haya novedades. Podés responder directamente a este mensaje para agregar información o adjuntos.`
    : `Hi,\n\nThank you for submitting your report for ${gameName}. We created issue #${issueNumber} on ${repo}:\n${issueUrl}\n\nWe will notify you in this thread when there are updates. You can reply directly to this email to add details or attachments.`;

  await sendEmail(env, {
    to,
    subject,
    text,
    html,
    replyTo: await buildReplyAddress(env, repo, issueNumber),
    references: tid,
  }).catch(() => {});
}

// ---- GitHub Webhook (developer replies, state changes, commit references) ----

export async function verifyGitHubWebhookSignature(secret, header, rawBody) {
  if (!secret || !header || !header.startsWith("sha256=")) return false;
  const sigHex = header.slice(7).trim();
  if (!/^[0-9a-f]{64}$/i.test(sigHex)) return false;
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const sig = Uint8Array.from(sigHex.match(/../g), (h) => parseInt(h, 16));
  return crypto.subtle.verify("HMAC", key, sig, enc.encode(rawBody));
}

async function lookupReporterEmail(env, repo, issueNumber) {
  const row = await env.DB.prepare(
    "SELECT i.app_id, r.game_name, r.contact_email " +
    "FROM community_issues i JOIN community_reports r ON r.id = i.report_id " +
    "WHERE LOWER(i.repo) = LOWER(?) AND i.issue_number = ? LIMIT 1"
  ).bind(repo, issueNumber).first();
  return row || null;
}

export async function handleGitHubWebhook(request, env, onCacheInvalidate) {
  const raw = await request.text();
  if (raw.length > 512 * 1024) return { ok: false, status: 413 };
  const sig = request.headers.get("X-Hub-Signature-256");
  if (!await verifyGitHubWebhookSignature(env.GITHUB_WEBHOOK_SECRET, sig, raw)) {
    return { ok: false, status: 401, error: "unauthorized" };
  }
  const event = request.headers.get("X-GitHub-Event") || "";
  let payload;
  try { payload = JSON.parse(raw); } catch { return { ok: false, status: 400, error: "bad_request" }; }

  const repoName = payload?.repository?.name;
  if (repoName !== "ReFix" && repoName !== "BlueStar") return { ok: true, ignored: true };

  if (event === "issue_comment" && payload.action === "created") {
    const body = String(payload.comment?.body ?? "");
    if (body.includes(BRIDGE_MARKER)) return { ok: true, ignored: "bridge_echo" };
    const issueNum = Number(payload.issue?.number);
    const info = await lookupReporterEmail(env, repoName, issueNum);
    if (!info?.contact_email) return { ok: true, notified: false };

    const author = payload.comment?.user?.login || "Desarrollador";
    const commentUrl = payload.comment?.html_url || payload.issue?.html_url;
    const tid = threadMessageId(repoName, issueNum);
    const accent = repoName === "BlueStar" ? "#006f68" : "#1f43ff";
    const html = wrapEmailLayout({
      accent,
      eyebrow: `${repoName} · Issue #${issueNum}`,
      title: `Nueva respuesta en ${info.game_name}`,
      introHtml: `<p style="margin:0 0 14px;font-size:15px;line-height:1.6;color:#2b303a;"><strong>${escHtml(author)}</strong> dejó un comentario en tu issue:</p><div style="padding:14px 16px;background:#f2f3ef;border:2px solid #0a0c12;font-size:14px;line-height:1.6;color:#0a0c12;">${markdownToEmailHtml(body)}</div>`,
      ctaLabel: "Ver comentario en GitHub",
      ctaUrl: commentUrl,
    });
    await sendEmail(env, {
      to: info.contact_email,
      subject: `Re: [${repoName} #${issueNum}] ${info.game_name}`,
      replyTo: await buildReplyAddress(env, repoName, issueNum),
      inReplyTo: tid,
      references: tid,
      html,
      text: `Hola,\n\n${author} respondió en tu issue #${issueNum} (${info.game_name}):\n\n${body}\n\nVer en GitHub: ${commentUrl}`,
    });
    return { ok: true, notified: true };
  }

  if (event === "issues" && (payload.action === "closed" || payload.action === "reopened")) {
    const issueNum = Number(payload.issue?.number);
    const newState = payload.action === "closed" ? "closed" : "open";
    await env.DB.prepare("UPDATE community_issues SET state = ? WHERE LOWER(repo) = LOWER(?) AND issue_number = ?")
      .bind(newState, repoName, issueNum).run().catch(() => {});
    const info = await lookupReporterEmail(env, repoName, issueNum);
    if (info?.app_id && typeof onCacheInvalidate === "function") await onCacheInvalidate(info.app_id);
    if (!info?.contact_email) return { ok: true, updated: true, notified: false };

    const tid = threadMessageId(repoName, issueNum);
    const stateEs = newState === "closed" ? "CERRADO" : "REABIERTO";
    const accent = newState === "closed" ? "#13693f" : "#1f43ff";
    const html = wrapEmailLayout({
      accent,
      eyebrow: `${repoName} · Issue #${issueNum}`,
      title: `Tu issue cambió a: ${stateEs}`,
      introHtml: `<p style="margin:0;font-size:15px;line-height:1.6;color:#2b303a;">El estado de tu reporte sobre <strong>${escHtml(info.game_name)}</strong> fue actualizado a <strong>${stateEs}</strong>.</p>`,
      ctaLabel: `Ver issue #${issueNum} en GitHub`,
      ctaUrl: payload.issue?.html_url,
    });
    await sendEmail(env, {
      to: info.contact_email,
      subject: `Re: [${repoName} #${issueNum}] ${info.game_name} (${stateEs})`,
      replyTo: await buildReplyAddress(env, repoName, issueNum),
      inReplyTo: tid,
      references: tid,
      html,
      text: `Hola,\n\nEl estado de tu issue #${issueNum} (${info.game_name}) cambió a: ${stateEs}.\nVer en GitHub: ${payload.issue?.html_url}`,
    });
    return { ok: true, updated: true, notified: true };
  }

  if (event === "push" && Array.isArray(payload.commits)) {
    const mentioned = new Map(); // issueNum -> commits[]
    for (const c of payload.commits) {
      const msg = String(c.message ?? "");
      for (const m of msg.matchAll(/#(\d{1,7})\b/g)) {
        const num = Number(m[1]);
        if (!mentioned.has(num)) mentioned.set(num, []);
        mentioned.get(num).push({ id: String(c.id ?? "").slice(0, 7), message: msg.split("\n")[0], url: c.url });
      }
    }
    let notified = 0;
    for (const [issueNum, commits] of mentioned.entries()) {
      const info = await lookupReporterEmail(env, repoName, issueNum);
      if (!info?.contact_email) continue;
      const tid = threadMessageId(repoName, issueNum);
      const list = commits.map((c) => `- ${c.id}: ${c.message}\n  ${c.url}`).join("\n");
      const listHtml = '<ul style="margin:12px 0 0;padding-left:20px;font-size:14px;line-height:1.6;">' +
        commits.map((c) => `<li style="margin:6px 0;"><a href="${escHtml(c.url)}" style="color:#1f43ff;font-weight:700;font-family:Consolas,monospace;">${escHtml(c.id)}</a>: ${escHtml(c.message)}</li>`).join("") +
        "</ul>";
      const html = wrapEmailLayout({
        accent: repoName === "BlueStar" ? "#006f68" : "#1f43ff",
        eyebrow: `${repoName} · Issue #${issueNum}`,
        title: `Cambios vinculados a ${info.game_name}`,
        introHtml: `<p style="margin:0;font-size:15px;line-height:1.6;color:#2b303a;">Tu reporte fue referenciado en los siguientes commits:</p>${listHtml}`,
        ctaLabel: `Ver último commit`,
        ctaUrl: commits[0]?.url,
      });
      await sendEmail(env, {
        to: info.contact_email,
        subject: `Re: [${repoName} #${issueNum}] ${info.game_name} - Referencia en commit`,
        replyTo: "issues@coronas.studio",
        inReplyTo: tid,
        references: tid,
        html,
        text: `Hola,\n\nSe referenció tu issue #${issueNum} (${info.game_name}) en ${repoName}:\n\n${list}`,
      });
      notified++;
    }
    return { ok: true, notified };
  }

  return { ok: true, ignored: event };
}

// ---- Inbound Email -> GitHub Issue Comment (with text & attachment extraction) ----

function decodeBytes(bytes, charset = "utf-8") {
  const cs = String(charset || "utf-8").trim().replace(/^["']|["']$/g, "").toLowerCase();
  if (!cs || cs === "utf-8" || cs === "utf8" || cs === "us-ascii" || cs === "ascii") {
    return dec.decode(bytes);
  }
  try {
    return new TextDecoder(cs, { fatal: false }).decode(bytes);
  } catch {
    return dec.decode(bytes);
  }
}

function decodeQuotedPrintable(str, charset = "utf-8") {
  const unfolded = str.replace(/=\r?\n/g, "");
  const bytes = [];
  for (let i = 0; i < unfolded.length; i++) {
    if (unfolded[i] === "=" && /^[0-9A-F]{2}$/i.test(unfolded.slice(i + 1, i + 3))) {
      bytes.push(parseInt(unfolded.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      const code = unfolded.codePointAt(i);
      if (code > 0x7f) {
        const ch = String.fromCodePoint(code);
        for (const b of enc.encode(ch)) bytes.push(b);
        if (code > 0xffff) i++;
      } else {
        bytes.push(code);
      }
    }
  }
  return decodeBytes(new Uint8Array(bytes), charset);
}

function decodeRfc2047(str) {
  return String(str ?? "").replace(/=\?([^?]+)\?([BQ])\?([^?]+)\?=/gi, (_, cs, encType, data) => {
    if (encType.toUpperCase() === "B") return decodeBase64Text(data, cs);
    return decodeQuotedPrintable(data.replace(/_/g, " "), cs);
  });
}

function extractBareEmail(headerVal) {
  const s = String(headerVal ?? "").trim();
  const angle = /<([^<>\s]+@[^<>\s]+)>/.exec(s);
  if (angle) return angle[1].toLowerCase();
  const plain = /([^\s<>"]+@[^\s<>"]+)/.exec(s);
  return plain ? plain[1].toLowerCase() : "";
}

const HTML_ENTITIES = {
  nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'",
  aacute: "á", eacute: "é", iacute: "í", oacute: "ó", uacute: "ú", ntilde: "ñ", uuml: "ü",
  Aacute: "Á", Eacute: "É", Iacute: "Í", Oacute: "Ó", Uacute: "Ú", Ntilde: "Ñ", Uuml: "Ü",
  iquest: "¿", iexcl: "¡", oslash: "ø", Oslash: "Ø", mdash: "-", ndash: "-", hellip: "...",
};

function htmlToPlainText(html) {
  return String(html ?? "")
    .replace(/<blockquote[\s\S]*?<\/blockquote>/gi, "")
    .replace(/<div[^>]*class=["'][^"']*gmail_quote[^"']*["'][\s\S]*$/i, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&([a-zA-Z]+);/g, (m, name) => (name in HTML_ENTITIES ? HTML_ENTITIES[name] : m))
    .trim();
}

function decodeBase64Text(str, charset = "utf-8") {
  try {
    const clean = str.replace(/\s+/g, "");
    const bin = atob(clean);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return decodeBytes(bytes, charset);
  } catch {
    return "";
  }
}

function decodeMimePartBody(body, te, charset, isRawLatin1) {
  if (te === "base64") return decodeBase64Text(body, charset);
  if (te === "quoted-printable") return decodeQuotedPrintable(body, charset);
  if (isRawLatin1) {
    const bytes = Uint8Array.from(body, (c) => c.charCodeAt(0) & 0xff);
    return decodeBytes(bytes, charset);
  }
  return body;
}

const QUOTE_HEADER_RE = /^(On\s+.+\s+wrote:|El\s+.+\s+escribi[oó]:|Le\s+.+\s+a\s+[eé]crit\s*:|Am\s+.+\s+schrieb\s+.+:|Em\s+.+\s+escreveu:|----+ ?Original Message|----+ ?Mensaje original|From:\s*.+@|De:\s*.+@|Enviado el:\s*)/i;

function stripQuotedReply(text) {
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const cur = lines[i].trim();
    const next1 = i + 1 < lines.length ? lines[i + 1].trim() : "";
    const next2 = i + 2 < lines.length ? lines[i + 2].trim() : "";
    if (QUOTE_HEADER_RE.test(cur)) break;
    if (cur && next1 && QUOTE_HEADER_RE.test(`${cur} ${next1}`)) break;
    if (cur && next1 && next2 && QUOTE_HEADER_RE.test(`${cur} ${next1} ${next2}`)) break;
    if (cur.startsWith(">")) continue;
    out.push(lines[i]);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function parseSimpleMime(rawEmail) {
  const isRawLatin1 = rawEmail instanceof Uint8Array;
  const rawStr = isRawLatin1 ? new TextDecoder("latin1").decode(rawEmail) : String(rawEmail ?? "");
  const splitIdx = rawStr.search(/\r?\n\r?\n/);
  if (splitIdx === -1) return { text: stripQuotedReply(rawStr), attachments: [] };
  const head = rawStr.slice(0, splitIdx);
  const body = rawStr.slice(splitIdx).replace(/^\r?\n\r?\n/, "");
  const boundaryMatch = /boundary="?([^";\r\n]+)"?/i.exec(head);

  if (!boundaryMatch) {
    const te = /Content-Transfer-Encoding:\s*([^\r\n]+)/i.exec(head)?.[1]?.trim().toLowerCase() || "";
    const charset = /charset="?([^";\r\n]+)"?/i.exec(head)?.[1]?.trim() || "utf-8";
    const decoded = decodeMimePartBody(body, te, charset, isRawLatin1);
    return { text: stripQuotedReply(decoded), attachments: [] };
  }

  const boundary = boundaryMatch[1];
  const parts = body.split("--" + boundary).slice(1);
  let plainText = "";
  let htmlText = "";
  const attachments = [];

  for (const part of parts) {
    if (part.trim().startsWith("--")) break;
    const pIdx = part.search(/\r?\n\r?\n/);
    if (pIdx === -1) continue;
    const pHead = part.slice(0, pIdx);
    const pBody = part.slice(pIdx).replace(/^\r?\n\r?\n/, "").replace(/\r?\n$/, "");
    const ct = /Content-Type:\s*([^;\r\n]+)/i.exec(pHead)?.[1]?.trim().toLowerCase() || "text/plain";
    const charset = /charset="?([^";\r\n]+)"?/i.exec(pHead)?.[1]?.trim() || "utf-8";
    const te = /Content-Transfer-Encoding:\s*([^\r\n]+)/i.exec(pHead)?.[1]?.trim().toLowerCase() || "";
    const disp = /Content-Disposition:\s*([^\r\n]+)/i.exec(pHead)?.[1] || "";
    const nameMatch = /filename="?([^";\r\n]+)"?/i.exec(disp) || /name="?([^";\r\n]+)"?/i.exec(pHead);

    if (ct.startsWith("multipart/")) {
      const nestedInput = isRawLatin1
        ? Uint8Array.from(part.replace(/^\r?\n/, ""), (c) => c.charCodeAt(0) & 0xff)
        : part.replace(/^\r?\n/, "");
      const nested = parseSimpleMime(nestedInput);
      if (!plainText && nested.text) plainText = nested.text;
      attachments.push(...nested.attachments);
      continue;
    }

    if (nameMatch || /attachment/i.test(disp)) {
      const filename = decodeRfc2047(nameMatch?.[1] || "attachment").replace(/[<>\r\n]/g, "").slice(0, 120);
      const isText = /\.(log|txt|ini|cfg|json|csv|md)$/i.test(filename) || ct.startsWith("text/");
      if (isText) {
        const content = decodeMimePartBody(pBody, te, charset, isRawLatin1);
        attachments.push({ filename, isText: true, content: content.slice(0, 16000) });
      } else {
        attachments.push({ filename, isText: false, contentType: ct, sizeEstimate: Math.round(pBody.replace(/\s+/g, "").length * 0.75) });
      }
    } else if (ct === "text/plain" && !plainText) {
      plainText = stripQuotedReply(decodeMimePartBody(pBody, te, charset, isRawLatin1));
    } else if (ct === "text/html" && !htmlText) {
      htmlText = stripQuotedReply(htmlToPlainText(decodeMimePartBody(pBody, te, charset, isRawLatin1)));
    }
  }

  return { text: plainText || htmlText, attachments };
}

export async function handleInboundEmail(message, env) {
  const toAddr = extractBareEmail(message.to || message.headers?.get("to"));
  const fromCandidates = new Set(
    [extractBareEmail(message.from), extractBareEmail(message.headers?.get("from")), extractBareEmail(message.headers?.get("reply-to"))].filter(Boolean)
  );
  const subject = decodeRfc2047(message.headers?.get("subject") ?? "");

  let repo = null;
  let issueNumber = null;
  let sigValid = false;

  const plusMatch = /^issues\+(refix|bluestar)-(\d+)-([0-9a-f]{16})@/i.exec(toAddr);
  if (plusMatch) {
    repo = plusMatch[1].toLowerCase() === "refix" ? "ReFix" : "BlueStar";
    issueNumber = parseInt(plusMatch[2], 10);
    const expected = await replyTokenFor(env, repo, issueNumber);
    sigValid = expected === plusMatch[3].toLowerCase();
  } else {
    const refHeaders = `${message.headers?.get("in-reply-to") ?? ""} ${message.headers?.get("references") ?? ""}`;
    const refMatch = /<issue-(refix|bluestar)-(\d+)@coronas\.studio>/i.exec(refHeaders);
    const subjMatch = /\[(ReFix|BlueStar)\s*#(\d+)\]/i.exec(subject);
    const match = refMatch || subjMatch;
    if (match) {
      repo = match[1].toLowerCase() === "refix" ? "ReFix" : "BlueStar";
      issueNumber = parseInt(match[2], 10);
    }
  }

  if (!repo || !issueNumber) return { ok: false, reason: "no_issue_match" };

  // Verify either valid HMAC reply address OR sender matches stored reporter email in D1.
  const info = await lookupReporterEmail(env, repo, issueNumber);
  const storedEmail = info?.contact_email ? info.contact_email.toLowerCase().trim() : "";
  const senderMatches = Boolean(storedEmail && fromCandidates.has(storedEmail));
  if (!sigValid && !senderMatches) return { ok: false, reason: "sender_mismatch" };

  const rawBytes = new Uint8Array(await new Response(message.raw).arrayBuffer());
  const { text, attachments } = parseSimpleMime(rawBytes);
  if (!text && !attachments.length) return { ok: false, reason: "empty_body" };

  const lines = [BRIDGE_MARKER, "> **Email reply from reporter**", ""];
  if (text) lines.push(text.slice(0, 8000), "");

  for (const att of attachments.slice(0, 5)) {
    if (att.isText && att.content) {
      const safe = att.content.replace(/```/g, "` ` `");
      lines.push(`<details>\n<summary>Attachment: <code>${att.filename}</code></summary>\n\n\`\`\`text\n${safe}\n\`\`\`\n\n</details>`, "");
    } else {
      const kb = Math.max(1, Math.round((att.sizeEstimate || 0) / 1024));
      lines.push(`- Attachment received: \`${att.filename}\` (${att.contentType || "file"}, ~${kb} KB)`, "");
    }
  }

  const token = await getGitHubToken(env);
  if (!token) return { ok: false, reason: "no_token" };
  const owner = env.ADMIN_LOGIN || "Coronitaa";
  const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/issues/${issueNumber}/comments`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "coronas-community",
      "Content-Type": "application/json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    body: JSON.stringify({ body: lines.join("\n").trim() }),
  });
  return { ok: res.ok, status: res.status };
}
