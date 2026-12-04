'use strict';

process.env.EMAIL_DELIVERY_DISABLED = '0';
for (const name of ['RESEND_API_KEY', 'BREVO_API_KEY', 'GMAIL_USER', 'GMAIL_APP_PASSWORD', 'SES_REGION']) process.env[name] = '';
process.env.EMAIL_DEV_OUTBOX = require('node:path').join(require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'tprm-own-outbox-')), 'outbox.log');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const bcrypt = require('bcrypt');
const { bootClient, makeClient } = require('./helpers');

const PASSWORD = 'tprm-own-emails-password-1234';
const DAY = 24 * 3600 * 1000;
const VENDOR = 'anita@vault.example.net';
const MAIN = 'main@vault.example.net';
const LOW = {
  data_handled: 'none', service_stops: 'minor', system_access: 'none', regulated: 'no', replaceability: 'easily',
  delivery_model: 'vendor_hosted', payments_records: 'no', sites_data: 'no',
};
const NEW = '/tprm/settings/emails/new/edit';

let env;
let manager;
let db;
let firmId;
let consultant;
let own;
let send;
let messages;
const sessions = [];

test.before(async () => {
  env = await bootClient();
  manager = env.client;
  db = require('../db').db;
  own = require('../lib/tprm/own-emails');
  send = require('../lib/tprm/own-email-send');
  messages = require('../lib/tprm/messages');
  firmId = (await db.prepare('SELECT id FROM firms ORDER BY id LIMIT 1').get()).id;
  consultant = await makeUser('own-consultant@test.local', { role: 'consultant', name: 'Casey Consultant' });
  consultant.session = await signIn(consultant.email);
});

test.after(async () => {
  for (const s of sessions) await s.close();
  if (manager) await manager.close();
});

async function makeUser(address, { type = 'firm', role = 'consultant', workspaceId = null, memberRole = null, name = null, firm = null } = {}) {
  const id = Number((await db.prepare(`INSERT INTO users (email,password_hash,name,user_type,firm_id,firm_role,active)
    VALUES (?,?,?,?,?,?,1)`).run(address, bcrypt.hashSync(PASSWORD, 4), name || address, type, type === 'firm' ? (firm || firmId) : null, type === 'firm' ? role : null)).lastInsertRowid);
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
  await db.prepare('INSERT INTO workspace_members (workspace_id,user_id,role) VALUES (?,?,?)').run(id, consultant.id, consultant.firm_role);
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const owner = await makeUser(`own-owner-${slug}@test.local`, { type: 'client', workspaceId: id, memberRole: 'client_owner', name: `Owner of ${name}` });
  return { id, owner };
}

const idIn = (location, pattern) => Number((String(location).match(pattern) || [])[1]);
const toast = res => decodeURIComponent(String(res.location || '').replace(/\+/g, ' '));
const aBase = (ws, tp, a) => `/tprm/clients/${ws}/third-parties/${tp}/assessments/${a}`;
const vlinks = async a => db.prepare('SELECT * FROM tp_vendor_requests WHERE assessment_id=? ORDER BY id').all(a);
const ownMails = async (ws, kind) => db.prepare(`SELECT * FROM email_outbox WHERE workspace_id=? AND related_type IN (?, ?) ORDER BY id`).all(ws, `tprm:${kind}`, `tprm:${kind}:copy`);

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
  const url = (made.text.match(/value="([^"]*\/vendor\/q\/[A-Za-z0-9_-]+)"/) || [])[1];
  assert.ok(url, 'a link was shown');
  await db.prepare('UPDATE tp_assessments SET lead_consultant_id = ?, client_decision_owner_id = ? WHERE id = ?').run(consultant.id, c.owner.id, a);
  await db.prepare(`INSERT INTO tp_vendor_people (workspace_id, third_party_id, email, name, role, status) VALUES (?, ?, ?, 'Mo Main', 'main', 'active')`).run(c.id, tp, MAIN);
  return { ws: c.id, tp, a, token: url.split('/vendor/q/')[1] };
}

const BASE_FORM = {
  name: 'Not opened after 5 days', to_contact: '1', fallback: '1', lead: 'no', trigger: 'date', days: '0', when: 'after', date: 'link_sent', repeat: 'once',
  'subject[v0]': 'Reminder: {client} questionnaire for {supplier}', 'heading[v0]': '',
  'new_block[text]': 'Dear {name, or \'there\'}, it works until {link end date}.\n\n[Open your questionnaire]({link:questionnaire})',
  letterhead: '1', signature_shown: '1', signature: '1',
};

async function create(fields = {}, intent = 'save_on') {
  const res = await manager.post(NEW, { ...BASE_FORM, ...fields, intent });
  assert.equal(res.status, 302, `created: ${(res.text.match(/data-tprm-email-errors[\s\S]*?<\/div>/) || [''])[0].replace(/<[^>]+>/g, ' ')}`);
  return idIn(res.location, /emails\/own\/(\d+)\/edit/);
}

async function reset() {
  await db.prepare(`DELETE FROM tp_email_templates WHERE kind LIKE 'own\\_%'`).run();
  await db.prepare(`DELETE FROM tp_email_template_versions WHERE kind LIKE 'own\\_%'`).run();
  await db.prepare('DELETE FROM tp_own_emails').run();
}

const runDated = now => send.dated(db, { now });
async function runFor(ws, kind, now) {
  const before = (await ownMails(ws, kind)).filter(m => !m.related_type.endsWith(':copy')).length;
  await runDated(now);
  return (await ownMails(ws, kind)).filter(m => !m.related_type.endsWith(':copy')).length - before;
}

test('a manager creates their own email without scripts, and the list shows it under Your emails with its trigger, who gets it, Your own and on', async () => {
  await reset();
  const blank = await manager.get(NEW);
  assert.equal(blank.status, 200);
  assert.match(blank.text, /<h1 class="fh-title">New email<\/h1>/);
  assert.match(blank.text, /Name \(only your firm sees it\)/);
  assert.match(blank.text, /value="save_off"[^>]*>Save, keep off/);
  assert.match(blank.text, /data-tprm-email-link="\{link:questionnaire\}"/);
  const id = await create({ lead: 'copy', copy_addresses: 'procurement@client.example', repeat: 'every', repeat_every: '3', repeat_times: '3', stop: 'opened', days: '5' });
  const item = await own.load(db, firmId, own.kindOf(id));
  assert.equal(item.cfg.name, 'Not opened after 5 days');
  assert.equal(item.cfg.enabled, true);
  assert.deepEqual(item.cfg.trigger, { type: 'date', date: 'link_sent', when: 'after', days: 5, event: 'submitted' });
  assert.deepEqual(item.cfg.repeat, { every: 3, times: 3 });
  assert.equal(item.cfg.stop, 'opened');
  assert.ok(item.startsOn, 'turning it on records the day it starts counting from');
  const list = await manager.get('/tprm/settings/emails');
  assert.match(list.text, /data-tprm-email-new>New email/);
  const group = (list.text.match(/data-tprm-email-group="own"[\s\S]*?<\/tbody>/) || [''])[0];
  assert.match(group, /Your emails/);
  assert.match(group, new RegExp(`href="/tprm/settings/emails/own/${id}/edit"[^>]*>Not opened after 5 days</a></td>\\s*<td[^>]*>5 days after the questionnaire was sent, then every 3 days up to 3 times</td>\\s*<td[^>]*>The questionnaire contact, copy to the lead, 1 other address</td>\\s*<td class="em-status">Your own</td>\\s*<td class="em-onoff">On</td>`));
  const only = await manager.get('/tprm/settings/emails?status=own');
  assert.match(only.text, /data-tprm-email-group="own"/);
  assert.doesNotMatch(only.text, /data-tprm-email-group="supplier"/);
  const page = await manager.get(`/tprm/settings/emails/own/${id}/edit`);
  assert.equal(page.status, 200);
  assert.match(page.text, /name="name" value="Not opened after 5 days"/);
  assert.match(page.text, /History of changes[\s\S]*?Created, turned on\./);
  assert.match(page.text, /Always included: protects the personal link/);
  await reset();
});

test('validation: a name, someone to send to, safe links, known fields and real addresses; nothing is saved when wrong', async () => {
  await reset();
  const bad = await manager.post(NEW, { ...BASE_FORM, name: '', to_contact: '', copy_addresses: 'not-an-address', intent: 'save_on',
    'new_block[text]': 'See [this](http://plain.example) and [that]({link:everything}) and {secret field}.' });
  assert.equal(bad.status, 400);
  for (const msg of ['Give the email a name', 'choose at least one person', '&#34;not-an-address&#34; is not an email address', 'must be one from the list or a web address that starts with https://',
    'is not one this email can fill in', '{secret field} is not something this email can fill in']) {
    assert.ok(bad.text.includes(msg), `error shown: ${msg}`);
  }
  assert.equal((await db.prepare('SELECT COUNT(*)::int AS n FROM tp_own_emails').get()).n, 0, 'nothing saved');
  const field = await manager.post(NEW, { ...BASE_FORM, intent: 'save_on', trigger: 'event', event: 'submitted', 'new_block[text]': 'Contract ends {contract end date}.' });
  assert.equal(field.status, 400, 'a field that does not fit the trigger is refused');
  assert.match(field.text, /\{contract end date\} is not something this email can fill in/);
  const repeatEvent = await manager.post(NEW, { ...BASE_FORM, intent: 'save_on', trigger: 'event', event: 'submitted', repeat: 'every', repeat_every: '2', repeat_times: '3' });
  assert.equal(repeatEvent.status, 400);
  assert.match(repeatEvent.text, /only an email sent on a date can repeat/);
  const script = await manager.post(NEW, { ...BASE_FORM, intent: 'save_off', 'subject[v0]': '<script>alert(1)</script> {client}', 'new_block[text]': '<img src=x onerror=alert(1)> **ok**' });
  assert.equal(script.status, 302);
  const id = idIn(script.location, /own\/(\d+)/);
  const m = await manager.get(`/tprm/settings/emails/own/${id}/preview`);
  assert.doesNotMatch(m.text, /<script>|<img src=x/);
  assert.match(m.text, /&lt;img src=x onerror=alert\(1\)&gt;/);
  await reset();
});

test('only a manager can create or change own emails; a consultant can read but not save; another firm cannot see it', async () => {
  await reset();
  const id = await create();
  assert.equal((await consultant.session.get(NEW)).status, 403);
  assert.equal((await consultant.session.post(NEW, { ...BASE_FORM, intent: 'save_on' })).status, 403);
  const read = await consultant.session.get(`/tprm/settings/emails/own/${id}/edit`);
  assert.equal(read.status, 200);
  assert.doesNotMatch(read.text, /data-tprm-email-save/);
  assert.equal((await consultant.session.post(`/tprm/settings/emails/own/${id}/edit`, { ...BASE_FORM, intent: 'save' })).status, 403);
  assert.equal((await consultant.session.post(`/tprm/settings/emails/own/${id}/delete`, {})).status, 403);
  const other = Number((await db.prepare(`INSERT INTO firms (name) VALUES ('Other Firm') RETURNING id`).get()).id);
  const outsider = await makeUser('own-outsider@test.local', { role: 'manager', firm: other });
  const s = await signIn(outsider.email);
  assert.equal((await s.get(`/tprm/settings/emails/own/${id}/edit`)).status, 404, 'another firm cannot open it');
  assert.equal(await own.load(db, other, own.kindOf(id)), null);
  await reset();
});

test('a date trigger sends once on its day, repeats on schedule, stops when the questionnaire is opened, and never sends twice', async () => {
  await reset();
  const c = await tprmClient('Own Dated Client');
  const ctx = await linked(c, 'Dated Hosting');
  const id = await create({ days: '0', repeat: 'every', repeat_every: '2', repeat_times: '3', stop: 'opened', lead: 'copy' });
  const kind = own.kindOf(id);
  const [link] = await vlinks(ctx.a);
  const sent = new Date(link.created_at).getTime();
  assert.equal(await runFor(c.id, kind, new Date(sent - DAY)), 0, 'not before the day');
  assert.equal(await runFor(c.id, kind, new Date(sent + 3600e3)), 1, 'sends on the day');
  assert.equal(await runFor(c.id, kind, new Date(sent + 2 * 3600e3)), 0, 'the next hourly run does not send it again');
  assert.equal(await runFor(c.id, kind, new Date(sent + DAY + 3600e3)), 0, 'not between repeats');
  assert.equal(await runFor(c.id, kind, new Date(sent + 2 * DAY + 3600e3)), 1, 'second time, two days later');
  await db.prepare('UPDATE tp_vendor_requests SET last_opened_at = now() WHERE id = ?').run(link.id);
  assert.equal(await runFor(c.id, kind, new Date(sent + 4 * DAY + 3600e3)), 0, 'stops once they open it');
  const mains = await ownMails(c.id, kind);
  assert.equal(mains.filter(m => !m.related_type.endsWith(':copy')).length, 2);
  assert.equal(mains.filter(m => m.related_type.endsWith(':copy')).length, 2, 'one copy each time to the lead');
  const keys = (await db.prepare(`SELECT after_state->>'key' AS k FROM tp_events WHERE workspace_id = ? AND action = 'message.sent' AND after_state->>'kind' = ? ORDER BY id`).all(c.id, kind)).map(r => r.k);
  assert.ok(keys.some(k => k.endsWith(':1:contact:' + send.toKey(VENDOR))) && keys.some(k => k.includes(':2:contact:')), 'each repeat has its own record');
  const hist = await manager.get(`/tprm/clients/${c.id}/third-parties/${ctx.tp}?tab=history`);
  assert.match(hist.text, /your firm&#39;s email &#34;Not opened after 5 days&#34;|your firm's email "Not opened after 5 days"/);
  await reset();
});

test('editing the timing between two runs on the same day cannot send the same person the same email twice that day', async () => {
  await reset();
  const c = await tprmClient('Own Rate Client');
  const ctx = await linked(c, 'Rate Hosting');
  const id = await create({ days: '0', copy_addresses: 'audit@client.example' });
  const [link] = await vlinks(ctx.a);
  const now = new Date(new Date(link.created_at).getTime() + 3600e3);
  assert.equal(await runFor(c.id, own.kindOf(id), now), 1);
  const copies = async () => (await ownMails(c.id, own.kindOf(id))).filter(m => m.related_type.endsWith(':copy')).length;
  assert.equal(await copies(), 1);
  const item = await own.load(db, firmId, own.kindOf(id));
  const cfg = { ...item.cfg, repeat: { every: 1, times: 3 } };
  await db.prepare(`UPDATE tp_email_templates SET config = ?::jsonb WHERE firm_id = ? AND kind = ?`).run(JSON.stringify(cfg), firmId, own.kindOf(id));
  assert.equal(await runFor(c.id, own.kindOf(id), now), 0, 'the edited repeat would make a new record, but not on the same day to the same person');
  const withMain = { ...cfg, to: { ...cfg.to, main: true }, copies: { ...cfg.copies, addresses: ['audit@client.example', MAIN] } };
  await db.prepare(`UPDATE tp_email_templates SET config = ?::jsonb WHERE firm_id = ? AND kind = ?`).run(JSON.stringify(withMain), firmId, own.kindOf(id));
  assert.equal(await runFor(c.id, own.kindOf(id), now), 1, 'a person added later still gets it');
  assert.equal(await copies(), 1, 'but the copy address does not get a second copy that day, and a main recipient is never also copied');
  assert.deepEqual((await ownMails(c.id, own.kindOf(id))).filter(m => m.to_email === MAIN).map(m => m.related_type), [`tprm:${own.kindOf(id)}`]);
  await reset();
});

test('the backlog rule: a date that fell before the email was turned on is not emailed about, and a timing change restarts the count', async () => {
  await reset();
  const c = await tprmClient('Own Backlog Client');
  const ctx = await linked(c, 'Backlog Hosting');
  await db.prepare(`UPDATE tp_third_parties SET next_due_date = CURRENT_DATE - 2 WHERE id = ?`).run(ctx.tp);
  const id = await create({ date: 'review_due', days: '0', to_contact: '', lead: 'to', 'new_block[text]': 'The review of {supplier} was due on {date}.' });
  const kind = own.kindOf(id);
  assert.equal(await runFor(c.id, kind, new Date()), 0, 'its date, two days ago, is before the day it was turned on');
  await db.prepare('UPDATE tp_own_emails SET starts_on = CURRENT_DATE - 5 WHERE id = ?').run(id);
  assert.equal(await runFor(c.id, kind, new Date()), 1, 'with an earlier start it is within the lateness window and goes once');
  assert.match((await ownMails(c.id, kind))[0].body_text, /The review of Backlog Hosting was due on/);
  await db.prepare(`UPDATE tp_third_parties SET next_due_date = CURRENT_DATE - 20 WHERE id = ?`).run(ctx.tp);
  assert.equal(await runFor(c.id, kind, new Date()), 0, 'a date long past is not sent late');
  const page = await manager.get(`/tprm/settings/emails/own/${id}/edit`);
  const body = { ...BASE_FORM, date: 'review_due', days: '1', to_contact: '', lead: 'to', 'new_block[text]': 'Due {date}.', intent: 'save', row_version: (page.text.match(/name="row_version" value="(\d+)"/) || [])[1] };
  const saved = await manager.post(`/tprm/settings/emails/own/${id}/edit`, body);
  assert.equal(saved.status, 302, toast(saved));
  const after = await own.load(db, firmId, kind);
  assert.equal(after.startsOn, (await db.prepare('SELECT CURRENT_DATE::text AS d').get()).d, 'changing the timing counts from today again');
  await reset();
});

test('events: each fires once for its item, only for emails on that event, and conditions filter third parties', async () => {
  await reset();
  const c = await tprmClient('Own Event Client');
  const ctx = await linked(c, 'Event Hosting');
  const id = await create({ trigger: 'event', event: 'recommendation_issued', to_contact: '', to_owner: '1', lead: 'to',
    'new_block[text]': 'The recommendation on {supplier} is {outcome}. [See {supplier}]({link:supplier_page})' });
  const other = await create({ name: 'Submitted only', trigger: 'event', event: 'submitted', to_contact: '', lead: 'to', 'new_block[text]': 'Submitted.' });
  const rec = Number((await db.prepare(`INSERT INTO tp_recommendations (workspace_id, assessment_id, version, outcome, status, author_id)
    VALUES (?, ?, 1, 'approve', 'draft', ?) RETURNING id`).get(c.id, ctx.a, consultant.id)).id);
  assert.equal(await send.onEvent(db, 'recommendation_issued', { workspaceId: c.id, assessmentId: ctx.a, itemId: rec }), 2, 'to the decision owner and the lead');
  assert.equal(await send.onEvent(db, 'recommendation_issued', { workspaceId: c.id, assessmentId: ctx.a, itemId: rec }), 0, 'never twice for the same recommendation');
  const mails = await ownMails(c.id, own.kindOf(id));
  assert.deepEqual(mails.map(m => m.to_email).sort(), [c.owner.email, consultant.email].sort());
  const toOwner = mails.find(m => m.to_email === c.owner.email);
  assert.match(toOwner.body_html, new RegExp(`/workspaces/${c.id}/client-portal/third-party-risk/third-parties/${ctx.tp}`));
  assert.match(toOwner.body_text, /The recommendation on Event Hosting is Continue\./);
  const toLead = mails.find(m => m.to_email === consultant.email);
  assert.doesNotMatch(toLead.body_html, /client-portal/, 'a client link is left out for the lead');
  assert.equal((await ownMails(c.id, own.kindOf(other))).length, 0, 'an email on another event is not sent');
  const item = await own.load(db, firmId, own.kindOf(other));
  await db.prepare(`UPDATE tp_email_templates SET config = ?::jsonb WHERE firm_id = ? AND kind = ?`).run(JSON.stringify({ ...item.cfg, conditions: [{ field: 'client', op: 'is_not', value: String(c.id) }] }), firmId, own.kindOf(other));
  const q = await db.prepare('SELECT id FROM tp_questionnaires WHERE assessment_id = ?').get(ctx.a);
  assert.equal(await send.onEvent(db, 'submitted', { workspaceId: c.id, assessmentId: ctx.a, itemId: q.id }), 0, 'a third party that does not meet the conditions gets nothing');
  await db.prepare(`UPDATE tp_email_templates SET config = ?::jsonb WHERE firm_id = ? AND kind = ?`).run(JSON.stringify({ ...item.cfg, conditions: [{ field: 'client', op: 'is', value: String(c.id) }] }), firmId, own.kindOf(other));
  assert.equal(await send.onEvent(db, 'submitted', { workspaceId: c.id, assessmentId: ctx.a, itemId: q.id }), 1);
  await reset();
});

test('adding a third party fires its event through the normal page', async () => {
  await reset();
  const c = await tprmClient('Own Added Client');
  await db.prepare('UPDATE workspaces SET lead_consultant_id = ? WHERE id = ?').run(consultant.id, c.id);
  const id = await create({ trigger: 'event', event: 'third_party_added', to_contact: '', lead: 'to', 'new_block[text]': '{supplier} was added for {client}.' });
  const res = await manager.post(`/tprm/clients/${c.id}/third-parties`, { name: 'Freshly Added Ltd', status: 'in_use' });
  assert.equal(res.status, 302);
  const mails = await ownMails(c.id, own.kindOf(id));
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to_email, consultant.email);
  assert.match(mails[0].body_text, /Freshly Added Ltd was added for Own Added Client\./);
  await reset();
});

test('the personal link goes only to the questionnaire contact; the main contact signs in, and copies and clients never get it', async () => {
  await reset();
  const c = await tprmClient('Own Link Client');
  const ctx = await linked(c, 'Link Hosting');
  const id = await create({ to_main: '1', to_owner: '1', lead: 'copy', copy_addresses: 'audit@client.example', button_on: '1', 'button[v0]': 'Open the questionnaire', button_link: 'questionnaire' });
  const [link] = await vlinks(ctx.a);
  assert.equal(await runFor(c.id, own.kindOf(id), new Date(new Date(link.created_at).getTime() + 3600e3)), 3);
  const all = await ownMails(c.id, own.kindOf(id));
  const byTo = Object.fromEntries(all.map(m => [m.to_email, m]));
  assert.match(byTo[VENDOR].body_text, /\[link removed\]/, 'the contact gets the personal link (hidden in the stored copy)');
  assert.match(byTo[VENDOR].body_text, /It is personal to you and stops working on/, 'with the locked note');
  for (const to of [MAIN, c.owner.email, consultant.email, 'audit@client.example']) {
    assert.ok(byTo[to], `${to} got it`);
    assert.doesNotMatch(`${byTo[to].body_html}${byTo[to].body_text}`, /\/vendor\/q\/|\[link removed\]|It is personal to you/, `${to} never sees the personal link`);
  }
  assert.match(byTo[MAIN].body_html, /\/vendor\/portal\/sign-in|sign-in/, 'the main contact gets a sign-in link');
  const delivered = fs.readFileSync(process.env.EMAIL_DEV_OUTBOX, 'utf8').split('=====');
  for (const x of delivered.filter(x => /TO:\s+(main@vault|audit@client|own-owner|own-consultant)/.test(x))) assert.ok(!x.includes(ctx.token), 'no token outside the contact\'s own email');
  await reset();
});

test('guards stay on: exited third party, client switched off, supplier reminders off, and a user who turned emails off', async () => {
  await reset();
  const c = await tprmClient('Own Guard Client');
  const ctx = await linked(c, 'Guard Hosting');
  const id = await create({ to_owner: '1' });
  const [link] = await vlinks(ctx.a);
  const now = new Date(new Date(link.created_at).getTime() + 3600e3);
  await db.prepare('UPDATE tp_client_settings SET vendor_reminders = false WHERE workspace_id = ?').run(c.id);
  await db.prepare(`UPDATE users SET tprm_email_notify = 'off' WHERE id = ?`).run(c.owner.id);
  const kind = own.kindOf(id);
  assert.equal(await runFor(c.id, kind, now), 0, 'the supplier is skipped with reminders off, and the owner turned emails off');
  await db.prepare(`UPDATE users SET tprm_email_notify = 'on' WHERE id = ?`).run(c.owner.id);
  await db.prepare('UPDATE tp_client_settings SET enabled = false WHERE workspace_id = ?').run(c.id);
  assert.equal(await runFor(c.id, kind, now), 0, 'nothing for a client that is switched off');
  await db.prepare('UPDATE tp_client_settings SET enabled = true WHERE workspace_id = ?').run(c.id);
  await db.prepare(`UPDATE tp_third_parties SET status = 'exited' WHERE id = ?`).run(ctx.tp);
  assert.equal(await runFor(c.id, kind, now), 0, 'nothing about an exited third party');
  await db.prepare(`UPDATE tp_third_parties SET status = 'in_use' WHERE id = ?`).run(ctx.tp);
  assert.equal(await runFor(c.id, kind, now), 1, 'with the guards clear only the client owner gets it: supplier reminders are still off');
  assert.deepEqual((await ownMails(c.id, own.kindOf(id))).map(m => m.to_email), [c.owner.email]);
  await reset();
});

test('test send, see who would get it, and preview as each recipient', async () => {
  await reset();
  const c = await tprmClient('Own Who Client');
  const ctx = await linked(c, 'Who Hosting');
  const id = await create({ to_owner: '1', lead: 'copy' });
  const base = `/tprm/settings/emails/own/${id}`;
  const page = await manager.get(`${base}/edit?example=${ctx.a}`);
  const rv = (page.text.match(/name="row_version" value="(\d+)"/) || [])[1];
  const who = await manager.post(`${base}/edit?example=${ctx.a}`, { ...BASE_FORM, to_owner: '1', lead: 'copy', intent: 'who', row_version: rv, example: String(ctx.a) });
  assert.equal(who.status, 200);
  const list = (who.text.match(/data-tprm-email-who-list[\s\S]*?<\/div>/) || [''])[0];
  assert.match(list, /Anita Rao \(anita@vault\.example\.net\)[\s\S]*?with their own questionnaire link/);
  assert.match(list, /Owner of Own Who Client/);
  assert.match(list, /a copy without any personal link/);
  const asOwner = await manager.get(`${base}/preview?example=${ctx.a}&preview_to=owner`);
  assert.match(asOwner.text, /Dear Owner of Own Who Client/);
  assert.doesNotMatch(asOwner.text, /\/vendor\/q\//, 'the owner\'s version has no questionnaire link');
  const asContact = await manager.get(`${base}/preview?example=${ctx.a}`);
  assert.match(asContact.text, /example-link-for-preview/, 'the preview uses an example link, never the real one');
  assert.ok(!asContact.text.includes(ctx.token));
  const t = await manager.post(`${base}/edit?example=${ctx.a}`, { ...BASE_FORM, to_owner: '1', lead: 'copy', intent: 'test', row_version: rv, example: String(ctx.a) });
  assert.equal(t.status, 200);
  assert.match(t.text, /Test email sent to/);
  const test = await db.prepare(`SELECT * FROM email_outbox WHERE related_type = 'tprm_test:own' ORDER BY id DESC LIMIT 1`).get();
  assert.match(test.subject, /^Test: Reminder: Own Who Client questionnaire for Who Hosting/);
  await reset();
});

test('by hand: the supplier page offers the firm\'s by-hand emails, shows who gets it, and sends once a day, signed by the sender', async () => {
  await reset();
  const c = await tprmClient('Own Hand Client');
  const ctx = await linked(c, 'Hand Hosting');
  const sendPage = `/tprm/clients/${c.id}/third-parties/${ctx.tp}/emails`;
  const none = await manager.get(sendPage);
  assert.match(none.text, /data-tprm-send-email-none/);
  const sp = await manager.get(`/tprm/clients/${c.id}/third-parties/${ctx.tp}`);
  assert.doesNotMatch(sp.text, /data-tprm-send-email>/, 'no Send an email action without any by-hand email');
  const id = await create({ name: 'Welcome pack', trigger: 'hand', to_contact: '', to_main: '1', 'new_block[text]': 'Here is our welcome pack for {client}.' });
  const sp2 = await manager.get(`/tprm/clients/${c.id}/third-parties/${ctx.tp}`);
  assert.match(sp2.text, /data-tprm-send-email>Send an email/);
  const list = await manager.get(sendPage);
  assert.match(list.text, new RegExp(`href="${sendPage}\\?email=${id}">Welcome pack</a>`));
  const confirm = await manager.get(`${sendPage}?email=${id}`);
  assert.match(confirm.text, /Send &#34;Welcome pack&#34;\?|Send "Welcome pack"\?/);
  assert.match(confirm.text, /Mo Main \(main@vault\.example\.net\)/);
  assert.match(confirm.text, /data-tprm-send-email-go/);
  assert.equal((await ownMails(c.id, own.kindOf(id))).length, 0, 'nothing is sent by looking');
  const go = await manager.post(`${sendPage}/${id}/send`, {});
  assert.equal(go.status, 302);
  assert.match(toast(go), /Sent to Mo Main/);
  const again = await manager.post(`${sendPage}/${id}/send`, {});
  assert.match(toast(again), /Not sent: it already went to them today/);
  const mails = await ownMails(c.id, own.kindOf(id));
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to_email, MAIN);
  await reset();
});

test('turn off, history and delete with a confirmation step', async () => {
  await reset();
  const id = await create();
  const base = `/tprm/settings/emails/own/${id}`;
  let page = await manager.get(`${base}/edit`);
  let rv = (page.text.match(/name="row_version" value="(\d+)"/) || [])[1];
  const off = await manager.post(`${base}/edit`, { ...BASE_FORM, intent: 'off', row_version: rv });
  assert.match(toast(off), /Turned off/);
  assert.equal((await own.load(db, firmId, own.kindOf(id))).cfg.enabled, false);
  page = await manager.get(`${base}/edit`);
  assert.match(page.text, /Turned off\./);
  const confirm = await manager.get(`${base}/delete`);
  assert.equal(confirm.status, 200);
  assert.match(confirm.text, /Delete &#34;Not opened after 5 days&#34;\?|Delete "Not opened after 5 days"\?/);
  assert.ok(await own.load(db, firmId, own.kindOf(id)), 'still there after seeing the question');
  rv = (confirm.text.match(/name="row_version" value="(\d+)"/) || [])[1];
  const del = await manager.post(`${base}/delete`, { row_version: rv });
  assert.equal(del.status, 302);
  assert.match(toast(del), /Deleted "Not opened after 5 days"/);
  assert.equal((await own.load(db, firmId, own.kindOf(id))).archived, true);
  assert.equal((await manager.get(`${base}/edit`)).status, 404);
  assert.doesNotMatch((await manager.get('/tprm/settings/emails')).text, /data-tprm-email-group="own"/);
  await reset();
});

test('own email cases render as recorded', async () => {
  const email = require('../lib/email');
  const rules = require('../lib/tprm/email-rules');
  const ownPage = require('../lib/tprm/own-email-page');
  const path = require('node:path');
  const file = path.join(__dirname, 'fixtures', 'email-snapshots', 'own_emails.json');
  const cfg = own.effective({ name: 'Snapshot', enabled: true, to: { contact: true, lead: 'copy' }, trigger: { type: 'date', date: 'link_ends', when: 'before', days: 3 },
    wording: { subject: [{ text: 'Reminder: {client} questionnaire, due {link end date}', when: null, otherwise: false }], heading: [{ text: '', when: null, otherwise: false }],
      blocks: [{ type: 'para', text: 'Dear {name, or \'there\'},', when: null, otherwise: false },
        { type: 'para', text: 'Please finish by **{link end date}**. [Open it]({link:questionnaire})', when: 'questionnaire link', otherwise: false },
        { type: 'para', text: 'Sign in to the [supplier portal]({link:portal}).', when: null, otherwise: true }],
      button: [{ text: 'Open the questionnaire', when: null, otherwise: false }], buttonOn: true, buttonLink: 'questionnaire', letterhead: true } });
  const item = { ...ownPage.blankItem(), kind: 'own_1', cfg, def: own.defFor(cfg, 'own_1'), rule: own.ruleFor(cfg) };
  const base = { firmName: 'Nopal', clientName: 'Acme', thirdPartyName: 'Print Co', toName: 'Anita Rao', until: '22 Dec 2026', sentDay: '22 Nov 2026', contact: null };
  const per = g => ({ ...item, rule: { ...item.rule, group: g } });
  const cases = {
    personal: rules.renderWith(per('supplier'), { ...base, links: { questionnaire: 'https://app.example/vendor/q/abc', portal: 'https://app.example/vendor/portal/sign-in' }, url: 'https://app.example/vendor/q/abc', personalUsed: true }),
    sign_in: rules.renderWith(per('supplier'), { ...base, signIn: true, links: { questionnaire: 'https://app.example/vendor/portal/sign-in', portal: 'https://app.example/vendor/portal/sign-in' }, url: 'https://app.example/vendor/portal/sign-in' }),
    no_link: rules.renderWith(per('client'), { ...base, links: {}, url: null }),
    copy: rules.renderWith(per('supplier'), rules.copyData(item, { ...base, links: { questionnaire: 'https://app.example/vendor/q/abc' }, url: 'https://app.example/vendor/q/abc', personalUsed: true }), { copy: true, copyNote: rules.copyNoteFor({ name: 'Anita Rao', email: VENDOR }) }),
  };
  const out = Object.fromEntries(Object.entries(cases).map(([k, m]) => [k, { subject: m.subject, html: m.html, text: m.text }]));
  if (process.env.ADD_EMAIL_SNAPSHOTS === '1' && !fs.existsSync(file)) fs.writeFileSync(file, `${JSON.stringify(out, null, 1)}\n`);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(out).sort(), Object.keys(saved).sort());
  for (const k of Object.keys(saved)) for (const part of ['subject', 'html', 'text']) assert.equal(out[k][part], saved[k][part], `${k} ${part}`);
  assert.match(out.personal.text, /It is personal to you and stops working on 22 Dec 2026/);
  assert.doesNotMatch(out.copy.html, /vendor\/q\/abc|It is personal to you/);
  assert.doesNotMatch(out.no_link.html, /vendor\/q\//);
  assert.ok(email);
});

test('an email written with the old {lead consultant} field still saves and fills in the review lead; the editor offers {review lead}', async () => {
  await reset();
  const rules = require('../lib/tprm/email-rules');
  const id = await create({ 'subject[v0]': 'Questions for {lead consultant}', 'new_block[text]': 'Dear {name, or \'there\'}, write to {lead consultant} or {review lead}.' }, 'save_off');
  const item = await own.load(db, firmId, `own_${id}`);
  assert.ok(item.def.fields['lead consultant'] && item.def.fields['review lead'], 'both keys fill in');
  const m = rules.renderWith({ ...item, rule: { ...item.rule, group: 'supplier' } }, { firmName: 'Nopal', clientName: 'Acme', thirdPartyName: 'Print Co', toName: 'Anita Rao', leadName: 'Casey Lead', links: {}, url: null });
  assert.equal(m.subject, 'Questions for Casey Lead');
  assert.match(m.text, /write to Casey Lead or Casey Lead\./);
  assert.doesNotMatch(m.text, /\{lead consultant\}|lead consultant/i);
  const page = await manager.get(`/tprm/settings/emails/own/${id}/edit`);
  assert.equal(page.status, 200);
  assert.match(page.text, /data-tprm-email-field="review lead">The review lead&#39;s name</);
  assert.doesNotMatch(page.text, /data-tprm-email-field="lead consultant"/);
  assert.match(page.text, /Fields fill themselves: [^<]*\{review lead\}/);
  assert.doesNotMatch(page.text, /Fields fill themselves: [^<]*\{lead consultant\}/);
  await reset();
});

test('a link that is no longer open is never sent: no personal link and no locked note', async () => {
  await reset();
  const c = await tprmClient('Own Closed Client');
  const ctx = await linked(c, 'Closed Hosting');
  const id = await create({ date: 'link_ends', when: 'after', days: '0', button_on: '1', 'button[v0]': 'Open the questionnaire', button_link: 'questionnaire' });
  const [link] = await vlinks(ctx.a);
  assert.equal(await runFor(c.id, own.kindOf(id), new Date(new Date(link.expires_at).getTime() + 3600e3)), 1, 'the hour after the link ended');
  const [m] = await ownMails(c.id, own.kindOf(id));
  assert.equal(m.to_email, VENDOR);
  assert.doesNotMatch(`${m.body_html}${m.body_text}`, /\/vendor\/q\/|\[link removed\]|It is personal to you|Open the questionnaire/, 'the ended link is left out, with its note and button');
  assert.match(m.body_text, /Open your questionnaire/, 'the words stay, without a link');
  await reset();
});

test('history: an earlier version can be previewed and put back, keeping it on or off as it is now, and the count restarts', async () => {
  await reset();
  const id = await create({ days: '3' }, 'save_off');
  const base = `/tprm/settings/emails/own/${id}`;
  let page = await manager.get(`${base}/edit`);
  let rv = (page.text.match(/name="row_version" value="(\d+)"/) || [])[1];
  assert.equal((await manager.post(`${base}/edit`, { ...BASE_FORM, days: '9', 'subject[v0]': 'Changed {client}', intent: 'on', row_version: rv })).status, 302);
  const versions = await db.prepare('SELECT id FROM tp_email_template_versions WHERE kind = ? ORDER BY id').all(own.kindOf(id));
  assert.equal(versions.length, 2);
  const old = await manager.get(`${base}/preview?v=${versions[0].id}`);
  assert.match(old.text, /Reminder: /, 'the earlier wording');
  await db.prepare('UPDATE tp_own_emails SET starts_on = CURRENT_DATE - 30 WHERE id = ?').run(id);
  page = await manager.get(`${base}/edit`);
  rv = (page.text.match(/name="row_version" value="(\d+)"/) || [])[1];
  const put = await manager.post(`${base}/versions/${versions[0].id}/restore`, { row_version: rv });
  assert.match(toast(put), /Earlier version put back/);
  const item = await own.load(db, firmId, own.kindOf(id));
  assert.equal(item.cfg.trigger.days, 3);
  assert.equal(item.cfg.enabled, true, 'it stays on: the old version was saved off, but putting it back does not switch it');
  assert.equal(item.startsOn, (await db.prepare('SELECT CURRENT_DATE::text AS d').get()).d, 'the count starts again from today');
  await reset();
});
