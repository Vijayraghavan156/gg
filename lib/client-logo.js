'use strict';

const SVG_BANNED = /<script|<foreignObject|\son[a-z]+\s*=|javascript:|<iframe|<embed|<object|xlink:href\s*=\s*["']\s*(?:https?:|\/\/)|\shref\s*=\s*["']\s*(?:https?:|\/\/)|@import|url\(\s*["']?\s*(?:https?:|\/\/)/i;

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

async function uploadedRow(db, workspaceId, withBytes = false) {
  const id = Number(workspaceId);
  if (!Number.isSafeInteger(id) || id < 1) return null;
  return await db.prepare(`SELECT ${withBytes ? 'l.logo, ' : ''}l.logo_mime, l.logo_sha256, l.logo_size, l.logo_name, l.updated_at, u.name AS updated_by_name
    FROM client_logos l LEFT JOIN users u ON u.id = l.updated_by WHERE l.workspace_id = ?`).get(id).catch(() => null);
}

async function uploadedDataUri(db, workspaceId) {
  const row = await uploadedRow(db, workspaceId, true);
  if (!row || !row.logo) return null;
  const buf = Buffer.from(row.logo);
  return contentOk(row.logo_mime, buf) ? `data:${row.logo_mime};base64,${buf.toString('base64')}` : null;
}

module.exports = { contentOk, uploadedRow, uploadedDataUri };
