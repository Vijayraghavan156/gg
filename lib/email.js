const fs = require('fs');
const path = require('path');
const { db } = require('../db');

const APP_NAME = 'Compliance Sphere';
const DEFAULT_FROM = `${APP_NAME} <noreply@isms.local>`;
const DEV_OUTBOX_PATH = path.resolve(process.env.EMAIL_DEV_OUTBOX ||
  path.join(__dirname, '..', 'data', 'email-dev-outbox.log'));

function appBaseUrl() {
  return (process.env.APP_BASE_URL || 'http://localhost:3000').replace(/\/+$/, '');
}

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function htmlToText(html) {
  const decode = t => t.replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  return decode(String(html || '')
    .replace(/<head[\s\S]*?<\/head>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<div[^>]*display:none[^>]*>[\s\S]*?<\/div>/gi, '')
    .replace(/>\s*\n\s*/g, '>')
    .replace(/\s*\n\s*</g, '<')
    .replace(/<\/h[1-6]>/gi, '$&\n\n')
    .replace(/<\/(div|td|tr|table)>/gi, '$&\n')
    .replace(/<a\s[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (all, href, inner) => {
      const label = inner.replace(/<[^>]+>/g, '');
      const target = decode(href).replace(/^mailto:/i, '');
      return decode(label).trim() === target ? label : `${label} (${href.replace(/^mailto:/i, '')})`;
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<\/li>/gi, '\n')
    .replace(/<\/(ul|ol)>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, ''))
    .split('\n').map(l => l.replace(/[ \t]+/g, ' ').trim()).join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function decodeEntities(text) {
  return String(text)
    .replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (all, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (all, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');
}

function stripHtml(html) {
  return decodeEntities(String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, ''))
    .split('\n').map(l => l.replace(/[ \t]+/g, ' ').trim()).join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function getFirmEmailSettings(firmId) {
  if (!firmId) return null;
  let row = await db.prepare('SELECT * FROM firm_email_settings WHERE firm_id=?').get(firmId);
  if (!row) {
    await db.prepare(`INSERT INTO firm_email_settings (firm_id, from_name, from_email, reply_to, enabled)
                VALUES (?, NULL, NULL, NULL, 1) ON CONFLICT (firm_id) DO NOTHING`).run(firmId);
    row = await db.prepare('SELECT * FROM firm_email_settings WHERE firm_id=?').get(firmId);
  }
  return row;
}

async function resolveFrom(firmId, override) {
  if (override) return override;
  const s = firmId ? await getFirmEmailSettings(firmId) : null;
  if (s && s.from_email) {
    return s.from_name ? `${s.from_name} <${s.from_email}>` : s.from_email;
  }
  return process.env.EMAIL_FROM_DEFAULT || DEFAULT_FROM;
}

async function resolveReplyTo(firmId, override) {
  if (override) return override;
  const s = firmId ? await getFirmEmailSettings(firmId) : null;
  return (s && s.reply_to) || null;
}

function renderEmailLayout({ headline, intro, bodyHtml, ctaText, ctaUrl, footnote, fromName, plain = false }) {
  const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,system-ui,Roboto,Helvetica,Arial,sans-serif";
  const safeHeadline = escapeHtml(headline || APP_NAME);
  const safeFrom = escapeHtml(fromName || APP_NAME);
  const preheader = escapeHtml(intro || headline || '');
  const cta = ctaText && ctaUrl
    ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:28px 0 4px;">
         <tr><td bgcolor="#1a1a1a" style="border-radius:6px;background:#1a1a1a;">
           <a href="${escapeHtml(ctaUrl)}" style="display:inline-block;padding:12px 24px;font-family:${FONT};font-size:14px;font-weight:500;color:#ffffff;text-decoration:none;letter-spacing:0.01em;">${escapeHtml(ctaText)}</a>
         </td></tr>
       </table>
       <p style="margin:0;font-size:12px;line-height:1.55;color:#8a8a82;font-family:${FONT};">Or paste this link into your browser:<br><a href="${escapeHtml(ctaUrl)}" style="color:#1a1a1a;word-break:break-all;text-decoration:underline;">${escapeHtml(ctaUrl)}</a></p>`
    : '';
  const introBlock = intro ? `<p style="margin:0 0 16px;font-size:15px;line-height:1.65;color:#2a2a28;font-family:${FONT};">${escapeHtml(intro)}</p>` : '';
  const foot = footnote ? `<p style="margin:28px 0 0;padding-top:20px;border-top:1px solid #ecebe5;font-size:12px;line-height:1.6;color:#9a9a92;font-family:${FONT};">${footnote}</p>` : '';

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"><title>${safeHeadline}</title></head>
<body style="margin:0;padding:0;background:#fafaf8;font-family:${FONT};-webkit-font-smoothing:antialiased;">
  <div style="display:none;max-height:0;overflow:hidden;mso-hide:all;opacity:0;color:#fafaf8;font-size:1px;line-height:1px;">${preheader}</div>
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background:#fafaf8;">
    <tr><td align="center" style="padding:40px 16px;">
      <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="600" bgcolor="#ffffff" style="max-width:600px;width:100%;background:#ffffff;border:1px solid #dcdad2;border-radius:10px;">
${plain ? '' : `        <tr><td style="padding:20px 36px;border-bottom:1px solid #ecebe5;">
          <span style="font-family:${FONT};font-size:15px;font-weight:500;letter-spacing:-0.01em;color:#1a1a1a;">${safeFrom}</span>
        </td></tr>
`}        <tr><td style="padding:32px 36px 36px;">
          <h1 style="margin:0 0 18px;font-family:${FONT};font-size:22px;font-weight:500;line-height:1.35;color:#1a1a1a;letter-spacing:-0.4px;">${safeHeadline}</h1>
          ${introBlock}
          ${bodyHtml || ''}
          ${cta}
          ${foot}
        </td></tr>
      </table>
      <div style="margin-top:18px;font-size:11px;line-height:1.5;color:#a8a8a0;font-family:${FONT};letter-spacing:0.02em;">Sent by ${safeFrom} via ${APP_NAME}</div>
    </td></tr>
  </table>
</body></html>`;
}

async function postToBrevo({ from, to, subject, html, text, replyTo }) {
  const apiKey = process.env.BREVO_API_KEY;
  if (!apiKey) return { ok: false, error: 'BREVO_API_KEY not set' };

  const verifiedEmail = process.env.BREVO_SENDER_EMAIL || process.env.GMAIL_USER || null;
  const parsed = parseFromHeader(from);
  const senderEmail = verifiedEmail || parsed.email;
  if (!senderEmail) return { ok: false, error: 'No sender email - set BREVO_SENDER_EMAIL.' };
  const sender = parsed.name
    ? { email: senderEmail, name: parsed.name }
    : { email: senderEmail };

  const toList = (Array.isArray(to) ? to : [to]).map(addr => ({ email: addr }));
  const payload = { sender, to: toList, subject, htmlContent: html };
  if (text) payload.textContent = text;
  if (replyTo) {
    const rp = parseFromHeader(replyTo);
    payload.replyTo = rp.name ? { email: rp.email, name: rp.name } : { email: rp.email };
  }

  try {
    const r = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'accept': 'application/json',
        'api-key': apiKey,
        'content-type': 'application/json'
      },
      body: JSON.stringify(payload)
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) {
      return { ok: false, error: body.message || body.code || `HTTP ${r.status}` };
    }
    return { ok: true, id: body.messageId || null };
  } catch (e) {
    return { ok: false, error: e.message || 'fetch failed' };
  }
}

function parseFromHeader(raw) {
  if (!raw) return { name: null, email: null };
  const s = String(raw).trim();
  const m = s.match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
  if (m) return { name: m[1] || null, email: m[2] };
  return { name: null, email: s };
}

let _gmailTransport = null;
function getGmailTransport() {
  if (_gmailTransport) return _gmailTransport;
  const nodemailer = require('nodemailer');
  _gmailTransport = nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    auth: {
      user: process.env.GMAIL_USER,
      pass: (process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, '')
    }
  });
  return _gmailTransport;
}

async function postToGmail({ from, to, subject, html, text, replyTo }) {
  if (!process.env.GMAIL_USER || !process.env.GMAIL_APP_PASSWORD) {
    return { ok: false, error: 'GMAIL_USER / GMAIL_APP_PASSWORD not set' };
  }
  try {
    const t = getGmailTransport();
    const info = await t.sendMail({
      from: forceGmailFrom(from),
      to: Array.isArray(to) ? to.join(', ') : to,
      subject,
      html,
      text,
      replyTo
    });
    return { ok: true, id: info.messageId || null };
  } catch (e) {
    return { ok: false, error: e.message || 'smtp send failed' };
  }
}

function forceGmailFrom(rawFrom) {
  const gmailAddr = process.env.GMAIL_USER;
  if (!rawFrom) return gmailAddr;
  const m = String(rawFrom).match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
  if (m && m[1]) return `${m[1]} <${gmailAddr}>`;
  return gmailAddr;
}

// Amazon SES through the SESv2 API. There are no mail credentials to manage:
// the AWS SDK signs requests with the credentials of the IAM role the app runs
// as (the ECS task role), so the role needs ses:SendEmail on the sending
// identity. SES_REGION turns this provider on and names the SES region.
function sesConfigured() {
  return !!process.env.SES_REGION;
}

let _sesClient = null;
function getSesClient() {
  if (_sesClient) return _sesClient;
  const { SESv2Client } = require('@aws-sdk/client-sesv2');
  _sesClient = new SESv2Client({ region: process.env.SES_REGION, maxAttempts: 3 });
  return _sesClient;
}

async function postToSes({ from, to, subject, html, text, replyTo }, client = null) {
  if (!sesConfigured()) return { ok: false, error: 'SES_REGION not set' };
  try {
    const { SendEmailCommand } = require('@aws-sdk/client-sesv2');
    const body = {};
    if (html) body.Html = { Data: html, Charset: 'UTF-8' };
    if (text) body.Text = { Data: text, Charset: 'UTF-8' };
    const input = {
      FromEmailAddress: from,
      Destination: { ToAddresses: Array.isArray(to) ? to : [to] },
      Content: { Simple: { Subject: { Data: subject, Charset: 'UTF-8' }, Body: body } }
    };
    if (replyTo) input.ReplyToAddresses = [replyTo];
    if (process.env.SES_CONFIGURATION_SET) input.ConfigurationSetName = process.env.SES_CONFIGURATION_SET;
    const out = await (client || getSesClient()).send(new SendEmailCommand(input));
    return { ok: true, id: out && out.MessageId ? out.MessageId : null };
  } catch (e) {
    return { ok: false, error: (e && e.message) || 'SES send failed' };
  }
}

async function postToResend({ from, to, subject, html, text, replyTo, idempotencyKey }) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) return { ok: false, error: 'RESEND_API_KEY not set' };
  const payload = { from, to: Array.isArray(to) ? to : [to], subject, html };
  if (text) payload.text = text;
  if (replyTo) payload.reply_to = replyTo;
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {})
      },
      body: JSON.stringify(payload)
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) {
      return { ok: false, error: body.message || body.error || `HTTP ${r.status}` };
    }
    return { ok: true, id: body.id || null };
  } catch (e) {
    return { ok: false, error: e.message || 'fetch failed' };
  }
}

function writeDevOutbox(record) {
  try {
    const line = `\n===== ${new Date().toISOString()} =====\nFROM: ${record.from}\nTO:   ${record.to}\nSUBJ: ${record.subject}\n\n${record.text || stripHtml(record.html)}\n`;
    fs.appendFileSync(DEV_OUTBOX_PATH, line, 'utf8');
  } catch (_) { }
}

async function sendEmail({
  to,
  subject,
  html,
  text,
  fromOverride,
  replyToOverride,
  firmId = null,
  workspaceId = null,
  relatedType = null,
  relatedId = null,
  idempotencyKey = null,
  outboxRedactions = [],
  outboxRedactionLabel = '[link removed]'
}) {
  if (!to || !subject) {
    throw new Error('sendEmail: to and subject are required');
  }
  if (idempotencyKey != null && !/^[\x21-\x7e]{1,256}$/.test(String(idempotencyKey))) throw new Error('Invalid email idempotency key.');
  const from = await resolveFrom(firmId, fromOverride);
  const replyTo = await resolveReplyTo(firmId, replyToOverride);
  const finalText = text || stripHtml(html);
  const finalHtml = html || `<p>${escapeHtml(finalText)}</p>`;

  const deliveryDisabled = process.env.EMAIL_DELIVERY_DISABLED === '1';
  const hasSes    = !deliveryDisabled && sesConfigured();
  const hasBrevo  = !deliveryDisabled && !!process.env.BREVO_API_KEY;
  const hasGmail  = !deliveryDisabled && !!(process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD);
  const hasResend = !deliveryDisabled && !!process.env.RESEND_API_KEY;
  let provider, ok, providerId = null, error = null;

  if (deliveryDisabled) {
    provider = 'disabled';
    ok = true;
  } else if (hasSes) {
    provider = 'ses';
    const r = await postToSes({ from, to, subject, html: finalHtml, text: finalText, replyTo });
    ok = r.ok;
    providerId = r.id;
    error = r.error || null;
  } else if (hasBrevo) {
    provider = 'brevo';
    const r = await postToBrevo({ from, to, subject, html: finalHtml, text: finalText, replyTo });
    ok = r.ok;
    providerId = r.id;
    error = r.error || null;
  } else if (hasGmail) {
    provider = 'gmail';
    const r = await postToGmail({ from, to, subject, html: finalHtml, text: finalText, replyTo });
    ok = r.ok;
    providerId = r.id;
    error = r.error || null;
  } else if (hasResend) {
    provider = 'resend';
    const r = await postToResend({ from, to, subject, html: finalHtml, text: finalText, replyTo, idempotencyKey });
    ok = r.ok;
    providerId = r.id;
    error = r.error || null;
  } else {
    provider = 'devnull';
    ok = true;
    writeDevOutbox({ from, to, subject, html: finalHtml, text: finalText });
  }

  const status = ok ? 'sent' : 'failed';
  const sentAt = ok ? new Date().toISOString() : null;

  const redact = (value) => {
    let out = value;
    for (const secret of outboxRedactions || []) {
      if (secret) out = String(out).split(String(secret)).join(outboxRedactionLabel);
    }
    return out;
  };
  const storedSubject = redact(subject);
  const storedHtml = redact(finalHtml);
  const storedText = redact(finalText);

  const insertId = (await db.prepare(`INSERT INTO email_outbox
    (firm_id, workspace_id, to_email, from_email, subject, body_html, body_text,
     related_type, related_id, status, provider, provider_message_id, error_message, sent_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    firmId, workspaceId,
    Array.isArray(to) ? to.join(', ') : to,
    from, storedSubject, storedHtml, storedText,
    relatedType, relatedId == null ? null : String(relatedId),
    status, provider, providerId, error, sentAt
  )).lastInsertRowid;

  return { ok, id: insertId, provider, providerId, error };
}

async function sendTestEmail(firmId, to) {
  const baseUrl = appBaseUrl();
  const html = renderEmailLayout({
    headline: 'Email delivery is wired up',
    intro: `This is a test message from ${APP_NAME}. If you can read it, transactional mail (policy approval requests, audit invites, NC assignments) will reach this inbox the same way.`,
    bodyHtml: `<p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#51525c;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Arial,sans-serif;">No action needed - this is just a connectivity check.</p>`,
    ctaText: `Open ${APP_NAME}`,
    ctaUrl: baseUrl,
    footnote: `Provider: ${process.env.RESEND_API_KEY ? 'Resend' : 'dev fallback (no RESEND_API_KEY configured)'}. To change the From address, open Admin → Email.`,
    fromName: APP_NAME
  });
  return await sendEmail({
    to,
    subject: `[${APP_NAME}] Test email - delivery is working`,
    html,
    firmId,
    relatedType: 'test',
    relatedId: null
  });
}

async function sendMagicLinkApprovalEmail({
  toEmail, toName, docName, docVersion, workspaceName,
  workspaceId, firmId, submitterName, token, sequence,
  totalApprovers, roleLabel, expiresAt, changeSummary, relatedDocId
}) {
  const baseUrl = appBaseUrl();
  const approveUrl = `${baseUrl}/approve/${token}`;
  const greeting = toName ? `Hi ${toName},` : 'Hi,';
  const seqLine = totalApprovers > 1
    ? `You are approver #${sequence} of ${totalApprovers} in the chain.`
    : 'You are the sole approver on this document.';
  const expiryStr = new Date(expiresAt).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });

  const bodyHtml = `
    <p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#27272a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Arial,sans-serif;">${escapeHtml(greeting)}</p>
    <p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#51525c;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Arial,sans-serif;"><strong>${escapeHtml(submitterName || 'The ISMS team')}</strong> at <strong>${escapeHtml(workspaceName)}</strong> is asking for your approval on a policy document. ${escapeHtml(seqLine)}</p>
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:0 0 16px;border:1px solid #ecebe5;border-radius:6px;background:#fafaf8;">
      <tr><td style="padding:14px 18px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,system-ui,Arial,sans-serif;">
        <div style="font-size:11px;letter-spacing:0.06em;text-transform:uppercase;color:#9c9ca5;margin-bottom:6px;">Document</div>
        <div style="font-size:15px;font-weight:500;color:#1a1a1a;margin-bottom:6px;">${escapeHtml(docName)} <span style="color:#9c9ca5;font-weight:400;">· v${docVersion}</span></div>
        ${roleLabel ? `<div style="font-size:12px;color:#71717a;margin-bottom:8px;">Acting as: ${escapeHtml(roleLabel)}</div>` : ''}
        ${changeSummary ? `<div style="font-size:11px;letter-spacing:0.06em;text-transform:uppercase;color:#9c9ca5;margin:10px 0 4px;">Summary of changes</div><div style="font-size:13px;line-height:1.55;color:#51525c;">${escapeHtml(changeSummary)}</div>` : ''}
      </td></tr>
    </table>
    <p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#51525c;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Arial,sans-serif;">Click the button below to review the full document and approve or reject it. You don't need an account - the link itself is your credential.</p>`;

  const footnote = `This link is unique to you and expires on <strong>${escapeHtml(expiryStr)}</strong>. Treat it like a password - anyone who has it can decide on your behalf. Your decision is recorded with the IP address and time, and shows up on the document's audit trail.`;

  return await sendEmail({
    to: toEmail,
    subject: `[${workspaceName}] Approval requested: ${docName} (v${docVersion})`,
    html: renderEmailLayout({
      headline: 'A document is ready for your approval',
      bodyHtml,
      ctaText: 'Review and decide',
      ctaUrl: approveUrl,
      footnote,
      fromName: workspaceName
    }),
    firmId,
    workspaceId,
    relatedType: 'doc_approval_magic_link',
    relatedId: relatedDocId
  });
}

async function sendAcknowledgementEmail({ toEmail, toName, documentName, versionNumber, workspaceName, workspaceId, firmId, token, dueDate, campaignId }) {
  const url = `${appBaseUrl()}/ack/${token}`;
  const greeting = toName ? `Hi ${toName},` : 'Hi,';
  const bodyHtml = `
    <p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#27272a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Arial,sans-serif;">${escapeHtml(greeting)}</p>
    <p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#51525c;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Arial,sans-serif;"><strong>${escapeHtml(workspaceName)}</strong> asks you to read <strong>${escapeHtml(documentName)}</strong> (version ${escapeHtml(String(versionNumber))}) and confirm that you have read it${dueDate ? ` by ${escapeHtml(dueDate)}` : ''}.</p>
    <p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#51525c;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Arial,sans-serif;">The link below opens the document. You don't need an account.</p>`;
  return await sendEmail({
    to: toEmail,
    subject: `[${workspaceName}] Please read and acknowledge: ${documentName}`,
    html: renderEmailLayout({
      headline: 'A document for you to read',
      bodyHtml,
      ctaText: 'Read and acknowledge',
      ctaUrl: url,
      footnote: 'This link is unique to you. Please don\'t forward it.',
      fromName: workspaceName,
    }),
    firmId,
    workspaceId,
    relatedType: 'doc_ack_campaign',
    relatedId: campaignId || null,
  });
}

async function sendVendorQuestionnaireEmail({ toEmail, toName, clientName, url, expiresAt, workspaceId, firmId, requestId,
  firmName = '', expiryDay = '', contact = null, facts = null, override = null, thirdPartyName = '', renderOnly = false, title = '', list = null, replyTo = null, signature = null }) {
  if (Array.isArray(list) && list.length > 1) {
    return sendVendorQuestionnairesEmail({ toEmail, toName, clientName, workspaceId, firmId, requestId, firmName, contact, list, renderOnly, signature });
  }
  const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Arial,sans-serif";
  const para = (html, color = '#1b1f24') => `<p style="margin:0 0 14px;font-size:14px;line-height:1.6;color:${color};font-family:${FONT};">${html}</p>`;
  const from = firmName || clientName;
  const until = expiryDay || new Date(expiresAt).toLocaleDateString('en-GB', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
  const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  const parts = [para(escapeHtml(toName ? `Dear ${toName},` : 'Hello,'))];
  const named = String(title || '').trim();
  const what = named ? `a questionnaire, <strong>${escapeHtml(named)}</strong>` : 'a security questionnaire';
  parts.push(para(firmName
    ? `${escapeHtml(firmName)} is reviewing, on behalf of <strong>${escapeHtml(clientName)}</strong>, the security of the services you provide to them, and asks you to answer ${what}.`
    : `<strong>${escapeHtml(clientName)}</strong> asks you to answer ${what} about the services you provide to them.`));
  parts.push(para(`Please submit your answers by <strong>${escapeHtml(until)}</strong>, when the link stops working.`));
  if (facts && facts.total) {
    parts.push(para(`There are ${escapeHtml(plural(facts.total, 'question'))} in ${escapeHtml(plural(facts.sections, 'section'))}. You can stop and return at any time: what you save stays there until you submit. You don't need an account.`));
    if (facts.documentGroups && facts.documentGroups.length) {
      const items = facts.documentGroups.map(g => `<li style="margin:0 0 4px;">${escapeHtml(g.group)} (${g.count})</li>`).join('');
      parts.push(para('It will help to have these documents to hand:'));
      parts.push(`<ul style="margin:0 0 14px;padding-left:20px;font-size:14px;line-height:1.6;color:#1b1f24;font-family:${FONT};">${items}</ul>`);
    } else if (facts.documentRequests) {
      parts.push(para(`${escapeHtml(plural(facts.documentRequests, 'answer asks', 'answers ask'))} for a supporting document, often the same policy or report for several. The first page of the questionnaire lists them.`));
    }
  }
  const o = override || {};
  const rich = o.format === 'rich';
  const fillD = { clientName, thirdPartyName, firmName, toName, until, contact };
  const markup = rich ? require('./tprm/email-markup') : null;
  const fill = txt => (rich ? markup.fillLine(txt, fillD) : fillTprmPlaceholders(txt, fillD));
  const own = txt => (rich ? markup.toHtmlBlocks(txt, fillD)
    : String(fillTprmPlaceholders(txt, fillD)).split(/\n{2,}/).map(x => x.trim()).filter(Boolean).map(x => para(escapeHtml(x))));
  if (o.opening) parts.splice(1, 0, ...own(o.opening));
  if (o.closing) parts.push(...own(o.closing));
  if (contact && contact.email) {
    parts.push(para(`If anything is unclear, write to ${contact.name ? `${escapeHtml(contact.name)} at ` : ''}<a href="mailto:${escapeHtml(contact.email)}" style="color:#1f3a5f;">${escapeHtml(contact.email)}</a>.`));
  }
  if (signature) parts.push(...[require('./tprm/signatures').html(signature)].filter(Boolean));
  const subject = named
    ? (firmName ? `${named} from ${firmName} for ${clientName}` : `[${clientName}] ${named} for you to answer`)
    : (o.subject && fill(o.subject)) || (firmName ? `Security questionnaire from ${firmName} for ${clientName}` : `[${clientName}] Security questionnaire for you to answer`);
  const html = renderEmailLayout({
    headline: named ? `${named} for ${clientName}` : (o.headline && fill(o.headline)) || `Security questionnaire for ${clientName}`,
    bodyHtml: parts.join('\n'),
    ctaText: 'Open the questionnaire',
    ctaUrl: url,
    footnote: `This link is personal to you and stops working on <strong>${escapeHtml(until)}</strong>. Please don't forward it: anyone who has it can answer on your behalf.`,
    fromName: from,
  });
  const text = htmlToText(html);
  if (renderOnly) return { subject, html, text };
  return await sendEmail({
    to: toEmail,
    subject,
    html,
    text,
    firmId,
    workspaceId,
    relatedType: 'tp_vendor_request',
    relatedId: requestId || null,
    outboxRedactions: [url, String(url).split('/').pop()],
    replyToOverride: replyTo || undefined,
  });
}

async function sendVendorQuestionnairesEmail({ toEmail, toName, clientName, workspaceId, firmId, requestId, firmName = '', contact = null, list, renderOnly = false, signature = null }) {
  const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Arial,sans-serif";
  const para = html => `<p style="margin:0 0 14px;font-size:14px;line-height:1.6;color:#1b1f24;font-family:${FONT};">${html}</p>`;
  const parts = [para(escapeHtml(toName ? `Dear ${toName},` : 'Hello,'))];
  parts.push(para(firmName
    ? `${escapeHtml(firmName)} is reviewing, on behalf of <strong>${escapeHtml(clientName)}</strong>, the services you provide to them, and asks you to answer ${list.length} questionnaires.`
    : `<strong>${escapeHtml(clientName)}</strong> asks you to answer ${list.length} questionnaires about the services you provide to them.`));
  parts.push(para('Each one has its own link and is submitted on its own:'));
  const items = list.map(q => `<li style="margin:0 0 10px;"><strong>${escapeHtml(q.title)}</strong>, by ${escapeHtml(q.until)}<br>`
    + `<a href="${escapeHtml(q.url)}" style="color:#1f3a5f;word-break:break-all;">Open ${escapeHtml(q.title)}</a></li>`).join('');
  parts.push(`<ul style="margin:0 0 14px;padding-left:20px;font-size:14px;line-height:1.6;color:#1b1f24;font-family:${FONT};">${items}</ul>`);
  parts.push(para('You can stop and return at any time: what you save stays there until you submit. You don\'t need an account.'));
  if (contact && contact.email) {
    parts.push(para(`If anything is unclear, write to ${contact.name ? `${escapeHtml(contact.name)} at ` : ''}<a href="mailto:${escapeHtml(contact.email)}" style="color:#1f3a5f;">${escapeHtml(contact.email)}</a>.`));
  }
  if (signature) parts.push(...[require('./tprm/signatures').html(signature)].filter(Boolean));
  const subject = firmName ? `${list.length} questionnaires from ${firmName} for ${clientName}` : `[${clientName}] ${list.length} questionnaires for you to answer`;
  const html = renderEmailLayout({
    headline: `Questionnaires for ${clientName}`,
    bodyHtml: parts.join('\n'),
    footnote: 'These links are personal to you and each stops working on the date shown. Please don\'t forward them: anyone who has them can answer on your behalf.',
    fromName: firmName || clientName,
  });
  const text = htmlToText(html);
  if (renderOnly) return { subject, html, text };
  return await sendEmail({
    to: toEmail, subject, html, text, firmId, workspaceId, relatedType: 'tp_vendor_request', relatedId: requestId || null,
    outboxRedactions: list.flatMap(q => [q.url, String(q.url).split('/').pop()]),
  });
}

const TP_FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Arial,sans-serif";
const tpPara = html => `<p style="margin:0 0 14px;font-size:14px;line-height:1.6;color:#1b1f24;font-family:${TP_FONT};">${html}</p>`;
const tpQuote = text => `<p style="margin:0 0 14px;padding-left:12px;border-left:2px solid #dcdad2;font-size:14px;line-height:1.6;color:#3a3d42;font-family:${TP_FONT};">${escapeHtml(text)}</p>`;
const tpList = items => `<ul style="margin:0 0 14px;padding-left:20px;font-size:14px;line-height:1.6;color:#1b1f24;font-family:${TP_FONT};">${items.map(i => `<li style="margin:0 0 6px;">${i}</li>`).join('')}</ul>`;
const tpPlural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const tpClip = (v, max = 400) => {
  const t = String(v == null ? '' : v).trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  const head = space > Math.floor(max * 0.4) ? cut.slice(0, space).trimEnd() : cut.trimEnd();
  return `${head}...`;
};
const tpOutcome = v => ({
  request_more_information: 'Need more information',
  approve: 'Approve',
  approve_with_conditions: 'Approve with conditions',
  reject: 'Reject',
})[String(v || '').trim()] || String(v || '');
const e = escapeHtml;
const tpDear = d => tpPara(e(d.toName ? `Dear ${d.toName},` : 'Hello,'));
const tpHi = d => tpPara(e(d.toName ? `Hi ${d.toName},` : 'Hi,'));
const tpContact = (d, lead = 'If anything is unclear, write to') => (d.contact && d.contact.email
  ? tpPara(`${lead} ${d.contact.name ? `${e(d.contact.name)} at ` : ''}<a href="mailto:${e(d.contact.email)}" style="color:#1f3a5f;">${e(d.contact.email)}</a>.`)
  : '');
const tpFrom = d => (d.firmName ? `${e(d.firmName)}, on behalf of <strong>${e(d.clientName)}</strong>,` : `<strong>${e(d.clientName)}</strong>`);
const tpProgress = d => (d.total ? ` ${d.answered || 0} of ${tpPlural(d.total, 'question')} ${d.answered === 1 ? 'is' : 'are'} answered so far.` : '');
const TP_USER_FOOT = 'You are getting this because email notifications are on for your account. To stop them, ask your firm administrator.';
const TP_CLIENT_FOOT = 'You are getting this because supplier assurance emails are on for your account. You can turn them off on your Account page in Supplier assurance.';
const TP_NO_LINK_FOOT = 'This reminder does not include the link: use the one you were sent.';
const TP_SIGN_IN_FOOT = 'Sign in with this email address. We will email you a code: there is no password.';
const tpReminderFoot = d => (d.signIn ? TP_SIGN_IN_FOOT : d.url ? tpLinkFoot(d) : TP_NO_LINK_FOOT);
const tpLinkFoot = d => `This is the same link you were sent on ${e(d.sentDay)}. It is personal to you and stops working on <strong>${e(d.until)}</strong>. Please don't forward it: anyone who has it can answer on your behalf.`;

const tpQs = d => d.questionnaireTitle || 'security questionnaire';
const tpQh = d => (d.questionnaireTitle ? e(d.questionnaireTitle) : 'security questionnaire');

const TPRM_TEMPLATES = Object.freeze({
  vendor_reminder_7: d => ({
    subject: `Reminder: ${tpQs(d)} for ${d.clientName}, due ${d.until}`,
    headline: `Your ${tpQs(d)} for ${d.clientName} is due on ${d.until}`,
    paras: [tpDear(d),
      tpPara(`This is a reminder about the ${tpQh(d)} ${tpFrom(d)} sent ${d.signIn ? 'your company' : 'you'} on ${e(d.sentDay)}. Please submit your answers by <strong>${e(d.until)}</strong>, when the link stops working.${e(tpProgress(d))}`),
      tpPara(d.signIn ? 'Sign in with the button below to open it. What was saved is still there.'
        : d.url ? 'Open it with the button below. What you saved is still there, and you do not need an account.'
        : 'Open it with the same link. What you saved is still there, and you do not need an account.'),
      tpContact(d, d.url ? 'If you need more time, write to' : 'If you cannot find the link or need more time, write to')],
    ctaText: d.url ? (d.signIn ? 'Sign in to open the questionnaire' : 'Open the questionnaire') : null, ctaUrl: d.url || null,
    footnote: tpReminderFoot(d),
  }),
  vendor_reminder_1: d => ({
    subject: `Due tomorrow: ${tpQs(d)} for ${d.clientName}`,
    headline: `Your ${tpQs(d)} for ${d.clientName} is due tomorrow`,
    paras: [tpDear(d),
      tpPara(`The link to the ${tpQh(d)} ${tpFrom(d)} sent ${d.signIn ? 'your company' : 'you'} on ${e(d.sentDay)} stops working on <strong>${e(d.until)}</strong>.${e(tpProgress(d))}`),
      tpPara(d.signIn ? 'Sign in with the button below to open it, and submit the answers before then.'
        : d.url ? 'Open it with the button below and submit your answers before then.' : 'Open it with the same link and submit your answers before then.'),
      tpContact(d, d.url ? 'If you need more time, write to' : 'If you cannot find the link or need more time, write to')],
    ctaText: d.url ? (d.signIn ? 'Sign in to open the questionnaire' : 'Open the questionnaire') : null, ctaUrl: d.url || null,
    footnote: tpReminderFoot(d),
  }),
  vendor_overdue: d => ({
    subject: `${d.questionnaireTitle || 'Security questionnaire'} for ${d.clientName}: the link has stopped working`,
    headline: 'The questionnaire link has stopped working',
    paras: [tpDear(d),
      tpPara(`The link to the ${tpQh(d)} ${tpFrom(d)} sent you on ${e(d.sentDay)} stopped working on <strong>${e(d.until)}</strong> before your answers were submitted.${e(tpProgress(d))} What you saved is kept.`),
      tpContact(d, 'To finish it, write to') || tpPara('To finish it, ask the person who sent it for a new link.')],
    footnote: 'A new link, when you get one, opens the answers you saved.',
  }),
  vendor_receipt: d => ({
    subject: `Received: your ${tpQs(d)} for ${d.clientName}`,
    headline: 'Thank you: your answers were received',
    paras: [tpDear(d),
      tpPara(`Your answers to the ${tpQh(d)} for <strong>${e(d.clientName)}</strong> were received on ${e(d.submittedDay)}: ${e(tpPlural(d.total || 0, 'question'))}${d.files ? ` and ${e(tpPlural(d.files, 'document'))}` : ''}.`),
      tpPara(`${d.firmName ? e(d.firmName) : e(d.clientName)} will review them and write to you if anything needs clarifying.`),
      tpContact(d, 'If you have a question meanwhile, write to')],
    footnote: 'You do not need to do anything else.',
  }),
  vendor_clarification: d => {
    const many = Number(d.count) > 1;
    const what = many ? `${Number(d.count)} questions` : 'A question';
    return {
    subject: `${what} about your answers${d.questionnaireTitle ? ` to ${d.questionnaireTitle}` : ''} for ${d.clientName}`,
    headline: `${what} about your answers${d.questionnaireTitle ? ` to ${d.questionnaireTitle}` : ''} for ${d.clientName}`,
    paras: [tpDear(d),
      tpPara(`While reviewing your ${tpQh(d)}, ${d.firmName ? e(d.firmName) : e(d.clientName)} has ${many ? `${Number(d.count)} questions` : `a question${d.questionLabel || d.questionId ? ` about ${e(d.questionLabel || d.questionId)}` : ''}`}:`),
      many ? tpList(String(d.body || '').split(/\n{2,}/).filter(Boolean).map(x => e(tpClip(x, 1000)))) : tpQuote(tpClip(d.body, 1000)),
      d.url ? tpPara(`${d.signIn ? 'Sign in with the button below to answer' : 'Answer'} ${many ? 'them' : 'it'}${d.signIn ? '' : ' with the button below'}. Only ${many ? 'these questions are' : 'the question is'} open: your other answers stay as you submitted them.`)
        : tpPara(`Answer ${many ? 'them' : 'it'} with the link you were sent on ${e(d.sentDay)}, which works until ${e(d.until)}. Only ${many ? 'these questions are' : 'the question is'} open: your other answers stay as you submitted them.`),
      tpContact(d)],
    ctaText: d.url ? (d.signIn ? 'Sign in to answer' : many ? 'Answer the questions' : 'Answer the question') : null,
    ctaUrl: d.url || null,
    footnote: d.signIn ? TP_SIGN_IN_FOOT : d.url ? `This link is personal to you and stops working on <strong>${e(d.until)}</strong>. Please don't forward it: anyone who has it can answer on your behalf.` : 'This email does not include the link: use the one you were sent.',
  };
  },
  conditions_link: d => ({
    subject: `Conditions agreed for ${d.clientName}: please send your evidence`,
    headline: `Conditions to meet for ${d.clientName}`,
    paras: [tpDear(d),
      tpPara(`${tpFrom(d)} asks you for evidence that ${(d.conditions || []).length === 1 ? 'this condition is' : 'these conditions are'} met:`),
      tpList((d.conditions || []).map(c => `${e(c.text)}${c.due ? ` <span style="color:#6b6f76;">(by ${e(c.due)})</span>` : ''}`)),
      tpPara('Open the page with the button below and attach a document or write a note for each. You do not need an account.'),
      tpContact(d)],
    ctaText: 'Send evidence',
    ctaUrl: d.url,
    footnote: `This link is personal to you and stops working on <strong>${e(d.until)}</strong>. Please don't forward it.`,
  }),
  consultant_submitted: d => ({
    subject: `[${d.clientName}] ${d.thirdPartyName} submitted ${d.questionnaireTitle || 'the questionnaire'}`,
    headline: `${d.thirdPartyName} submitted ${d.questionnaireTitle || 'the questionnaire'}`,
    paras: [tpHi(d),
      tpPara(`${e(d.thirdPartyName)} submitted ${d.questionnaireTitle ? e(d.questionnaireTitle) : 'the questionnaire'} for ${e(d.clientName)} on ${e(d.submittedDay)}: ${e(tpPlural(d.total || 0, 'question'))}${d.files ? ` and ${e(tpPlural(d.files, 'document'))}` : ''}. The answers are ready to review.`)],
    ctaText: 'Review the answers', ctaUrl: d.url, footnote: TP_USER_FOOT,
  }),
  consultant_vendor_comment: d => {
    const list = Array.isArray(d.comments) && d.comments.length ? d.comments : d.questionId ? [{ questionId: d.questionId, ref: d.questionRef, body: d.body }] : [];
    const who = d.authorName ? `${d.authorName} at ${d.thirdPartyName}` : d.thirdPartyName;
    return {
      subject: `[${d.clientName}] ${d.thirdPartyName} left ${list.length === 1 ? `a comment on ${list[0].ref ? `q${String(list[0].ref).slice(1)}` : list[0].questionId}` : `${list.length} comments`} in the questionnaire`,
      headline: `${d.thirdPartyName} left ${list.length === 1 ? 'a comment' : 'comments'} for the reviewers`,
      paras: [tpHi(d),
        tpPara(`${e(who)} left ${list.length === 1 ? 'a comment' : 'these comments'} while answering the questionnaire for ${e(d.clientName)}. The questionnaire is not submitted yet.`),
        ...list.slice(0, 10).map(c => `${tpPara(`<strong>${e(c.ref || c.questionId)}</strong>`)}${tpQuote(tpClip(c.body, 600))}`),
        d.replyTo && d.replyTo.email
          ? tpPara(`The supplier was told that replies come from you. To reply, write to ${d.replyTo.name ? `${e(d.replyTo.name)} at ` : ''}<a href="mailto:${e(d.replyTo.email)}" style="color:#1f3a5f;">${e(d.replyTo.email)}</a>.`)
          : tpPara('The supplier was told that replies come from you by email.')],
      ctaText: 'Open the assessment', ctaUrl: d.url, footnote: TP_USER_FOOT,
    };
  },
  consultant_clarification_answered: d => ({
    subject: `[${d.clientName}] ${d.thirdPartyName} answered a clarification`,
    headline: `${d.thirdPartyName} answered a clarification`,
    paras: [tpHi(d),
      tpPara(`${e(d.thirdPartyName)} answered your question${d.questionId ? ` on ${e(d.questionId)}` : ''}:`),
      tpQuote(tpClip(d.response, 600)),
      d.withFile ? tpPara('They attached a document.') : ''],
    ctaText: 'Open the answer', ctaUrl: d.url, footnote: TP_USER_FOOT,
  }),
  consultant_client_decided: d => {
    const outLabel = tpOutcome(d.outcomeLabel);
    const recLabel = tpOutcome(d.recommendedLabel);
    return {
      subject: `[${d.clientName}] Decision on ${d.thirdPartyName}: ${outLabel}`,
      headline: `${d.clientName} decided on ${d.thirdPartyName}`,
      paras: [tpHi(d),
        tpPara(`${e(d.deciderName || 'The client')} recorded the decision <strong>${e(outLabel)}</strong> on version ${e(String(d.version || 1))} of the recommendation${d.diverges ? `, which differs from the recommendation (${e(recLabel)})${d.riskUntil ? `. The risk is accepted until ${e(d.riskUntil)}` : ''}` : ''}.`),
        d.rationale ? tpQuote(tpClip(d.rationale, 600)) : ''],
      ctaText: 'Open the assessment', ctaUrl: d.url, footnote: TP_USER_FOOT,
    };
  },
  consultant_proof_uploaded: d => ({
    subject: `[${d.clientName}] ${d.thirdPartyName} sent evidence for condition ${d.position}`,
    headline: `Evidence to check from ${d.thirdPartyName}`,
    paras: [tpHi(d),
      tpPara(`${e(d.thirdPartyName)} sent evidence for condition ${e(String(d.position))}${d.files ? ` (${e(tpPlural(d.files, 'file'))})` : ''}:`),
      tpQuote(tpClip(d.conditionText, 400)),
      d.note ? tpPara(`Their note: ${e(tpClip(d.note, 400))}`) : ''],
    ctaText: 'Check the evidence', ctaUrl: d.url, footnote: TP_USER_FOOT,
  }),
  vendor_proof_accepted: d => ({
    subject: `Evidence accepted: condition ${d.position} for ${d.clientName}`,
    headline: d.fromFirm
      ? (d.remaining ? `Condition ${d.position} is now met` : 'Every condition is met: nothing more is needed')
      : (d.remaining ? `Your evidence for condition ${d.position} was accepted` : 'Your evidence was accepted: nothing more is needed'),
    paras: [tpDear(d),
      tpPara(d.fromFirm
        ? `The reviewers checked and accepted the evidence they received for condition ${e(String(d.position))} of the security review for <strong>${e(d.clientName)}</strong>:`
        : `The reviewers checked and accepted your evidence for condition ${e(String(d.position))} of the security review for <strong>${e(d.clientName)}</strong>:`),
      tpQuote(tpClip(d.conditionText, 400)),
      tpPara(d.remaining
        ? `${e(tpPlural(d.remaining, 'condition'))} still ${d.remaining === 1 ? 'needs' : 'need'} evidence. Send it with the evidence link you were emailed.`
        : 'Every condition for you is now met, so nothing more is needed.'),
      tpContact(d, 'If you have a question, write to')],
    ctaText: null, ctaUrl: null,
    footnote: 'You do not need to reply to this email.',
  }),
  vendor_review_complete: d => {
    const conds = Array.isArray(d.conditions) ? d.conditions : [];
    const issuePara = d.issuesWaiting
      ? tpPara(`${e(tpPlural(d.issuesWaiting, 'issue'))} from the review still ${d.issuesWaiting === 1 ? 'needs' : 'need'} your reply or a fix. You can see ${d.issuesWaiting === 1 ? 'it' : 'them'} in the portal.`)
      : null;
    const condPara = conds.length
      ? tpPara('Conditions apply to you from this review. You can see them and how to send evidence in the portal:')
      : null;
    const condList = conds.length
      ? tpList(conds.map(c => `${e(c.text)}${c.due ? ` <span style="color:#6b6f76;">(by ${e(c.due)})</span>` : ''}`))
      : null;
    const nothingPara = !d.issuesWaiting && !conds.length
      ? tpPara(d.notReturned ? 'Nothing more is needed from you now.' : 'Nothing more is needed from you now. You can still see your answers and files in the portal.')
      : null;
    const intro = d.afterDecision
      ? tpPara(`<strong>${e(d.clientName)}</strong> has made its decision after your security review.`)
      : d.notReturned
        ? tpPara(`The security review for <strong>${e(d.clientName)}</strong> is complete. The questionnaire was closed before you sent your answers, so the review went ahead without them.`)
        : tpPara(`The security review of your answers for <strong>${e(d.clientName)}</strong> is complete. Thank you for your time.`);
    return {
      subject: d.afterDecision ? `Conditions from your security review for ${d.clientName}` : `Your security review for ${d.clientName} is complete`,
      headline: d.afterDecision ? 'Conditions from your security review' : 'Your security review is complete',
      paras: [tpDear(d),
        intro,
        issuePara,
        condPara,
        condList,
        nothingPara,
        tpPara(`If ${e(d.clientName)} needs anything else, for example evidence that an agreed fix is done, we will email you separately.`),
        tpContact(d, 'If you have a question, write to')],
      ctaText: d.signIn ? 'Sign in to the portal' : 'Open the portal', ctaUrl: d.url || null,
      footnote: d.signIn ? TP_SIGN_IN_FOOT : tpLinkFoot(d),
    };
  },
  client_decision_needed: d => ({
    subject: `Decision needed: ${d.thirdPartyName}`,
    headline: `Your decision is needed on ${d.thirdPartyName}`,
    paras: [tpHi(d),
      tpPara(`${d.firmName ? e(d.firmName) : 'Your consultants'} issued the recommendation on ${e(d.thirdPartyName)}: <strong>${e(d.outcomeLabel)}</strong>.`),
      tpPara('As the decision owner, please read it and record your decision. The page explains what was found and what each choice means.')],
    ctaText: 'Read and decide', ctaUrl: d.url, footnote: TP_CLIENT_FOOT,
  }),
  client_decision_reminder: d => ({
    subject: `Reminder: decision needed on ${d.thirdPartyName}`,
    headline: `${d.thirdPartyName} is waiting for your decision`,
    paras: [tpHi(d),
      tpPara(`The recommendation on ${e(d.thirdPartyName)} (<strong>${e(d.outcomeLabel)}</strong>) was issued on ${e(d.issuedDay)} and is waiting for your decision.`)],
    ctaText: 'Read and decide', ctaUrl: d.url, footnote: TP_CLIENT_FOOT,
  }),
  vendor_issue_shared: d => ({
    subject: `An issue from your security review for ${d.clientName}`,
    headline: `${d.firmName || d.clientName} has shared an issue with you`,
    paras: [tpDear(d),
      tpPara(`While reviewing your security questionnaire for <strong>${e(d.clientName)}</strong>, the reviewers found something they would like you to look at:`),
      tpPara(`<strong>${e(d.issueTitle)}</strong>`),
      tpQuote(tpClip(d.issueBody, 1200)),
      tpPara(d.url ? `${d.signIn ? 'Sign in with the button below' : 'Open the issue with the button below'} to respond, or to propose a fix and the date it will be done.`
        : `Open the issue with the link you were sent on ${e(d.sentDay)} to respond, or to propose a fix and the date it will be done.`),
      tpContact(d)],
    ctaText: d.url ? (d.signIn ? 'Sign in to open the issue' : 'Open the issue') : null, ctaUrl: d.url || null,
    footnote: d.signIn ? TP_SIGN_IN_FOOT : d.url ? tpLinkFoot(d) : 'This email does not include the link: use the one you were sent.',
  }),
  vendor_issue_update: d => ({
    subject: d.agreed ? `Fix agreed: ${d.issueTitle}` : `A reply on an issue from your security review for ${d.clientName}`,
    headline: d.agreed ? 'Your proposed fix was agreed' : `${d.firmName || d.clientName} replied on an issue`,
    paras: [tpDear(d),
      tpPara(d.agreed ? `The reviewers agreed your proposed fix for <strong>${e(d.issueTitle)}</strong>:` : `The reviewers replied on the issue <strong>${e(d.issueTitle)}</strong>:`),
      tpQuote(d.agreed ? `${tpClip(d.agreedFix, 600)}${d.agreedDay ? ` (by ${d.agreedDay})` : ''}` : tpClip(d.body, 1200)),
      tpPara(d.agreed ? 'It will be tracked as a condition of the review. You will be asked for evidence when it is done.'
        : (d.url ? `${d.signIn ? 'Sign in with the button below' : 'Open the issue with the button below'} to respond.` : `Open the issue with the link you were sent on ${e(d.sentDay)} to respond.`)),
      tpContact(d)],
    ctaText: d.url ? (d.signIn ? 'Sign in to open the issue' : 'Open the issue') : null, ctaUrl: d.url || null,
    footnote: d.signIn ? TP_SIGN_IN_FOOT : d.url ? tpLinkFoot(d) : 'This email does not include the link: use the one you were sent.',
  }),
  vendor_invited: d => ({
    subject: `${d.inviterName} added you to the third-party portal${d.firmName ? ` of ${d.firmName}` : ''}`,
    headline: `You can now help ${d.thirdPartyName} answer security reviews`,
    paras: [tpDear(d),
      tpPara(`${e(d.inviterName)} added you as a colleague at <strong>${e(d.thirdPartyName)}</strong> for the security reviews ${d.firmName ? `${e(d.firmName)} runs ` : ''}for ${e(d.clientName)}.`),
      tpPara('Sign in with this email address. We will email you a code each time: there is no password to remember.'),
      tpContact(d, 'If you were not expecting this, write to')],
    ctaText: 'Sign in', ctaUrl: d.url,
    footnote: 'You were added by a person at your own company. Ask them if you are not sure why.',
  }),
  vendor_sections_assigned: d => ({
    subject: `${d.inviterName} asked you to answer ${d.sections.length === 1 ? 'a section' : 'sections'} of a security questionnaire`,
    headline: `Sections for you to answer for ${d.clientName}`,
    paras: [tpDear(d),
      tpPara(`${e(d.inviterName)} asked you to answer these sections of the security questionnaire for <strong>${e(d.clientName)}</strong>:`),
      tpList((d.sections || []).map(s => e(s))),
      tpPara(`Sign in to answer them. ${e(d.inviterName)} submits the questionnaire when everything is answered.`)],
    ctaText: 'Sign in', ctaUrl: d.url,
    footnote: 'Sign in with this email address. We will email you a code.',
  }),
  vendor_sign_in_links: d => ({
    subject: `Your sign-in links for ${d.firmName || 'the third-party portal'}`,
    headline: 'One link for each client',
    paras: [tpPara('Hello,'),
      tpPara(`You answer questionnaires for more than one client${d.firmName ? ` of ${e(d.firmName)}` : ''}. Each client has its own portal. Use the link for the client you want to open. Each link works once, for ${e(String(d.minutes || 10))} minutes.`),
      ...(d.links || []).map(l => tpPara(`<strong>${e(l.clientName)}</strong><br><a href="${e(l.url)}" style="color:#1f3a5f;word-break:break-all;">${e(l.url)}</a>`)),
      tpPara('If you did not ask to sign in, you can ignore this email: no one can sign in without one of these links.')],
    ctaText: null, ctaUrl: null,
    footnote: 'Never forward these links. The firm will never ask you for them.',
  }),
  vendor_sign_in_code: d => ({
    subject: `Your sign-in code for ${d.firmName || 'the third-party portal'}`,
    headline: `Your sign-in code is ${d.code}`,
    paras: [tpPara('Hello,'),
      tpPara(`Use the code <strong style="font-size:18px;letter-spacing:2px;">${e(d.code)}</strong> to sign in to the third-party portal${d.firmName ? ` of ${e(d.firmName)}` : ''}. It works once, for ${e(String(d.minutes || 10))} minutes.`),
      tpPara('If you did not ask to sign in, you can ignore this email: no one can sign in without the code.')],
    ctaText: null, ctaUrl: null,
    footnote: 'Never share this code. The firm will never ask you for it.',
  }),
  consultant_issue_reply: d => ({
    subject: `[${d.clientName}] ${d.thirdPartyName} ${d.proposed ? 'proposed a fix' : 'replied'}: ${d.issueTitle}`,
    headline: `${d.thirdPartyName} ${d.proposed ? 'proposed a fix' : 'replied on an issue'}`,
    paras: [tpHi(d),
      tpPara(`${e(d.thirdPartyName)} ${d.proposed ? 'proposed a fix for' : 'replied on'} the issue <strong>${e(d.issueTitle)}</strong>:`),
      d.proposedFix ? tpQuote(`${tpClip(d.proposedFix, 600)}${d.proposedDay ? ` (by ${d.proposedDay})` : ''}`) : '',
      d.body ? tpQuote(tpClip(d.body, 600)) : ''],
    ctaText: 'Open the issue', ctaUrl: d.url, footnote: TP_USER_FOOT,
  }),
  consultant_client_comment: d => ({
    subject: `[${d.clientName}] Client comment on ${d.thirdPartyName}: ${d.issueTitle}`,
    headline: `${d.clientName} commented on an issue`,
    paras: [tpHi(d),
      tpPara(`${e(d.authorName || d.clientName)} at ${e(d.clientName)} commented on the issue <strong>${e(d.issueTitle)}</strong> for ${e(d.thirdPartyName)}:`),
      d.body ? tpQuote(tpClip(d.body, 600)) : '',
      tpPara(d.private ? 'This finding was not shared with the third party: only your firm and the client see this conversation.' : 'The third party sees this comment too.')],
    ctaText: 'Open the issue', ctaUrl: d.url, footnote: TP_USER_FOOT,
  }),
  consultant_client_request: d => (d.reassessment ? {
    subject: `[${d.clientName}] Request to reassess ${d.supplierName || 'a supplier'}`,
    headline: `${d.clientName} asked you to reassess a supplier`,
    paras: [tpHi(d),
      tpPara(`${e(d.authorName || d.clientName)} at ${e(d.clientName)} asked for <strong>${e(d.supplierName || 'a supplier')}</strong> to be reassessed${d.preferredDay ? `, ideally by ${e(d.preferredDay)}` : ''}. Their reason:`),
      d.service ? tpQuote(tpClip(d.service, 600)) : '',
      tpPara('Start the reassessment, or decline with a reason the client sees.')],
    ctaText: 'Open the request', ctaUrl: d.url, footnote: TP_USER_FOOT,
  } : {
    subject: `[${d.clientName}] Request to add ${d.supplierName || 'a new supplier'}`,
    headline: `${d.clientName} asked you to review a new supplier`,
    paras: [tpHi(d),
      tpPara(`${e(d.authorName || d.clientName)} at ${e(d.clientName)} asked for <strong>${e(d.supplierName || 'a new supplier')}</strong> to be added as a third party.`),
      d.service ? tpQuote(tpClip(d.service, 600)) : '',
      tpPara('Add it as a proposed third party, or decline with a reason the client sees.')],
    ctaText: 'Open the request', ctaUrl: d.url, footnote: TP_USER_FOOT,
  }),
  consultant_recommendation_issued: d => ({
    subject: `[${d.clientName}] Recommendation issued: ${d.thirdPartyName}`,
    headline: `The recommendation for ${d.thirdPartyName} is issued`,
    paras: [tpHi(d),
      tpPara(`${e(d.byName || 'A colleague')} issued version ${e(String(d.version || 1))} of the recommendation for ${e(d.thirdPartyName)}: <strong>${e(d.outcomeLabel || '')}</strong>. ${e(d.clientName)} can now see it and record a decision.`)],
    ctaText: 'Open the recommendation', ctaUrl: d.url, footnote: TP_USER_FOOT,
  }),
  client_condition_due: d => ({
    subject: `Condition due ${d.dueDay}: ${d.thirdPartyName}`,
    headline: `A condition you own is due on ${d.dueDay}`,
    paras: [tpHi(d),
      tpPara(`Condition ${e(String(d.position))} on ${e(d.thirdPartyName)}, which your organisation agreed to meet, is due on <strong>${e(d.dueDay)}</strong>:`),
      tpQuote(tpClip(d.conditionText, 400)),
      tpPara('When it is done, tell your consultants so they can verify it.')],
    ctaText: 'Open the recommendation', ctaUrl: d.url, footnote: TP_CLIENT_FOOT,
  }),
  client_finding_after_recommendation: d => ({
    subject: `New finding after the recommendation: ${d.thirdPartyName}`,
    headline: `A new finding on ${d.thirdPartyName}`,
    paras: [tpHi(d),
      tpPara(`${d.firmName ? e(d.firmName) : 'Your consultants'} recorded a new finding on ${e(d.thirdPartyName)} after the recommendation was issued, from the answers to a further questionnaire:`),
      tpQuote(tpClip(d.findingTitle || '', 300)),
      tpPara('The issued recommendation has not changed. Your consultants will tell you if they issue a new version.')],
    ctaText: 'Open the recommendation', ctaUrl: d.url, footnote: TP_CLIENT_FOOT,
  }),
  client_recommendation_revised: d => ({
    subject: `The recommendation changed: ${d.thirdPartyName}`,
    headline: `Please decide again on ${d.thirdPartyName}`,
    paras: [tpHi(d),
      tpPara(`${d.firmName ? e(d.firmName) : 'Your consultants'} revised the recommendation on ${e(d.thirdPartyName)} after your decision. Version ${e(String(d.version))} now recommends: <strong>${e(d.outcomeLabel)}</strong>.`),
      tpPara('Your earlier decision stays in the history. As the decision owner, please read the new version and record your decision again.')],
    ctaText: 'Read and decide', ctaUrl: d.url, footnote: TP_CLIENT_FOOT,
  }),
});

function fillTprmPlaceholders(text, d) {
  const values = { client: d.clientName, supplier: d.thirdPartyName, firm: d.firmName, name: d.toName, due: d.until || d.dueDay };
  return String(text || '').replace(/\{(client|supplier|firm|name|due)\}/gi, (all, k) => {
    const v = values[k.toLowerCase()];
    return v == null || v === '' ? '' : String(v);
  }).replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+\n/g, '\n').trim();
}

function renderTprmEmail(kind, d, override = null) {
  const t = TPRM_TEMPLATES[kind];
  if (!t) {
    const def = require('./tprm/email-standard').defFor(kind);
    if (!def) throw new Error(`Unknown TPRM message: ${kind}`);
    const saved = override ? require('./tprm/email-rules').legacyWording(kind, override) : null;
    const m = require('./tprm/email-render').render(def, saved || def.wording, d);
    return { subject: m.subject, html: m.html, text: m.text };
  }
  const m = t(d);
  const o = override || {};
  const rich = o.format === 'rich';
  const markup = rich ? require('./tprm/email-markup') : null;
  const fill = txt => (rich ? markup.fillLine(txt, d) : fillTprmPlaceholders(txt, d));
  const subject = o.subject ? fill(o.subject) || m.subject : m.subject;
  const headline = o.headline ? fill(o.headline) || m.headline : m.headline;
  const paras = m.paras.filter(Boolean);
  const own = txt => (rich ? markup.toHtmlBlocks(txt, d)
    : String(fillTprmPlaceholders(txt, d)).split(/\n{2,}/).map(x => x.trim()).filter(Boolean).map(x => tpPara(e(x))));
  if (o.opening) paras.splice(paras.length ? 1 : 0, 0, ...own(o.opening));
  if (o.closing) paras.push(...own(o.closing));
  if (d.signature) paras.push(...[require('./tprm/signatures').html(d.signature)].filter(Boolean));
  const html = renderEmailLayout({
    headline, bodyHtml: paras.join('\n'), ctaText: m.ctaText || null, ctaUrl: m.ctaUrl || null,
    footnote: m.footnote, fromName: d.firmName || d.clientName,
  });
  return { subject, html, text: htmlToText(html) };
}

async function sendPasswordResetEmail({ toEmail, toName, token, expiresAt, firmId = null }) {
  const baseUrl = appBaseUrl();
  const resetUrl = `${baseUrl}/reset/${token}`;
  const greeting = toName ? `Hi ${toName},` : 'Hi,';
  const expiryStr = new Date(expiresAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

  const bodyHtml = `
    <p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#27272a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Arial,sans-serif;">${escapeHtml(greeting)}</p>
    <p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#51525c;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Arial,sans-serif;">We received a request to reset the password on your ${APP_NAME} account (<strong>${escapeHtml(toEmail)}</strong>). Use the button below to choose a new one.</p>
    <p style="margin:0 0 16px;font-size:13px;line-height:1.55;color:#71717a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Arial,sans-serif;">If you didn't ask for this, you can safely ignore the message - your existing password stays valid.</p>`;

  const footnote = `This link is single-use and expires on <strong>${escapeHtml(expiryStr)}</strong>. If it expires before you use it, request another reset from the sign-in page.`;

  return await sendEmail({
    to: toEmail,
    subject: `[${APP_NAME}] Reset your password`,
    html: renderEmailLayout({
      headline: 'Reset your password',
      bodyHtml,
      ctaText: 'Choose a new password',
      ctaUrl: resetUrl,
      footnote,
      fromName: APP_NAME
    }),
    firmId,
    relatedType: 'password_reset',
    relatedId: null,
    outboxRedactions: [resetUrl, token]
  });
}

async function invitationFor(token) {
  if (!token) return null;
  const hash = require('crypto').createHash('sha256').update(String(token)).digest('hex');
  return await db.prepare(`SELECT i.user_type, i.workspace_role, i.firm_role, COALESCE(w.firm_id, i.firm_id) AS resolved_firm_id, w.client_name, w.brand_display_name, w.timezone,
      COALESCE(wf.timezone, f.timezone) AS firm_timezone
    FROM user_invitations i LEFT JOIN workspaces w ON w.id = i.workspace_id
    LEFT JOIN firms wf ON wf.id = w.firm_id LEFT JOIN firms f ON f.id = i.firm_id
    WHERE i.token_hash = ?`).get(hash);
}

async function sendInviteEmail({ toEmail, toName, inviterName, firmName, role, token, expiresAt, firmId = null }) {
  const baseUrl = appBaseUrl();
  const acceptUrl = `${baseUrl}/invite/${token}`;
  const greeting = toName ? `Hi ${toName},` : 'Hi,';
  const rbac = require('./rbac');
  const letterhead = require('./tprm/letterhead');
  const inv = await invitationFor(token).catch(() => null);
  const resolvedFirmId = firmId || (inv && inv.resolved_firm_id) || null;
  const displayFirm = (resolvedFirmId ? await letterhead.firmDisplayName(db, resolvedFirmId) : '') || letterhead.cleanFirmName(firmName);
  const roleKey = inv ? rbac.normalizeRole(inv.user_type === 'client' ? inv.workspace_role : inv.firm_role) : null;
  const roleName = (roleKey && rbac.ROLE_LABELS[roleKey]) || role || '';
  const clientName = inv && inv.user_type === 'client' ? (inv.brand_display_name || inv.client_name || null) : null;
  const zone = require('./dates').workspaceTimeZone(inv || {});
  const expiryStr = require('./tprm/format').day(expiresAt, zone);
  const roleLine = roleName ? ` as ${/^[aeiou]/i.test(roleName) ? 'an' : 'a'} <strong>${escapeHtml(roleName)}</strong>` : '';
  const joinLine = clientName
    ? `<strong>${escapeHtml(clientName)}</strong>${displayFirm ? `, with your consultants at ${escapeHtml(displayFirm)},` : ''}`
    : `<strong>${escapeHtml(displayFirm || APP_NAME)}</strong>`;

  const bodyHtml = `
    <p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#27272a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Arial,sans-serif;">${escapeHtml(greeting)}</p>
    <p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#51525c;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Arial,sans-serif;"><strong>${escapeHtml(inviterName || 'A teammate')}</strong> has invited you to join ${joinLine}${roleLine}. Click the button below to set your password and sign in.</p>`;

  const footnote = `This invitation is single-use and expires on <strong>${escapeHtml(expiryStr)}</strong>. If it expires, ask the person who invited you for a new link.`;
  const html = renderEmailLayout({
    headline: 'You\'re invited',
    bodyHtml,
    ctaText: 'Accept invitation',
    ctaUrl: acceptUrl,
    footnote,
    fromName: displayFirm || APP_NAME
  });

  return await sendEmail({
    to: toEmail,
    subject: `[${APP_NAME}] You're invited to join ${clientName || displayFirm || APP_NAME}`,
    html,
    text: htmlToText(html),
    firmId,
    relatedType: 'user_invite',
    relatedId: null,
    outboxRedactions: [acceptUrl, token]
  });
}

async function sendNotificationEmail({
  toEmail, toName, title, body, link, workspaceName,
  firmId = null, workspaceId = null, category = null, idempotencyKey = null
}) {
  const baseUrl = appBaseUrl();
  const ctaUrl = link ? (/^https?:\/\//i.test(link) ? link : baseUrl + link) : null;
  const greeting = toName ? `Hi ${toName},` : 'Hi,';
  const ctx = workspaceName
    ? `This relates to <strong>${escapeHtml(workspaceName)}</strong>.`
    : `This is an update from ${APP_NAME}.`;

  const bodyHtml = `
    <p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#27272a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Arial,sans-serif;">${escapeHtml(greeting)}</p>
    ${body ? `<p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:#51525c;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Arial,sans-serif;">${escapeHtml(body)}</p>` : ''}
    <p style="margin:0 0 16px;font-size:13px;line-height:1.55;color:#71717a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Arial,sans-serif;">${ctx}</p>`;

  return await sendEmail({
    to: toEmail,
    subject: workspaceName ? `[${workspaceName}] ${title}` : `[${APP_NAME}] ${title}`,
    html: renderEmailLayout({
      headline: title,
      bodyHtml,
      ctaText: ctaUrl ? `Open in ${APP_NAME}` : null,
      ctaUrl,
      footnote: `You're getting this because email notifications are on for your account. Turn them off anytime from your inbox in the app.`,
      fromName: workspaceName || APP_NAME
    }),
    firmId,
    workspaceId,
    relatedType: category ? `notification:${category}` : 'notification',
    relatedId: null,
    idempotencyKey
  });
}

async function sendLoginCodeEmail({ toEmail, toName, code, firmId = null }) {
  const esc = escapeHtml;
  const bodyHtml = [
    `<p style="margin:0 0 14px;font-size:14px;line-height:1.6;color:#1b1f24;">Hi${toName ? ' ' + esc(toName) : ''},</p>`,
    `<p style="margin:0 0 14px;font-size:14px;line-height:1.6;color:#1b1f24;">Use this one-time code to finish signing in:</p>`,
    `<p style="margin:0 0 14px;font-size:24px;font-weight:600;letter-spacing:4px;color:#1b1f24;">${esc(code)}</p>`,
    `<p style="margin:0 0 14px;font-size:14px;line-height:1.6;color:#1b1f24;">It works once and expires in 10 minutes. If you did not try to sign in, change your password.</p>`,
  ].join('');
  return await sendEmail({
    to: toEmail,
    subject: 'Your sign-in code',
    html: renderEmailLayout({
      headline: 'Your sign-in code',
      bodyHtml,
      ctaText: null,
      ctaUrl: null,
      footnote: 'Never share this code with anyone.',
      fromName: APP_NAME,
    }),
    text: `Your sign-in code is ${code}. It works once and expires in 10 minutes.`,
    firmId,
    relatedType: 'login_code',
    outboxRedactions: [String(code)],
    outboxRedactionLabel: '[code removed]',
  });
}

async function sendAccountLockedEmail({ toEmail, toName, reason = 'password', firmId = null }) {
  const esc = escapeHtml;
  const cause = reason === 'mfa_code'
    ? 'too many wrong sign-in codes were entered'
    : 'too many wrong passwords were entered';
  const bodyHtml = [
    `<p style="margin:0 0 14px;font-size:14px;line-height:1.6;color:#1b1f24;">Hi${toName ? ' ' + esc(toName) : ''},</p>`,
    `<p style="margin:0 0 14px;font-size:14px;line-height:1.6;color:#1b1f24;">Sign-in to your account was temporarily locked for 15 minutes because ${cause}.</p>`,
    `<p style="margin:0 0 14px;font-size:14px;line-height:1.6;color:#1b1f24;">If this was you, wait 15 minutes and try again, or reset your password. If it was not you, reset your password right away.</p>`,
  ].join('');
  return await sendEmail({
    to: toEmail,
    subject: 'Your sign-in was temporarily locked',
    html: renderEmailLayout({
      headline: 'Sign-in temporarily locked',
      bodyHtml,
      ctaText: null,
      ctaUrl: null,
      footnote: 'This is a security notice sent automatically.',
      fromName: APP_NAME,
    }),
    text: `Sign-in to your account was temporarily locked for 15 minutes because ${cause}. If this was not you, reset your password right away.`,
    firmId,
    relatedType: 'account_locked',
  });
}

function currentProvider() {
  if (sesConfigured()) return 'ses';
  if (process.env.BREVO_API_KEY) return 'brevo';
  if (process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD) return 'gmail';
  if (process.env.RESEND_API_KEY) return 'resend';
  return 'devnull';
}

module.exports = {
  sendEmail,
  sendAcknowledgementEmail,
  sendVendorQuestionnaireEmail,
  sendTestEmail,
  sendMagicLinkApprovalEmail,
  sendPasswordResetEmail,
  sendLoginCodeEmail,
  sendAccountLockedEmail,
  sendInviteEmail,
  sendNotificationEmail,
  renderEmailLayout,
  TPRM_TEMPLATES,
  renderTprmEmail, fillTprmPlaceholders, htmlToText,
  getFirmEmailSettings,
  currentProvider,
  sesConfigured,
  _postToSes: postToSes,
  stripHtml,
  escapeHtml,
  appBaseUrl
};
