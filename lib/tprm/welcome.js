'use strict';

const access = require('./access');
const { TprmError } = require('./errors');

const MAX = 2000;
const VARS = Object.freeze(['client', 'firm']);
const FOLD = Object.freeze({ lines: 4, width: 80 });
const SETTINGS_PERMISSION = 'tp.settings';

const STRAY = new RegExp('[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F]', 'g');
const str = value => (Array.isArray(value) ? String(value[0] == null ? '' : value[0]) : value == null ? '' : String(value));

function clean(value) {
  return str(value).replace(/\r\n?/g, '\n').replace(/\t/g, ' ').replace(STRAY, '').split('\n')
    .map(line => line.replace(/\s+$/, '')).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function placeholdersOf(text) {
  return [...String(text).matchAll(/\{([^{}\s]{1,40})\}/g)].map(m => m[1]);
}

function validate(raw) {
  const text = clean(raw);
  if (!text) return { text: null, errors: [] };
  if (text.length > MAX) {
    return { text: null, errors: [`The welcome message must be ${MAX.toLocaleString('en-GB')} characters or fewer. It has ${text.length.toLocaleString('en-GB')}.`] };
  }
  const unknown = placeholdersOf(text).filter(x => !VARS.includes(x));
  if (unknown.length) return { text: null, errors: ['The welcome message can only use {client} and {firm} in curly brackets.'] };
  return { text, errors: [] };
}

function fill(text, values = {}) {
  return String(text).replace(/\{(client|firm)\}/g, (m, k) => (values[k] == null ? '' : String(values[k])));
}

function blocks(text, values = {}) {
  const out = [];
  for (const para of fill(clean(text), values).split(/\n\s*\n/)) {
    let current = null;
    for (const line of para.split('\n')) {
      const item = /^\s*- +(.*)$/.exec(line);
      const list = !!item;
      const body = list ? item[1].trim() : line.trim();
      if (!body) continue;
      if (!current || current.list !== list) { current = { list, lines: [] }; out.push(current); }
      current.lines.push(body);
    }
  }
  return out;
}

function cut(line, room) {
  const limit = Math.max(20, room);
  const head = line.slice(0, limit);
  const sentence = Math.max(head.lastIndexOf('. '), head.lastIndexOf('! '), head.lastIndexOf('? '));
  const at = sentence > limit / 2 ? sentence + 1 : head.lastIndexOf(' ') > limit / 2 ? head.lastIndexOf(' ') : limit;
  return [line.slice(0, at).trim(), line.slice(at).trim()];
}

function fold(all, { lines = FOLD.lines, width = FOLD.width } = {}) {
  const cost = s => Math.max(1, Math.ceil(s.length / width));
  const total = all.reduce((n, b) => n + b.lines.reduce((m, l) => m + cost(l), 0), 0);
  if (total <= lines + 1) return { lead: all, more: [] };
  let budget = lines;
  const lead = [];
  const more = [];
  for (const b of all) {
    if (budget <= 0) { more.push(b); continue; }
    const keep = [];
    const rest = [];
    for (const line of b.lines) {
      if (budget <= 0) { rest.push(line); continue; }
      const c = cost(line);
      if (c <= budget) { keep.push(line); budget -= c; continue; }
      if (c <= budget + 1) { keep.push(line); budget = 0; continue; }
      if (lead.length || keep.length) { rest.push(line); budget = 0; continue; }
      const [head, tail] = cut(line, budget * width);
      if (head) keep.push(head);
      if (tail) rest.push(tail);
      budget = 0;
    }
    if (keep.length) lead.push({ list: b.list, lines: keep });
    if (rest.length) more.push({ list: b.list, lines: rest });
  }
  return more.length ? { lead, more } : { lead: all, more: [] };
}

function render(text, values = {}) {
  const all = text ? blocks(text, values) : [];
  return all.length ? fold(all) : null;
}

async function firmDefault(db, firmId) {
  const row = await db.prepare(`SELECT s.supplier_welcome AS text, s.supplier_welcome_at AS updated_at, s.supplier_welcome_version AS version, u.name AS updated_by_name
    FROM tp_firm_settings s LEFT JOIN users u ON u.id = s.supplier_welcome_by WHERE s.firm_id = ?`).get(Number(firmId) || 0);
  return { text: (row && row.text) || null, updatedAt: row ? row.updated_at : null, updatedBy: row ? row.updated_by_name : null, version: row ? Number(row.version) : 1 };
}

async function clientOwn(db, workspaceId) {
  const row = await db.prepare(`SELECT s.supplier_welcome AS text, s.supplier_welcome_at AS updated_at, s.supplier_welcome_version AS version, u.name AS updated_by_name
    FROM tp_client_settings s LEFT JOIN users u ON u.id = s.supplier_welcome_by WHERE s.workspace_id = ?`).get(Number(workspaceId) || 0);
  return { text: (row && row.text) || null, updatedAt: row ? row.updated_at : null, updatedBy: row ? row.updated_by_name : null, version: row ? Number(row.version) : 1 };
}

async function forClient(db, ws) {
  const firm = await firmDefault(db, ws.firm_id);
  const own = await clientOwn(db, ws.id);
  return { firm, own, text: own.text || firm.text || null, source: own.text ? 'client' : firm.text ? 'firm' : null };
}

async function forVendor(db, workspaceId, values) {
  const ws = await db.prepare('SELECT id, firm_id FROM workspaces WHERE id = ?').get(Number(workspaceId) || 0);
  if (!ws) return null;
  return render((await forClient(db, ws)).text, values);
}

const conflict = () => new TprmError(409, 'Someone else changed this welcome message after you opened it. Nothing was saved: reload the page and make your change again.');
const version = raw => (/^\d{1,9}$/.test(str(raw).trim()) ? Number(str(raw).trim()) : null);

async function saveFirm(db, user, input = {}) {
  if (!access.isFirmUser(user) || !user.firm_id || !access.firmCan(user, SETTINGS_PERMISSION)) {
    throw new TprmError(403, 'Only a manager can change the supplier welcome message.');
  }
  const { text, errors } = validate(input.supplier_welcome);
  if (errors.length) throw new TprmError(400, errors[0], { errors });
  const firmId = Number(user.firm_id);
  return await db.transaction(async () => {
    await db.prepare('INSERT INTO tp_firm_settings (firm_id) VALUES (?) ON CONFLICT (firm_id) DO NOTHING').run(firmId);
    const row = await db.prepare('SELECT supplier_welcome, supplier_welcome_version FROM tp_firm_settings WHERE firm_id = ? FOR UPDATE').get(firmId);
    if (version(input.welcome_version) !== Number(row.supplier_welcome_version)) throw conflict();
    if ((row.supplier_welcome || null) === text) return { changed: false, text };
    await db.prepare(`UPDATE tp_firm_settings SET supplier_welcome = ?, supplier_welcome_by = ?, supplier_welcome_at = now(),
      supplier_welcome_version = supplier_welcome_version + 1 WHERE firm_id = ?`).run(text, user.id, firmId);
    return { changed: true, text, before: row.supplier_welcome || null };
  })();
}

async function saveClient(db, actor, input = {}) {
  const own = str(input.welcome_mode) === 'own';
  const { text, errors } = own ? validate(input.supplier_welcome) : { text: null, errors: [] };
  if (errors.length) throw new TprmError(400, errors[0], { errors });
  const workspaceId = Number(actor.ws.id);
  return await db.transaction(async () => {
    await db.prepare('INSERT INTO tp_client_settings (workspace_id) VALUES (?) ON CONFLICT (workspace_id) DO NOTHING').run(workspaceId);
    const row = await db.prepare('SELECT supplier_welcome, supplier_welcome_version FROM tp_client_settings WHERE workspace_id = ? FOR UPDATE').get(workspaceId);
    if (version(input.welcome_version) !== Number(row.supplier_welcome_version)) throw conflict();
    if ((row.supplier_welcome || null) === text) return { changed: false, text };
    await db.prepare(`UPDATE tp_client_settings SET supplier_welcome = ?, supplier_welcome_by = ?, supplier_welcome_at = now(),
      supplier_welcome_version = supplier_welcome_version + 1 WHERE workspace_id = ?`).run(text, actor.user.id, workspaceId);
    return { changed: true, text, before: row.supplier_welcome || null };
  })();
}

module.exports = { MAX, VARS, FOLD, SETTINGS_PERMISSION, clean, validate, fill, blocks, fold, render, firmDefault, clientOwn, forClient, forVendor, saveFirm, saveClient };
