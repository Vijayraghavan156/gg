'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { TprmError } = require('./errors');

const MB = 1024 * 1024;
const LIMITS = Object.freeze({ files: 3, fileBytes: 5 * MB, totalBytes: 10 * MB, days: 30 });
const TYPES = Object.freeze({
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
});
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const PATH = '/email-files/';
const EXAMPLE = `${PATH}example-link-for-preview`;

const clone = x => JSON.parse(JSON.stringify(x));
const hash = token => crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
const abs = p => `${require('../email').appBaseUrl()}${p}`;
const rules = () => require('./email-rules');
const own = () => require('./own-emails');
const templates = () => require('./email-templates');
const sizeText = n => require('./format').fileSize(n);

function idsIn(raw) {
  if (!Array.isArray(raw)) return null;
  const ids = [...new Set(raw.map(Number).filter(n => Number.isSafeInteger(n) && n > 0))].slice(0, LIMITS.files);
  return ids.length ? ids : null;
}

function starts(buf, bytes) {
  return buf.length >= bytes.length && bytes.every((b, i) => buf[i] === b);
}

async function contentProblem(ext, buf) {
  if (ext === 'pdf') {
    if (buf.subarray(0, 5).toString('latin1') !== '%PDF-') return 'it is not a PDF inside';
    if (!buf.subarray(Math.max(0, buf.length - 2048)).toString('latin1').includes('%%EOF')) return 'the PDF is incomplete';
    if (/\/(JavaScript|Launch|EmbeddedFile)\b/.test(buf.toString('latin1'))) return 'the PDF contains scripts or embedded files';
    return null;
  }
  if (ext === 'png') return starts(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) && buf.subarray(12, 16).toString('latin1') === 'IHDR' ? null : 'it is not a PNG image inside';
  if (ext === 'jpg' || ext === 'jpeg') return starts(buf, [0xff, 0xd8, 0xff]) && buf.includes(Buffer.from([0xff, 0xd9])) ? null : 'it is not a JPG image inside';
  if (ext === 'docx' || ext === 'xlsx') {
    if (!starts(buf, [0x50, 0x4b, 0x03, 0x04])) return `it is not a ${ext === 'docx' ? 'Word' : 'Excel'} file inside`;
    let zip;
    try { zip = await require('jszip').loadAsync(buf); } catch (_) { return 'the file could not be opened'; }
    const names = Object.keys(zip.files);
    const main = ext === 'docx' ? 'word/document.xml' : 'xl/workbook.xml';
    if (!names.includes('[Content_Types].xml') || !names.includes(main)) return `it is not a ${ext === 'docx' ? 'Word' : 'Excel'} file inside`;
    if (names.some(n => /vbaProject\.bin$|\/activeX\/|\/embeddings\/[^/]*\.(bin|exe|dll|js|vbs|bat|cmd|ps1)$/i.test(n))) return 'it contains macros or embedded programs';
    return null;
  }
  return 'this type of file cannot be attached';
}

function discard(file, firmId) {
  if (!file) return;
  if (file.path) { try { fs.unlinkSync(file.path); } catch (_) {} }
  const store = require('../file-store');
  if (store.enabled() && file.filename) store.removeStored(file.filename, firmId, 0).catch(() => {});
}

async function loadItem(db, firmId, kind) {
  return await require('./email-clients').loadItem(db, firmId, kind);
}

async function filesFor(db, firmId, kind, ids) {
  const list = idsIn(ids);
  if (!list) return [];
  const rows = await db.prepare(`SELECT id, original_name, stored_path, size_bytes, mime_type, sha256, created_at FROM tp_email_files
    WHERE firm_id = ? AND kind = ? AND id IN (${list.map(() => '?').join(', ')})`).all(Number(firmId), String(kind), ...list);
  return list.map(id => rows.find(r => Number(r.id) === id)).filter(Boolean).map(r => ({ ...r, id: Number(r.id), size_bytes: Number(r.size_bytes) }));
}

async function persist(db, user, item, cfg, summary, rowVersion) {
  const T = templates();
  if (item.own) return await T.saveRule(db, user, item.kind, { config: cfg, rowVersion, summary, own: true });
  return await T.saveRule(db, user, item.kind, { config: rules().stored(item.kind, cfg), keepLegacy: !!(item.override && !item.cfg.wording), rowVersion, summary });
}

async function add(db, user, kind, file, rowVersion) {
  const firmId = Number(user.firm_id);
  try {
    if (!templates().canEdit(user)) throw new TprmError(403, 'Only a manager can change the emails.');
    if (!file || !file.path) throw new TprmError(400, 'Choose a file to attach.');
    const item = await loadItem(db, firmId, kind);
    const name = String(file.originalname || '').replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_').trim().slice(0, 200) || 'file';
    const ext = path.extname(name).slice(1).toLowerCase();
    if (!TYPES[ext]) throw new TprmError(400, 'Attach a PDF, Word (.docx), Excel (.xlsx), PNG or JPG file.');
    const size = fs.statSync(file.path).size;
    if (size < 1) throw new TprmError(400, 'The file is empty.');
    if (size > LIMITS.fileBytes) throw new TprmError(400, `The file is ${sizeText(size)}. Each file can be at most ${sizeText(LIMITS.fileBytes)}.`);
    const current = await filesFor(db, firmId, kind, item.cfg.files);
    if (current.length >= LIMITS.files) throw new TprmError(400, `An email can carry at most ${LIMITS.files} files. Remove one first.`);
    const total = current.reduce((n, f) => n + f.size_bytes, 0) + size;
    if (total > LIMITS.totalBytes) throw new TprmError(400, `The files would come to ${sizeText(total)}. All files together can be at most ${sizeText(LIMITS.totalBytes)}.`);
    const buf = fs.readFileSync(file.path);
    const problem = await contentProblem(ext, buf);
    if (problem) throw new TprmError(400, `"${name}" was not attached: ${problem}.`);
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    return await db.transaction(async () => {
      const id = Number((await db.prepare(`INSERT INTO tp_email_files (firm_id, kind, original_name, stored_path, size_bytes, mime_type, sha256, uploaded_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`).get(firmId, kind, name, file.filename, size, TYPES[ext], sha, user.id)).id);
      const cfg = clone(item.cfg);
      cfg.files = [...current.map(f => f.id), id];
      await persist(db, user, item, cfg, `Attached the file "${name}" (${sizeText(size)}), sent as a download link.`, rowVersion);
      return { id, name };
    })();
  } catch (err) {
    discard(file, firmId);
    throw err;
  }
}

async function remove(db, user, kind, fileId, rowVersion) {
  if (!templates().canEdit(user)) throw new TprmError(403, 'Only a manager can change the emails.');
  const firmId = Number(user.firm_id);
  const item = await loadItem(db, firmId, kind);
  const current = await filesFor(db, firmId, kind, item.cfg.files);
  const gone = current.find(f => f.id === Number(fileId));
  if (!gone) throw new TprmError(404, 'This file is not attached to the email.');
  const cfg = clone(item.cfg);
  const rest = current.filter(f => f.id !== gone.id).map(f => f.id);
  if (rest.length) cfg.files = rest; else delete cfg.files;
  await persist(db, user, item, cfg, `Removed the file "${gone.original_name}". Links already sent keep working until they end.`, rowVersion);
  return { name: gone.original_name };
}

async function listView(db, firmId, kind, ids) {
  return (await filesFor(db, firmId, kind, ids)).map(f => ({ id: f.id, name: f.original_name, size: sizeText(f.size_bytes) }));
}

async function forSend(db, item, { firmId, workspaceId = null, email, day = null }) {
  const files = await filesFor(db, firmId, item.kind, item.cfg && item.cfg.files);
  if (!files.length || !email) return { data: {}, redactions: [] };
  const expires = new Date(Date.now() + LIMITS.days * 24 * 3600 * 1000);
  const out = [];
  const redactions = [];
  for (const f of files) {
    const token = crypto.randomBytes(32).toString('base64url');
    await db.prepare(`INSERT INTO tp_email_file_links (file_id, firm_id, workspace_id, recipient_email, token_hash, expires_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(f.id, Number(firmId), workspaceId ? Number(workspaceId) : null, String(email).toLowerCase().slice(0, 320), hash(token), expires.toISOString());
    const url = abs(`${PATH}${token}`);
    out.push({ name: f.original_name, size: sizeText(f.size_bytes), url });
    redactions.push(url, token);
  }
  return { data: { files: out, filesUntil: day ? day(expires) : require('./format').day(expires) }, redactions };
}

async function example(db, firmId, kind, ids) {
  const files = await filesFor(db, firmId, kind, ids);
  if (!files.length) return { files: null };
  const until = require('./format').day(new Date(Date.now() + LIMITS.days * 24 * 3600 * 1000));
  return { files: files.map(f => ({ name: f.original_name, size: sizeText(f.size_bytes), url: abs(EXAMPLE) })), filesUntil: until };
}

async function open(db, token) {
  const raw = String(token || '');
  if (!TOKEN.test(raw)) return null;
  const row = await db.prepare(`SELECT l.id AS link_id, l.firm_id, f.original_name, f.stored_path, f.mime_type, f.size_bytes FROM tp_email_file_links l
    JOIN tp_email_files f ON f.id = l.file_id AND f.firm_id = l.firm_id WHERE l.token_hash = ? AND l.expires_at > now()`).get(hash(raw));
  if (!row) return null;
  await db.prepare('INSERT INTO tp_email_file_downloads (link_id) VALUES (?)').run(row.link_id);
  return { ...row, firm_id: Number(row.firm_id) };
}

function describe(cfg) {
  const n = (idsIn(cfg && cfg.files) || []).length;
  return n ? [n === 1 ? `Sends a file as a download link that works for ${LIMITS.days} days.` : `Sends ${n} files as download links that work for ${LIMITS.days} days.`] : [];
}

module.exports = { LIMITS, TYPES, PATH, EXAMPLE, TOKEN, idsIn, contentProblem, filesFor, add, remove, listView, forSend, example, open, describe, hash, discard };
