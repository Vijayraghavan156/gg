'use strict';

process.env.EMAIL_DELIVERY_DISABLED = '0';
for (const name of ['RESEND_API_KEY', 'BREVO_API_KEY', 'GMAIL_USER', 'GMAIL_APP_PASSWORD', 'SES_REGION']) process.env[name] = '';
process.env.EMAIL_DEV_OUTBOX = require('node:path').join(require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'tprm-send-time-outbox-')), 'outbox.log');

const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcrypt');
const { bootClient, makeClient } = require('./helpers');

const PASSWORD = 'tprm-send-time-password-1234';
const DAY = 24 * 3600 * 1000;
const VENDOR = 'anita@sendtime.example.net';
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
  consultant = await makeUser('sendtime-consultant@test.local', { role: 'consultant', name: 'Casey Consultant' });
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

async function tprmClient(name, timezone) {
  const id = Number((await db.prepare(`INSERT INTO workspaces (firm_id,client_name,frameworks,engagement_outcome,timezone)
    VALUES (?,?,'["iso27001"]','certification_support',?)`).run(firmId, name, timezone)).lastInsertRowid);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(id);
  await db.prepare('INSERT INTO workspace_members (workspace_id,user_id,role) VALUES (?,?,?)').run(id, consultant.id, consultant.firm_role);
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const owner = await makeUser(`sendtime-owner-${slug}@test.local`, { type: 'client', workspaceId: id, memberRole: 'client_owner', name: `Owner of ${name}` });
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

test('the send time works out the moment in the client\'s zone: the hour, later that same day, and the Monday after a weekend', () => {
  const kolkata = 'Asia/Kolkata';
  assert.equal(st.earliest({ hour: 9, workdays: false }, new Date('2026-12-15T21:30:00Z'), kolkata).toISOString(), '2026-12-16T03:30:00.000Z', 'due at 3:00 goes at 9:00 that day');
  assert.equal(st.earliest({ hour: 9, workdays: false }, new Date('2026-12-16T09:30:00Z'), kolkata).toISOString(), '2026-12-16T09:30:00.000Z', 'due at 15:00 goes then, not the next morning');
  assert.equal(st.earliest({ hour: 20, workdays: false }, '2026-12-21', 'America/Los_Angeles').toISOString(), '2026-12-22T04:00:00.000Z', 'behind UTC, 20:00 local is the next UTC day');
  assert.equal(st.earliest({ hour: null, workdays: true }, '2026-12-19', 'Europe/London').toISOString(), '2026-12-21T00:00:00.000Z', 'a Saturday goes on the Monday');
  assert.equal(st.earliest({ hour: 9, workdays: true }, '2026-12-20', 'Europe/London').toISOString(), '2026-12-21T09:00:00.000Z', 'a Sunday goes on the Monday at the hour');
  assert.equal(st.earliest(null, '2026-12-19', 'Europe/London').toISOString(), '2026-12-19T00:00:00.000Z', 'with no send time, nothing moves');
  assert.equal(st.ready(null, new Date('2099-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'), 'UTC'), true, 'no send time never holds an email back');
  assert.deepEqual(st.clean({ hour: 24, workdays: 'yes' }), null);
  assert.deepEqual(st.clean({ hour: 7, workdays: true }), { hour: 7, workdays: true });
  const errors = [];
  assert.equal(st.fromForm({ send_hour: 'due' }, errors), null);
  assert.deepEqual(st.fromForm({ send_hour: '9', workdays: '1' }, errors), { hour: 9, workdays: true });
  st.fromForm({ send_hour: '25' }, errors);
  assert.equal(errors.length, 1);
});

test('dated standard emails keep today\'s behaviour with no send time, and hold to the hour and working days when set', () => {
  const row = { ws_tz: 'Asia/Kolkata', firm_tz: 'UTC', days_left: 7 };
  const plain = rules.standardConfig('vendor_condition_due');
  assert.equal(messages.dueBefore(plain, row, new Date('2026-12-10T00:30:00Z'), '2026-12-17'), 1, 'no send time: as today, by the day count');
  assert.equal(messages.dueBefore(plain, { ...row, days_left: -1 }, new Date('2026-12-18T00:30:00Z'), '2026-12-17'), 0, 'not once the date has passed');
  const at9 = { ...plain, sendAt: { hour: 9, workdays: false } };
  assert.equal(messages.dueBefore(at9, row, new Date('2026-12-10T03:00:00Z'), '2026-12-17'), 0, 'before 9:00 in Kolkata');
  assert.equal(messages.dueBefore(at9, row, new Date('2026-12-10T03:31:00Z'), '2026-12-17'), 1, 'from 9:00 in Kolkata');
  const behind = { ws_tz: 'America/Los_Angeles', firm_tz: 'UTC', days_left: 6 };
  const at20 = { ...plain, sendAt: { hour: 20, workdays: false } };
  assert.equal(messages.dueBefore(at20, behind, new Date('2026-12-11T03:30:00Z'), '2026-12-17'), 0, 'behind UTC: the UTC day has moved on but it is 19:30 local');
  assert.equal(messages.dueBefore(at20, behind, new Date('2026-12-11T04:30:00Z'), '2026-12-17'), 1, 'and goes at 20:00 local');
  const weekend = { ...plain, sendAt: { hour: null, workdays: true } };
  const london = { ws_tz: 'Europe/London', firm_tz: 'UTC', days_left: 7 };
  assert.equal(messages.dueBefore(weekend, london, new Date('2026-12-19T10:00:00Z'), '2026-12-26'), 0, 'the Saturday it falls on');
  assert.equal(messages.dueBefore(weekend, london, new Date('2026-12-20T10:00:00Z'), '2026-12-26'), 0, 'nor the Sunday');
  assert.equal(messages.dueBefore(weekend, london, new Date('2026-12-21T00:30:00Z'), '2026-12-26'), 1, 'it goes on the Monday');
  const late = { ...rules.standardConfig('vendor_condition_overdue'), sendAt: { hour: null, workdays: true } };
  late.timing.window = 1;
  assert.equal(messages.dueAfter(late, london, new Date('2026-12-19T10:00:00Z'), '2026-12-18', 1), false, 'overdue from a Saturday waits');
  assert.equal(messages.dueAfter(late, london, new Date('2026-12-21T09:00:00Z'), '2026-12-18', 3), true, 'and goes on the Monday, the window counted from the Monday');
  assert.equal(messages.dueAfter(late, london, new Date('2026-12-22T09:00:00Z'), '2026-12-18', 4), false, 'but not after that window');
  const plainLate = rules.standardConfig('vendor_condition_overdue');
  assert.equal(messages.dueAfter(plainLate, london, new Date('2026-12-19T10:00:00Z'), '2026-12-18', 0), false, 'no send time: not on the due date');
  assert.equal(messages.dueAfter(plainLate, london, new Date('2026-12-19T10:00:00Z'), '2026-12-18', 1), true, 'no send time: the day after, as today');
});

test('the questionnaire reminder waits for the hour in the client\'s zone, goes later that same day when it falls due after it, and never twice', async () => {
  await resetStandard();
  const c = await tprmClient('Send Time Kolkata', 'Asia/Kolkata');
  const early = await linked(c, 'Early Hosting');
  const late = await linked(c, 'Late Hosting');
  await setLink(early.link.id, `created_at = '2026-11-20T00:00:00Z', expires_at = '2026-12-22T21:30:00Z'`);
  await setLink(late.link.id, `created_at = '2026-11-20T00:00:00Z', expires_at = '2026-12-23T09:30:00Z'`);
  const saved = await saveStd(R7, b => ({ ...b, send_hour: '9' }));
  assert.equal(saved.status, 302, toast(saved));
  const item = await rules.load(db, firmId, 'vendor_reminder_7');
  assert.deepEqual(item.cfg.sendAt, { hour: 9, workdays: false });
  const sent = async () => (await mails(c.id, 'tprm:vendor_reminder_7')).length;
  await messages.reminders(db, { now: new Date('2026-12-15T21:45:00Z') });
  assert.equal(await sent(), 0, 'due at 3:15 in Kolkata, held until 9:00');
  await messages.reminders(db, { now: new Date('2026-12-16T03:00:00Z') });
  assert.equal(await sent(), 0, 'still 8:30 in Kolkata');
  await messages.reminders(db, { now: new Date('2026-12-16T03:45:00Z') });
  assert.equal(await sent(), 1, 'goes at 9:15 in Kolkata');
  await messages.reminders(db, { now: new Date('2026-12-16T04:45:00Z') });
  assert.equal(await sent(), 1, 'the next hourly run does not send it again');
  await messages.reminders(db, { now: new Date('2026-12-16T09:45:00Z') });
  assert.equal(await sent(), 2, 'the other link falls due at 15:00 in Kolkata and goes then, the same day');
  await messages.reminders(db, { now: new Date('2026-12-17T03:45:00Z') });
  assert.equal(await sent(), 2, 'nothing more the next morning');
  const page = await manager.get(`${R7}/edit`);
  assert.match(page.text, /data-tprm-email-differences>[\s\S]*?Sent at 9:00 in the client&#39;s time zone \(standard: within the hour it falls due\)\./);
  assert.match(page.text, /<option value="9" selected>9:00<\/option>/);
  const list = await manager.get('/tprm/settings/emails?status=changed');
  assert.match(list.text, /7 days before the link ends, once, at 9:00/);
  await resetStandard();
});

test('an own email on a date waits for the Monday after a weekend and its hour, also for a client behind UTC', async () => {
  await resetOwn();
  const c = await tprmClient('Send Time Pacific', 'America/Los_Angeles');
  const ctx = await linked(c, 'Pacific Hosting');
  await setLink(ctx.link.id, `expires_at = '2026-12-23T12:00:00Z'`);
  const kind = await createOwn({ date: 'link_ends', when: 'before', days: '4', send_hour: '9', workdays: '1' });
  const item = await own.load(db, firmId, kind);
  assert.deepEqual(item.cfg.sendAt, { hour: 9, workdays: true });
  assert.match(own.whenText(item.cfg), /4 days before the questionnaire link ends, once, at 9:00, working days only/);
  const count = async () => (await mails(c.id, `tprm:${kind}`)).length;
  for (const at of ['2026-12-19T18:00:00Z', '2026-12-20T18:00:00Z', '2026-12-21T16:30:00Z']) {
    await send.dated(db, { now: new Date(at) });
    assert.equal(await count(), 0, `held at ${at}`);
  }
  await send.dated(db, { now: new Date('2026-12-21T17:30:00Z') });
  assert.equal(await count(), 1, 'goes at 9:30 on the Monday in Los Angeles');
  await send.dated(db, { now: new Date('2026-12-21T18:30:00Z') });
  assert.equal(await count(), 1, 'once');
  await resetOwn();
  const k2 = await createOwn({ date: 'link_ends', when: 'before', days: '2', send_hour: '20' });
  await send.dated(db, { now: new Date('2026-12-22T03:30:00Z') });
  assert.equal((await mails(c.id, `tprm:${k2}`)).length, 0, '19:30 on its day in Los Angeles, already the next day in UTC');
  await send.dated(db, { now: new Date('2026-12-22T04:30:00Z') });
  assert.equal((await mails(c.id, `tprm:${k2}`)).length, 1, 'goes at 20:30 local, on its own day');
  await resetOwn();
});

test('a repeat that runs over a weekend sends once on the Monday, never one per missed day', async () => {
  await resetOwn();
  const c = await tprmClient('Send Time London', 'Europe/London');
  const ctx = await linked(c, 'London Hosting');
  await setLink(ctx.link.id, `created_at = '2026-12-18T08:00:00Z', emailed_at = '2026-12-18T08:00:00Z', expires_at = '2027-01-30T12:00:00Z'`);
  const kind = await createOwn({ date: 'link_sent', when: 'after', days: '0', repeat: 'every', repeat_every: '1', repeat_times: '4', workdays: '1' });
  const count = async () => (await mails(c.id, `tprm:${kind}`)).length;
  const steps = [['2026-12-18T10:00:00Z', 1, 'Friday'], ['2026-12-19T10:00:00Z', 1, 'Saturday'], ['2026-12-20T10:00:00Z', 1, 'Sunday'],
    ['2026-12-21T10:00:00Z', 2, 'Monday'], ['2026-12-21T11:00:00Z', 2, 'Monday again'], ['2026-12-22T10:00:00Z', 2, 'Tuesday: four times reached by count']];
  for (const [at, n, label] of steps) {
    await send.dated(db, { now: new Date(at) });
    assert.equal(await count(), n, label);
  }
  const keys = (await db.prepare(`SELECT after_state->>'key' AS k FROM tp_events WHERE workspace_id = ? AND action = 'message.sent' ORDER BY chain_seq`).all(c.id)).map(r => r.k).filter(k => k.startsWith(kind));
  assert.equal(keys.length, 2);
  assert.match(keys[1], /:4:contact:/, 'the Monday send is the fourth in the series');
  await resetOwn();
});

test('the send time is only offered where it applies, and a bad hour is refused', async () => {
  await resetStandard();
  const timed = await manager.get(`${R7}/edit`);
  assert.match(timed.text, /data-tprm-email-send-hour/);
  assert.match(timed.text, /name="workdays"/);
  const event = await manager.get('/tprm/settings/emails/vendor_receipt/edit');
  assert.doesNotMatch(event.text, /data-tprm-email-send-hour/);
  const bad = await saveStd(R7, b => ({ ...b, send_hour: '31' }));
  assert.equal(bad.status, 400);
  assert.match(bad.text, /Send at: choose an hour of the day/);
  const ignored = await saveStd('/tprm/settings/emails/vendor_receipt', b => ({ ...b, send_hour: '9', workdays: '1' }));
  assert.equal(ignored.status, 302);
  assert.equal((await rules.load(db, firmId, 'vendor_receipt')).cfg.sendAt, undefined, 'an email sent when something happens keeps going straight away');
  await resetOwn();
  const ev = await createOwn({ trigger: 'event', event: 'submitted', send_hour: '9', workdays: '1' });
  assert.equal((await own.load(db, firmId, ev)).cfg.sendAt, undefined);
  await resetOwn();
  await resetStandard();
});

test('the link-ended email keeps its window counted from the Monday when it waits for working days', () => {
  const std = k => rules.standardConfig(k);
  const timing = { r7: std('vendor_reminder_7'), r1: std('vendor_reminder_1'), overdue: std('vendor_overdue') };
  const link = { created_at: '2026-11-01T00:00:00Z', expires_at: '2026-12-19T10:00:00Z' };
  const after = new Date(new Date(link.expires_at).getTime() + 3.5 * DAY);
  assert.equal(messages.vendorReminderKind(link, after, timing), null, 'with no send time, three and a half days after the end is too late, as today');
  const waits = { ...timing, overdue: { ...timing.overdue, sendAt: { hour: null, workdays: true } } };
  assert.equal(messages.vendorReminderKind(link, after, waits), 'vendor_overdue', 'held for the weekend, it still goes');
  assert.equal(messages.vendorDueAt('vendor_overdue', link, waits.overdue, 1).toISOString(), '2026-12-19T10:00:00.000Z');
  assert.equal(st.ready(waits.overdue.sendAt, messages.vendorDueAt('vendor_overdue', link, waits.overdue, 1), new Date('2026-12-20T12:00:00Z'), 'Europe/London'), false, 'not on the Sunday');
  assert.equal(st.ready(waits.overdue.sendAt, messages.vendorDueAt('vendor_overdue', link, waits.overdue, 1), new Date('2026-12-21T00:30:00Z'), 'Europe/London'), true, 'on the Monday');
});
