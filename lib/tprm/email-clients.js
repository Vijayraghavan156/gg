'use strict';

const { TprmError } = require('./errors');

const rules = () => require('./email-rules');
const own = () => require('./own-emails');
const templates = () => require('./email-templates');
const clone = x => JSON.parse(JSON.stringify(x));

async function loadItem(db, firmId, kind) {
  const item = own().isOwn(kind) ? await own().load(db, firmId, kind) : await rules().load(db, firmId, kind);
  if (!item || item.archived) throw new TprmError(404, 'This email does not exist.');
  return item;
}

async function clientOf(db, firmId, workspaceId) {
  const id = Number(workspaceId);
  if (!Number.isSafeInteger(id) || id < 1) return null;
  const row = await db.prepare('SELECT id, COALESCE(brand_display_name, client_name) AS name FROM workspaces WHERE id = ? AND firm_id = ?').get(id, Number(firmId));
  return row ? { id: Number(row.id), name: row.name } : null;
}

function firmWording(item) {
  if (item.own) return own().normWording(item.cfg.wording);
  return rules().wordingIn(item.kind, { ...item.cfg, clients: null }, item.override);
}

function versionOf(item, workspaceId) {
  const w = item.cfg.clients && item.cfg.clients[String(Number(workspaceId))];
  return w ? clone(w) : null;
}

async function listFor(db, firmId, item) {
  const options = await rules().conditionOptions(db, firmId);
  const ids = Object.keys(item.cfg.clients || {});
  const have = ids.map(id => ({ id: Number(id), name: rules().clientName(options, id) }));
  const free = (options.client || []).filter(o => !ids.includes(String(o.value))).map(o => ({ id: Number(o.value), name: o.label }));
  return { have, free };
}

function cleanFor(item, body, base, errors) {
  if (item.own) return own().cleanWordingFor(item.cfg, body, base, errors);
  return rules().cleanWording(item.kind, body, base, errors);
}

function same(item, a, b) {
  if (item.own) return JSON.stringify(own().normWording(a)) === JSON.stringify(own().normWording(b));
  return rules().sameWording(a, b);
}

async function draft(db, user, kind, workspaceId, body) {
  const item = await loadItem(db, user.firm_id, kind);
  const client = await clientOf(db, user.firm_id, workspaceId);
  if (!client) throw new TprmError(404, 'This client does not exist.');
  const errors = [];
  const base = versionOf(item, client.id) || firmWording(item);
  const w = cleanFor(item, body, base, errors);
  return { item, client, wording: item.own ? own().normWording(w) : w, raw: w, errors };
}

async function persist(db, user, item, cfg, summary, rowVersion) {
  const T = templates();
  if (item.own) return await T.saveRule(db, user, item.kind, { config: cfg, rowVersion, summary, own: true });
  return await T.saveRule(db, user, item.kind, { config: rules().stored(item.kind, cfg), keepLegacy: !!(item.override && !item.cfg.wording), rowVersion, summary });
}

async function save(db, user, kind, workspaceId, body = {}) {
  if (!templates().canEdit(user)) throw new TprmError(403, 'Only a manager can change the emails.');
  const d = await draft(db, user, kind, workspaceId, body);
  if (d.errors.length) throw new TprmError(400, d.errors.join(' '), { errors: d.errors, draft: { wording: d.wording } });
  const cfg = clone(d.item.cfg);
  const had = !!(cfg.clients && cfg.clients[String(d.client.id)]);
  const clients = { ...(cfg.clients || {}) };
  const equal = same(d.item, d.raw, firmWording(d.item));
  if (equal) delete clients[String(d.client.id)];
  else {
    if (!had && Object.keys(clients).length >= rules().CLIENT_LIMIT) throw new TprmError(400, `An email can have versions for at most ${rules().CLIENT_LIMIT} clients.`, { errors: [`An email can have versions for at most ${rules().CLIENT_LIMIT} clients.`], draft: { wording: d.wording } });
    clients[String(d.client.id)] = d.raw;
  }
  if (Object.keys(clients).length) cfg.clients = clients; else delete cfg.clients;
  const summary = equal
    ? (had ? `The version for ${d.client.name} is removed: it was the same as your firm's wording.` : `No version saved for ${d.client.name}: it is the same as your firm's wording.`)
    : `${had ? 'Changed' : 'Added'} the version of the wording for ${d.client.name}.${diffText(d.item, d.raw)}`;
  if (equal && !had) return { saved: false, removed: false, same: true, client: d.client };
  await persist(db, user, d.item, cfg, summary, body.row_version);
  return { saved: !equal, removed: equal && had, client: d.client };
}

function diffText(item, w) {
  const base = firmWording(item);
  const def = item.own ? item.def : undefined;
  const list = rules().wordingDiff(item.kind, w, base, def);
  return list.length ? ` ${list.join(' ')}` : '';
}

async function remove(db, user, kind, workspaceId, rowVersion) {
  if (!templates().canEdit(user)) throw new TprmError(403, 'Only a manager can change the emails.');
  const item = await loadItem(db, user.firm_id, kind);
  const client = await clientOf(db, user.firm_id, workspaceId);
  const key = String(Number(workspaceId));
  if (!item.cfg.clients || !item.cfg.clients[key]) throw new TprmError(404, 'This client has no version of this email.');
  const cfg = clone(item.cfg);
  delete cfg.clients[key];
  if (!Object.keys(cfg.clients).length) delete cfg.clients;
  const name = client ? client.name : 'a client no longer listed';
  await persist(db, user, item, cfg, `Removed the version of the wording for ${name}: they get your firm's wording again.`, rowVersion);
  return { name };
}

async function pageModel(db, user, kind, workspaceId, { draft: posted = null, exampleId = null, role = null, who = false } = {}) {
  const item = await loadItem(db, user.firm_id, kind);
  const client = await clientOf(db, user.firm_id, workspaceId);
  if (!client) throw new TprmError(404, 'This client does not exist.');
  const existing = versionOf(item, client.id);
  const firm = firmWording(item);
  const wording = posted && posted.wording ? posted.wording : (existing || firm);
  const shown = item.own ? own().normWording(wording) : wording;
  const d = { cfg: { ...item.cfg, wording: shown }, wording: shown };
  const model = item.own
    ? await require('./own-email-page').pageModel(db, user, kind, { draft: d, exampleId, role, who, onlyClient: client.id })
    : await require('./email-page').pageModel(db, user, kind, { draft: d, exampleId, who, onlyClient: client.id });
  const differences = rules().wordingDiff(item.kind, wording, firm, item.own ? item.def : undefined);
  return {
    ...model, clientVersion: { id: client.id, name: client.name, exists: !!existing }, emailName: model.name, differences,
    rowVersion: item.row ? item.row.row_version : 0,
  };
}

async function previewItem(db, user, kind, workspaceId, body = null) {
  const item = await loadItem(db, user.firm_id, kind);
  const client = await clientOf(db, user.firm_id, workspaceId);
  if (!client) return null;
  let wording = versionOf(item, client.id) || firmWording(item);
  let errors = [];
  if (body) {
    const d = await draft(db, user, kind, client.id, body);
    wording = d.raw;
    errors = d.errors;
  }
  const cfg = { ...item.cfg, wording: item.own ? own().normWording(wording) : wording };
  const shown = item.own ? require('./own-email-page').withCfg(item, cfg) : { ...item, cfg, override: null };
  return { item: { ...shown, clientVersion: client.id }, client, errors };
}

module.exports = { pageModel, previewItem, loadItem, clientOf, firmWording, versionOf, listFor, draft, save, remove, diffText };
