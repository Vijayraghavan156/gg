'use strict';

process.env.EMAIL_DELIVERY_DISABLED = '0';
for (const name of ['RESEND_API_KEY', 'BREVO_API_KEY', 'GMAIL_USER', 'GMAIL_APP_PASSWORD', 'SES_REGION']) process.env[name] = '';
process.env.EMAIL_DEV_OUTBOX = require('node:path').join(require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'tprm-home-outbox-')), 'outbox.log');

const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcrypt');
const { bootClient, makeClient } = require('./helpers');

const PASSWORD = 'firm-home-tests-password-1234';
const LOW = { data_handled: 'none', service_stops: 'minor', system_access: 'none', regulated: 'no', replaceability: 'easily', delivery_model: 'vendor_hosted', payments_records: 'no', sites_data: 'no' };
const DAY = 86400000;

let env;
let client;
let db;
let firmId;
let consultant;
let consultant2;
let senior;
const sessions = [];

async function makeUser(email, { type = 'firm', role = 'consultant', firm = firmId, workspaceId = null, memberRole = null } = {}) {
  const id = Number((await db.prepare(`INSERT INTO users (email,password_hash,name,user_type,firm_id,firm_role,active)
    VALUES (?,?,?,?,?,?,1)`).run(email, bcrypt.hashSync(PASSWORD, 4), email, type, type === 'firm' ? firm : null,
    type === 'firm' ? role : null)).lastInsertRowid);
  if (workspaceId) await db.prepare('INSERT INTO workspace_members (workspace_id,user_id,role) VALUES (?,?,?)').run(workspaceId, id, memberRole || role);
  return { id, email, firm_id: type === 'firm' ? firm : null, firm_role: type === 'firm' ? role : null, user_type: type };
}

async function signIn(email) {
  const session = makeClient(env.app);
  const page = await session.get('/login');
  const csrf = (page.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
  const res = await session.post('/login', { email, password: PASSWORD, _csrf: csrf }, { csrf: false });
  assert.equal(res.status, 302, `${email} signs in`);
  await session.get('/dashboard');
  sessions.push(session);
  return session;
}

async function sessionFor(user) {
  if (!user.session) user.session = await signIn(user.email);
  return user.session;
}

async function tprmClient(name, { firm = firmId, lead = null, members = null } = {}) {
  const id = Number((await db.prepare(`INSERT INTO workspaces (firm_id,client_name,frameworks,engagement_outcome,lead_consultant_id)
    VALUES (?,?,'["iso27001"]','certification_support',?)`).run(firm, name, lead)).lastInsertRowid);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(id);
  if (firm === firmId) {
    for (const u of members || [consultant, consultant2, senior]) await db.prepare('INSERT INTO workspace_members (workspace_id,user_id,role) VALUES (?,?,?)').run(id, u.id, u.firm_role);
  }
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const owner = await makeUser(`fh-owner-${slug}@test.local`, { type: 'client', workspaceId: id, memberRole: 'client_owner' });
  return { id, name, owner };
}

const idIn = (location, pattern) => Number((String(location).match(pattern) || [])[1]);
const toast = res => decodeURIComponent(String(res.location || '').replace(/\+/g, ' '));
const tpBase = (ws, tp) => `/tprm/clients/${ws}/third-parties/${tp}`;
const aBase = (ws, tp, a) => `${tpBase(ws, tp)}/assessments/${a}`;
const rBase = (ws, tp, a) => `${aBase(ws, tp, a)}/recommendations`;
const portal = ws => `/workspaces/${ws}/client-portal/third-party-risk`;
const assessmentRow = async id => db.prepare('SELECT *, due_date::text AS due_date FROM tp_assessments WHERE id=?').get(id);
const recRow = async id => db.prepare('SELECT * FROM tp_recommendations WHERE id=?').get(id);
const qRow = async a => db.prepare("SELECT * FROM tp_questionnaires WHERE assessment_id=? AND kind='primary'").get(a);
const linkRow = async id => db.prepare('SELECT * FROM tp_vendor_requests WHERE id=?').get(id);
const section = (text, marker) => {
  const at = text.indexOf(marker);
  if (at < 0) return '';
  return text.slice(at, text.indexOf('</section>', at));
};
const card = (text, ws) => {
  const at = text.indexOf(`data-tprm-client-row="${ws}"`);
  return at < 0 ? '' : text.slice(at, text.indexOf('</a>', at));
};
const rowsOf = (text, marker) => (text.match(new RegExp(marker, 'g')) || []).length;
const flashOf = async (session, res) => ((await session.get(String(res.location).replace(/#.*$/, ''))).text.match(/data-app-flash="[a-z]*">([^<]*)</) || ['', ''])[1].replace(/&#39;/g, "'");

async function addThirdParty(ws, name, status = 'in_use') {
  const s = await sessionFor(consultant);
  const res = await s.post(`/tprm/clients/${ws}/third-parties`, { name, status });
  assert.equal(res.status, 302);
  const tp = idIn(res.location, /third-parties\/(\d+)/);
  assert.equal((await s.post(`${tpBase(ws, tp)}/services`, { description: 'Hosting' })).status, 302);
  return tp;
}

async function scoped(ws, name, { by = consultant, confirm = true, status = 'in_use' } = {}) {
  const tp = await addThirdParty(ws, name, status);
  const s = await sessionFor(by);
  const started = await s.post(`${tpBase(ws, tp)}/assessments`, {});
  assert.equal(started.status, 302, toast(started));
  const a = idIn(started.location, /assessments\/(\d+)/);
  const svc = (await db.prepare('SELECT id FROM tp_services WHERE workspace_id=? AND third_party_id=?').all(ws, tp)).map(r => String(r.id));
  const body = { services: svc, row_version: String((await assessmentRow(a)).row_version), ...(confirm ? { intent: 'set_tier' } : {}) };
  for (const [q, x] of Object.entries(LOW)) body[`answers[${q}]`] = x;
  assert.equal((await s.post(`${aBase(ws, tp, a)}/scope`, body)).status, 302);
  return { ws, tp, a };
}

async function linked(ws, name) {
  const ctx = await scoped(ws, name);
  const s = await sessionFor(consultant);
  const qBase = `${aBase(ws, ctx.tp, ctx.a)}/questionnaire`;
  const prepared = await s.post(qBase, {});
  assert.equal(prepared.status, 302, toast(prepared));
  assert.ok(await qRow(ctx.a), `questionnaire prepared (${toast(prepared)})`);
  const res = await s.post(`${qBase}/links`, { recipient_name: 'Priya Vendor', recipient_email: 'priya@thirdparty.example.net', row_version: String((await qRow(ctx.a)).row_version) });
  assert.ok([200, 302].includes(res.status), `link created (${res.status})`);
  const link = await db.prepare("SELECT * FROM tp_vendor_requests WHERE assessment_id=? AND status='active' ORDER BY id DESC LIMIT 1").get(ctx.a);
  assert.ok(link, 'an active link');
  return { ...ctx, link: Number(link.id) };
}

async function withRecommendation(c, name, { decide = true } = {}) {
  const ctx = await scoped(c.id, name, { status: 'proposed' });
  const { ws, tp, a } = ctx;
  const s = await sessionFor(consultant);
  assert.equal((await s.post(`${aBase(ws, tp, a)}/details`, {
    client_decision_owner_id: String(c.owner.id), due_date: '', row_version: String((await assessmentRow(a)).row_version) })).status, 302);
  assert.equal((await s.post(rBase(ws, tp, a), { row_version: String((await assessmentRow(a)).row_version) })).status, 302);
  const rid = Number((await db.prepare('SELECT id FROM tp_recommendations WHERE assessment_id=? ORDER BY version DESC LIMIT 1').get(a)).id);
  const saved = await s.post(`${rBase(ws, tp, a)}/${rid}`, {
    outcome: 'approve_with_conditions', residual_rating: 'medium', rationale: 'Adequate with two fixes.', valid_until: '2099-12-31',
    'conditions[0][description]': 'Enforce MFA for all admin accounts', 'conditions[0][owner]': 'vendor', 'conditions[0][due_date]': '2099-06-30',
    'conditions[1][description]': 'Sign the data processing agreement', 'conditions[1][owner]': 'client', 'conditions[1][due_date]': '2099-03-31',
    row_version: String((await recRow(rid)).row_version) });
  assert.equal(saved.status, 302);
  assert.equal((await s.post(`${rBase(ws, tp, a)}/${rid}/issue`, { row_version: String((await recRow(rid)).row_version) })).status, 302);
  assert.equal((await recRow(rid)).status, 'issued');
  if (decide) {
    const owner = await sessionFor(c.owner);
    await owner.get(`${portal(ws)}/recommendations/${rid}`);
    const res = await owner.post(`${portal(ws)}/recommendations/${rid}/decision`, { outcome: 'approve_with_conditions', _tp_confirmed: '1' });
    assert.equal(res.status, 302, `decision recorded (${toast(res)})`);
  }
  return { ...ctx, rid };
}

test.before(async () => {
  env = await bootClient();
  client = env.client;
  db = require('../db').db;
  firmId = (await db.prepare('SELECT id FROM firms ORDER BY id LIMIT 1').get()).id;
  consultant = await makeUser('fh-consultant@test.local', { role: 'consultant' });
  consultant2 = await makeUser('fh-consultant2@test.local', { role: 'consultant' });
  senior = await makeUser('fh-senior@test.local', { role: 'senior_consultant' });
});

test.after(async () => {
  for (const s of sessions) await s.close();
  if (client) await client.close();
});

test('the home model: groups, the Late rule, addresses and wording', () => {
  const home = require('../lib/tprm/firm-home');
  assert.equal(home.groupOf({ late: true, waiting: 1 }), 'late');
  assert.equal(home.groupOf({ late: false, waiting: 8 }), 'week');
  assert.equal(home.groupOf({ late: false, waiting: 7 }), 'new', 'a week to the day is still new this week');
  assert.deepEqual(home.GROUPS.map(g => g[1]), ['Late', 'Waiting more than a week', 'New this week']);
  assert.match(home.LATE_RULE, /^Late means past the review's due date; for evidence, past the condition's due date; for a client request, unanswered for more than 14 days\.$/);
  assert.deepEqual(home.parseQuery({ client: '12', clients: 'all', kind: 'answers', q: ' cloud ' }),
    { clientId: 12, allClients: true, kind: 'answers', q: 'cloud' });
  assert.deepEqual(home.parseQuery({ client: '1; drop', kind: 'reviewer', changed: 'year' }), { clientId: null, allClients: false, kind: '', q: '' });
  assert.equal(home.homeUrl({ clientId: 4, allClients: false, kind: '', q: '' }, { q: 'a b' }), '/tprm?client=4&q=a%20b');
  const fmt = { day: v => String(v).slice(0, 10) };
  assert.deepEqual(home.supplierWhere({ state: 'not_opened', expiresAt: '2030-01-05', total: 10, answered: 0 }, fmt),
    { what: 'Answer the questionnaire', where: 'Never opened. Link ends 2030-01-05.', tickable: true });
  assert.equal(home.supplierWhere({ state: 'in_progress', expiresAt: '2030-01-05', total: 10, answered: 10, lastOpenedAt: '2030-01-01' }, fmt).what, 'Submit the questionnaire');
  assert.equal(home.supplierWhere({ state: 'overdue', expiresAt: '2030-01-05', total: 10, answered: 2 }, fmt).tickable, false, 'an ended link cannot be reminded or extended');
});

test('cards, Needs you and the header agree; open conditions count only conditions in force', async () => {
  const c = await tprmClient('Home Counts Client', { lead: null });
  const decided = await withRecommendation(c, 'Decided Conditions Co');
  const waiting = await withRecommendation(c, 'Awaiting Decision Co', { decide: false });
  const scope = await scoped(c.id, 'Scoping Count Co', { confirm: false });
  const s = await sessionFor(consultant);

  const page = (await s.get(`/tprm?client=${c.id}`)).text;
  const mine = card(page, c.id);
  assert.match(mine, /2 open conditions/, 'the two conditions of the decided recommendation are in force; the undecided one adds none');
  assert.match(mine, /<b>1<\/b> on you · 1 on the client/);
  assert.equal(rowsOf(section(page, 'data-tprm-my-work'), 'data-tprm-work-item='), 1);
  assert.match(page, /data-tprm-home-summary>Home Counts Client: 1 thing needs you\. 2 reviews open, none late\./);
  assert.match(section(page, 'data-tprm-waiting-others'), new RegExp(`data-tprm-waiting-row="client" data-tprm-waiting-party="${waiting.tp}"[\\s\\S]*?Decide on the recommendation`));
  assert.match(section(page, 'data-tprm-client-parties'), new RegExp(`data-tprm-party-row="${decided.tp}"[\\s\\S]*?Decided<span class="fh-s">Onboard with conditions, 2 open`));
  assert.match(section(page, 'data-tprm-client-parties'), new RegExp(`data-tprm-party-row="${scope.tp}"[\\s\\S]*?Scoping<span class="fh-s">Low saved, not confirmed`));

  const clientView = require('../lib/tprm/client-view');
  const ws = await db.prepare('SELECT * FROM workspaces WHERE id=?').get(c.id);
  const rows = (await clientView.baseRows(db, ws, require('../lib/dates').todayFor(ws), 'Firm')).filter(r => r.status !== 'exited');
  const n = k => rows.filter(r => clientView.assessmentOf(r) === k).length;
  assert.match(mine, new RegExp(`data-tprm-coverage>${n('assessed')} of ${rows.length} assessed, ${n('assessing')} being assessed<`), 'the bar uses the client portal rule');
  assert.equal(n('assessed') + n('assessing'), 3);

  const vendorCond = await db.prepare("SELECT id, row_version FROM tp_conditions WHERE recommendation_id=? AND owner='vendor'").get(decided.rid);
  await client.get(aBase(c.id, decided.tp, decided.a));
  const waived = await client.post(`${aBase(c.id, decided.tp, decided.a)}/conditions/${vendorCond.id}/waive`, { row_version: String(vendorCond.row_version), reason: 'Compensating control in place' });
  assert.equal(waived.status, 302, toast(waived));
  assert.equal((await db.prepare('SELECT status FROM tp_conditions WHERE id=?').get(vendorCond.id)).status, 'waived');
  assert.match(card((await s.get(`/tprm?client=${c.id}`)).text, c.id), /1 open condition</, 'a waived condition is no longer open');

  const all = (await s.get('/tprm?clients=all')).text;
  const onYou = Number((card(all, 'all').match(/<b>(\d+)<\/b> on you/) || section(all, 'data-tprm-client-card="all"').match(/<b>(\d+)<\/b> on you/) || [])[1]);
  const needs = rowsOf(section(all, 'data-tprm-my-work'), 'data-tprm-work-item=');
  const head = Number((all.match(/data-tprm-home-summary>(\d+) things? needs? you/) || [])[1] || 0);
  assert.equal(needs, head, 'the header counts the Needs you rows');
  assert.equal(onYou, needs, 'the All clients card counts the same');
});

test('Late uses the due date; a client request is late after 14 days and waiting more than a week after 7', async () => {
  const c = await tprmClient('Home Late Client', { lead: consultant.id });
  const late = await scoped(c.id, 'Late Review Co');
  await db.prepare('UPDATE tp_assessments SET due_date = CURRENT_DATE - 2 WHERE id = ?').run(late.a);
  const onTime = await scoped(c.id, 'On Time Review Co');
  await db.prepare('UPDATE tp_assessments SET due_date = CURRENT_DATE + 20 WHERE id = ?').run(onTime.a);
  const ins = async (name, days) => db.prepare(`INSERT INTO tp_client_requests (workspace_id, name, service_description, requested_by, requested_at)
    VALUES (?, ?, 'Printing', ?, now() - (?::integer * interval '1 day'))`).run(c.id, name, c.owner.id, days);
  await ins('Old Request Co', 20);
  await ins('Week Request Co', 10);
  await ins('Fresh Request Co', 2);
  const page = (await (await sessionFor(consultant)).get(`/tprm?client=${c.id}`)).text;
  const needs = section(page, 'data-tprm-my-work');
  const group = key => { const at = needs.indexOf(`data-tprm-needs-group="${key}"`); if (at < 0) return ''; const next = needs.indexOf('data-tprm-needs-group=', at + 10); return needs.slice(at, next < 0 ? undefined : next); };
  assert.match(group('late'), new RegExp(`data-tprm-work-party="${late.tp}" data-tprm-late`));
  assert.match(group('late'), /Old Request Co/);
  assert.doesNotMatch(group('late'), new RegExp(`data-tprm-work-party="${onTime.tp}"`));
  assert.match(group('week'), /Week Request Co/);
  assert.match(group('new'), /Fresh Request Co/);
  assert.match(group('new'), new RegExp(`data-tprm-work-party="${onTime.tp}"`));
  assert.match(needs, /data-tprm-late-rule>Late means past the review&#39;s due date/, 'the rule is said once on the page');
  assert.equal(rowsOf(page, 'Late means past'), 1);
  const other = (await (await sessionFor(consultant2)).get(`/tprm?client=${c.id}`)).text;
  assert.doesNotMatch(section(other, 'data-tprm-my-work'), /Old Request Co/, 'a request goes to the client lead when the client has one');
});

test('picking a client narrows every section; an unknown client shows them all', async () => {
  const a = await tprmClient('Home Pick Alpha');
  const b = await tprmClient('Home Pick Beta');
  const inA = await scoped(a.id, 'Alpha Scope Co', { confirm: false });
  const inB = await scoped(b.id, 'Beta Scope Co', { confirm: false });
  const s = await sessionFor(consultant);
  const picked = (await s.get(`/tprm?client=${a.id}`)).text;
  assert.match(picked, new RegExp(`data-tprm-work-party="${inA.tp}"`));
  assert.doesNotMatch(picked, new RegExp(`data-tprm-work-party="${inB.tp}"`));
  assert.match(picked, new RegExp(`aria-current="page" data-tprm-client-row="${a.id}"`), 'the picked card is marked');
  assert.match(picked, /Needs you at Home Pick Alpha/);
  assert.match(picked, /Every third party at Home Pick Alpha/);
  assert.match(picked, new RegExp(`href="/tprm/clients/${a.id}" data-tprm-register-link>Register<`));
  assert.match(picked, new RegExp(`href="/tprm/clients/${a.id}/third-parties/new" data-tprm-add-third-party>Add third party<`));
  assert.match(picked, /data-tprm-show-all-clients>Show all clients</);
  assert.doesNotMatch(picked, /data-tprm-settings-button/);
  for (const bad of ['999999999', 'abc']) {
    const page = (await s.get(`/tprm?client=${bad}`)).text;
    assert.match(page, new RegExp(`data-tprm-work-party="${inB.tp}"`));
    assert.doesNotMatch(page, /data-tprm-client-parties/);
    assert.match(page, /data-tprm-settings-button>Settings</);
  }
  const foreignFirm = Number((await db.prepare("INSERT INTO firms (name) VALUES ('Home Other Firm')").run()).lastInsertRowid);
  const foreign = await tprmClient('Home Foreign Client', { firm: foreignFirm });
  assert.doesNotMatch((await s.get(`/tprm?client=${foreign.id}`)).text, /Home Foreign Client/, 'another firm\'s client cannot be picked');
});

test('the busiest seven clients show, then a link to all of them', async () => {
  const s = await sessionFor(consultant);
  for (let i = 0; i < 8; i += 1) await tprmClient(`Home Many ${i}`);
  const page = (await s.get('/tprm')).text;
  assert.equal(rowsOf(section(page, 'data-tprm-client-list'), 'data-tprm-client-row='), 7);
  const total = Number((page.match(/data-tprm-all-clients>Show all (\d+) clients</) || [])[1]);
  assert.ok(total > 7);
  assert.equal(rowsOf(section((await s.get('/tprm?clients=all')).text, 'data-tprm-client-list'), 'data-tprm-client-row='), total);
});

test('suppliers: tick boxes work without JavaScript, Remind uses the manual reminder, Extend adds 14 days up to 90 from today', async () => {
  const c = await tprmClient('Home Links Client');
  const one = await linked(c.id, 'Linked One Co');
  const two = await linked(c.id, 'Linked Two Co');
  const s = await sessionFor(consultant);
  const page = (await s.get(`/tprm?client=${c.id}`)).text;
  const waiting = section(page, 'data-tprm-waiting-others');
  assert.match(waiting, /<form method="POST" action="\/tprm\/links-preview" id="fh-links"/);
  assert.match(waiting, new RegExp(`type="checkbox" form="fh-links" name="links" value="${c.id}:${one.link}"`));
  assert.match(waiting, new RegExp(`type="submit" form="fh-links" name="one" value="${c.id}:${one.link}" data-tprm-remind-one>Remind<`));
  assert.match(waiting, /name="intent" value="remind" data-tprm-remind-selected>Remind suppliers</);
  assert.match(waiting, /name="intent" value="extend" data-tprm-extend-selected>Extend links by 14 days</);
  assert.match(waiting, /class="fh-tick-all" hidden/, 'the tick-all box only appears with JavaScript');
  assert.match(waiting, /Never opened\. Link ends /);

  const before = new Date((await linkRow(one.link)).expires_at).getTime();
  const extended = await s.post('/tprm/links', { intent: 'extend', links: [`${c.id}:${one.link}`, `${c.id}:${two.link}`], client: String(c.id) });
  assert.equal(extended.status, 302);
  assert.equal(extended.location, `/tprm?client=${c.id}`, 'no fragment, so acting twice from the same page still reloads it');
  assert.match(await flashOf(s, extended), /2 links extended by 14 days: Linked One Co to /);
  assert.equal(new Date((await linkRow(one.link)).expires_at).getTime() - before, 14 * DAY);
  const ev = await db.prepare("SELECT actor_user_id, before_state, after_state FROM tp_events WHERE assessment_id=? AND action='vendor_link.extended'").get(one.a);
  assert.equal(Number(ev.actor_user_id), consultant.id);
  assert.equal(ev.after_state.extended_by_days, 14);
  assert.equal(new Date(ev.after_state.expires_at).getTime() - new Date(ev.before_state.expires_at).getTime(), 14 * DAY);
  assert.ok(await db.prepare("SELECT 1 FROM audit_log WHERE action='tprm_questionnaire_link_extended' AND entity_id=? AND user_id=?").get(String(one.link), consultant.id));
  const history = require('../lib/tprm/history');
  assert.match(history.sentenceOf({ action: 'vendor_link.extended', actor_name: 'Kabir', after_state: ev.after_state }, { tier: x => x }).text, /^Kabir extended the link for Priya Vendor by 14 days, to /);

  for (let i = 0; i < 3; i += 1) assert.match(await flashOf(s, await s.post('/tprm/links', { intent: 'extend', links: `${c.id}:${one.link}` })), /1 link extended/);
  const capped = await s.post('/tprm/links', { intent: 'extend', links: `${c.id}:${one.link}` });
  assert.match(await flashOf(s, capped), /0 links extended by 14 days\. Not extended: Linked One Co: A link runs at most 90 days from today/);
  await assert.rejects(db.prepare("UPDATE tp_vendor_requests SET expires_at = expires_at + interval '5 days' WHERE id=?").run(one.link), /never change/, 'the database holds the 90-day limit too');

  const reminded = await s.post('/tprm/links', { one: `${c.id}:${two.link}`, links: `${c.id}:${one.link}` });
  assert.match(await flashOf(s, reminded), /1 reminder sent: Linked Two Co to Priya Vendor/, 'the row button reminds only its own supplier');
  assert.ok(await db.prepare("SELECT 1 FROM tp_events WHERE assessment_id=? AND action='message.sent' AND after_state->>'requested_by_name' IS NOT NULL").get(two.a));
  assert.ok(await db.prepare("SELECT 1 FROM audit_log WHERE action='tprm_bulk_reminders_sent' AND workspace_id=?").get(c.id));
  assert.match(await flashOf(s, await s.post('/tprm/links', { one: `${c.id}:${two.link}` })), /Not sent: Linked Two Co: a reminder already went today/);

  assert.match(await flashOf(s, await s.post('/tprm/links', { intent: 'remind' })), /Tick at least one supplier first/);
  assert.match(await flashOf(s, await s.post('/tprm/links', { intent: 'extend', links: `${c.id}:999999` })), /Not extended: one that was not found/);

  const revoked = await linked(c.id, 'Linked Revoked Co');
  const qid = (await qRow(revoked.a)).id;
  const lr = await linkRow(revoked.link);
  assert.equal((await s.post(`${aBase(c.id, revoked.tp, revoked.a)}/questionnaire/links/${revoked.link}/revoke`, { row_version: String(lr.row_version), questionnaire_id: String(qid), reason: 'Wrong person' })).status, 302);
  const was = (await linkRow(revoked.link)).expires_at;
  assert.match(await flashOf(s, await s.post('/tprm/links', { intent: 'extend', links: `${c.id}:${revoked.link}` })), /This link is no longer open/);
  assert.equal(String((await linkRow(revoked.link)).expires_at), String(was));
});

test('Remind and Extend are checked like the other link actions: firm, client and who-sees-what', async () => {
  const c = await tprmClient('Home Guard Client');
  const ctx = await linked(c.id, 'Guarded Link Co');
  const before = String((await linkRow(ctx.link)).expires_at);
  const owner = await sessionFor(c.owner);
  assert.equal((await owner.post('/tprm/links', { intent: 'extend', links: `${c.id}:${ctx.link}` })).status, 403, 'a client user cannot use it');
  const otherFirm = Number((await db.prepare("INSERT INTO firms (name) VALUES ('Home Guard Firm')").run()).lastInsertRowid);
  const outsider = await makeUser('fh-outsider@test.local', { role: 'manager', firm: otherFirm });
  const os = await sessionFor(outsider);
  assert.match(await flashOf(os, await os.post('/tprm/links', { intent: 'extend', links: `${c.id}:${ctx.link}` })), /one that was not found/);
  const stranger = await makeUser('fh-stranger@test.local', { role: 'consultant' });
  await db.prepare('INSERT INTO workspace_members (workspace_id,user_id,role) VALUES (?,?,?)').run(c.id, stranger.id, 'consultant');
  const had = await db.prepare('SELECT consultants_own_only FROM tp_firm_settings WHERE firm_id=?').get(firmId);
  await db.prepare('INSERT INTO tp_firm_settings (firm_id, consultants_own_only) VALUES (?, true) ON CONFLICT (firm_id) DO UPDATE SET consultants_own_only = true').run(firmId);
  try {
    const ss = await sessionFor(stranger);
    assert.doesNotMatch((await ss.get(`/tprm?client=${c.id}`)).text, /Guarded Link Co/, 'a consultant who sees only their own third parties does not see it');
    assert.match(await flashOf(ss, await ss.post('/tprm/links', { intent: 'extend', links: `${c.id}:${ctx.link}` })), /one that was not found/);
    assert.match(await flashOf(ss, await ss.post('/tprm/links', { one: `${c.id}:${ctx.link}` })), /one that was not found/);
  } finally {
    await db.prepare('UPDATE tp_firm_settings SET consultants_own_only = ? WHERE firm_id=?').run(!!(had && had.consultants_own_only), firmId);
  }
  assert.equal(String((await linkRow(ctx.link)).expires_at), before, 'nothing changed');
  assert.equal((await db.prepare("SELECT COUNT(*)::int n FROM tp_events WHERE assessment_id=? AND action IN ('vendor_link.extended', 'message.sent')").get(ctx.a)).n, 0);
});

test('the lead confirms a saved criticality from the home; anyone else sees it waiting on the team', async () => {
  const c = await tprmClient('Home Confirm Client');
  const ctx = await scoped(c.id, 'Confirm Here Co', { confirm: false });
  assert.equal((await assessmentRow(ctx.a)).status, 'scoping');
  assert.equal((await assessmentRow(ctx.a)).final_tier, 'low');
  const s = await sessionFor(consultant);
  const page = (await s.get(`/tprm?client=${c.id}`)).text;
  const row = new RegExp(`data-tprm-work-party="${ctx.tp}"[\\s\\S]*?Criticality saved as Low, not confirmed yet\\. You lead it\\.[\\s\\S]*?<form method="POST" action="${aBase(c.id, ctx.tp, ctx.a)}/confirm-tier"[^>]*data-tprm-confirm-tier>[\\s\\S]*?name="row_version" value="\\d+"[\\s\\S]*?>Confirm Low</button>`);
  assert.match(page, row);
  const other = (await (await sessionFor(senior)).get(`/tprm?client=${c.id}`)).text;
  assert.doesNotMatch(other, new RegExp(`data-tprm-work-party="${ctx.tp}"`));
  assert.match(other, new RegExp(`data-tprm-waiting-row="team" data-tprm-waiting-party="${ctx.tp}"[\\s\\S]*?Confirm the criticality`));

  const stale = await s.post(`${aBase(c.id, ctx.tp, ctx.a)}/confirm-tier`, { row_version: '0', tier: 'low', from: 'home', client: String(c.id) });
  assert.match(toast(stale), /\?step=scope.*Someone else changed/);
  assert.equal((await assessmentRow(ctx.a)).status, 'scoping');
  const wrong = await s.post(`${aBase(c.id, ctx.tp, ctx.a)}/confirm-tier`, { row_version: String((await assessmentRow(ctx.a)).row_version), tier: 'high', from: 'home' });
  assert.match(toast(wrong), /no longer give the criticality shown/);
  const done = await s.post(`${aBase(c.id, ctx.tp, ctx.a)}/confirm-tier`, { row_version: String((await assessmentRow(ctx.a)).row_version), tier: 'low', from: 'home', client: String(c.id) });
  assert.match(String(done.location), new RegExp(`^/tprm\\?client=${c.id}&toast=`));
  assert.match(toast(done), /Criticality confirmed for Confirm Here Co: Low/);
  const a = await assessmentRow(ctx.a);
  assert.deepEqual([a.status, a.final_tier, Number(a.confirmed_by)], ['tier_confirmed', 'low', consultant.id]);
  assert.equal((await db.prepare('SELECT current_tier FROM tp_third_parties WHERE id=?').get(ctx.tp)).current_tier, 'low');
  assert.ok([403, 404].includes((await (await sessionFor(c.owner)).post(`${aBase(c.id, ctx.tp, ctx.a)}/confirm-tier`, { row_version: '1' })).status), 'a client user cannot confirm');
});

test('the home works without JavaScript: plain forms and links, nothing in the old tab bar', async () => {
  const s = await sessionFor(consultant);
  const page = (await s.get('/tprm')).text;
  assert.match(page, /<form method="GET" action="\/tprm#needs"[^>]*data-tprm-needs-filter>[\s\S]*?name="q"[\s\S]*?name="kind"[\s\S]*?type="submit" data-tprm-needs-show>Show</);
  assert.doesNotMatch(page, /data-tprm-home-tabs|data-tprm-hub|fx-donut|Review queue \(|Second person|second person/);
  assert.doesNotMatch(page, /\u2014/);
  const js = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'tprm.js'), 'utf8');
  assert.match(js, /function initHome\(root\)/);
});
