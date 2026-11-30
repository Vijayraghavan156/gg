'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const TYPES = Object.freeze({ '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml' });
const MAX_BYTES = 256 * 1024;
const PLACES = Object.freeze([path.join(ROOT, 'uploads'), path.join(ROOT, 'public')]);
const SVG_BANNED = /<script|<foreignObject|\son[a-z]+\s*=|javascript:|<iframe|<embed|<object|xlink:href\s*=\s*["']\s*(?:https?:|\/\/)|\shref\s*=\s*["']\s*(?:https?:|\/\/)|@import|url\(\s*["']?\s*(?:https?:|\/\/)/i;

function inside(file, dir) {
  const rel = path.relative(dir, file);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function starts(buf, bytes) {
  return buf.length >= bytes.length && bytes.every((b, i) => buf[i] === b);
}

function contentOk(mime, buf) {
  if (mime === 'image/png') return starts(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (mime === 'image/jpeg') return starts(buf, [0xff, 0xd8, 0xff]);
  if (mime === 'image/webp') return buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP';
  if (mime === 'image/svg+xml') {
    if (buf.includes(0)) return false;
    const text = buf.toString('utf8');
    return /^\s*(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!DOCTYPE[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(text) && !SVG_BANNED.test(text);
  }
  return false;
}

function candidatesFor(raw, firmId) {
  const out = [];
  if (Number(firmId)) out.push(path.join(ROOT, 'uploads', `firm_${Number(firmId)}`, raw));
  out.push(path.join(ROOT, raw));
  if (path.isAbsolute(raw)) out.push(raw);
  return out;
}

function logoDataUri(storedPath, firmId) {
  const raw = String(storedPath == null ? '' : storedPath).trim();
  if (!raw || raw.length > 500 || /^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('//')) return null;
  const mime = TYPES[path.extname(raw).toLowerCase()];
  if (!mime) return null;
  for (const candidate of candidatesFor(raw, firmId)) {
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

async function forWorkspace(db, workspaceId) {
  const id = Number(workspaceId);
  if (!Number.isSafeInteger(id) || id < 1) return null;
  const row = await db.prepare('SELECT firm_id, client_name, brand_display_name, brand_logo_path FROM workspaces WHERE id = ?').get(id).catch(() => null);
  if (!row) return null;
  const name = String(row.brand_display_name || '').trim() || String(row.client_name || '').trim();
  return { name, logo: logoDataUri(row.brand_logo_path, row.firm_id) };
}

module.exports = { forWorkspace, logoDataUri, contentOk, MAX_BYTES, TYPES };
