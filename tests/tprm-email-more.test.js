'use strict';

process.env.EMAIL_DELIVERY_DISABLED = '0';
for (const name of ['RESEND_API_KEY', 'BREVO_API_KEY', 'GMAIL_USER', 'GMAIL_APP_PASSWORD', 'SES_REGION']) process.env[name] = '';
process.env.EMAIL_DEV_OUTBOX = require('node:path').join(require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'tprm-more-outbox-')), 'outbox.log');

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const bcrypt = require('bcrypt');
const { bootClient, makeClient } = require('./helpers');

const PASSWORD = 'tprm-email-more-password-1234';
const DAY = 24 * 3600 * 1000;
const VENDOR = 'meera@vendor.example.net';
const LOW = {
  data_handled: 'none', service_stops: 'minor', system_access: 'none', regulated: 'no', replaceability: 'easily',
  delivery_model: 'vendor_hosted', payments_records: 'no', sites_data: 'no',
};
const NEW_KINDS = Object.freeze({
  supplier: ['vendor_evidence_returned', 'vendor_condition_waived', 'vendor_condition_due', 'vendor_condition_overdue', 'vendor_link_extended'],
  client: ['client_evidence_returned', 'client_condition_waived', 'client_condition_overdue', 'client_request_outcome'],
  team: ['consultant_condition_overdue', 'consultant_document_expiring'],
});

let env;
let manager;
let db;
let firmId;
let consultant;
let senior;
let messages;
const sessions = [];

test.before(async () => {
  env = await bootClient();
  manager = env.client;
  db = require('../db').db;
  messages = require('../lib/tprm/messages');
  firmId = (await db.prepare('SELECT id FROM firms ORDER BY id LIMIT 1').get()).id;
  consultant = await makeUser('more-consultant@test.local', { role: 'consultant', name: 'Casey Consultant' });
  senior = await makeUser('more-senior@test.local', { role: 'senior_consultant', name: 'Sam Senior' });
  consultant.session = await signIn(consultant.email);
  senior.session = await signIn(senior.email);
});

test.beforeEach(() => {
  const v = require('../routes/tprm-vendor');
  for (const l of [v.limiter, v.postLimiter, v.conditionsLimiter, v.conditionsPostLimiter]) if (l) l.reset();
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

async function tprmClient(name) {
  const id = Number((await db.prepare(`INSERT INTO workspaces (firm_id,client_name,frameworks,engagement_outcome)
    VALUES (?,?,'["iso27001"]','certification_support')`).run(firmId, name)).lastInsertRowid);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(id);
  for (const u of [consultant, senior]) await db.prepare('INSERT INTO workspace_members (workspace_id,user_id,role) VALUES (?,?,?)').run(id, u.id, u.firm_role);
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const owner = await makeUser(`more-owner-${slug}@test.local`, { type: 'client', workspaceId: id, memberRole: 'client_owner', name: `Owner of ${name}` });
  return { id, owner };
}

const idIn = (location, pattern) => Number((String(location).match(pattern) || [])[1]);
const toast = res => decodeURIComponent(String(res.location || '').replace(/\+/g, ' '));
const aBase = (ws, tp, a) => `/tprm/clients/${ws}/third-parties/${tp}/assessments/${a}`;
const rBase = (ws, tp, a) => `${aBase(ws, tp, a)}/recommendations`;
const recPage = (ws, rid) => `/workspaces/${ws}/client-portal/third-party-risk/recommendations/${rid}`;
const assessmentRow = async id => db.prepare('SELECT * FROM tp_assessments WHERE id=?').get(id);
const recRow = async id => db.prepare('SELECT * FROM tp_recommendations WHERE id=?').get(id);
const condRow = async id => db.prepare('SELECT * FROM tp_conditions WHERE id=?').get(id);
const mails = async (ws, kind) => db.prepare('SELECT * FROM email_outbox WHERE workspace_id=? AND related_type=? ORDER BY id').all(ws, kind);
const sentKeys = async (ws, chain, id) => (await db.prepare(`SELECT after_state FROM tp_events WHERE workspace_id=? AND chain_type=? AND chain_id=?
  AND action='message.sent' ORDER BY chain_seq`).all(ws, chain, id)).map(e => e.after_state);
const startAll = async day => db.prepare('UPDATE tp_email_kind_starts SET starts_on = ?::date').run(day);
const ymd = ms => new Date(ms).toISOString().slice(0, 10);
const plusDays = (day, n) => ymd(Date.parse(`${day}T00:00:00Z`) + n * DAY);

function request(method, urlPath, { body = null, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const server = env.app.listen(0, '127.0.0.1', () => {
      const h = { ...headers };
      if (body != null && h['content-length'] == null) h['content-length'] = Buffer.byteLength(body);
      const req = http.request({ hostname: '127.0.0.1', port: server.address().port, method, path: urlPath, headers: h }, res => {
        const chunks = [];
        res.on('data', ch => chunks.push(ch));
        res.on('end', () => { server.close(); resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8'), location: res.headers.location || null }); });
      });
      req.on('error', err => { server.close(); reject(err); });
      if (body != null) req.write(body);
      req.end();
    });
  });
}
const aftOf = text => (String(text).replace(/<form[^>]*data-vendor-sign-out[\s\S]*?<\/form>/g, '').match(/name="_aft" value="([^"]+)"/) || [])[1];
function multipart(fields, files = []) {
  const boundary = '----tprmmore' + crypto.randomBytes(8).toString('hex');
  const parts = [];
  for (const [k, v] of fields) parts.push(`--${boundary}`, `Content-Disposition: form-data; name="${k}"`, '', String(v));
  for (const f of files) parts.push(`--${boundary}`, `Content-Disposition: form-data; name="${f.field || 'files'}"; filename="${f.filename}"`, `Content-Type: ${f.type || 'text/plain'}`, '', f.content);
  parts.push(`--${boundary}--`, '');
  return { body: parts.join('\r\n'), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
async function vpost(prefix, token, suffix, fields, files = []) {
  const aft = aftOf((await request('GET', `${prefix}${token}`)).text);
  const form = multipart([['_aft', aft], ...fields], files);
  return await request('POST', `${prefix}${token}${suffix}`, { body: form.body, headers: form.headers });
}

async function addThirdParty(ws, name, status = 'proposed') {
  const res = await manager.post(`/tprm/clients/${ws}/third-parties`, { name, status });
  assert.equal(res.status, 302);
  const tp = idIn(res.location, /third-parties\/(\d+)/);
  assert.equal((await manager.post(`/tprm/clients/${ws}/third-parties/${tp}/services`, { description: 'Hosted service' })).status, 302);
  return tp;
}

async function inForce(c, name, { vendorDue = '2099-06-30', clientDue = '2099-03-31', link = true } = {}) {
  const tp = await addThirdParty(c.id, name);
  const started = await consultant.session.post(`/tprm/clients/${c.id}/third-parties/${tp}/assessments`, {});
  const a = idIn(started.location, /assessments\/(\d+)/);
  const svc = (await db.prepare('SELECT id FROM tp_services WHERE workspace_id=? AND third_party_id=?').all(c.id, tp)).map(r => String(r.id));
  const body = { services: svc, intent: 'set_tier', row_version: String((await assessmentRow(a)).row_version) };
  for (const [q, x] of Object.entries(LOW)) body[`answers[${q}]`] = x;
  assert.equal((await consultant.session.post(`${aBase(c.id, tp, a)}/scope`, body)).status, 302);
  assert.equal((await consultant.session.post(`${aBase(c.id, tp, a)}/details`, {
    client_decision_owner_id: String(c.owner.id), due_date: '', row_version: String((await assessmentRow(a)).row_version) })).status, 302);
  assert.equal((await consultant.session.post(rBase(c.id, tp, a), { row_version: String((await assessmentRow(a)).row_version) })).status, 302);
  const rid = Number((await db.prepare('SELECT id FROM tp_recommendations WHERE assessment_id=? ORDER BY version DESC').get(a)).id);
  assert.equal((await consultant.session.post(`${rBase(c.id, tp, a)}/${rid}`, {
    outcome: 'approve_with_conditions', residual_rating: 'medium', rationale: 'Adequate with two fixes.', valid_until: '2099-12-31',
    'conditions[0][description]': 'Enforce MFA for all admin accounts', 'conditions[0][owner]': 'vendor', 'conditions[0][due_date]': vendorDue,
    'conditions[1][description]': 'Sign the data processing agreement', 'conditions[1][owner]': 'client', 'conditions[1][due_date]': clientDue,
    row_version: String((await recRow(rid)).row_version) })).status, 302);
  assert.equal((await consultant.session.post(`${rBase(c.id, tp, a)}/${rid}/issue`, { row_version: String((await recRow(rid)).row_version) })).status, 302);
  if (!c.owner.session) c.owner.session = await signIn(c.owner.email);
  await c.owner.session.get(recPage(c.id, rid));
  assert.equal((await c.owner.session.post(`${recPage(c.id, rid)}/decision`, { outcome: 'approve_with_conditions' })).status, 302);
  await db.prepare('UPDATE tp_assessments SET lead_consultant_id = ? WHERE id = ?').run(consultant.id, a);
  const conds = await db.prepare('SELECT * FROM tp_conditions WHERE recommendation_id=? ORDER BY position').all(rid);
  const ctx = { ws: c.id, tp, a, rid, c, vendorCond: Number(conds[0].id), clientCond: Number(conds[1].id) };
  if (link) {
    const res = await consultant.session.post(`${aBase(c.id, tp, a)}/conditions-link`, { recipient_name: 'Meera Vendor', recipient_email: VENDOR, expires_in_days: '30', send_email: '0' });
    ctx.token = (res.text.match(/\/vendor\/c\/([A-Za-z0-9_-]+)/) || [])[1];
    assert.ok(ctx.token, 'an evidence link was made');
  }
  return ctx;
}

async function proofFrom(ctx, conditionId, kind) {
  const c = await condRow(conditionId);
  const user = kind === 'client' ? ctx.c.owner.id : consultant.id;
  const p = await db.prepare(`INSERT INTO tp_condition_proofs (workspace_id, recommendation_id, condition_id, submitted_by_kind, submitted_by, note)
    VALUES (?, ?, ?, ?, ?, 'Here it is') RETURNING id`).get(ctx.ws, c.recommendation_id, c.id, kind, user);
  await db.prepare(`UPDATE tp_conditions SET status = 'proof_submitted', row_version = row_version + 1 WHERE id = ?`).run(c.id);
  return Number(p.id);
}

const sendBack = async (session, ctx, conditionId, comment) => session.post(`${aBase(ctx.ws, ctx.tp, ctx.a)}/conditions/${conditionId}/request-changes`,
  { comment, row_version: String((await condRow(conditionId)).row_version) });

test('the Emails list shows every new email under the people who really get it, and the settings count follows', async () => {
  const res = await manager.get('/tprm/settings/emails');
  assert.equal(res.status, 200);
  const group = key => (res.text.match(new RegExp(`data-tprm-email-group="${key}"[\\s\\S]*?</tbody>`)) || [''])[0];
  for (const [key, kinds] of Object.entries(NEW_KINDS)) {
    for (const kind of kinds) {
      assert.match(group(key), new RegExp(`data-tprm-email-row="${kind}"`), `${kind} is listed with ${key}`);
      for (const other of Object.keys(NEW_KINDS).filter(k => k !== key)) assert.doesNotMatch(group(other), new RegExp(`data-tprm-email-row="${kind}"`));
    }
  }
  const list = await require('../lib/tprm/email-page').listModel(db, firmId, {});
  assert.equal(list.total, require('../lib/tprm/email-rules').KINDS.length);
  const settings = await manager.get('/tprm/settings');
  assert.match(settings.text, new RegExp(`${list.total} emails: `));
});

test('each new email opens in the editor filled in with its real rules, and Reset to standard puts it back', async () => {
  for (const kind of Object.values(NEW_KINDS).flat()) {
    const res = await manager.get(`/tprm/settings/emails/${kind}/edit`);
    assert.equal(res.status, 200, kind);
    const rule = require('../lib/tprm/email-rules').RULES[kind];
    assert.ok(res.text.includes(`<h1 class="fh-title">${rule.name().replace(/'/g, '&#39;')}</h1>`), `${kind}: its name`);
    for (const g of rule.guards) assert.ok(res.text.includes(`${g[0]} ${g[1]} ${g[2]}`.replace(/'/g, '&#39;')), `${kind}: guard ${g[2]}`);
    assert.doesNotMatch(res.text, /undefined/, `${kind}: nothing left blank`);
    const preview = await manager.get(`/tprm/settings/emails/${kind}/preview`);
    assert.equal(preview.status, 200, `${kind}: preview`);
  }
  const due = await manager.get('/tprm/settings/emails/vendor_condition_due/edit');
  assert.match(due.text, /name="days" value="7"/);
  assert.match(due.text, /Once per condition and due date/);
  const over = await manager.get('/tprm/settings/emails/consultant_condition_overdue/edit');
  assert.match(over.text, /The day after the condition was due, if it is not met yet/);
  assert.match(over.text, /name="window" value="3"/);
  const doc = await manager.get('/tprm/settings/emails/consultant_document_expiring/edit');
  assert.match(doc.text, new RegExp(`name="days" value="${require('../lib/tprm/party-documents').SOON_DAYS}"`));
  const ext = await manager.get('/tprm/settings/emails/vendor_link_extended/edit');
  assert.match(ext.text, /data-tprm-email-locked><p>It is personal to you and stops working on <b>\{link end date\}<\/b>\. Please don&#39;t forward it: anyone who has it can answer on your behalf\.<\/p>/);

  for (const kind of Object.values(NEW_KINDS).flat()) {
    const page = await manager.get(`/tprm/settings/emails/${kind}/edit`);
    const rv = (page.text.match(/name="row_version" value="(\d+)"/) || [])[1];
    const t = require('../lib/tprm/email-rules').standardConfig(kind).timing || {};
    const timing = { ...(t.days != null ? { days: String(t.days) } : {}), ...(t.window != null ? { window: String(t.window) } : {}) };
    assert.equal((await manager.post(`/tprm/settings/emails/${kind}/edit`, { intent: 'off', row_version: rv, ...timing })).status, 302, kind);
    assert.equal((await require('../lib/tprm/email-rules').load(db, firmId, kind)).cfg.enabled, false, `${kind} turned off`);
    const after = await manager.get(`/tprm/settings/emails/${kind}/edit`);
    assert.match(after.text, /data-tprm-email-reset/);
    const rv2 = (after.text.match(/name="row_version" value="(\d+)"/) || [])[1];
    const reset = await manager.post(`/tprm/settings/emails/${kind}/edit`, { intent: 'reset', row_version: rv2 });
    assert.equal(reset.status, 302, kind);
    assert.match(toast(reset), /Back to the standard email/);
    assert.equal(await db.prepare('SELECT 1 FROM tp_email_templates WHERE firm_id = ? AND kind = ?').get(firmId, kind), undefined, `${kind} is standard again`);
  }
});

test('evidence sent back goes once to the supplier with what to change, but not when your team sent the evidence', async () => {
  const c = await tprmClient('More Returned Client');
  const ctx = await inForce(c, 'Returned Print');
  const sent = await vpost('/vendor/c/', ctx.token, `/conditions/${ctx.vendorCond}/proof`, [['note', 'MFA report attached.']],
    [{ field: 'files', filename: 'mfa.txt', content: 'mfa report' }]);
  assert.equal(sent.status, 303);
  const res = await sendBack(consultant.session, ctx, ctx.vendorCond, 'The report is from last year.');
  assert.equal(res.status, 302);
  let list = await mails(c.id, 'tprm:vendor_evidence_returned');
  assert.equal(list.length, 1);
  assert.equal(list[0].to_email, VENDOR);
  assert.match(list[0].subject, /^Changes asked for: condition 1 for More Returned Client$/);
  assert.match(list[0].body_text, /Enforce MFA for all admin accounts/);
  assert.match(list[0].body_text, /What needs to change:\s+The report is from last year\./);
  assert.match(list[0].body_text, /Send the updated evidence with the evidence link you were emailed\. It works until/);
  assert.doesNotMatch(list[0].body_text, new RegExp(ctx.token));
  const proof = await db.prepare(`SELECT id FROM tp_condition_proofs WHERE condition_id = ? ORDER BY id DESC LIMIT 1`).get(ctx.vendorCond);
  const again = await messages.evidenceReturned(db, { workspaceId: c.id, assessmentId: ctx.a, conditionId: ctx.vendorCond, proofId: proof.id });
  assert.equal(again.skipped, 'already_sent');
  assert.equal((await mails(c.id, 'tprm:vendor_evidence_returned')).length, 1, 'never twice');

  const firmProof = await proofFrom(ctx, ctx.vendorCond, 'consultant');
  assert.ok(firmProof);
  assert.equal((await sendBack(senior.session, ctx, ctx.vendorCond, 'Our upload was the wrong file.')).status, 302);
  list = await mails(c.id, 'tprm:vendor_evidence_returned');
  assert.equal(list.length, 1, 'evidence your team sent is sent back within your team');
  assert.ok(!(await mails(c.id, 'tprm:vendor_evidence_returned')).some(m => /wrong file/.test(m.body_text)));
});

test('the client hears its evidence was sent back, unless it turned supplier assurance emails off', async () => {
  const c = await tprmClient('More Client Returned');
  const ctx = await inForce(c, 'Client Returned Print');
  await proofFrom(ctx, ctx.clientCond, 'client');
  assert.equal((await sendBack(consultant.session, ctx, ctx.clientCond, 'This is the draft, not the signed copy.')).status, 302);
  const [m] = await mails(c.id, 'tprm:client_evidence_returned');
  assert.equal(m.to_email, c.owner.email);
  assert.match(m.subject, /^Changes asked for: condition 2 on Client Returned Print$/);
  assert.match(m.body_text, /This is the draft, not the signed copy\./);
  assert.match(m.body_html, new RegExp(`/workspaces/${c.id}/client-portal/third-party-risk/recommendations/${ctx.rid}`));

  const c2 = await tprmClient('More Client Muted');
  const ctx2 = await inForce(c2, 'Muted Returned Print');
  await db.prepare("UPDATE users SET tprm_email_notify = 'off' WHERE id = ?").run(c2.owner.id);
  await proofFrom(ctx2, ctx2.clientCond, 'client');
  assert.equal((await sendBack(consultant.session, ctx2, ctx2.clientCond, 'Wrong file.')).status, 302);
  assert.equal((await mails(c2.id, 'tprm:client_evidence_returned')).length, 0);
});

test('a waived condition is emailed to whoever owned it, without the reason, once', async () => {
  const c = await tprmClient('More Waived Client');
  const ctx = await inForce(c, 'Waived Print');
  const waive = async (cid, body) => manager.post(`${aBase(ctx.ws, ctx.tp, ctx.a)}/conditions/${cid}/waive`, { ...body, row_version: String((await condRow(cid)).row_version) });
  assert.equal((await waive(ctx.vendorCond, { reason: 'Internal: covered by a compensating control.', waive_until: '2099-09-30' })).status, 302);
  const [v] = await mails(c.id, 'tprm:vendor_condition_waived');
  assert.equal(v.to_email, VENDOR);
  assert.match(v.subject, /^Condition 1 for More Waived Client is waived$/);
  assert.match(v.body_text, /It is waived until 30 Sept? 2099\. After that it applies again/);
  assert.doesNotMatch(v.body_text, /compensating control/, 'the reason stays with your team');
  assert.equal((await waive(ctx.clientCond, { reason: 'Internal: the client has a DPA already.' })).status, 302);
  const [cm] = await mails(c.id, 'tprm:client_condition_waived');
  assert.equal(cm.to_email, c.owner.email);
  assert.match(cm.body_text, /Nothing more is needed from you for it\. The recommendation page shows it as met\./);
  assert.doesNotMatch(cm.body_text, /DPA already/);
  const again = await messages.conditionWaived(db, { workspaceId: c.id, assessmentId: ctx.a, conditionId: ctx.clientCond });
  assert.equal(again.skipped, 'already_sent');
  assert.equal((await mails(c.id, 'tprm:client_condition_waived')).length, 1);

  const c2 = await tprmClient('More Waived Exited');
  const ctx2 = await inForce(c2, 'Exited Waived Print');
  await db.prepare("UPDATE tp_third_parties SET status = 'exited' WHERE id = ?").run(ctx2.tp);
  const res = await manager.post(`${aBase(ctx2.ws, ctx2.tp, ctx2.a)}/conditions/${ctx2.vendorCond}/waive`, { reason: 'Exited', row_version: String((await condRow(ctx2.vendorCond)).row_version) });
  assert.equal(res.status, 302);
  assert.equal((await mails(c2.id, 'tprm:vendor_condition_waived')).length, 0, 'nothing to an exited third party');
});

test('the supplier is reminded 7 days before its condition is due, once, and not when reminders are off or it has exited', async () => {
  await startAll('2000-01-01');
  const c = await tprmClient('More Due Client');
  const ctx = await inForce(c, 'Due Print', { vendorDue: '2098-05-20', clientDue: '2098-12-31' });
  const at = day => new Date(`${day}T09:00:00Z`);
  await messages.reminders(db, { now: at('2098-05-12') });
  assert.equal((await mails(c.id, 'tprm:vendor_condition_due')).length, 0, 'not yet');
  await messages.reminders(db, { now: at('2098-05-13') });
  const list = await mails(c.id, 'tprm:vendor_condition_due');
  assert.equal(list.length, 1);
  assert.equal(list[0].to_email, VENDOR);
  assert.match(list[0].subject, /^Reminder: evidence for condition 1 for More Due Client is due 20 May 2098$/);
  assert.match(list[0].body_text, /This email does not include the link: use the one you were sent\./);
  await messages.reminders(db, { now: at('2098-05-14') });
  assert.equal((await mails(c.id, 'tprm:vendor_condition_due')).length, 1, 'once');

  const c2 = await tprmClient('More Due Quiet');
  await inForce(c2, 'Quiet Print', { vendorDue: '2098-05-20', clientDue: '2098-12-31' });
  await db.prepare('UPDATE tp_client_settings SET vendor_reminders = false WHERE workspace_id = ?').run(c2.id);
  const c3 = await tprmClient('More Due Exited');
  const ctx3 = await inForce(c3, 'Exited Due Print', { vendorDue: '2098-05-20', clientDue: '2098-12-31' });
  await db.prepare("UPDATE tp_third_parties SET status = 'exited' WHERE id = ?").run(ctx3.tp);
  await messages.reminders(db, { now: at('2098-05-15') });
  assert.equal((await mails(c2.id, 'tprm:vendor_condition_due')).length, 0, 'the client switched supplier reminders off');
  assert.equal((await mails(c3.id, 'tprm:vendor_condition_due')).length, 0, 'an exited third party gets nothing');
});

test('an overdue condition goes to its owner and to the lead, whose email has no personal link; once, and only just after the due date', async () => {
  await startAll('2000-01-01');
  const c = await tprmClient('More Overdue Client');
  const ctx = await inForce(c, 'Overdue Print', { vendorDue: '2097-04-10', clientDue: '2097-04-10' });
  const at = day => new Date(`${day}T09:00:00Z`);
  await messages.reminders(db, { now: at('2097-04-10') });
  assert.equal((await mails(c.id, 'tprm:vendor_condition_overdue')).length, 0, 'due today is not overdue');
  await messages.reminders(db, { now: at('2097-04-11') });
  const [v] = await mails(c.id, 'tprm:vendor_condition_overdue');
  assert.equal(v.to_email, VENDOR);
  assert.match(v.subject, /^Overdue: evidence for condition 1 for More Overdue Client$/);
  const [cl] = await mails(c.id, 'tprm:client_condition_overdue');
  assert.equal(cl.to_email, c.owner.email);
  const lead = await mails(c.id, 'tprm:consultant_condition_overdue');
  assert.equal(lead.length, 2, 'the lead hears about both');
  assert.ok(lead.every(m => m.to_email === consultant.email));
  assert.ok(lead.some(m => /The supplier owns it/.test(m.body_text)));
  assert.ok(lead.some(m => /More Overdue Client owns it/.test(m.body_text)));
  for (const m of lead) {
    assert.doesNotMatch(m.body_html, /\/vendor\/(c|q)\//, 'no personal link in the lead\'s email');
    assert.doesNotMatch(m.body_text, new RegExp(ctx.token));
    assert.match(m.body_html, new RegExp(`/tprm/clients/${c.id}/third-parties/${ctx.tp}/assessments/${ctx.a}\\?tab=findings&amp;part=conditions`));
  }
  await messages.reminders(db, { now: at('2097-04-12') });
  assert.equal((await mails(c.id, 'tprm:vendor_condition_overdue')).length, 1, 'once');
  assert.equal((await mails(c.id, 'tprm:consultant_condition_overdue')).length, 2, 'once');

  const c2 = await tprmClient('More Overdue Late');
  await inForce(c2, 'Late Print', { vendorDue: '2097-04-01', clientDue: '2097-04-01' });
  await messages.reminders(db, { now: at('2097-04-12') });
  assert.equal((await mails(c2.id, 'tprm:vendor_condition_overdue')).length, 0, 'more than 3 days late: past the window');
  assert.equal((await mails(c2.id, 'tprm:consultant_condition_overdue')).length, 0);

  const c3 = await tprmClient('More Overdue Optout');
  await inForce(c3, 'Optout Print', { vendorDue: '2097-04-20', clientDue: '2097-12-31' });
  const was = (await db.prepare('SELECT email_notify FROM users WHERE id = ?').get(consultant.id)).email_notify;
  await db.prepare("UPDATE users SET email_notify = 'off' WHERE id = ?").run(consultant.id);
  try {
    await messages.reminders(db, { now: at('2097-04-21') });
    assert.equal((await mails(c3.id, 'tprm:vendor_condition_overdue')).length, 1);
    assert.equal((await mails(c3.id, 'tprm:consultant_condition_overdue')).length, 0, 'a lead who turned emails off is not emailed');
  } finally {
    await db.prepare('UPDATE users SET email_notify = ? WHERE id = ?').run(was, consultant.id);
  }
});

test('backlog: nothing is sent for items whose date fell before the day the email was added', async () => {
  const c = await tprmClient('More Backlog Client');
  const ctx = await inForce(c, 'Backlog Print', { vendorDue: '2096-03-10', clientDue: '2096-03-10' });
  const doc = await db.prepare(`INSERT INTO tp_party_documents (workspace_id, third_party_id, kind, title, expires_on, original_name, stored_path, sha256, uploaded_by)
    VALUES (?, ?, 'contract', 'Master services agreement', '2096-03-30', 'msa.pdf', 'x-msa.pdf', ?, ?) RETURNING id`).get(c.id, ctx.tp, 'a'.repeat(64), consultant.id);
  assert.ok(doc.id);
  const at = day => new Date(`${day}T09:00:00Z`);
  await startAll('2096-03-12');
  await messages.reminders(db, { now: at('2096-03-12') });
  for (const kind of ['vendor_condition_due', 'vendor_condition_overdue', 'client_condition_overdue', 'consultant_condition_overdue', 'consultant_document_expiring']) {
    assert.equal((await mails(c.id, `tprm:${kind}`)).length, 0, `${kind}: the date fell before the email was added`);
  }
  await startAll('2096-03-01');
  await messages.reminders(db, { now: at('2096-03-12') });
  assert.equal((await mails(c.id, 'tprm:vendor_condition_overdue')).length, 1, 'due after the email was added: it goes');
  assert.equal((await mails(c.id, 'tprm:consultant_condition_overdue')).length, 2);
  assert.equal((await mails(c.id, 'tprm:consultant_document_expiring')).length, 0, 'its 60-day mark fell before the start day');

  const c2 = await tprmClient('More Backlog Due');
  await inForce(c2, 'Backlog Due Print', { vendorDue: '2096-06-15', clientDue: '2096-12-31' });
  await startAll('2096-06-12');
  await messages.reminders(db, { now: at('2096-06-12') });
  assert.equal((await mails(c2.id, 'tprm:vendor_condition_due')).length, 0, 'its 7-day mark (8 June) fell before the start day: not sent though still inside the window');
  await startAll('2096-06-08');
  await messages.reminders(db, { now: at('2096-06-12') });
  assert.equal((await mails(c2.id, 'tprm:vendor_condition_due')).length, 1, 'its 7-day mark is on the start day: it goes');
  await startAll('2000-01-01');
});

test('a document on file expiring goes to the lead once, and not when it is deleted or replaced by a newer certificate', async () => {
  await startAll('2000-01-01');
  const c = await tprmClient('More Docs Client');
  const ctx = await inForce(c, 'Docs Print', { link: false });
  const add = async (kind, title, expires) => Number((await db.prepare(`INSERT INTO tp_party_documents (workspace_id, third_party_id, kind, title, expires_on, original_name,
    stored_path, sha256, uploaded_by) VALUES (?, ?, ?, ?, ?::date, 'f.pdf', ?, ?, ?) RETURNING id`).get(c.id, ctx.tp, kind, title, expires, `x-${crypto.randomUUID()}.pdf`, 'b'.repeat(64), consultant.id)).id);
  await add('insurance_certificate', 'Cyber insurance', '2095-08-31');
  const gone = await add('dpa', 'Old DPA', '2095-08-31');
  await db.prepare('UPDATE tp_party_documents SET deleted_at = now(), deleted_by = ? WHERE id = ?').run(consultant.id, gone);
  await add('iso27001_certificate', 'ISO 27001 old', '2095-08-31');
  await add('iso27001_certificate', 'ISO 27001 new', '2098-08-31');
  const at = day => new Date(`${day}T09:00:00Z`);
  await messages.reminders(db, { now: at('2095-07-01') });
  assert.equal((await mails(c.id, 'tprm:consultant_document_expiring')).length, 0, 'not yet: 61 days before');
  await messages.reminders(db, { now: at('2095-07-02') });
  const list = await mails(c.id, 'tprm:consultant_document_expiring');
  assert.equal(list.length, 1, 'only the live, not replaced document');
  assert.equal(list[0].to_email, consultant.email);
  assert.match(list[0].subject, /^\[More Docs Client\] Insurance certificate for Docs Print expires on 31 Aug 2095$/);
  assert.match(list[0].body_html, new RegExp(`/tprm/clients/${c.id}/third-parties/${ctx.tp}\\?tab=documents#documents`));
  const keys = await sentKeys(c.id, 'third_party', ctx.tp);
  assert.ok(keys.some(k => k.kind === 'consultant_document_expiring'), 'the send is recorded on the third party');
  await messages.reminders(db, { now: at('2095-07-03') });
  assert.equal((await mails(c.id, 'tprm:consultant_document_expiring')).length, 1, 'once');
});

test('the client who asked hears when the third party is added, and when a request is declined with the reason', async () => {
  const c = await tprmClient('More Request Client');
  const make = async name => Number((await db.prepare(`INSERT INTO tp_client_requests (workspace_id, name, service_description, requested_by)
    VALUES (?, ?, 'Payroll', ?) RETURNING id`).get(c.id, name, c.owner.id)).id);
  const rv = async id => String((await db.prepare('SELECT row_version FROM tp_client_requests WHERE id = ?').get(id)).row_version);
  const added = await make('Orbit Payroll');
  assert.equal((await manager.post(`/tprm/clients/${c.id}/requests/${added}/accept`, { row_version: await rv(added) })).status, 302);
  const [m] = await mails(c.id, 'tprm:client_request_outcome');
  assert.equal(m.to_email, c.owner.email);
  assert.match(m.subject, /^Added as a third party: Orbit Payroll$/);
  assert.match(m.body_html, new RegExp(`/workspaces/${c.id}/client-portal/third-party-risk/requests/${added}`));
  const declined = await make('Comet Payroll');
  assert.equal((await manager.post(`/tprm/clients/${c.id}/requests/${declined}/decline`, { reason: 'Covered by its parent company\'s review.', row_version: await rv(declined) })).status, 302);
  const list = await mails(c.id, 'tprm:client_request_outcome');
  assert.equal(list.length, 2);
  assert.match(list[1].subject, /^Your request about Comet Payroll was declined$/);
  assert.match(list[1].body_text, /Their reason:\s+Covered by its parent company's review\./);
  const again = await messages.requestDecided(db, { workspaceId: c.id, requestId: declined });
  assert.equal(again.skipped, 'already_sent');
  assert.equal((await mails(c.id, 'tprm:client_request_outcome')).length, 2);
});

test('extending a questionnaire link emails the supplier the personal link with its locked note; a copy to the lead has neither', async () => {
  const c = await tprmClient('More Extend Client');
  const tp = await addThirdParty(c.id, 'Extend Print', 'in_use');
  const started = await consultant.session.post(`/tprm/clients/${c.id}/third-parties/${tp}/assessments`, {});
  const a = idIn(started.location, /assessments\/(\d+)/);
  const svc = (await db.prepare('SELECT id FROM tp_services WHERE workspace_id=? AND third_party_id=?').all(c.id, tp)).map(r => String(r.id));
  const body = { services: svc, intent: 'set_tier', row_version: String((await assessmentRow(a)).row_version) };
  for (const [q, x] of Object.entries(LOW)) body[`answers[${q}]`] = x;
  assert.equal((await consultant.session.post(`${aBase(c.id, tp, a)}/scope`, body)).status, 302);
  assert.equal((await consultant.session.post(`${aBase(c.id, tp, a)}/questionnaire`, {})).status, 302);
  const q = await db.prepare('SELECT row_version FROM tp_questionnaires WHERE assessment_id=?').get(a);
  const made = await consultant.session.post(`${aBase(c.id, tp, a)}/questionnaire/links`, { recipient_name: 'Meera Vendor', recipient_email: VENDOR, row_version: String(q.row_version) });
  const token = ((made.text.match(/value="([^"]*\/vendor\/q\/[A-Za-z0-9_-]+)"/) || [])[1] || '').split('/vendor/q/')[1];
  assert.ok(token);
  await db.prepare('UPDATE tp_assessments SET lead_consultant_id = ? WHERE id = ?').run(senior.id, a);
  await db.prepare(`INSERT INTO tp_email_templates (firm_id, kind, config) VALUES (?, 'vendor_link_extended', ?::jsonb)`).run(firmId, JSON.stringify({ copies: { lead: true, owner: false, sponsor: false, addresses: [] } }));
  try {
    const link = await db.prepare('SELECT id FROM tp_vendor_requests WHERE assessment_id = ?').get(a);
    const res = await consultant.session.post('/tprm/links', { intent: 'extend', one: `${c.id}:${link.id}` });
    assert.equal(res.status, 302);
    const [m] = await mails(c.id, 'tprm:vendor_link_extended');
    assert.equal(m.to_email, VENDOR);
    assert.match(m.subject, /^More time for your security questionnaire for More Extend Client$/);
    assert.match(m.body_text, /It is personal to you and stops working on .*\. Please don't forward it: anyone who has it can answer on your behalf\./);
    assert.match(m.body_text, /\[link removed\]/, 'the stored copy keeps no link');
    const [copy] = await mails(c.id, 'tprm:vendor_link_extended:copy');
    assert.equal(copy.to_email, senior.email);
    assert.doesNotMatch(copy.body_html, new RegExp(token));
    assert.doesNotMatch(copy.body_text, /personal to you/);
    assert.match(copy.body_text, /This is a copy of the email sent to Meera Vendor/);
    for (const t of ['email_outbox', 'tp_events']) {
      const found = await db.prepare(`SELECT COUNT(*)::int n FROM ${t} x WHERE workspace_id = ? AND x::text LIKE ?`).get(c.id, `%${token}%`);
      assert.equal(found.n, 0, `${t} never holds the token`);
    }
  } finally {
    await db.prepare(`DELETE FROM tp_email_templates WHERE firm_id = ? AND kind = 'vendor_link_extended'`).run(firmId);
  }
});

test('Remind on the conditions page: a plain form that sends the due email now, keeps the filters, is recorded, and never doubles with the hourly job', async () => {
  await startAll('2000-01-01');
  const c = await tprmClient('More Remind Client');
  const today = ymd(Date.now());
  const ctx = await inForce(c, 'Remind Print', { vendorDue: plusDays(today, 4), clientDue: plusDays(today, 3) });
  const list = `/tprm/conditions?client=${c.id}&owner=supplier`;
  const page = await consultant.session.get(list);
  assert.equal(page.status, 200);
  const row = (page.text.match(new RegExp(`<tr id="condition-row-${ctx.vendorCond}"[\\s\\S]*?</tr>`)) || [''])[0];
  const form = (row.match(/<form method="POST" action="([^"]+\/remind-preview)"[^>]*data-tprm-condition-remind[\s\S]*?<\/form>/) || []);
  assert.ok(form[1], 'the row has a Remind form that opens the preview first');
  assert.match(form[0], /name="back" value="\/tprm\/conditions\?client=\d+&amp;owner=supplier"/);
  assert.match(form[0], /<button type="submit"[^>]*>Remind/);

  const before = (await db.prepare('SELECT COUNT(*)::int AS n FROM email_outbox WHERE workspace_id = ?').get(c.id)).n;
  const shown = await consultant.session.post(form[1].replace(/&amp;/g, '&'), { back: list });
  assert.equal(shown.status, 200, 'Remind shows the email before it goes');
  assert.match(shown.text, /data-tprm-hand-email-preview/);
  assert.match(shown.text, /data-tprm-preview-to>Meera Vendor/);
  assert.equal((await db.prepare('SELECT COUNT(*)::int AS n FROM email_outbox WHERE workspace_id = ?').get(c.id)).n, before, 'the preview sends nothing');
  const send = shown.text.match(/<form method="POST" action="([^"]+)"[^>]*data-tprm-preview-send-form>([\s\S]*?)<\/form>/);
  assert.match(send[1], /\/conditions\/\d+\/remind$/);
  assert.match(send[2], /name="back" value="\/tprm\/conditions\?client=\d+&amp;owner=supplier"/);
  const res = await consultant.session.post(send[1], { back: list });
  assert.equal(res.status, 302);
  assert.match(String(res.location), new RegExp(`^/tprm/conditions\\?client=${c.id}&owner=supplier`));
  assert.match(toast(res), /Reminder sent to Meera Vendor/);
  const [m] = await mails(c.id, 'tprm:vendor_condition_due');
  assert.equal(m.to_email, VENDOR);
  const ev = (await sentKeys(c.id, 'assessment', ctx.a)).find(e => e.kind === 'vendor_condition_due');
  assert.equal(ev.requested_by_name, 'Casey Consultant');
  assert.equal(ev.key, `condition_remind:${ctx.vendorCond}:${require('../lib/dates').todayFor({}, {}, new Date())}`);
  const history = await consultant.session.get(`${aBase(c.id, ctx.tp, ctx.a)}?tab=history`);
  assert.match(history.text, /Casey Consultant sent a reminder to the third party \(Meera Vendor\) by email/);
  const audit = await db.prepare(`SELECT details FROM audit_log WHERE action = 'tprm_condition_reminded' AND entity_id = ? ORDER BY id DESC LIMIT 1`).get(String(ctx.vendorCond));
  assert.ok(audit, 'the audit log has it');

  const twice = await consultant.session.post(form[1].replace(/&amp;/g, '&'), { back: list });
  assert.match(toast(twice), /Not sent: a reminder about it already went today/);
  await messages.reminders(db, { now: new Date() });
  assert.equal((await mails(c.id, 'tprm:vendor_condition_due')).length, 1, 'the hourly job does not send its own the same day');
  await messages.reminders(db, { now: new Date(Date.now() + DAY) });
  assert.equal((await mails(c.id, 'tprm:vendor_condition_due')).length, 2, 'the next day the scheduled one still goes');

  const c2 = await tprmClient('More Remind First');
  const ctx2 = await inForce(c2, 'Remind First Print', { vendorDue: plusDays(today, 30), clientDue: plusDays(today, 3) });
  const first = await consultant.session.post(`${aBase(ctx2.ws, ctx2.tp, ctx2.a)}/conditions/${ctx2.clientCond}/remind`, { back: list });
  assert.match(toast(first), /Reminder sent to Owner of More Remind First/);
  await messages.reminders(db, { now: new Date() });
  assert.equal((await mails(c2.id, 'tprm:client_condition_due')).length, 1, 'a client condition reminded by hand is not sent again by the hourly job that day');

  await messages.reminders(db, { now: new Date() });
  assert.equal((await mails(c.id, 'tprm:client_condition_due')).length, 1);
  const clientRemind = await consultant.session.post(`${aBase(ctx.ws, ctx.tp, ctx.a)}/conditions/${ctx.clientCond}/remind`, { back: list });
  assert.match(toast(clientRemind), /Not sent: the scheduled email about it already went in the last day/);
  assert.equal((await mails(c.id, 'tprm:client_condition_due')).length, 1);
});

test('Remind sends the overdue email for a condition past its due date, shows only when someone can be reached, and only to people who can manage', async () => {
  await startAll('2000-01-01');
  const c = await tprmClient('More Remind Late');
  const today = ymd(Date.now());
  const ctx = await inForce(c, 'Remind Late Print', { link: false, vendorDue: plusDays(today, 2), clientDue: plusDays(today, 2) });
  const page = await consultant.session.get(`/tprm/conditions?client=${c.id}`);
  const rowOf = id => (page.text.match(new RegExp(`<tr id="condition-row-${id}"[\\s\\S]*?</tr>`)) || [''])[0];
  assert.doesNotMatch(rowOf(ctx.vendorCond), /data-tprm-condition-remind/, 'no evidence-link contact and no main contact: nobody to remind');
  assert.match(rowOf(ctx.clientCond), /data-tprm-condition-remind/);
  const later = new Date(Date.now() + 20 * DAY);
  const res = await messages.conditionReminder(db, { workspaceId: c.id, conditionId: ctx.clientCond, thirdPartyId: ctx.tp, assessmentId: ctx.a,
    actorId: consultant.id, actorName: 'Casey Consultant', now: later });
  assert.equal(res.sent, true);
  assert.equal(res.kind, 'client_condition_overdue');
  assert.equal(res.recipient, 'Owner of More Remind Late');
  const [m] = await mails(c.id, 'tprm:client_condition_overdue');
  assert.equal(m.to_email, c.owner.email);
  assert.match(m.subject, /^Condition overdue: Remind Late Print$/);
  assert.equal((await mails(c.id, 'tprm:consultant_condition_overdue')).length, 0, 'a reminder by hand goes only to the owner');

  const was = (await db.prepare('SELECT tprm_email_notify FROM users WHERE id = ?').get(c.owner.id)).tprm_email_notify;
  await db.prepare("UPDATE users SET tprm_email_notify = 'off' WHERE id = ?").run(c.owner.id);
  const muted = await consultant.session.get(`/tprm/conditions?client=${c.id}`);
  assert.doesNotMatch((muted.text.match(new RegExp(`<tr id="condition-row-${ctx.clientCond}"[\\s\\S]*?</tr>`)) || [''])[0], /data-tprm-condition-remind/);
  await db.prepare('UPDATE users SET tprm_email_notify = ? WHERE id = ?').run(was, c.owner.id);

  if (!c.owner.session) c.owner.session = await signIn(c.owner.email);
  const refused = await c.owner.session.post(`${aBase(ctx.ws, ctx.tp, ctx.a)}/conditions/${ctx.clientCond}/remind`, { back: '/tprm/conditions' });
  assert.ok([403, 404].includes(refused.status), `a client user cannot remind (${refused.status})`);
  assert.equal((await mails(c.id, 'tprm:client_condition_overdue')).length, 1);
});

test('the evidence link email now says evidence, and a firm\'s saved changed version keeps its own words', async () => {
  const rules = require('../lib/tprm/email-rules');
  const std = require('../lib/tprm/email-standard');
  const d = { toName: 'Meera Vendor', firmName: 'Nopal', clientName: 'Acme', thirdPartyName: 'Print Co', url: 'https://app.example/vendor/c/TOKEN', until: '28 Feb 2099',
    conditions: [{ text: 'Encrypt the backups', due: '' }], contact: null };
  const standard = rules.renderWith(rules.fromRow('conditions_link', null), d);
  assert.equal(standard.subject, 'Conditions agreed for Acme: please send your evidence');
  assert.match(standard.text, /asks you for evidence that this condition is met/);
  assert.doesNotMatch(standard.text, /proof/i);

  const saved = std.standardWording('conditions_link');
  saved.subject = [{ text: 'Conditions agreed for {client}: please send your proof', when: null, otherwise: false }];
  saved.blocks.splice(1, 0, { type: 'para', text: 'Our own words: send your proof soon.', when: null, otherwise: false });
  saved.button = [{ text: 'Send proof', when: null, otherwise: false }];
  await db.prepare(`INSERT INTO tp_email_templates (firm_id, kind, config) VALUES (?, 'conditions_link', ?::jsonb)
    ON CONFLICT (firm_id, kind) DO UPDATE SET config = EXCLUDED.config`).run(firmId, JSON.stringify({ wording: saved }));
  try {
    const item = await rules.load(db, firmId, 'conditions_link');
    const m = rules.renderWith(item, d);
    assert.equal(m.subject, 'Conditions agreed for Acme: please send your proof', 'the firm\'s subject is kept');
    assert.match(m.text, /Our own words: send your proof soon\./);
    assert.match(m.text, /Send proof/);
    const stored = (await db.prepare(`SELECT config FROM tp_email_templates WHERE firm_id = ? AND kind = 'conditions_link'`).get(firmId)).config;
    assert.deepEqual(stored.wording, saved, 'nothing rewrote what the firm saved');
    const page = await manager.get('/tprm/settings/emails/conditions_link/edit');
    assert.match(page.text, /The subject is reworded\./);
    assert.match(page.text, /The button is reworded\./);
    const legacy = rules.renderWith({ ...rules.fromRow('conditions_link', null), override: { subject: 'Proof please, {client}', format: 'plain' } }, d);
    assert.equal(legacy.subject, 'Proof please, Acme', 'a subject saved in the earlier editor is kept too');
    assert.match(legacy.text, /asks you for evidence that this condition is met/);
  } finally {
    await db.prepare(`DELETE FROM tp_email_templates WHERE firm_id = ? AND kind = 'conditions_link'`).run(firmId);
  }
});

test('the evidence accepted and evidence sent emails now say evidence, and a firm\'s saved changed version keeps its own words', async () => {
  const rules = require('../lib/tprm/email-rules');
  const std = require('../lib/tprm/email-standard');
  const d = { toName: 'Meera Vendor', firmName: 'Nopal', clientName: 'Acme', thirdPartyName: 'Print Co', position: 2, conditionText: 'Encrypt the backups',
    remaining: 1, files: 2, note: 'Done', url: 'https://app.example/tprm/x', contact: null };
  const accepted = rules.renderWith(rules.fromRow('vendor_proof_accepted', null), d);
  assert.equal(accepted.subject, 'Evidence accepted: condition 2 for Acme');
  assert.match(accepted.text, /accepted your evidence for condition 2/);
  assert.match(accepted.text, /1 condition still needs evidence\. Send it with the evidence link you were emailed\./);
  assert.doesNotMatch(`${accepted.subject} ${accepted.html}`, /proof/i);
  const uploaded = rules.renderWith(rules.fromRow('consultant_proof_uploaded', null), d);
  assert.equal(uploaded.subject, '[Acme] Print Co sent evidence for condition 2');
  assert.match(uploaded.text, /Check the evidence/);
  assert.doesNotMatch(`${uploaded.subject} ${uploaded.html}`, /proof/i);

  const saved = std.standardWording('vendor_proof_accepted');
  saved.subject = [{ text: 'Proof accepted: condition {condition number} for {client}', when: null, otherwise: false }];
  saved.blocks.splice(1, 0, { type: 'para', text: 'Our own words: thank you for the proof.', when: null, otherwise: false });
  await db.prepare(`INSERT INTO tp_email_templates (firm_id, kind, config) VALUES (?, 'vendor_proof_accepted', ?::jsonb)
    ON CONFLICT (firm_id, kind) DO UPDATE SET config = EXCLUDED.config`).run(firmId, JSON.stringify({ wording: saved }));
  try {
    const item = await rules.load(db, firmId, 'vendor_proof_accepted');
    const m = rules.renderWith(item, d);
    assert.equal(m.subject, 'Proof accepted: condition 2 for Acme', 'the firm\'s subject is kept');
    assert.match(m.text, /Our own words: thank you for the proof\./);
    const stored = (await db.prepare(`SELECT config FROM tp_email_templates WHERE firm_id = ? AND kind = 'vendor_proof_accepted'`).get(firmId)).config;
    assert.deepEqual(stored.wording, saved, 'nothing rewrote what the firm saved');
    const page = await manager.get('/tprm/settings/emails/vendor_proof_accepted/edit');
    assert.match(page.text, /The subject is reworded\./);
    const legacy = rules.renderWith({ ...rules.fromRow('consultant_proof_uploaded', null), override: { subject: 'Proof in from {supplier}', format: 'plain' } }, d);
    assert.equal(legacy.subject, 'Proof in from Print Co', 'a subject saved in the earlier editor is kept too');
    assert.match(legacy.text, /sent evidence for condition 2/);
  } finally {
    await db.prepare(`DELETE FROM tp_email_templates WHERE firm_id = ? AND kind = 'vendor_proof_accepted'`).run(firmId);
  }
});

test('the review complete and finding updated emails now say evidence, and a firm\'s saved changed version keeps its own words', async () => {
  const rules = require('../lib/tprm/email-rules');
  const std = require('../lib/tprm/email-standard');
  const d = { toName: 'Meera Vendor', firmName: 'Nopal', clientName: 'Acme', thirdPartyName: 'Print Co', issuesWaiting: 0, issueTitle: 'Access reviews',
    agreed: true, agreedFix: 'Quarterly reviews', agreedDay: '31 Mar 2027', url: 'https://app.example/tprm/x', signIn: true, contact: null };
  const done = rules.renderWith(rules.fromRow('vendor_review_complete', null), d);
  assert.match(done.text, /for example evidence that an agreed fix is done/);
  assert.doesNotMatch(`${done.subject} ${done.html}`, /proof/i);
  const agreed = rules.renderWith(rules.fromRow('vendor_issue_update', null), d);
  assert.match(agreed.text, /You will be asked for evidence when it is done\./);
  assert.doesNotMatch(`${agreed.subject} ${agreed.html}`, /proof/i);
  for (const kind of ['vendor_review_complete', 'vendor_issue_update']) {
    const viaRules = rules.renderWith({ ...rules.fromRow(kind, null), cfg: { ...rules.standardConfig(kind), wording: std.standardWording(kind) } }, d);
    assert.doesNotMatch(viaRules.html, /proof/i, `${kind}: the editor's standard wording says evidence too`);
  }

  const saved = std.standardWording('vendor_issue_update');
  const at = saved.blocks.findIndex(b => /asked for evidence/.test(b.text || ''));
  saved.blocks[at] = { ...saved.blocks[at], text: 'It will be tracked as a condition of the review. You will be asked for proof when it is done.' };
  await db.prepare(`INSERT INTO tp_email_templates (firm_id, kind, config) VALUES (?, 'vendor_issue_update', ?::jsonb)
    ON CONFLICT (firm_id, kind) DO UPDATE SET config = EXCLUDED.config`).run(firmId, JSON.stringify({ wording: saved }));
  try {
    const m = rules.renderWith(await rules.load(db, firmId, 'vendor_issue_update'), d);
    assert.match(m.text, /You will be asked for proof when it is done\./, 'the firm\'s words are sent as it saved them');
    const stored = (await db.prepare(`SELECT config FROM tp_email_templates WHERE firm_id = ? AND kind = 'vendor_issue_update'`).get(firmId)).config;
    assert.deepEqual(stored.wording, saved, 'nothing rewrote what the firm saved');
    const legacy = rules.renderWith({ ...rules.fromRow('vendor_review_complete', null), override: { subject: 'Proof of review for {client}', format: 'plain' } }, d);
    assert.equal(legacy.subject, 'Proof of review for Acme', 'a subject saved in the earlier editor is kept too');
    assert.match(legacy.text, /for example evidence that an agreed fix is done/);
  } finally {
    await db.prepare(`DELETE FROM tp_email_templates WHERE firm_id = ? AND kind = 'vendor_issue_update'`).run(firmId);
  }
});
