'use strict';

process.env.EMAIL_DELIVERY_DISABLED = '0';
for (const name of ['RESEND_API_KEY', 'BREVO_API_KEY', 'GMAIL_USER', 'GMAIL_APP_PASSWORD', 'SES_REGION']) process.env[name] = '';
process.env.EMAIL_DEV_OUTBOX = require('node:path').join(require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'tprm-client-version-outbox-')), 'outbox.log');

const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcrypt');
const { bootClient, makeClient } = require('./helpers');

const PASSWORD = 'tprm-client-version-password-1234';
const DAY = 24 * 3600 * 1000;
const VENDOR = 'anita@clientver.example.net';
const LOW = {
  data_handled: 'none', service_stops: 'minor', system_access: 'none', regulated: 'no', replaceability: 'easily',
  delivery_model: 'vendor_hosted', payments_records: 'no', sites_data: 'no',
};
const R7 = '/tprm/settings/emails/vendor_reminder_7';
const NEW = '/tprm/settings/emails/new/edit';

let env;
let manager;
let db;
let firmId;
let consultant;
let messages;
let rules;
let own;
let send;
let st;
const sessions = [];

test.before(async () => {
  env = await bootClient();
  manager = env.client;
  db = require('../db').db;
  messages = require('../lib/tprm/messages');
  rules = require('../lib/tprm/email-rules');
  own = require('../lib/tprm/own-emails');
  send = require('../lib/tprm/own-email-send');
  st = require('../lib/tprm/send-time');
  firmId = (await db.prepare('SELECT id FROM firms ORDER BY id LIMIT 1').get()).id;
  consultant = await makeUser('clientver-consultant@test.local', { role: 'consultant', name: 'Casey Consultant' });
  consultant.session = await signIn(consultant.email);
});

test.after(async () => {
  for (const s of sessions) await s.close();
  if (manager) await manager.close();
});

async function makeUser(address, { type = 'firm', role = 'consultant', workspaceId = null, memberRole = null, name = null } = {}) {
  const id = Number((await db.prepare(`INSERT INTO users (email,password_hash,name,user_type,firm_id,firm_role,active)
    VALUES (?,?,?,?,?,?,1)`).run(address, bcrypt.hashSync(PASSWORD, 4), name || address, type, type === 'firm' ? firmId : null, type === 'firm' ? role : null)).lastInsertRowid);
  if (workspaceId) await db.prepare('INSERT INTO workspace_members (workspace_id,user_id,role) VALUES (?,?,?)').run(workspaceId, id, memberRole || role);
  return { id, email: address, name, firm_role: type === 'firm' ? role : null };
}

async function signIn(address) {
  const session = makeClient(env.app);
  const page = await session.get('/login');
  const csrf = (page.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
  const res = await session.post('/login', { email: address, password: PASSWORD, _csrf: csrf }, { csrf: false });
  assert.equal(res.status, 302, `${address} signs in`);
  await session.get('/dashboard');
  sessions.push(session);
  return session;
}

async function tprmClient(name, timezone = null) {
  const id = Number((await db.prepare(`INSERT INTO workspaces (firm_id,client_name,frameworks,engagement_outcome,timezone)
    VALUES (?,?,'["iso27001"]','certification_support',?)`).run(firmId, name, timezone)).lastInsertRowid);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(id);
  await db.prepare('INSERT INTO workspace_members (workspace_id,user_id,role) VALUES (?,?,?)').run(id, consultant.id, consultant.firm_role);
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const owner = await makeUser(`clientver-owner-${slug}@test.local`, { type: 'client', workspaceId: id, memberRole: 'client_owner', name: `Owner of ${name}` });
  return { id, owner };
}

const idIn = (location, pattern) => Number((String(location).match(pattern) || [])[1]);
const toast = res => decodeURIComponent(String(res.location || '').replace(/\+/g, ' '));
const aBase = (ws, tp, a) => `/tprm/clients/${ws}/third-parties/${tp}/assessments/${a}`;
const mails = async (ws, kind) => db.prepare('SELECT * FROM email_outbox WHERE workspace_id=? AND related_type=? ORDER BY id').all(ws, kind);

async function linked(c, name) {
  const res = await manager.post(`/tprm/clients/${c.id}/third-parties`, { name, status: 'in_use' });
  assert.equal(res.status, 302);
  const tp = idIn(res.location, /third-parties\/(\d+)/);
  assert.equal((await manager.post(`/tprm/clients/${c.id}/third-parties/${tp}/services`, { description: 'Hosted service' })).status, 302);
  const started = await consultant.session.post(`/tprm/clients/${c.id}/third-parties/${tp}/assessments`, {});
  const a = idIn(started.location, /assessments\/(\d+)/);
  const svc = (await db.prepare('SELECT id FROM tp_services WHERE workspace_id=? AND third_party_id=?').all(c.id, tp)).map(r => String(r.id));
  const row = await db.prepare('SELECT row_version FROM tp_assessments WHERE id=?').get(a);
  const body = { services: svc, intent: 'set_tier', row_version: String(row.row_version) };
  for (const [q, x] of Object.entries(LOW)) body[`answers[${q}]`] = x;
  assert.equal((await consultant.session.post(`${aBase(c.id, tp, a)}/scope`, body)).status, 302);
  const qb = `${aBase(c.id, tp, a)}/questionnaire`;
  assert.equal((await consultant.session.post(qb, {})).status, 302);
  const q = await db.prepare('SELECT row_version FROM tp_questionnaires WHERE assessment_id=?').get(a);
  const made = await consultant.session.post(`${qb}/links`, { recipient_name: 'Anita Rao', recipient_email: VENDOR, row_version: String(q.row_version) });
  assert.ok(/\/vendor\/q\//.test(made.text), 'a link was shown');
  await db.prepare('UPDATE tp_assessments SET lead_consultant_id = ?, client_decision_owner_id = ? WHERE id = ?').run(consultant.id, c.owner.id, a);
  const link = await db.prepare('SELECT * FROM tp_vendor_requests WHERE assessment_id=? ORDER BY id DESC LIMIT 1').get(a);
  return { ws: c.id, tp, a, link };
}

async function setLink(id, set) {
  await db.exec('ALTER TABLE tp_vendor_requests DISABLE TRIGGER tp_vendor_requests_guard');
  try {
    await db.prepare(`UPDATE tp_vendor_requests SET ${set} WHERE id = ?`).run(id);
  } finally {
    await db.exec('ALTER TABLE tp_vendor_requests ENABLE TRIGGER tp_vendor_requests_guard');
  }
}

const resetStandard = async () => {
  for (const k of rules.KINDS) await db.prepare('DELETE FROM tp_email_templates WHERE firm_id = ? AND kind = ?').run(firmId, k);
};
const resetOwn = async () => {
  await db.prepare(`DELETE FROM tp_email_templates WHERE kind LIKE 'own\\_%'`).run();
  await db.prepare(`DELETE FROM tp_email_template_versions WHERE kind LIKE 'own\\_%'`).run();
  await db.prepare('DELETE FROM tp_own_emails').run();
};

const unescapeHtml = s => String(s).replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
function formOf(html) {
  const start = html.indexOf('id="em-form"');
  const form = html.slice(html.lastIndexOf('<form', start), html.indexOf('</form>', start));
  const body = {};
  const attr = (tag, n) => { const m = new RegExp(`\\s${n}="([^"]*)"`).exec(tag); return m ? unescapeHtml(m[1]) : null; };
  for (const m of form.matchAll(/<input\b[^>]*>/g)) {
    const tag = m[0];
    const name = attr(tag, 'name');
    if (!name || /\sdisabled\b/.test(tag) || / form="/.test(tag)) continue;
    const type = attr(tag, 'type') || 'text';
    if (type === 'file') continue;
    if ((type === 'checkbox' || type === 'radio') && !/\schecked\b/.test(tag)) continue;
    body[name] = attr(tag, 'value') || (type === 'checkbox' ? 'on' : '');
  }
  for (const m of form.matchAll(/<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/g)) {
    const name = attr(m[1], 'name');
    if (name) body[name] = unescapeHtml(m[2]);
  }
  for (const m of form.matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select>/g)) {
    const name = attr(m[1], 'name');
    if (!name || / form="/.test(m[1])) continue;
    const opts = [...m[2].matchAll(/<option\b([^>]*)>/g)];
    const chosen = opts.find(o => /\sselected\b/.test(o[1])) || opts[0];
    body[name] = chosen ? attr(chosen[1], 'value') || '' : '';
  }
  return body;
}
const saveStd = async (path, edit) => {
  const page = await manager.get(`${path}/edit`);
  assert.equal(page.status, 200);
  return await manager.post(`${path}/edit`, { intent: 'save', ...edit(formOf(page.text)) });
};

const OWN_FORM = {
  name: 'Send time check', to_contact: '1', fallback: '1', lead: 'no', trigger: 'date', days: '0', when: 'after', date: 'link_sent', repeat: 'once',
  'subject[v0]': 'About {client}', 'heading[v0]': '', 'new_block[text]': 'Dear {name, or \'there\'}, a note from {firm}.', letterhead: '1',
};
async function createOwn(fields) {
  const res = await manager.post(NEW, { ...OWN_FORM, ...fields, intent: 'save_on' });
  assert.equal(res.status, 302, (res.text || '').replace(/<[^>]+>/g, ' ').slice(0, 400));
  const id = idIn(res.location, /emails\/own\/(\d+)\/edit/);
  await db.prepare(`UPDATE tp_own_emails SET starts_on = '2026-01-01' WHERE id = ?`).run(id);
  return own.kindOf(id);
}


const clientPage = (path, ws) => `${path}/clients/${ws}/edit`;
const savePath = async (path, edit, intent = 'save') => {
  const page = await manager.get(path);
  assert.equal(page.status, 200, path);
  return await manager.post(path, { intent, ...edit(formOf(page.text)) });
};

test('a version of a standard email for one client: added from the email, used for that client only, with the locked note kept and copies without the link', async () => {
  await resetStandard();
  const acme = await tprmClient('Acme Version Bank');
  const other = await tprmClient('Other Version Bank');
  const a = await linked(acme, 'Acme Hosting');
  const o = await linked(other, 'Other Hosting');
  assert.equal((await saveStd(R7, b => ({ ...b, copy_addresses: 'audit@client.example' }))).status, 302);
  const main = await manager.get(`${R7}/edit`);
  assert.match(main.text, /data-tprm-email-clients[\s\S]*?Every client gets the wording above\./);
  assert.match(main.text, new RegExp(`<option value="${acme.id}">Acme Version Bank</option>`));
  assert.match(main.text, /data-tprm-email-client-add>Add a version for one client/);
  const pick = await manager.get(`${R7}/clients?client=${acme.id}`);
  assert.equal(pick.status, 302);
  assert.match(pick.location, new RegExp(`${R7}/clients/${acme.id}/edit$`));
  const page = await manager.get(clientPage(R7, acme.id));
  assert.equal(page.status, 200);
  assert.match(page.text, /<h1 class="fh-title">Reminder, 7 days before the link ends, for Acme Version Bank<\/h1>/);
  assert.doesNotMatch(page.text, /data-tprm-email-section="who"|data-tprm-email-section="when"|data-tprm-email-section="which"/, 'only the wording is set per client');
  assert.match(page.text, /Always included: protects the personal link/);
  assert.match(page.text, /Compared with your firm's wording/);
  const saved = await savePath(clientPage(R7, acme.id), b => ({ ...b, 'subject[v0]': 'Acme asks: please finish by {link end date}', 'new_block[text]': 'Acme thanks you, {name, or \'there\'}.' }));
  assert.equal(saved.status, 302, toast(saved));
  assert.match(toast(saved), /Version for Acme Version Bank saved/);
  const item = await rules.load(db, firmId, 'vendor_reminder_7');
  assert.equal(item.cfg.clients[String(acme.id)].subject[0].text, 'Acme asks: please finish by {link end date}');
  assert.equal(item.cfg.wording, null, 'the firm wording stays the standard one');
  assert.ok(item.cfg.clients[String(acme.id)].smallPrint.some(x => x.note === 'linkFoot'), 'the locked note stays in the client version');
  const after = await manager.get(`${R7}/edit`);
  assert.match(after.text, new RegExp(`data-tprm-email-client="${acme.id}"[\\s\\S]*?Acme Version Bank</a> gets its own version[\\s\\S]*?data-tprm-email-client-remove>Remove`));
  assert.match(after.text, /data-tprm-email-differences>[\s\S]*?Acme Version Bank has its own version of the wording: the subject is reworded\./);
  const hist = await db.prepare('SELECT summary FROM tp_email_template_versions WHERE firm_id = ? AND kind = ? ORDER BY id DESC LIMIT 1').get(firmId, 'vendor_reminder_7');
  assert.match(hist.summary, /Added the version of the wording for Acme Version Bank\. The subject is reworded\./);
  const preview = await manager.get(`${R7}/clients/${acme.id}/preview?example=${a.a}`);
  assert.match(preview.text, /Acme thanks you/);
  for (const ctx of [a, o]) {
    const exp = new Date(ctx.link.expires_at).getTime();
    await messages.reminders(db, { now: new Date(exp - 6 * DAY) });
  }
  const [am] = await mails(acme.id, 'tprm:vendor_reminder_7');
  assert.match(am.subject, /^Acme asks: please finish by/);
  assert.match(am.body_text, /Acme thanks you, Anita Rao\./);
  assert.match(am.body_text, /\[link removed\]/, 'the personal link is in the main email');
  assert.match(am.body_text, /It is personal to you and stops working on/, 'the locked note is there');
  const [copy] = await mails(acme.id, 'tprm:vendor_reminder_7:copy');
  assert.match(copy.subject, /^Acme asks/);
  assert.doesNotMatch(`${copy.body_html}${copy.body_text}`, /\/vendor\/q\/|\[link removed\]|It is personal to you/, 'the copy of a client version never carries the personal link');
  const [om] = await mails(other.id, 'tprm:vendor_reminder_7');
  assert.doesNotMatch(om.subject, /Acme/, 'another client gets the firm wording');
  assert.doesNotMatch(om.body_text, /Acme thanks you/);
  await resetStandard();
});

test('Reset to standard asks whether to keep the client versions; Remove takes one away; a consultant cannot change them; another firm\'s client is not offered', async () => {
  await resetStandard();
  const acme = await tprmClient('Acme Reset Bank');
  assert.equal((await saveStd(R7, b => ({ ...b, days: '6' }))).status, 302);
  assert.equal((await savePath(clientPage(R7, acme.id), b => ({ ...b, 'subject[v0]': 'Acme reset subject' }))).status, 302);
  const rv = async () => String((await rules.load(db, firmId, 'vendor_reminder_7')).row.row_version);
  const ask = await manager.post(`${R7}/edit`, { intent: 'reset', row_version: await rv() });
  assert.equal(ask.status, 302);
  assert.match(ask.location, new RegExp(`${R7}/reset$`));
  const confirm = await manager.get(`${R7}/reset`);
  assert.equal(confirm.status, 200);
  assert.match(confirm.text, /data-tprm-email-reset-clients><li>Acme Reset Bank<\/li>/);
  assert.match(confirm.text, /data-tprm-email-reset-keep>Reset, keep the client versions/);
  const keep = await manager.post(`${R7}/edit`, { intent: 'reset', reset_clients: 'keep', row_version: await rv() });
  assert.match(toast(keep), /Back to the standard email/);
  let item = await rules.load(db, firmId, 'vendor_reminder_7');
  assert.equal(item.cfg.timing.days, 7, 'timing is back to standard');
  assert.equal(item.cfg.clients[String(acme.id)].subject[0].text, 'Acme reset subject', 'the client version is kept');
  const consultantPost = await consultant.session.post(clientPage(R7, acme.id), { intent: 'save', 'subject[v0]': 'x' });
  assert.equal(consultantPost.status, 403);
  assert.equal((await consultant.session.post(`${R7}/clients/${acme.id}/remove`, {})).status, 403);
  const removed = await manager.post(`${R7}/clients/${acme.id}/remove`, { row_version: await rv() });
  assert.match(toast(removed), /Removed the version for Acme Reset Bank/);
  item = await rules.load(db, firmId, 'vendor_reminder_7');
  assert.equal(item.row, null, 'with nothing else changed, the email is fully standard again');
  assert.equal((await savePath(clientPage(R7, acme.id), b => ({ ...b, 'subject[v0]': 'Acme again' }))).status, 302);
  const gone = await manager.post(`${R7}/edit`, { intent: 'reset', reset_clients: 'remove', row_version: await rv() });
  assert.match(toast(gone), /Back to the standard email/);
  assert.equal((await rules.load(db, firmId, 'vendor_reminder_7')).row, null);
  const outsider = Number((await db.prepare(`INSERT INTO firms (name) VALUES ('Version Other Firm') RETURNING id`).get()).id);
  const foreign = Number((await db.prepare(`INSERT INTO workspaces (firm_id,client_name,frameworks,engagement_outcome) VALUES (?,?,'["iso27001"]','certification_support')`).run(outsider, 'Foreign Bank')).lastInsertRowid);
  assert.equal((await manager.get(clientPage(R7, foreign))).status, 404);
  assert.equal((await manager.post(clientPage(R7, foreign), { intent: 'save', 'subject[v0]': 'x' })).status, 404);
  const same = await savePath(clientPage(R7, acme.id), b => b);
  assert.match(toast(same), /Nothing saved: the wording for Acme Reset Bank is the same as your firm/);
  await resetStandard();
});

test('a version of an own email for one client is used for that client only, and the email lists it', async () => {
  await resetOwn();
  const acme = await tprmClient('Acme Own Bank');
  const other = await tprmClient('Other Own Bank');
  const a = await linked(acme, 'Acme Own Hosting');
  const o = await linked(other, 'Other Own Hosting');
  const kind = await createOwn({});
  const base = `/tprm/settings/emails/own/${own.idOf(kind)}`;
  const page = await manager.get(`${base}/edit`);
  assert.match(page.text, /data-tprm-email-client-add>Add a version for one client/);
  const saved = await savePath(`${base}/clients/${acme.id}/edit`, b => ({ ...b, 'subject[v0]': 'Acme own subject for {supplier}' }));
  assert.equal(saved.status, 302, toast(saved));
  const item = await own.load(db, firmId, kind);
  assert.equal(item.cfg.clients[String(acme.id)].subject[0].text, 'Acme own subject for {supplier}');
  const hist = await db.prepare('SELECT summary FROM tp_email_template_versions WHERE firm_id = ? AND kind = ? ORDER BY id DESC LIMIT 1').get(firmId, kind);
  assert.match(hist.summary, /Added the version of the wording for Acme Own Bank/);
  const edited = await manager.post(`${base}/edit`, { ...formOf((await manager.get(`${base}/edit`)).text), intent: 'save', 'subject[v0]': 'Firm subject {client}' });
  assert.equal(edited.status, 302, toast(edited));
  assert.ok((await own.load(db, firmId, kind)).cfg.clients[String(acme.id)], 'saving the email keeps the client version');
  for (const ctx of [a, o]) await send.dated(db, { now: new Date(new Date(ctx.link.emailed_at || ctx.link.created_at).getTime() + 3600e3) });
  const [am] = await mails(acme.id, `tprm:${kind}`);
  const [om] = await mails(other.id, `tprm:${kind}`);
  assert.equal(am.subject, 'Acme own subject for Acme Own Hosting');
  assert.equal(om.subject, 'Firm subject Other Own Bank');
  await resetOwn();
});

test('the recommendation report link is offered in client emails only, and saved from the page', async () => {
  await resetStandard();
  await resetOwn();
  const kind = await createOwn({ to_owner: '1', 'new_block[text]': 'The [report]({link:report}) is ready.' });
  const page = await manager.get(`/tprm/settings/emails/own/${own.idOf(kind)}/edit`);
  assert.match(page.text, /data-tprm-email-link="\{link:report\}"[^>]*>The recommendation report \(PDF\)<span class="fh-s">In the client&#39;s Supplier assurance portal: they sign in to open it/);
  const client = await manager.get('/tprm/settings/emails/client_decision_needed/edit');
  assert.match(client.text, /data-tprm-email-link="\{link:report\}"/);
  const supplier = await manager.get(`${R7}/edit`);
  assert.doesNotMatch(supplier.text, /data-tprm-email-link="\{link:report\}"/);
  const saved = await saveStd('/tprm/settings/emails/client_decision_needed', b => ({ ...b, 'new_block[text]': 'Read the [report]({link:report}).' }));
  assert.equal(saved.status, 302, toast(saved));
  const shown = await manager.get('/tprm/settings/emails/client_decision_needed/preview');
  assert.match(shown.text, /<a href="[^"]*\/client-portal\/third-party-risk\/recommendations\/0\/report\.pdf"[^>]*>report<\/a>/, 'the preview shows the link as an example');
  const refused = await saveStd(R7, b => ({ ...b, 'new_block[text]': 'Read the [report]({link:report}).' }));
  assert.equal(refused.status, 400);
  await resetOwn();
  await resetStandard();
});
