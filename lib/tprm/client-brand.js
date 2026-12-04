'use strict';

const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const TYPES = Object.freeze({ '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml' });
const MAX_BYTES = 256 * 1024;
const PLACES = Object.freeze([path.join(ROOT, 'uploads'), path.join(ROOT, 'public')]);

function inside(file, dir) {
  const rel = path.relative(dir, file);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

const { contentOk, uploadedRow, uploadedDataUri } = require('../client-logo');

function candidatesFor(raw, firmId, workspaceId) {
  const out = [];
  if (Number(firmId) && Number(workspaceId)) out.push(path.join(ROOT, 'uploads', `firm_${Number(firmId)}`, `client_${Number(workspaceId)}`, raw));
  if (Number(firmId)) out.push(path.join(ROOT, 'uploads', `firm_${Number(firmId)}`, raw));
  out.push(path.join(ROOT, raw));
  if (path.isAbsolute(raw)) out.push(raw);
  return out;
}

function logoDataUri(storedPath, firmId, workspaceId) {
  const raw = String(storedPath == null ? '' : storedPath).trim();
  if (!raw || raw.length > 500 || /^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('//')) return null;
  const mime = TYPES[path.extname(raw).toLowerCase()];
  if (!mime) return null;
  for (const candidate of candidatesFor(raw, firmId, workspaceId)) {
    try {
      const real = fs.realpathSync(candidate);
      if (!PLACES.some(dir => inside(real, dir))) continue;
      if (TYPES[path.extname(real).toLowerCase()] !== mime) continue;
      const stat = fs.statSync(real);
      if (!stat.isFile() || stat.size < 1 || stat.size > MAX_BYTES) continue;
      const buf = fs.readFileSync(real);
      if (!contentOk(mime, buf)) continue;
      return `data:${mime};base64,${buf.toString('base64')}`;
    } catch (_) {}
  }
  return null;
}

const UPLOAD_LIMIT = 1024 * 1024;
const UPLOAD_SIDE = 4000;
const UPLOAD_TYPES = Object.freeze({ '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml' });

function refuse(message) {
  const { TprmError } = require('./errors');
  return new TprmError(400, message, { errors: [message] });
}

function readUpload(file) {
  if (!file) throw refuse('Choose a logo file to upload.');
  const name = String(file.originalname || '').trim().slice(0, 255) || 'logo';
  const mime = UPLOAD_TYPES[path.extname(name).toLowerCase()];
  if (!mime) throw refuse('The logo must be a PNG, JPEG or SVG image.');
  const bytes = Buffer.isBuffer(file.buffer) ? file.buffer : file.path ? fs.readFileSync(file.path) : Buffer.alloc(0);
  if (!bytes.length || bytes.length > UPLOAD_LIMIT) throw refuse('The logo must be 1 MB or smaller.');
  if (!contentOk(mime, bytes)) {
    throw refuse(mime === 'image/svg+xml'
      ? 'This SVG cannot be used. It must be a plain drawing, without scripts, event handlers or links to other sites.'
      : `This file is not a ${mime === 'image/png' ? 'PNG' : 'JPEG'} image, although its name says so.`);
  }
  if (mime !== 'image/svg+xml') {
    const dims = require('./letterhead').imageSize(bytes, mime);
    if (!dims || !dims.width || !dims.height) throw refuse('The logo could not be read as an image.');
    if (dims.width > UPLOAD_SIDE || dims.height > UPLOAD_SIDE) throw refuse(`The logo must be at most ${UPLOAD_SIDE.toLocaleString('en-GB')} pixels wide and high.`);
  }
  return { bytes, mime, name, size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
}

async function currentLogo(db, workspaceId) {
  const row = await uploadedRow(db, workspaceId, true);
  if (row && row.logo) {
    const buf = Buffer.from(row.logo);
    return { source: 'upload', name: row.logo_name, size: Number(row.logo_size), mime: row.logo_mime, bytes: buf,
      uri: `data:${row.logo_mime};base64,${buf.toString('base64')}`, updatedAt: row.updated_at, updatedBy: row.updated_by_name || null };
  }
  const ws = await db.prepare('SELECT firm_id, brand_logo_path FROM workspaces WHERE id = ?').get(Number(workspaceId)).catch(() => null);
  const uri = ws ? logoDataUri(ws.brand_logo_path, ws.firm_id, workspaceId) : null;
  if (!uri) return null;
  const m = /^data:([^;]+);base64,(.+)$/.exec(uri);
  const bytes = Buffer.from(m[2], 'base64');
  return { source: 'path', name: path.basename(String(ws.brand_logo_path)), size: bytes.length, mime: m[1], bytes, uri, updatedAt: null, updatedBy: null };
}

async function saveLogo(db, { workspaceId, userId, file = null, remove = false }) {
  const logo = file ? readUpload(file) : null;
  const id = Number(workspaceId);
  return await db.transaction(async () => {
    const row = await db.prepare('SELECT logo_sha256, logo_name FROM client_logos WHERE workspace_id = ? FOR UPDATE').get(id);
    if (logo) {
      if (row && row.logo_sha256 === logo.sha256 && row.logo_name === logo.name) return { changed: false };
      await db.prepare(`INSERT INTO client_logos (workspace_id, logo, logo_mime, logo_sha256, logo_size, logo_name, updated_by, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, now())
        ON CONFLICT (workspace_id) DO UPDATE SET logo = EXCLUDED.logo, logo_mime = EXCLUDED.logo_mime, logo_sha256 = EXCLUDED.logo_sha256,
          logo_size = EXCLUDED.logo_size, logo_name = EXCLUDED.logo_name, updated_by = EXCLUDED.updated_by, updated_at = now()`)
        .run(id, logo.bytes, logo.mime, logo.sha256, logo.size, logo.name, userId || null);
      return { changed: true, action: row ? 'replaced' : 'added', name: logo.name, sha256: logo.sha256, size: logo.size, before: row ? row.logo_sha256 : null };
    }
    if (remove && row) {
      await db.prepare('DELETE FROM client_logos WHERE workspace_id = ?').run(id);
      return { changed: true, action: 'removed', before: row.logo_sha256 };
    }
    return { changed: false };
  })();
}

async function forWorkspace(db, workspaceId) {
  const id = Number(workspaceId);
  if (!Number.isSafeInteger(id) || id < 1) return null;
  const row = await db.prepare('SELECT firm_id, client_name, brand_display_name, brand_logo_path FROM workspaces WHERE id = ?').get(id).catch(() => null);
  if (!row) return null;
  const name = String(row.brand_display_name || '').trim() || String(row.client_name || '').trim();
  return { name, logo: (await uploadedDataUri(db, id)) || logoDataUri(row.brand_logo_path, row.firm_id, id) };
}

module.exports = { forWorkspace, logoDataUri, uploadedDataUri, currentLogo, saveLogo, readUpload, contentOk, MAX_BYTES, TYPES, UPLOAD_LIMIT, UPLOAD_TYPES };
