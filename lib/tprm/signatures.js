'use strict';

const access = require('./access');
const { TprmError } = require('./errors');

const LIMITS = Object.freeze({ name: 80, title: 100, phone: 40 });
const LABELS = Object.freeze({ name: 'Name', title: 'Job title', phone: 'Phone' });
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Arial,sans-serif";
const SENDER_KINDS = Object.freeze(['vendor_invitation', 'vendor_clarification', 'conditions_link']);
const REMIND_KINDS = Object.freeze(['vendor_reminder_7', 'vendor_condition_due', 'vendor_condition_overdue', 'client_condition_due', 'client_condition_overdue']);
const UNSIGNED_KINDS = Object.freeze(['vendor_invited', 'vendor_sections_assigned', 'vendor_sign_in_code', 'vendor_sign_in_links']);
const ADDRESS_LIKE = /(:\/\/|www\.|@|\.(com|net|org|io|co|in|uk|biz|info)\b)/i;
const PHONE = /^\+?[0-9][0-9 ().\-/]*[0-9)](\s*(ext\.?|x)\s*[0-9]{1,6})?$/i;

const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const oneLine = v => String(Array.isArray(v) ? (v[0] ?? '') : v == null ? '' : v).replace(/\p{Cc}/gu, ' ').replace(/\s+/g, ' ').trim();

function signs(kind) {
  if (/^own_\d{1,12}$/.test(String(kind))) return true;
  const rule = require('./email-rules').RULES[kind];
  if (!rule || UNSIGNED_KINDS.includes(kind)) return false;
  return rule.group === 'supplier' || rule.group === 'client';
}

function signer(kind) {
  if (!signs(kind)) return null;
  return SENDER_KINDS.includes(kind) ? 'sender' : 'lead';
}

function clean(input = {}) {
  const errors = [];
  const v = { name: oneLine(input.name), title: oneLine(input.title), phone: oneLine(input.phone) };
  for (const k of Object.keys(LIMITS)) {
    if (v[k].length > LIMITS[k]) errors.push(`${LABELS[k]} must be ${LIMITS[k]} characters or fewer.`);
  }
  for (const k of ['name', 'title']) {
    if (v[k] && ADDRESS_LIKE.test(v[k])) errors.push(`${LABELS[k]} cannot hold a web or email address: a signature has no links.`);
  }
  if (v.phone) {
    const digits = v.phone.replace(/\D/g, '').length;
    if (!PHONE.test(v.phone) || digits < 6 || digits > 20) errors.push('Phone can hold digits, spaces, brackets, dashes and a + at the start, for example +91 22 4000 1234.');
  }
  return { v, errors };
}

async function row(db, userId) {
  if (!userId) return null;
  return await db.prepare('SELECT user_id, display_name, job_title, phone, updated_at FROM tp_user_signatures WHERE user_id = ?').get(Number(userId)) || null;
}

async function forUser(db, userId) {
  const id = Number(userId);
  if (!Number.isSafeInteger(id) || id < 1) return null;
  const r = await db.prepare(`SELECT s.display_name, s.job_title, s.phone, u.name FROM tp_user_signatures s JOIN users u ON u.id = s.user_id
    WHERE s.user_id = ? AND u.user_type = 'firm' AND COALESCE(u.active, 1) <> 0`).get(id);
  return shape(r);
}

function shape(r) {
  if (!r || !(r.display_name || r.job_title || r.phone)) return null;
  const name = oneLine(r.display_name || r.name);
  const out = { name, title: oneLine(r.job_title), phone: oneLine(r.phone) };
  return out.name || out.title || out.phone ? out : null;
}

function shownName(...names) {
  for (const n of names) {
    const v = oneLine(n);
    if (v && !ADDRESS_LIKE.test(v)) return v;
  }
  return null;
}

async function displayNames(db, userIds) {
  const ids = [...new Set((userIds || []).map(Number).filter(n => Number.isSafeInteger(n) && n > 0))];
  if (!ids.length) return new Map();
  const rows = await db.prepare(`SELECT user_id, display_name FROM tp_user_signatures WHERE user_id IN (${ids.map(() => '?').join(',')})`).all(...ids);
  return new Map(rows.map(r => [Number(r.user_id), r.display_name]));
}

function html(sig) {
  if (!sig || !(sig.name || sig.title || sig.phone)) return '';
  const lines = [];
  if (sig.name) lines.push(esc(sig.name));
  if (sig.title) lines.push(`<span style="color:#5b5f66;">${esc(sig.title)}</span>`);
  if (sig.phone) lines.push(`<span style="color:#5b5f66;">${esc(sig.phone)}</span>`);
  return `<p style="margin:22px 0 14px;font-size:14px;line-height:1.6;color:#1b1f24;font-family:${FONT};">${lines.join('<br>')}</p>`;
}

async function forEmail(db, b, kind, { senderId = null } = {}) {
  const who = signer(kind);
  if (!who) return null;
  if (senderId) return await forUser(db, senderId);
  if (who === 'sender') return null;
  const lead = await require('./email-rules').leadOf(db, b);
  return lead ? await forUser(db, lead.id) : null;
}

async function save(db, user, input = {}) {
  if (!access.isFirmUser(user) || !user.id) throw new TprmError(403, 'Signatures are for consulting-team accounts.');
  const { v, errors } = clean(input);
  if (errors.length) throw new TprmError(400, errors.join(' '), { errors, values: v });
  const before = await row(db, user.id);
  if (!v.name && !v.title && !v.phone) {
    if (before) await db.prepare('DELETE FROM tp_user_signatures WHERE user_id = ?').run(Number(user.id));
    return { cleared: !!before, changed: !!before, values: v };
  }
  const same = before && (before.display_name || '') === v.name && (before.job_title || '') === v.title && (before.phone || '') === v.phone;
  if (same) return { changed: false, values: v };
  await db.prepare(`INSERT INTO tp_user_signatures (user_id, display_name, job_title, phone, updated_at) VALUES (?, ?, ?, ?, now())
    ON CONFLICT (user_id) DO UPDATE SET display_name = EXCLUDED.display_name, job_title = EXCLUDED.job_title, phone = EXCLUDED.phone, updated_at = now()`)
    .run(Number(user.id), v.name || null, v.title || null, v.phone || null);
  return { changed: true, values: v };
}

async function pageModel(db, user, values = null) {
  const r = await row(db, user.id);
  const form = values || { name: (r && r.display_name) || '', title: (r && r.job_title) || '', phone: (r && r.phone) || '' };
  const saved = shape(r ? { ...r, name: user.name } : null);
  const shown = values ? shape({ display_name: values.name, job_title: values.title, phone: values.phone, name: user.name }) : saved;
  return { form, saved: !!saved, unsaved: !!values, preview: shown, accountName: user.name || '', limits: LIMITS };
}

async function maybeFlagMissing(db, req, res = null) {
  if (!req || !req.user || !access.isFirmUser(req.user) || !req.session) return false;
  if (req.session.tpNoSigNoticed) return false;
  const sig = await forUser(db, req.user.id);
  if (sig) return false;
  req.session.tpNoSigNoticed = true;
  if (res) {
    res.locals.tpNoSignatureNotice = true;
  } else {
    req.session.tpNoSigBanner = true;
  }
  return true;
}

module.exports = { LIMITS, LABELS, SENDER_KINDS, REMIND_KINDS, UNSIGNED_KINDS, signs, signer, clean, row, forUser, forEmail, html, save, pageModel, shape, shownName, displayNames, maybeFlagMissing };
