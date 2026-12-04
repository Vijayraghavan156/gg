'use strict';

process.env.EMAIL_DELIVERY_DISABLED = '0';
for (const name of ['RESEND_API_KEY', 'BREVO_API_KEY', 'GMAIL_USER', 'GMAIL_APP_PASSWORD', 'SES_REGION']) process.env[name] = '';
process.env.EMAIL_DEV_OUTBOX = require('node:path').join(require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'tprm-client-page-outbox-')), 'outbox.log');

const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcrypt');
const { bootClient, makeClient } = require('./helpers');

const PASSWORD = 'client-page-tests-password-5678';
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
  const owner = await makeUser(`cp-owner-${slug}@test.local`, { type: 'client', workspaceId: id, memberRole: 'client_owner' });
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


test.before(async () => {
  env = await bootClient();
  client = env.client;
  db = require('../db').db;
  firmId = (await db.prepare('SELECT id FROM firms ORDER BY id LIMIT 1').get()).id;
  consultant = await makeUser('cp-consultant@test.local', { role: 'consultant' });
  consultant2 = await makeUser('cp-consultant2@test.local', { role: 'consultant' });
  senior = await makeUser('cp-senior@test.local', { role: 'senior_consultant' });
});

test.after(async () => {
  for (const s of sessions) await s.close();
  if (client) await client.close();
});

const ids = html => [...html.matchAll(/data-tprm-row="(\d+)"/g)].map(m => Number(m[1]));
const rowOf = (html, id) => (html.match(new RegExp(`<tr data-tprm-row="${id}"[\\s\\S]*?</tr>`)) || [''])[0];

test('the client page model: query, addresses, next date rule and sentence', () => {
  const cp = require('../lib/tprm/client-page');
  assert.deepEqual(cp.STAGES.map(k => cp.STAGE_LABELS[k]), ['Not started', 'Scoping', 'With the supplier', 'With your team', 'Client decision', 'Decided']);
  assert.ok(!Object.values(cp.STAGE_LABELS).includes('Second person'));
  const q = cp.parseQuery({ view: 'board', q: '  cloud   backup ', tier: 'high', stage: 'supplier', use: 'proposed', lead: '7', sort: 'findings', dir: 'desc', page: '3' });
  assert.deepEqual(q, { view: 'board', q: 'cloud backup', tier: 'high', stage: 'supplier', use: 'proposed', lead: '7', sort: 'findings', dir: 'desc', page: 3 });
  assert.deepEqual(cp.parseQuery({ tier: 'gold', stage: 'second_person', lead: '1;drop', sort: 'x', page: '-4' }),
    { view: 'list', q: '', tier: '', stage: '', use: '', lead: '', sort: '', dir: 'asc', page: 1 });
  assert.equal(cp.parseQuery({ status: 'all' }).use, 'all', 'the old status filter still works');
  assert.equal(cp.parseQuery({ sort: 'next_due' }).sort, 'next', 'the old next due sort still works');
  assert.equal(cp.listUrl(4, cp.parseQuery({ tier: 'low', view: 'board', sort: 'name', dir: 'desc' }), { page: 2 }), '/tprm/clients/4?view=board&tier=low&sort=name&dir=desc&page=2');
  assert.equal(cp.exportUrl(4, cp.parseQuery({ tier: 'high', view: 'board', page: '3' })), '/tprm/clients/4/register.csv?tier=high');
  const fmt = { ymd: v => String(v).slice(0, 10) };
  const conditions = new Map([[1, [{ due_date: '2030-01-31', owner: 'client' }]]]);
  const base = { id: 1, status: 'in_use', next_due_date: '2031-01-01', approval: { state: 'approved', until: '2030-12-31' } };
  assert.deepEqual(cp.nextDate({ ...base, board: 'decided' }, { pipe: null, track: null, today: '2030-01-01', conditions, fmt }),
    { date: '2030-01-31', what: 'client condition due', late: false, label: 'client condition due' }, 'the earliest date wins');
  assert.deepEqual(cp.nextDate({ ...base, id: 2, board: 'decided' }, { pipe: null, track: null, today: '2031-02-01', conditions, fmt }),
    { date: '2030-12-31', what: 'approval ends', late: true, label: 'approval ended' });
  assert.deepEqual(cp.nextDate({ ...base, id: 2, board: 'supplier' }, { pipe: { due: '2030-03-01' }, track: { expiresAt: '2030-02-01T10:00:00Z' }, today: '2030-01-01', conditions, fmt }),
    { date: '2030-02-01', what: 'link ends', late: false, label: 'link ends' }, 'an open review ignores the approval and reassessment dates');
  assert.equal(cp.nextDate({ ...base, id: 2, status: 'exited', board: null }, { pipe: null, track: null, today: '2030-01-01', conditions, fmt }), null);
  assert.equal(cp.nextDate({ id: 3, status: 'proposed', board: 'not_started', approval: {} }, { pipe: null, track: null, today: '2030-01-01', conditions, fmt }), null);
  assert.match(cp.NEXT_RULE, /earliest/);
  const m = { rows: [{ status: 'in_use' }, { status: 'in_use' }, { status: 'proposed' }, { status: 'exited' }], openReviews: 2, lateReviews: 0 };
  assert.equal(cp.sentence(m, 'Admin'), '3 third parties: 2 in use, 1 not in use yet. 2 reviews open, none late. Client lead: Admin.');
  assert.equal(cp.sentence({ rows: [], openReviews: 0, lateReviews: 0 }, null), 'No third parties yet. No client lead set (client requests go to any manager or consultant, and each review has its own review lead).');
  assert.equal(cp.sentence({ rows: [{ status: 'in_use' }], openReviews: 1, lateReviews: 1 }, 'Ann'), '1 third party: 1 in use. 1 review open, 1 late. Client lead: Ann.');
});

test('the list: header, tabs, charts, stages, filters, sorting, columns and the stage segments as filters', async () => {
  const c = await tprmClient('Page List Client', { lead: consultant.id });
  const fresh = await addThirdParty(c.id, 'Alpha Fresh Ltd', 'proposed');
  const scope = await scoped(c.id, 'Bravo Scoping Ltd', { confirm: false });
  const sup = await linked(c.id, 'Charlie Supplier Ltd');
  const s = await sessionFor(consultant);
  const page = await s.get(`/tprm/clients/${c.id}`);
  assert.equal(page.status, 200);
  const t = page.text;
  assert.match(t, /<nav class="rg-crumbs" aria-label="Breadcrumb"><a href="\/tprm">Third-party risk<\/a>/);
  assert.match(t, /data-tprm-client-summary>3 third parties: 2 in use, 1 not in use yet\. 2 reviews open, none late\. Client lead: cp-consultant@test\.local\.</);
  assert.match(t, new RegExp(`href="/tprm/clients/${c.id}/register.csv" data-tprm-register-export>Export to CSV<`));
  assert.match(t, /data-tprm-add-third-party>Add third party</);
  assert.match(t, /aria-current="page" data-tprm-tab="parties">Third parties <span class="rg-tab-n">3<\/span>/);
  for (const tab of ['reassessments', 'reports', 'import']) assert.match(t, new RegExp(`data-tprm-tab="${tab}"`));
  assert.doesNotMatch(t, /data-tprm-tab="settings"/, 'a consultant has no Client settings tab');
  assert.match(t, /data-tprm-coverage>0 of 3 assessed, 2 being assessed, 1 not assessed</);
  for (const k of ['not_started', 'scoping', 'supplier']) assert.match(t, new RegExp(`data-tprm-stage-segment="${k}"`));
  assert.doesNotMatch(t, /data-tprm-stage-segment="decided"/, 'an empty stage has no segment');
  assert.doesNotMatch(t, /Second person|second person|proposed, not confirmed|ISO 27001|A\.\d+\.\d+/);
  assert.doesNotMatch(t, /—/, 'no em dash');

  assert.match(rowOf(t, fresh.tp || fresh), /Not set[\s\S]*Not assessed[\s\S]*No review started\.[\s\S]*No lead/);
  const scopeRow = rowOf(t, scope.tp);
  assert.match(scopeRow, /data-tprm-tier="low"[^>]*><i class="fh-sq" style="background:#2e9d4e"><\/i>Low<span class="fh-s">saved, not confirmed<\/span>/);
  assert.match(scopeRow, /data-tprm-register-stage="scoping"[\s\S]*Criticality to confirm/);
  const supRow = rowOf(t, sup.tp);
  assert.match(supRow, /Questionnaire with the supplier[\s\S]*Priya Vendor\. Never opened\. Link ends/);
  assert.match(supRow, /<span class="fh-s">link ends<\/span>/);
  assert.match(supRow, /Hosting · In use/);
  assert.match(supRow, /rg-lead">cp-consultant@test\.local</);

  const only = await s.get(`/tprm/clients/${c.id}?stage=supplier`);
  assert.deepEqual(ids(only.text), [sup.tp], 'a stage segment filters the list');
  assert.match(only.text, new RegExp(`href="/tprm/clients/${c.id}" class="is-dim"|href="/tprm/clients/${c.id}"[^>]*data-tprm-stage-segment="supplier"`), 'clicking it again clears the stage');
  assert.deepEqual(ids((await s.get(`/tprm/clients/${c.id}?tier=low`)).text).sort(), [scope.tp, sup.tp].sort(), 'a saved criticality counts as its criticality');
  assert.deepEqual(ids((await s.get(`/tprm/clients/${c.id}?tier=none`)).text), [fresh]);
  assert.deepEqual(ids((await s.get(`/tprm/clients/${c.id}?use=proposed`)).text), [fresh]);
  assert.deepEqual(ids((await s.get(`/tprm/clients/${c.id}?lead=none`)).text), [fresh]);
  assert.deepEqual(ids((await s.get(`/tprm/clients/${c.id}?lead=${consultant.id}`)).text).sort(), [scope.tp, sup.tp].sort());
  assert.deepEqual(ids((await s.get(`/tprm/clients/${c.id}?q=priya`)).text), [sup.tp], 'search finds the person the questionnaire went to');
  assert.deepEqual(ids((await s.get(`/tprm/clients/${c.id}?q=hosting`)).text).sort(), [fresh, scope.tp, sup.tp].sort(), 'search finds the service');
  assert.deepEqual(ids((await s.get(`/tprm/clients/${c.id}?q=${encodeURIComponent('cp-consultant')}`)).text).sort(), [scope.tp, sup.tp].sort(), 'search finds the lead');
  assert.deepEqual(ids((await s.get(`/tprm/clients/${c.id}?sort=name&dir=desc`)).text), [sup.tp, scope.tp, fresh]);
  assert.deepEqual(ids((await s.get(`/tprm/clients/${c.id}?sort=stage`)).text), [fresh, scope.tp, sup.tp]);
  const byTier = await s.get(`/tprm/clients/${c.id}?sort=tier&dir=desc`);
  assert.equal(ids(byTier.text)[0], fresh, 'Not set comes last, so first when reversed');
  assert.match(byTier.text, /aria-sort="descending" data-tprm-sort="tier"><a href="[^"]*sort=tier"/, 'the header link reverses the order');
  assert.match(byTier.text, /data-tprm-sorted-by>Sorted by criticality, least critical first</);
  const csv = await s.get(`/tprm/clients/${c.id}/register.csv?stage=supplier`);
  assert.equal(csv.status, 200);
  assert.match(csv.text, /Charlie Supplier Ltd/);
  assert.doesNotMatch(csv.text, /Alpha Fresh Ltd|Bravo Scoping Ltd/, 'the export holds what the filters show');
  const filtered = await s.get(`/tprm/clients/${c.id}?stage=supplier`);
  assert.match(filtered.text, new RegExp(`href="/tprm/clients/${c.id}/register.csv\\?stage=supplier" data-tprm-register-export`));
});

test('paging at 25 keeps the filters and sort in every link', async () => {
  const c = await tprmClient('Page Paging Client');
  const made = [];
  for (let i = 0; i < 27; i += 1) made.push(await addThirdParty(c.id, `Paged ${String(i).padStart(2, '0')} Co`));
  const s = await sessionFor(consultant);
  const one = await s.get(`/tprm/clients/${c.id}?sort=name&q=paged`);
  assert.equal(ids(one.text).length, 25);
  assert.match(one.text, /Showing 1 to 25 of 27 · 25 per page/);
  assert.match(one.text, new RegExp(`href="/tprm/clients/${c.id}\\?q=paged&amp;sort=name&amp;page=2" rel="next" data-tprm-page-next>Next<`));
  const two = await s.get(`/tprm/clients/${c.id}?sort=name&q=paged&page=2`);
  assert.deepEqual(ids(two.text), made.slice(25));
  assert.match(two.text, /Showing 26 to 27 of 27/);
  assert.match(two.text, /rel="prev" data-tprm-page-prev>Previous</);
  assert.equal(ids((await s.get(`/tprm/clients/${c.id}?sort=name&q=paged&page=99`)).text).length, 2, 'a page past the end shows the last page');
});

test('the board: six stages, at most six cards a column, then a link to the list filtered to that stage', async () => {
  const c = await tprmClient('Page Board Client');
  for (let i = 0; i < 8; i += 1) await addThirdParty(c.id, `Board ${i} Co`);
  const sup = await linked(c.id, 'Board Supplier Co');
  const gone = await addThirdParty(c.id, 'Board Ended Co');
  await db.prepare("UPDATE tp_third_parties SET status='exited' WHERE id=?").run(gone);
  const s = await sessionFor(consultant);
  const board = await s.get(`/tprm/clients/${c.id}?view=board&tier=&stage=supplier`);
  assert.equal(board.status, 200);
  const t = board.text;
  assert.match(t, /data-tprm-view="board"/);
  const cols = [...t.matchAll(/data-tprm-board-col="([a-z_]+)"/g)].map(m => m[1]);
  assert.deepEqual(cols, ['not_started', 'scoping', 'supplier', 'firm_review', 'decision', 'decided']);
  const col = key => t.slice(t.indexOf(`data-tprm-board-col="${key}"`), t.indexOf('</section>', t.indexOf(`data-tprm-board-col="${key}"`)));
  assert.equal((col('not_started').match(/data-tprm-board-card=/g) || []).length, 6);
  assert.match(col('not_started'), /data-tprm-board-count>8</);
  assert.match(col('not_started'), new RegExp(`href="/tprm/clients/${c.id}\\?stage=not_started" data-tprm-board-more="not_started">and 2 more<`));
  assert.match(col('supplier'), new RegExp(`data-tprm-board-card="${sup.tp}"`), 'the stage filter does not empty the board');
  assert.match(col('decided'), /None/);
  assert.doesNotMatch(t, /Board Ended Co/, 'ended third parties are not on the board');
  assert.doesNotMatch(t, /data-tprm-register-tiles/, 'the charts belong to the list');
  assert.match(t, /data-tprm-view-board>Board</);
  assert.match(t, new RegExp(`href="/tprm/clients/${c.id}\\?stage=supplier" aria-current="page"|href="/tprm/clients/${c.id}\\?stage=supplier"[^>]*data-tprm-view-list`), 'the switch keeps the filters');
  const list = await s.get(`/tprm/clients/${c.id}?stage=not_started`);
  assert.equal(ids(list.text).length, 8);
});

test('bulk actions: they act from the list, come back to it, and are checked for each third party', async () => {
  const c = await tprmClient('Page Bulk Client');
  const a = await addThirdParty(c.id, 'Bulk A Co', 'proposed');
  const b = await addThirdParty(c.id, 'Bulk B Co', 'proposed');
  const s = await sessionFor(consultant);
  const page = await s.get(`/tprm/clients/${c.id}?q=bulk`);
  const form = (page.text.match(/<form method="POST" action="[^"]*bulk-start" id="tp-bulk"[\s\S]*?<\/form>/) || [''])[0];
  assert.match(form, new RegExp(`name="back" value="/tprm/clients/${c.id}\\?q=bulk"`));
  for (const hook of ['data-tprm-bulk-start', 'data-tprm-bulk-remind', 'data-tprm-bulk-lead']) assert.match(form, new RegExp(hook));
  assert.match(page.text, new RegExp(`name="ids" value="${a}" form="tp-bulk"`));
  const started = await s.post(`/tprm/clients/${c.id}/third-parties/bulk-start`, { ids: [String(a), String(b)], back: `/tprm/clients/${c.id}?q=bulk`, _tp_confirmed: '1' });
  assert.equal(started.status, 302);
  assert.match(started.location, new RegExp(`^/tprm/clients/${c.id}\\?q=bulk&toast=`));
  assert.match(toast(started), /2 assessments started/);
  const odd = await s.post(`/tprm/clients/${c.id}/third-parties/bulk-remind`, { ids: String(a), back: 'https://evil.example/x', _tp_confirmed: '1' });
  assert.equal(odd.location.split('?')[0], `/tprm/clients/${c.id}`, 'a back address elsewhere is ignored');
  assert.match(await flashOf(s, odd), /reminders? sent/);
  const otherFirm = Number((await db.prepare("INSERT INTO firms (name) VALUES ('Page Other Firm') RETURNING id").get()).id);
  const outsider = await makeUser('cp-outsider@test.local', { role: 'manager', firm: otherFirm });
  const o = await sessionFor(outsider);
  assert.equal((await o.post(`/tprm/clients/${c.id}/third-parties/bulk-start`, { ids: String(b), _tp_confirmed: '1' })).status, 404, 'another firm cannot act');
  assert.equal((await o.get(`/tprm/clients/${c.id}`)).status, 404);
  const owner = await sessionFor(c.owner);
  assert.notEqual((await owner.post(`/tprm/clients/${c.id}/third-parties/bulk-lead`, { ids: String(b), lead: String(consultant.id), _tp_confirmed: '1' })).status, 302, 'a client user cannot act');
});

test('the other tabs: Reassessments, Reports, Import, Client settings, and the old addresses', async () => {
  const c = await tprmClient('Page Tabs Client');
  const due = await addThirdParty(c.id, 'Tabs Due Co');
  const later = await addThirdParty(c.id, 'Tabs Later Co');
  await db.prepare("UPDATE tp_third_parties SET current_tier='high', tier_source='assessed', last_assessment_date='2024-01-10', next_due_date='2099-01-10' WHERE id=?").run(later);
  const s = await sessionFor(consultant);

  const re = await s.get(`/tprm/clients/${c.id}/reassessments`);
  assert.equal(re.status, 200);
  assert.match(re.text, /aria-current="page" data-tprm-tab="reassessments"/);
  assert.match(re.text, /data-tprm-reassess-summary>Of the 2 third parties in use, <b class="rg-strong">1 needs a reassessment started<\/b>\. Tabs Later Co is next due on 10 Jan 2099\./);
  assert.match(re.text, new RegExp(`data-tprm-reassess-row="${due}" data-tprm-reassess-group="needs"[\\s\\S]*?action="/tprm/clients/${c.id}/third-parties/${due}/assessments"[\\s\\S]*?Start the reassessment`));
  assert.match(re.text, new RegExp(`data-tprm-reassess-row="${later}" data-tprm-reassess-group="coming"[\\s\\S]*?Every 12 months[\\s\\S]*?10 Jan 2099`));
  assert.match(re.text, /data-tprm-interval="critical">Every \d+ months/);
  assert.match(re.text, /data-tprm-reassess-auto="off">Reassessments are started by hand for this client\./);
  const startForm = (re.text.match(new RegExp(`<form method="POST" action="/tprm/clients/${c.id}/third-parties/${due}/assessments"[\\s\\S]*?</form>`)) || [''])[0];
  assert.match(startForm, /name="_csrf"/, 'a plain form, so it works without JavaScript');
  assert.equal((await s.post(`/tprm/clients/${c.id}/third-parties/${due}/assessments`, {})).status, 302);
  const after = await s.get(`/tprm/clients/${c.id}/reassessments`);
  assert.match(after.text, new RegExp(`data-tprm-reassess-row="${due}" data-tprm-reassess-group="being"`));

  const rp = await s.get(`/tprm/clients/${c.id}/reports`);
  assert.equal(rp.status, 200);
  assert.match(rp.text, /data-tprm-coverage-row="high" data-tprm-coverage-total="1"[\s\S]*?1 of 1 assessed/);
  assert.match(rp.text, /data-tprm-coverage-row="low" data-tprm-coverage-total="0"[\s\S]*?none/);
  assert.match(rp.text, /data-tprm-download="register"[\s\S]*?All 2 third parties/);
  assert.match(rp.text, /data-tprm-download="recommendations"[\s\S]*?None issued yet\./);
  assert.match(rp.text, new RegExp(`href="/tprm/clients/${c.id}/concentration" data-tprm-concentration-link`));
  const conc = await s.get(`/tprm/clients/${c.id}/concentration`);
  assert.equal(conc.status, 200);
  assert.match(conc.text, /aria-current="page" data-tprm-tab="reports"/, 'the full breakdown sits under Reports');

  const imp = await s.get(`/tprm/clients/${c.id}/import`);
  assert.equal(imp.status, 200);
  assert.match(imp.text, /A CSV or Excel \(\.xlsx\) file, up to 2,000 rows\./);
  assert.match(imp.text, /<form method="POST" action="\/tprm\/clients\/\d+\/import\/preview" enctype="multipart\/form-data"/);
  assert.match(imp.text, /in use, not in use yet, or ended/);
  assert.match(imp.text, /legal_name, registration_number, website, category, country/);

  assert.equal((await s.get(`/tprm/clients/${c.id}/settings`)).status, 403, 'Client settings stays with managers');
  const set = await client.get(`/tprm/clients/${c.id}/settings`);
  assert.equal(set.status, 200);
  assert.match(set.text, /Only a manager can change these\. Changes apply to this client only\./);
  for (const hook of ['data-tprm-service-summary', 'data-tprm-intervals', 'id="reminders"', 'data-tprm-label-map', 'id="logo" data-tprm-client-logo', 'id="welcome"', 'data-tprm-service-switch'])
    assert.match(set.text, new RegExp(hook));
  assert.match(set.text, /data-tprm-service-on>On</, 'a client switched on before the date was kept shows On');
  await db.prepare("UPDATE tp_client_settings SET enabled_at = '2026-11-22T10:00:00Z' WHERE workspace_id = ?").run(c.id);
  assert.match((await client.get(`/tprm/clients/${c.id}/settings`)).text, /data-tprm-service-on>On since 22 Nov 2026</);
  assert.match(set.text, /form="tp-settings" name="interval_months_critical"/);
  assert.match(set.text, /<form method="POST" action="\/tprm\/clients\/\d+\/settings" id="tp-settings" data-tprm-settings>/);
  const saved = await client.post(`/tprm/clients/${c.id}/settings`, { row_version: (await db.prepare('SELECT row_version FROM tp_client_settings WHERE workspace_id=?').get(c.id)).row_version,
    interval_months_high: '6', label: ['Gold', ''], tier: ['high', ''], vendor_reminders_shown: '1', vendor_reminders: '1', auto_reassess_shown: '1', auto_reassess: '1', auto_reassess_days: '20' });
  assert.equal(saved.status, 302);
  const row = await db.prepare('SELECT * FROM tp_client_settings WHERE workspace_id=?').get(c.id);
  assert.deepEqual([row.interval_months_high, row.auto_reassess_days, row.label_tier_map.Gold], [6, 20, 'high'], 'one form saves every card');
  assert.match((await s.get(`/tprm/clients/${c.id}/reassessments`)).text, /data-tprm-reassess-auto="20">Each reassessment starts by itself 20 days before it is due\./);

  const old = await s.get(`/tprm/clients/${c.id}?view=due`);
  assert.equal(old.status, 302);
  assert.equal(old.location, `/tprm/clients/${c.id}/reassessments`);
});

test('without JavaScript every control is a link or a form with its own button', async () => {
  const c = await tprmClient('Page No Script Client');
  await addThirdParty(c.id, 'No Script Co');
  const t = (await (await sessionFor(consultant)).get(`/tprm/clients/${c.id}`)).text;
  const filters = (t.match(/<form method="GET" action="\/tprm\/clients\/\d+" class="rg-filters"[\s\S]*?<\/form>/) || [''])[0];
  assert.ok(filters, 'the filters are a GET form');
  assert.match(filters, /<button class="fh-btn" type="submit" data-tprm-reg-apply>Apply<\/button>/);
  for (const name of ['q', 'tier', 'stage', 'use', 'lead']) assert.match(filters, new RegExp(`name="${name}"`));
  assert.match(t, /<a href="[^"]*stage=not_started"[^>]*data-tprm-stage-segment="not_started"><\/a>/, 'stages are links');
  assert.match(t, /<a class="fh-btn" href="[^"]*view=board" data-tprm-view-board>Board<\/a>/);
  assert.match(t, /<th scope="col" class="rg-party" aria-sort="none" data-tprm-sort="name"><a href=/);
  assert.match(t, /<label class="fh-tick-all" hidden data-tprm-tick-all-wrap>/, 'tick all appears only with JavaScript');
  assert.doesNotMatch(t, /data-tp-list(?![-a-z])/, 'the paged table is not sorted in the browser');
  const js = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'public', 'tprm.js'), 'utf8');
  assert.match(js, /initRegister\(document\.querySelector\('\[data-tprm-register\]'\)\)/);
});

test('import accepts the words the page uses for status', async () => {
  const register = require('../lib/tprm/register');
  assert.deepEqual(['Not in use yet', 'not_in_use', 'Ended', 'In use', 'proposed', 'exited', 'gone'].map(register.parseStatus),
    ['proposed', 'proposed', 'exited', 'in_use', 'proposed', 'exited', null]);
  const c = await tprmClient('Page Import Words Client');
  await client.get(`/tprm/clients/${c.id}/import`);
  const boundary = '----cp' + require('node:crypto').randomBytes(8).toString('hex');
  const body = [`--${boundary}`, 'Content-Disposition: form-data; name="_csrf"', '', client.getCsrfToken(),
    `--${boundary}`, 'Content-Disposition: form-data; name="file"; filename="words.csv"', 'Content-Type: text/csv', '',
    'name,status\nWord One,not in use yet\nWord Two,ended\nWord Three,In use\n', `--${boundary}--`, ''].join('\r\n');
  const res = await client.post(`/tprm/clients/${c.id}/import/preview`, body, { headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, csrf: false });
  assert.equal(res.status, 200, res.text.slice(0, 200));
  assert.match(res.text, /data-tprm-import-ok="1"/);
  assert.match(res.text, /aria-current="page" data-tprm-tab="import"/);
});
