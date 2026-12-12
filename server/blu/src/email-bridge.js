// Bidirectional Email <-> GitHub Issues bridge (issues@coronas.studio) + optional GitHub App bot auth.
// Outbound: Resend HTTP API (free tier: 3,000 emails/month) when RESEND_API_KEY is configured.
// Inbound: Cloudflare Email Routing -> Worker email() handler.
// GitHub Updates: GitHub Webhook -> POST /github/webhook (HMAC-SHA256 verified with GITHUB_WEBHOOK_SECRET).

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: false });
const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

export const BRIDGE_MARKER = "<!-- coronas-email-bridge -->";
const FROM_ADDR = "Coronas Studio Issues <issues@coronas.studio>";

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

// ---- Outbound Email via Resend ----

export async function sendEmail(env, { to, subject, text, replyTo, inReplyTo, references }) {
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
      ...(Object.keys(headers).length ? { headers } : {}),
    }),
  });
  return { sent: res.ok, status: res.status };
}

export async function sendIssueCreatedEmail(env, { to, repo, issueNumber, issueUrl, gameName, issueBody }) {
  if (!to || !env.RESEND_API_KEY) return;
  const replyTo = await buildReplyAddress(env, repo, issueNumber);
  const subject = `[${repo} #${issueNumber}] ${gameName} - Reporte recibido`;
  const text = [
    `Hola,`,
    ``,
    `Gracias por enviar tu reporte sobre ${gameName}. Creamos el siguiente issue en GitHub para darle seguimiento:`,
    ``,
    `Enlace: ${issueUrl}`,
    ``,
    `Te avisaremos por este mismo correo cuando un desarrollador responda, cambie el estado del issue o se vincule un commit.`,
    `Si querés agregar información, logs o capturas, podés responder directamente a este correo.`,
    ``,
    `--- Copia del reporte ---`,
    ``,
    issueBody,
    ``,
    `Saludos,`,
    `Coronas Studio (issues@coronas.studio)`,
  ].join("\n");

  await sendEmail(env, {
    to,
    subject,
    text,
    replyTo,
    references: threadMessageId(repo, issueNumber),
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
    const replyTo = await buildReplyAddress(env, repoName, issueNum);
    const tid = threadMessageId(repoName, issueNum);
    await sendEmail(env, {
      to: info.contact_email,
      subject: `Re: [${repoName} #${issueNum}] ${info.game_name}`,
      replyTo,
      inReplyTo: tid,
      references: tid,
      text: [
        `Hola,`,
        ``,
        `${author} respondió en tu issue #${issueNum} (${info.game_name}):`,
        ``,
        body,
        ``,
        `Ver en GitHub: ${commentUrl}`,
        `Podés responder directamente a este correo para contestar en el issue.`,
      ].join("\n"),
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

    const replyTo = await buildReplyAddress(env, repoName, issueNum);
    const tid = threadMessageId(repoName, issueNum);
    const stateEs = newState === "closed" ? "CERRADO" : "REABIERTO";
    await sendEmail(env, {
      to: info.contact_email,
      subject: `Re: [${repoName} #${issueNum}] ${info.game_name} (${stateEs})`,
      replyTo,
      inReplyTo: tid,
      references: tid,
      text: [
        `Hola,`,
        ``,
        `El estado de tu issue #${issueNum} (${info.game_name}) cambió a: ${stateEs}.`,
        `Ver en GitHub: ${payload.issue?.html_url}`,
        ``,
        `Si necesitás agregar algo, podés responder directamente a este correo.`,
      ].join("\n"),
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
      const replyTo = await buildReplyAddress(env, repoName, issueNum);
      const tid = threadMessageId(repoName, issueNum);
      const list = commits.map((c) => `- ${c.id}: ${c.message}\n  ${c.url}`).join("\n");
      await sendEmail(env, {
        to: info.contact_email,
        subject: `Re: [${repoName} #${issueNum}] ${info.game_name} - Referencia en commit`,
        replyTo,
        inReplyTo: tid,
        references: tid,
        text: [
          `Hola,`,
          ``,
          `Se referenció tu issue #${issueNum} (${info.game_name}) en los siguientes commits de ${repoName}:`,
          ``,
          list,
          ``,
          `Podés responder directamente a este correo si querés dejar un comentario.`,
        ].join("\n"),
      });
      notified++;
    }
    return { ok: true, notified };
  }

  return { ok: true, ignored: event };
}

// ---- Inbound Email -> GitHub Issue Comment (with text & attachment extraction) ----

function decodeQuotedPrintable(str) {
  return str
    .replace(/=\r?\n/g, "")
    .replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function decodeBase64Text(str) {
  try {
    const clean = str.replace(/\s+/g, "");
    const bin = atob(clean);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return dec.decode(bytes);
  } catch {
    return "";
  }
}

function stripQuotedReply(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  const out = [];
  for (const line of lines) {
    if (/^(On .+ wrote:|El .+ escribió:|----+ ?Original Message|From: .+@)/i.test(line.trim())) break;
    if (line.trim().startsWith(">")) continue;
    out.push(line);
  }
  return out.join("\n").trim();
}

export function parseSimpleMime(rawEmail) {
  const splitIdx = rawEmail.search(/\r?\n\r?\n/);
  if (splitIdx === -1) return { text: stripQuotedReply(rawEmail), attachments: [] };
  const head = rawEmail.slice(0, splitIdx);
  const body = rawEmail.slice(splitIdx).replace(/^\r?\n\r?\n/, "");
  const boundaryMatch = /boundary="?([^";\r\n]+)"?/i.exec(head);

  if (!boundaryMatch) {
    const te = /Content-Transfer-Encoding:\s*([^\r\n]+)/i.exec(head)?.[1]?.trim().toLowerCase() || "";
    const decoded = te === "base64" ? decodeBase64Text(body) : te === "quoted-printable" ? decodeQuotedPrintable(body) : body;
    return { text: stripQuotedReply(decoded), attachments: [] };
  }

  const boundary = boundaryMatch[1];
  const parts = body.split("--" + boundary).slice(1);
  let plainText = "";
  const attachments = [];

  for (const part of parts) {
    if (part.trim().startsWith("--")) break;
    const pIdx = part.search(/\r?\n\r?\n/);
    if (pIdx === -1) continue;
    const pHead = part.slice(0, pIdx);
    const pBody = part.slice(pIdx).replace(/^\r?\n\r?\n/, "").replace(/\r?\n$/, "");
    const ct = /Content-Type:\s*([^;\r\n]+)/i.exec(pHead)?.[1]?.trim().toLowerCase() || "text/plain";
    const te = /Content-Transfer-Encoding:\s*([^\r\n]+)/i.exec(pHead)?.[1]?.trim().toLowerCase() || "";
    const disp = /Content-Disposition:\s*([^\r\n]+)/i.exec(pHead)?.[1] || "";
    const nameMatch = /filename="?([^";\r\n]+)"?/i.exec(disp) || /name="?([^";\r\n]+)"?/i.exec(pHead);

    if (ct.startsWith("multipart/")) {
      const nested = parseSimpleMime(part.replace(/^\r?\n/, ""));
      if (!plainText && nested.text) plainText = nested.text;
      attachments.push(...nested.attachments);
      continue;
    }

    if (nameMatch || /attachment/i.test(disp)) {
      const filename = (nameMatch?.[1] || "attachment").replace(/[<>\r\n]/g, "").slice(0, 120);
      const isText = /\.(log|txt|ini|cfg|json|csv|md)$/i.test(filename) || ct.startsWith("text/");
      if (isText) {
        const content = te === "base64" ? decodeBase64Text(pBody) : te === "quoted-printable" ? decodeQuotedPrintable(pBody) : pBody;
        attachments.push({ filename, isText: true, content: content.slice(0, 16000) });
      } else {
        attachments.push({ filename, isText: false, contentType: ct, sizeEstimate: Math.round(pBody.replace(/\s+/g, "").length * 0.75) });
      }
    } else if (ct === "text/plain" && !plainText) {
      const decoded = te === "base64" ? decodeBase64Text(pBody) : te === "quoted-printable" ? decodeQuotedPrintable(pBody) : pBody;
      plainText = stripQuotedReply(decoded);
    }
  }

  return { text: plainText, attachments };
}

export async function handleInboundEmail(message, env) {
  const toAddr = String(message.to ?? "").toLowerCase();
  const fromAddr = String(message.from ?? "").toLowerCase().trim();
  const subject = String(message.headers?.get("subject") ?? "");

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
    const subjMatch = /\[(ReFix|BlueStar)\s*#(\d+)\]/i.exec(subject);
    if (subjMatch) {
      repo = subjMatch[1].toLowerCase() === "refix" ? "ReFix" : "BlueStar";
      issueNumber = parseInt(subjMatch[2], 10);
    }
  }

  if (!repo || !issueNumber) return;

  // Verify either valid HMAC reply address OR sender matches stored reporter email in D1.
  const info = await lookupReporterEmail(env, repo, issueNumber);
  const senderMatches = Boolean(info?.contact_email && info.contact_email.toLowerCase().trim() === fromAddr);
  if (!sigValid && !senderMatches) return;

  const rawText = await new Response(message.raw).text();
  const { text, attachments } = parseSimpleMime(rawText);
  if (!text && !attachments.length) return;

  const lines = [BRIDGE_MARKER, "**Respuesta del usuario por correo electrónico:**", ""];
  if (text) lines.push(text.slice(0, 8000), "");

  for (const att of attachments.slice(0, 5)) {
    if (att.isText && att.content) {
      const safe = att.content.replace(/```/g, "` ` `");
      lines.push(`<details>\n<summary>Adjunto: ${att.filename}</summary>\n\n\`\`\`text\n${safe}\n\`\`\`\n\n</details>`, "");
    } else {
      const kb = Math.max(1, Math.round((att.sizeEstimate || 0) / 1024));
      lines.push(`> Adjunto recibido por correo: \`${att.filename}\` (${att.contentType || "archivo"}, ~${kb} KB).`, "");
    }
  }

  const token = await getGitHubToken(env);
  if (!token) return;
  const owner = env.ADMIN_LOGIN || "Coronitaa";
  await fetch(`https://api.github.com/repos/${owner}/${repo}/issues/${issueNumber}/comments`, {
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
}
