'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const bcrypt = require('bcrypt');
const { bootClient, makeClient } = require('./helpers');

let env;
let client;
let db;
let firmId;
let managerId;
let placement;
let events;

test.before(async () => {
  env = await bootClient();
  client = env.client;
  db = require('../db').db;
  placement = require('../lib/tprm/placement');
  events = require('../lib/tprm/events');
  firmId = (await db.prepare('SELECT id FROM firms ORDER BY id LIMIT 1').get()).id;
  managerId = (await db.prepare('SELECT id FROM users WHERE email=?').get(env.login.email)).id;
});

test.after(async () => { if (client) await client.close(); });

async function tprmClient(name, { firm = firmId } = {}) {
  const id = Number((await db.prepare(`INSERT INTO workspaces (firm_id,client_name,frameworks,engagement_outcome)
    VALUES (?,?,'[]','certification_support')`).run(firm, name)).lastInsertRowid);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(id);
  return id;
}

async function signIn(email, password) {
  const session = makeClient(env.app);
  const page = await session.get('/login');
  const csrf = (page.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
  const res = await session.post('/login', { email, password, _csrf: csrf }, { csrf: false });
  assert.equal(res.status, 302, `${email} signs in`);
  await session.get('/dashboard');
  return session;
}

async function makeUser(email, { type = 'firm', role = 'consultant', workspaceId = null, memberRole = null } = {}) {
  const password = 'register-tests-password-1234';
  const id = Number((await db.prepare(`INSERT INTO users (email,password_hash,name,user_type,firm_id,firm_role,active)
    VALUES (?,?,?,?,?,?,1)`).run(email, bcrypt.hashSync(password, 4), email, type, type === 'firm' ? firmId : null,
    type === 'firm' ? role : null)).lastInsertRowid);
  if (workspaceId) await db.prepare('INSERT INTO workspace_members (workspace_id,user_id,role) VALUES (?,?,?)').run(workspaceId, id, memberRole || role);
  return { id, email, password };
}

const tpId = location => Number((String(location).match(/third-parties\/(\d+)/) || [])[1]);
const row = async id => db.prepare(`SELECT *, last_assessment_date::text AS last_assessment_date, next_due_date::text AS next_due_date
  FROM tp_third_parties WHERE id=?`).get(id);
const chain = async (ws, id) => db.prepare(`SELECT action, before_state, after_state FROM tp_events
  WHERE workspace_id=? AND chain_type='third_party' AND chain_id=? ORDER BY chain_seq`).all(ws, id);
const count = async (sql, ...args) => (await db.prepare(sql).get(...args)).c;

async function today(ws) {
  const { todayFor } = require('../lib/dates');
  const wsRow = await env.db.prepare('SELECT * FROM workspaces WHERE id=?').get(ws);
  return todayFor(wsRow);
}

async function addThirdParty(ws, body, session = client) {
  const res = await session.post(`/tprm/clients/${ws}/third-parties`, { status: 'in_use', ...body });
  assert.equal(res.status, 302, `create redirects (got ${res.status})`);
  return tpId(res.location);
}

function multipart(token, filename, content) {
  const boundary = '----tprm' + crypto.randomBytes(8).toString('hex');
  const parts = [];
  if (token) parts.push(`--${boundary}`, 'Content-Disposition: form-data; name="_csrf"', '', token);
  parts.push(`--${boundary}`, `Content-Disposition: form-data; name="file"; filename="${filename}"`, 'Content-Type: text/csv', '', content,
    `--${boundary}--`, '');
  return { body: parts.join('\r\n'), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

async function previewCsv(ws, content, { session = client, filename = 'third-parties.csv', token } = {}) {
  await session.get(`/tprm/clients/${ws}/import`);
  const form = multipart(token === undefined ? session.getCsrfToken() : token, filename, content);
  return await session.post(`/tprm/clients/${ws}/import/preview`, form.body, { headers: form.headers, csrf: false });
}


const encoded = text => Buffer.from(text, 'utf8').toString('base64url');
const decoded = value => Buffer.from(value, 'base64url').toString('utf8');

function commitFields(html) {
  const batch = (html.match(/name="batch_id" value="(\d+)"/) || [])[1];
  const csv = (html.match(/name="csv_b64" value="([A-Za-z0-9_-]*)"/) || [])[1];
  assert.ok(batch && csv != null, 'the preview offers the commit form');
  return { batch_id: batch, csv_b64: csv };
}

test('add, view and edit a third party; every change writes an event in its chain', async () => {
  const ws = await tprmClient('Register CRUD Client');
  const form = await client.get(`/tprm/clients/${ws}/third-parties/new`);
  assert.equal(form.status, 200);
  assert.match(form.text, /data-tprm-third-party-form/);

  const id = await addThirdParty(ws, { name: '  Acme Cloud  ', category: 'Hosting', country: 'India', client_label: 'Tier 1' });
  let stored = await row(id);
  assert.equal(stored.name, 'Acme Cloud', 'the name is trimmed');
  assert.equal(stored.status, 'in_use');
  assert.equal(stored.current_tier, null, 'an unmapped label leaves the tier to be set');
  assert.equal(stored.next_due_date, null, 'in use and never assessed: no due date is invented, it is not assessed yet');
  assert.equal(stored.row_version, 1);

  const detail = await client.get(`/tprm/clients/${ws}/third-parties/${id}?tab=services`);
  assert.equal(detail.status, 200);
  assert.match(detail.text, /Acme Cloud/);
  assert.match(detail.text, /data-tprm-tier="none">[\s\S]*?Not set</);
  assert.match(detail.text, /data-tprm-services-empty/);

  const edit = await client.get(`/tprm/clients/${ws}/third-parties/${id}/edit`);
  assert.match(edit.text, /name="row_version" value="1"/);
  const saved = await client.post(`/tprm/clients/${ws}/third-parties/${id}`, {
    name: 'Acme Cloud Pvt Ltd', status: 'in_use', category: 'Hosting', country: 'India', client_label: 'Tier 1',
    last_assessment_date: '2026-01-15', row_version: '1',
  });
  assert.equal(saved.status, 302);
  stored = await row(id);
  assert.equal(stored.name, 'Acme Cloud Pvt Ltd');
  assert.equal(stored.last_assessment_date, '2026-01-15');
  assert.equal(stored.row_version, 2);

  const history = await chain(ws, id);
  assert.deepEqual(history.map(e => e.action), ['third_party.created', 'third_party.updated']);
  assert.equal(history[0].after_state.name, 'Acme Cloud');
  assert.deepEqual(history[1].before_state, { name: 'Acme Cloud', last_assessment_date: null });
  assert.deepEqual(history[1].after_state, { name: 'Acme Cloud Pvt Ltd', last_assessment_date: '2026-01-15' });
  assert.deepEqual(await events.verifyChains(db, ws), []);

  const list = await client.get(`/tprm/clients/${ws}`);
  assert.equal(list.status, 200);
  assert.match(list.text, new RegExp(`data-tprm-row="${id}"`));
  assert.match(list.text, /Acme Cloud Pvt Ltd/);
});

test('invalid input is refused with the reasons and nothing is saved', async () => {
  const ws = await tprmClient('Register Validation Client');
  const bad = await client.post(`/tprm/clients/${ws}/third-parties`, {
    name: '   ', status: 'maybe', last_assessment_date: '2026-02-30', primary_contact_email: 'not-an-email',
  });
  assert.equal(bad.status, 400);
  assert.match(bad.text, /data-tprm-form-errors/);
  assert.match(bad.text, /Give their name\./);
  assert.match(bad.text, /Choose Not in use yet or Already in use\./);
  assert.match(bad.text, /Last assessed must be a date written YYYY-MM-DD/);
  assert.match(bad.text, /Their email is not a valid email address/);
  const future = await client.post(`/tprm/clients/${ws}/third-parties`, { name: 'Future Co', status: 'in_use', last_assessment_date: '2999-01-01' });
  assert.equal(future.status, 400);
  assert.match(future.text, /cannot be in the future/);
  assert.equal(await count('SELECT COUNT(*) c FROM tp_third_parties WHERE workspace_id=?', ws), 0);
  assert.equal(await count('SELECT COUNT(*) c FROM tp_events WHERE workspace_id=?', ws), 0);
});

test('the name is not an identity key: a duplicate is warned about, then allowed', async () => {
  const ws = await tprmClient('Register Duplicate Client');
  const first = await addThirdParty(ws, { name: 'Same Name Ltd' });
  const warn = await client.post(`/tprm/clients/${ws}/third-parties`, { name: 'same name ltd ', status: 'proposed' });
  assert.equal(warn.status, 200, 'the form is shown again with a warning');
  assert.match(warn.text, /data-tprm-duplicate-warning/);
  assert.match(warn.text, new RegExp(`third-parties/${first}`));
  assert.match(warn.text, /name="confirm_duplicate" value="1"/);
  assert.equal(await count('SELECT COUNT(*) c FROM tp_third_parties WHERE workspace_id=?', ws), 1, 'nothing saved before confirmation');

  const second = await client.post(`/tprm/clients/${ws}/third-parties`, { name: 'same name ltd ', status: 'proposed', confirm_duplicate: '1' });
  assert.equal(second.status, 302);
  assert.match(decodeURIComponent(second.location), /same name/);
  const secondId = tpId(second.location);
  assert.notEqual(secondId, first);
  assert.equal(await count('SELECT COUNT(*) c FROM tp_third_parties WHERE workspace_id=?', ws), 2);
  const detail = await client.get(`/tprm/clients/${ws}/third-parties/${secondId}`);
  assert.match(detail.text, /data-tprm-duplicate-note/);
});

test('a stale row_version is refused with 409 and changes nothing', async () => {
  const ws = await tprmClient('Register Conflict Client');
  const id = await addThirdParty(ws, { name: 'Versioned Co' });
  const body = { name: 'Versioned Co', status: 'exited', row_version: '1', exit_date: '2026-01-31', exit_reason: 'Contract ended' };
  assert.equal((await client.post(`/tprm/clients/${ws}/third-parties/${id}`, body)).status, 302);
  const stale = await client.post(`/tprm/clients/${ws}/third-parties/${id}`, { ...body, name: 'Overwritten Co' });
  assert.equal(stale.status, 409);
  assert.match(stale.text, /Someone else changed this third party after you opened it/);
  assert.match(stale.text, /reload the page/);
  const missing = await client.post(`/tprm/clients/${ws}/third-parties/${id}`, { name: 'No Version Co', status: 'exited' });
  assert.equal(missing.status, 409, 'a missing row_version is stale too');
  const stored = await row(id);
  assert.equal(stored.name, 'Versioned Co');
  assert.equal(stored.row_version, 2);
  assert.equal(stored.next_due_date, null, 'an exited third party has no due date');
  assert.deepEqual((await chain(ws, id)).map(e => e.action), ['third_party.created', 'third_party.updated']);
});

test('saving an already-due third party on a later day keeps the date it became due', async () => {
  const ws = await tprmClient('Register Due Stability Client');
  const id = await addThirdParty(ws, { name: 'Long Overdue Co', client_label: 'Unmapped' });
  await db.prepare("UPDATE tp_third_parties SET next_due_date='2026-01-05' WHERE id=?").run(id);
  const unchanged = await client.post(`/tprm/clients/${ws}/third-parties/${id}`, { name: 'Long Overdue Co', status: 'in_use', client_label: 'Unmapped', row_version: '1' });
  assert.equal(unchanged.status, 302);
  assert.match(decodeURIComponent(unchanged.location), /No changes to save/);
  let stored = await row(id);
  assert.equal(stored.next_due_date, '2026-01-05');
  assert.equal(stored.row_version, 1, 'an unchanged save is not a change');
  assert.deepEqual((await chain(ws, id)).map(e => e.action), ['third_party.created']);
  await client.post(`/tprm/clients/${ws}/third-parties/${id}`, { name: 'Long Overdue Co', category: 'IT', status: 'in_use', client_label: 'Unmapped', row_version: '1' });
  stored = await row(id);
  assert.equal(stored.next_due_date, '2026-01-05', 'an unrelated edit keeps the original due date');
  assert.deepEqual((await chain(ws, id))[1].after_state, { category: 'IT' });
});

test('services: add, edit and remove, each recorded in the third party\'s chain; stale versions refused', async () => {
  const ws = await tprmClient('Register Services Client');
  const id = await addThirdParty(ws, { name: 'Payroll Partner' });
  const add = await client.post(`/tprm/clients/${ws}/third-parties/${id}/services`, {
    description: 'Monthly payroll processing', data_access: 'Employee personal and bank data', hosting_countries: 'India',
    contract_start: '2025-04-01', contract_end: '2027-03-31', notice_period_days: '90', annual_spend: '1,20,000.50', sole_source: '1',
  });
  assert.equal(add.status, 302);
  const service = await db.prepare(`SELECT *, contract_start::text cs FROM tp_services WHERE workspace_id=? AND third_party_id=?`).get(ws, id);
  assert.equal(service.description, 'Monthly payroll processing');
  assert.equal(service.annual_spend, 120000.5);
  assert.equal(service.spend_currency, 'INR', 'no currency chosen and none used before: INR');
  assert.equal(service.sole_source, true);
  assert.equal(service.cs, '2025-04-01');

  const badDates = await client.post(`/tprm/clients/${ws}/third-parties/${id}/services`, {
    description: 'Backwards contract', contract_start: '2026-05-01', contract_end: '2026-01-01',
  });
  assert.equal(badDates.status, 400);
  assert.match(badDates.text, /Contract end cannot be before contract start/);

  const editPage = await client.get(`/tprm/clients/${ws}/third-parties/${id}/services/${service.id}/edit`);
  assert.equal(editPage.status, 200);
  assert.match(editPage.text, /Monthly payroll processing/);
  const edited = await client.post(`/tprm/clients/${ws}/third-parties/${id}/services/${service.id}`, {
    description: 'Monthly payroll and reimbursements', notice_period_days: '60', row_version: '1',
  });
  assert.equal(edited.status, 302);
  const stale = await client.post(`/tprm/clients/${ws}/third-parties/${id}/services/${service.id}`, { description: 'Stale', row_version: '1' });
  assert.equal(stale.status, 409);
  assert.match(stale.text, /Someone else changed this service/);
  const staleRemove = await client.post(`/tprm/clients/${ws}/third-parties/${id}/services/${service.id}/remove`, { row_version: '1' });
  assert.equal(staleRemove.status, 409);

  const detail = await client.get(`/tprm/clients/${ws}/third-parties/${id}?tab=services`);
  assert.match(detail.text, new RegExp(`data-tprm-service="${service.id}"`));
  assert.match(detail.text, /Monthly payroll and reimbursements/);

  const removed = await client.post(`/tprm/clients/${ws}/third-parties/${id}/services/${service.id}/remove`, { row_version: '2' });
  assert.equal(removed.status, 302);
  assert.equal(await count('SELECT COUNT(*) c FROM tp_services WHERE workspace_id=?', ws), 0);

  const history = await chain(ws, id);
  assert.deepEqual(history.map(e => e.action), ['third_party.created', 'service.added', 'service.updated', 'service.removed']);
  assert.equal(history[1].after_state.service_id, service.id);
  assert.deepEqual(history[2].after_state, { service_id: service.id, description: 'Monthly payroll and reimbursements', data_access: null,
    hosting_countries: null, contract_start: null, contract_end: null, notice_period_days: 60, sole_source: false });
  assert.equal(history[3].before_state.description, 'Monthly payroll and reimbursements');
  assert.deepEqual(await events.verifyChains(db, ws), []);
});

test('isolation: another client\'s or firm\'s records are a 404; composite keys block cross-client links', async () => {
  const mine = await tprmClient('Isolation Mine Client');
  const sibling = await tprmClient('Isolation Sibling Client');
  const otherFirm = Number((await db.prepare("INSERT INTO firms (name) VALUES ('Register Other Firm')").run()).lastInsertRowid);
  const foreign = await tprmClient('Isolation Foreign Client', { firm: otherFirm });
  const mineTp = await addThirdParty(mine, { name: 'Mine Co' });
  const siblingTp = await addThirdParty(sibling, { name: 'Sibling Co' });
  const foreignTp = Number((await db.prepare('INSERT INTO tp_third_parties (workspace_id, name) VALUES (?, ?)').run(foreign, 'Foreign Co')).lastInsertRowid);
  const siblingService = Number((await db.prepare('INSERT INTO tp_services (workspace_id, third_party_id, description) VALUES (?, ?, ?)')
    .run(sibling, siblingTp, 'Sibling service')).lastInsertRowid);

  for (const path of [`/tprm/clients/${mine}/third-parties/${siblingTp}`, `/tprm/clients/${mine}/third-parties/${siblingTp}/edit`,
    `/tprm/clients/${mine}/third-parties/${foreignTp}`, `/tprm/clients/${foreign}`, `/tprm/clients/${foreign}/third-parties/${foreignTp}`,
    `/tprm/clients/${foreign}/import`, `/tprm/clients/${foreign}/settings`, `/tprm/clients/${foreign}/third-parties/new`,
    `/tprm/clients/${mine}/third-parties/${mineTp}/services/${siblingService}/edit`,
    `/tprm/clients/${sibling}/third-parties/${mineTp}`]) {
    assert.equal((await client.get(path)).status, 404, `${path} is a 404`);
  }
  assert.equal((await client.post(`/tprm/clients/${mine}/third-parties/${siblingTp}`, { name: 'Hijack', status: 'exited', row_version: '1' })).status, 404);
  assert.equal((await client.post(`/tprm/clients/${mine}/third-parties/${siblingTp}/services`, { description: 'Hijack' })).status, 404);
  assert.equal((await client.post(`/tprm/clients/${mine}/third-parties/${mineTp}/services/${siblingService}/remove`, { row_version: '1' })).status, 404);
  assert.equal((await client.post(`/tprm/clients/${foreign}/third-parties`, { name: 'Foreign add', status: 'in_use' })).status, 404);
  assert.equal((await row(siblingTp)).name, 'Sibling Co');
  assert.equal(await count('SELECT COUNT(*) c FROM tp_services WHERE id=?', siblingService), 1);

  await assert.rejects(db.prepare('INSERT INTO tp_services (workspace_id, third_party_id, description) VALUES (?, ?, ?)').run(mine, siblingTp, 'Cross link'),
    /foreign key/, 'a service cannot link to another client\'s third party');
  await assert.rejects(db.prepare('UPDATE tp_services SET workspace_id=? WHERE id=?').run(mine, siblingService), /foreign key/);
  await assert.rejects(events.appendEvent(db, { workspaceId: mine, thirdPartyId: siblingTp, actorId: managerId, action: 'third_party.updated' }),
    /foreign key/, 'an event cannot sit in another client\'s third-party chain');

  const list = await client.get(`/tprm/clients/${mine}`);
  assert.doesNotMatch(list.text, /Sibling Co|Foreign Co/);
});

test('client users never reach the register, import or settings', async () => {
  const ws = await tprmClient('Register Client User Client');
  const id = await addThirdParty(ws, { name: 'Hidden From Client Co' });
  const clientUser = await makeUser('register-client-owner@test.local', { type: 'client', workspaceId: ws, memberRole: 'client_owner' });
  const session = await signIn(clientUser.email, clientUser.password);
  try {
    for (const path of [`/tprm/clients/${ws}`, `/tprm/clients/${ws}?view=due`, `/tprm/clients/${ws}/third-parties/${id}`,
      `/tprm/clients/${ws}/third-parties/new`, `/tprm/clients/${ws}/import`, `/tprm/clients/${ws}/import/template`, `/tprm/clients/${ws}/settings`]) {
      const res = await session.get(path);
      assert.equal(res.status, 404, `${path} is a 404 for a client user`);
      assert.doesNotMatch(res.text, /Hidden From Client Co/);
    }
    const post = await session.post(`/tprm/clients/${ws}/third-parties`, { name: 'Client added', status: 'in_use' });
    assert.equal(post.status, 404);
    const preview = await previewCsv(ws, 'name,status\nClient Import,in_use\n', { session });
    assert.equal(preview.status, 404);
  } finally {
    await session.close();
  }
  assert.equal(await count('SELECT COUNT(*) c FROM tp_third_parties WHERE workspace_id=?', ws), 1);
});

test('CSRF is required on every register, settings and import form', async () => {
  const ws = await tprmClient('Register CSRF Client');
  const id = await addThirdParty(ws, { name: 'CSRF Co' });
  const forged = { _csrf: 'f'.repeat(64) };
  for (const [path, body] of [
    [`/tprm/clients/${ws}/third-parties`, { name: 'Forged', status: 'in_use' }],
    [`/tprm/clients/${ws}/third-parties/${id}`, { name: 'Forged', status: 'in_use', row_version: '1' }],
    [`/tprm/clients/${ws}/third-parties/${id}/services`, { description: 'Forged' }],
    [`/tprm/clients/${ws}/settings`, { label: 'Tier 1', tier: 'critical', row_version: '1' }],
    [`/tprm/clients/${ws}/import/commit`, { batch_id: '1', csv: 'name,status\nX,in_use' }],
  ]) {
    assert.equal((await client.post(path, body, { csrf: false })).status, 403, `${path} without a token`);
    assert.equal((await client.post(path, { ...body, ...forged }, { csrf: false })).status, 403, `${path} with a forged token`);
  }
  const preview = await previewCsv(ws, 'name,status\nNo Token Co,in_use\n', { token: null });
  assert.equal(preview.status, 403, 'the multipart preview checks the token too');
  assert.equal(await count('SELECT COUNT(*) c FROM tp_third_parties WHERE workspace_id=?', ws), 1);
  assert.equal(await count('SELECT COUNT(*) c FROM tp_import_batches WHERE workspace_id=?', ws), 0);
  const page = await client.get(`/tprm/clients/${ws}/third-parties/${id}`);
  assert.match(page.text, /name="_csrf" value="[a-f0-9]{64}"/);
});

test('placement: label mapping, interval overrides and due-date rules', () => {
  const map = { 'Tier 1': 'critical', 'Important': 'high', 'Tier 3': 'low' };
  const firm = { critical: 12, high: 12, medium: 24, low: 36 };
  const intervals = placement.intervalsFor({ interval_months_high: 6 }, firm);
  assert.deepEqual(intervals, { critical: 12, high: 6, medium: 24, low: 36 }, 'an override replaces the firm interval for its tier only');
  assert.equal(placement.FIRM_DEFAULT_INTERVAL_MONTHS, undefined, 'no firm default constant: the criticality model owns the intervals');
  assert.throws(() => placement.intervalsFor({}, null), /No firm interval/, 'the firm intervals are required');
  assert.equal(placement.tierForLabel(map, '  tier   1 '), 'critical', 'case and spaces are ignored');
  assert.equal(placement.tierForLabel(map, 'Tier 2'), null);
  assert.equal(placement.addMonths('2026-01-31', 1), '2026-02-28', 'month ends are clamped');
  assert.equal(placement.addMonths('2024-02-29', 12), '2025-02-28');
  assert.equal(placement.addMonths('2025-11-21', 12), '2026-11-21');

  const today = '2026-11-21';
  const place = (o) => placement.provisionalPlacement({ status: 'in_use', labelMap: map, intervals, today, ...o });
  assert.deepEqual(place({ clientLabel: 'Tier 3', lastAssessmentDate: '2025-01-10' }),
    { tier: 'low', tierSource: 'provisional_from_client_label', nextDueDate: '2028-01-10', tierNeeded: false, labelUnmapped: false });
  assert.equal(place({ clientLabel: 'Important', lastAssessmentDate: '2026-08-01' }).nextDueDate, '2027-02-01', 'the client override (6 months) applies');
  assert.equal(place({ clientLabel: 'Tier 1', lastAssessmentDate: '2025-06-30' }).nextDueDate, '2026-06-30', 'a lapsed review keeps its real due date');
  assert.equal(place({ clientLabel: 'Tier 1', lastAssessmentDate: '2025-11-21' }).nextDueDate, today, 'due exactly today');
  assert.equal(place({ clientLabel: 'Tier 1' }).nextDueDate, null, 'never assessed -> no date, not assessed yet');
  const unmapped = place({ clientLabel: 'Gold', lastAssessmentDate: '2026-10-01' });
  assert.deepEqual([unmapped.tier, unmapped.tierNeeded, unmapped.labelUnmapped, unmapped.nextDueDate], [null, true, true, null],
    'an unmapped label -> tier needed and no date until the tier is set');
  assert.equal(place({ clientLabel: 'Tier 3', designatedCritical: true, lastAssessmentDate: '2026-10-01' }).tier, 'critical',
    'the client designation raises the provisional tier to Critical');
  assert.equal(place({ status: 'proposed', clientLabel: 'Tier 1' }).nextDueDate, null, 'a proposed third party has no reassessment due date');
  assert.equal(place({ status: 'exited', clientLabel: 'Tier 1' }).nextDueDate, null);
});

test('client settings: label mapping and intervals drive the provisional tier and due date; manager only; stale version refused', async () => {
  const ws = await tprmClient('Register Settings Client');
  const page = await client.get(`/tprm/clients/${ws}/settings`);
  assert.equal(page.status, 200);
  assert.match(page.text, /data-tprm-label-map/);
  assert.match(page.text, /Firm default 36 months/);

  const invalid = await client.post(`/tprm/clients/${ws}/settings`, {
    label: ['Tier 1', 'tier 1', 'Orphan'], tier: ['critical', 'high', ''], interval_months_low: '0', row_version: '1',
  });
  assert.equal(invalid.status, 400);
  assert.match(invalid.text, /listed twice/);
  assert.match(invalid.text, /Choose a tier for the label &#34;Orphan&#34;|Choose a tier for the label "Orphan"/);
  assert.match(invalid.text, /Low interval must be a whole number of months from 1 to 120/);

  const saved = await client.post(`/tprm/clients/${ws}/settings`, {
    label: ['Tier 1', 'Tier 2', '', ''], tier: ['critical', 'medium', '', ''], interval_months_medium: '6', row_version: '1',
  });
  assert.equal(saved.status, 302);
  const settings = await db.prepare('SELECT label_tier_map, interval_months_medium, row_version FROM tp_client_settings WHERE workspace_id=?').get(ws);
  assert.deepEqual(settings.label_tier_map, { 'Tier 1': 'critical', 'Tier 2': 'medium' });
  assert.equal(settings.interval_months_medium, 6);
  assert.equal(settings.row_version, 2);
  assert.ok(await db.prepare(`SELECT 1 FROM audit_log WHERE action='tprm_client_settings_updated' AND workspace_id=?`).get(ws));

  const stale = await client.post(`/tprm/clients/${ws}/settings`, { label: 'Tier 1', tier: 'low', row_version: '1' });
  assert.equal(stale.status, 409);
  assert.match(stale.text, /Someone else changed these settings/);

  const lastDate = '2026-10-15';
  const id = await addThirdParty(ws, { name: 'Mapped Co', client_label: 'tier 2', last_assessment_date: lastDate });
  let stored = await row(id);
  assert.equal(stored.current_tier, 'medium');
  assert.equal(stored.tier_source, 'provisional_from_client_label');
  const expected = placement.addMonths(lastDate, 6);
  const now = await today(ws);
  assert.equal(stored.next_due_date, expected > now ? expected : now, 'last assessment + the client\'s Medium interval');
  const designated = await addThirdParty(ws, { name: 'Designated Co', client_label: 'Tier 2', client_designated_critical: '1' });
  stored = await row(designated);
  assert.equal(stored.current_tier, 'critical');
  assert.equal(stored.client_designated_critical, true);

  const consultant = await makeUser('register-consultant@test.local', { role: 'consultant', workspaceId: ws });
  const session = await signIn(consultant.email, consultant.password);
  try {
    assert.equal((await session.get(`/tprm/clients/${ws}`)).status, 200, 'a consultant works on the register');
    assert.doesNotMatch((await session.get(`/tprm/clients/${ws}`)).text, new RegExp(`href="/tprm/clients/${ws}/settings"`));
    assert.equal((await session.get(`/tprm/clients/${ws}/settings`)).status, 403);
    assert.equal((await session.post(`/tprm/clients/${ws}/settings`, { label: 'Tier 1', tier: 'low', row_version: '2' })).status, 403);
    assert.equal(await addThirdParty(ws, { name: 'Consultant Co' }, session) > 0, true, 'tp.manage lets a consultant add third parties');
  } finally {
    await session.close();
  }
  assert.equal((await db.prepare('SELECT row_version FROM tp_client_settings WHERE workspace_id=?').get(ws)).row_version, 2);
});

test('register filters, sorting and the old "Due for reassessment" address', async () => {
  const ws = await tprmClient('Register Filter Client');
  await client.post(`/tprm/clients/${ws}/settings`, { label: ['Gold', 'Bronze'], tier: ['high', 'low'], row_version: '1' });
  const now = await today(ws);
  const recent = placement.addMonths(now, -1);
  const dueNoDate = await addThirdParty(ws, { name: 'Due No Date', client_label: 'Gold' });
  const overdue = await addThirdParty(ws, { name: 'Overdue Co', client_label: 'Gold', last_assessment_date: placement.addMonths(now, -13) });
  const notDue = await addThirdParty(ws, { name: 'Recent Co', client_label: 'Bronze', last_assessment_date: recent });
  const proposed = await addThirdParty(ws, { name: 'Proposed Co', status: 'proposed', client_label: 'Gold' });
  const exited = await addThirdParty(ws, { name: 'Exited Co', status: 'exited' });
  const ids = html => [...html.matchAll(/data-tprm-row="(\d+)"/g)].map(m => Number(m[1]));

  for (const old of ['?view=due', '?due=due', '?due=upcoming']) {
    const moved = await client.get(`/tprm/clients/${ws}${old}`);
    assert.equal(moved.status, 302, old);
    assert.equal(moved.location, `/tprm/clients/${ws}/reassessments`, old);
  }
  const due = await client.get(`/tprm/clients/${ws}/reassessments`);
  assert.equal(due.status, 200);
  const needs = [...due.text.matchAll(/data-tprm-reassess-row="(\d+)" data-tprm-reassess-group="needs"/g)].map(m => Number(m[1]));
  assert.deepEqual(needs.sort(), [dueNoDate, overdue].sort(), 'in use, due today or earlier, or no date');
  assert.match(due.text, /data-tprm-reassess-row="\d+" data-tprm-reassess-group="coming"/);

  const register = await client.get(`/tprm/clients/${ws}`);
  assert.deepEqual(ids(register.text).sort(), [dueNoDate, overdue, notDue, proposed].sort(), 'ended third parties are hidden by default');
  assert.match(register.text, /data-tprm-exited-hidden>1 ended third party not shown/);
  assert.match(register.text, /<option value="" selected>In use and not yet<\/option>/);
  for (const [q, want] of [['status=all', [dueNoDate, overdue, notDue, proposed, exited]], ['use=all', [dueNoDate, overdue, notDue, proposed, exited]],
    ['status=proposed', [proposed]], ['use=proposed', [proposed]], ['use=exited', [exited]], ['tier=low', [notDue]], ['tier=none', []],
    ['tier=none&use=all', [exited]], ['use=in_use&tier=high', [dueNoDate, overdue]], ["status=bogus'--", [dueNoDate, overdue, notDue, proposed]],
    ['q=overdue', [overdue]], ['q=Bronze', [notDue]], [`q=${encodeURIComponent('100%_')}`, []], ['stage=not_started', [dueNoDate, overdue, notDue, proposed]],
    ['stage=decided', []], ['lead=none', [dueNoDate, overdue, notDue, proposed]]]) {
    assert.deepEqual(ids((await client.get(`/tprm/clients/${ws}?${q}`)).text).sort(), want.sort(), q);
  }
  assert.deepEqual(ids((await client.get(`/tprm/clients/${ws}?sort=name&dir=desc`)).text), [notDue, proposed, overdue, dueNoDate], 'sorted by name, descending');
  assert.deepEqual(ids((await client.get(`/tprm/clients/${ws}?sort=tier`)).text).slice(-1), [notDue], 'Low last');
  assert.equal(ids((await client.get(`/tprm/clients/${ws}?sort=bogus;drop`)).text).length, 4, 'an unknown sort column is ignored');
  const sorted = (await client.get(`/tprm/clients/${ws}?sort=name&dir=asc&q=co`)).text;
  assert.match(sorted, /aria-sort="ascending" data-tprm-sort="name"/);
  assert.match(sorted, /data-tprm-sorted-by>Sorted by third party, A to Z</);
  assert.match(sorted, /name="q" value="co"/);
  assert.match(sorted, /data-tprm-list-count data-tprm-total="3">Showing 1 to 3 of 3/);
  assert.match(register.text, /data-tprm-sorted-by>Sorted by next date, soonest first</);
});

test('changing the label mapping or intervals recalculates third parties not yet assessed, never assessed ones', async () => {
  const ws = await tprmClient('Register Recalculation Client');
  let res = await client.post(`/tprm/clients/${ws}/settings`, { label: ['Gold'], tier: ['high'], row_version: '1' });
  assert.equal(res.status, 302);
  assert.match(decodeURIComponent(res.location), /Settings saved · 0 third parties not yet assessed have a new criticality or due date/);
  const now = await today(ws);
  const last = placement.addMonths(now, -1);
  const gold = await addThirdParty(ws, { name: 'Gold Co', client_label: 'Gold', last_assessment_date: last });
  const silver = await addThirdParty(ws, { name: 'Silver Co', client_label: 'Silver', last_assessment_date: last });
  const assessed = await addThirdParty(ws, { name: 'Assessed Co', client_label: 'Gold', last_assessment_date: last });
  const proposed = await addThirdParty(ws, { name: 'Proposed Gold Co', status: 'proposed', client_label: 'Gold' });
  await db.prepare(`UPDATE tp_third_parties SET tier_source='assessed', current_tier='critical', next_due_date='2030-01-01' WHERE id=?`).run(assessed);
  assert.deepEqual([(await row(gold)).current_tier, (await row(silver)).current_tier], ['high', null]);
  const assessedBefore = await row(assessed);
  const eventsBefore = (await chain(ws, assessed)).length;

  res = await client.post(`/tprm/clients/${ws}/settings`, {
    label: ['Gold', 'Silver'], tier: ['low', 'medium'], interval_months_low: '2', row_version: '2',
  });
  assert.equal(res.status, 302);
  assert.match(decodeURIComponent(res.location), /Settings saved · 3 third parties not yet assessed have a new criticality or due date/,
    'the count updated is shown after saving');

  const g = await row(gold);
  assert.deepEqual([g.current_tier, g.tier_source, g.next_due_date], ['low', 'provisional_from_client_label', placement.addMonths(last, 2)],
    'the new mapping and the new Low override');
  const sv = await row(silver);
  assert.deepEqual([sv.current_tier, sv.tier_source], ['medium', 'provisional_from_client_label'], 'a newly mapped label gets its tier');
  const p = await row(proposed);
  assert.deepEqual([p.current_tier, p.next_due_date], ['low', null], 'a proposed third party gets the tier but still no due date');
  const a = await row(assessed);
  assert.deepEqual([a.current_tier, a.tier_source, a.next_due_date, a.row_version],
    [assessedBefore.current_tier, 'assessed', assessedBefore.next_due_date, assessedBefore.row_version], 'an assessed third party is untouched');
  assert.equal((await chain(ws, assessed)).length, eventsBefore, 'and gets no event');

  const goldChain = await chain(ws, gold);
  const event = goldChain[goldChain.length - 1];
  assert.equal(event.action, 'third_party.placement_recalculated');
  assert.equal(event.before_state.reason, 'client_settings_changed');
  assert.equal(event.before_state.current_tier, 'high');
  assert.equal(event.after_state.current_tier, 'low');
  assert.equal(event.after_state.next_due_date, placement.addMonths(last, 2));
  assert.equal((await chain(ws, silver)).slice(-1)[0].action, 'third_party.placement_recalculated');
  const page = await client.get(`/tprm/clients/${ws}/third-parties/${gold}?tab=history`);
  assert.match(page.text, /The criticality and next review date were worked out again after the client settings changed/,
    'the history names the recalculation and the fields it changed');
  assert.deepEqual(await events.verifyChains(db, ws), [], 'the event chains still verify');

  res = await client.post(`/tprm/clients/${ws}/settings`, {
    label: ['Gold', 'Silver', 'Unused'], tier: ['low', 'medium', 'high'], interval_months_low: '2', row_version: '3',
  });
  assert.match(decodeURIComponent(res.location), /Settings saved · 0 third parties/, 'a change that moves nobody updates nobody');
});

test('CSV import: template, preview with mapped tiers and due dates, one commit, idempotent', async () => {
  const ws = await tprmClient('Import Happy Client');
  await client.post(`/tprm/clients/${ws}/settings`, { label: ['Tier 1', 'Tier 3'], tier: ['critical', 'low'], row_version: '1' });
  const existing = await addThirdParty(ws, { name: 'Already Here Ltd' });
  const now = await today(ws);

  const template = await client.get(`/tprm/clients/${ws}/import/template`);
  assert.equal(template.status, 200);
  assert.match(template.headers['content-type'], /text\/csv/);
  assert.match(template.headers['content-disposition'], /third_parties_template\.csv/);
  assert.match(template.text, /^name,status,last_assessment_date,client_label,/);

  const recent = placement.addMonths(now, -2);
  const csv = '﻿Name,Status,Last Assessment Date,Client Label,Category,Notes\r\n'
    + 'Core Banking Co,in use,2024-03-01,Tier 1,Core banking,legacy\r\n'
    + `Office Snacks,In_Use,${recent},tier 3,Facilities,\r\n`
    + 'New Analytics,proposed,,Tier 1,,\r\n'
    + '"Comma, Quote ""Ltd""",in_use,,Gold,,\r\n'
    + 'Already Here Ltd,exited,,,,\r\n';
  const preview = await previewCsv(ws, csv);
  assert.equal(preview.status, 200);
  assert.match(preview.text, /data-tprm-import-ok="1"/);
  assert.match(preview.text, /Ignored columns: Notes/);
  assert.match(preview.text, /Criticality not set: the label (&#34;|")Gold(&#34;|") is not matched/);
  assert.match(preview.text, /A third party with this name is already in the register/);
  assert.match(preview.text, /data-tprm-import-row="2"(?:(?!<\/tr>)[^])*data-tprm-import-due="overdue">Due 1 Mar 2025, \d+ days overdue</, 'a lapsed review (Core Banking Co) shows its real due date as overdue');
  assert.match(preview.text, /data-tprm-import-row="5"(?:(?!<\/tr>)[^])*data-tprm-import-due="not_assessed">Not assessed yet</, 'in use, never assessed');
  assert.equal(await count('SELECT COUNT(*) c FROM tp_third_parties WHERE workspace_id=?', ws), 1, 'the preview saves no third party');
  const fields = commitFields(preview.text);

  const commit = await client.post(`/tprm/clients/${ws}/import/commit`, fields);
  assert.equal(commit.status, 302);
  assert.match(decodeURIComponent(commit.location), /Imported 4 third parties/);
  const rows = await db.prepare(`SELECT name, status, client_label, current_tier, tier_source, client_designated_critical,
      last_assessment_date::text AS last, next_due_date::text AS due, import_batch_id FROM tp_third_parties
    WHERE workspace_id=? AND import_batch_id IS NOT NULL ORDER BY id`).all(ws);
  assert.deepEqual(rows.map(r => [r.name, r.status, r.current_tier, r.due]), [
    ['Core Banking Co', 'in_use', 'critical', '2025-03-01'],
    ['Office Snacks', 'in_use', 'low', placement.addMonths(recent, 36)],
    ['New Analytics', 'proposed', 'critical', null],
    ['Comma, Quote "Ltd"', 'in_use', null, null],
  ]);
  assert.equal(rows[0].tier_source, 'provisional_from_client_label');
  assert.equal(rows[0].client_designated_critical, true, 'a label mapped to Critical records the client designation');
  assert.equal(rows[1].client_designated_critical, false);
  assert.equal(rows[0].last, '2024-03-01');
  const batch = await db.prepare('SELECT * FROM tp_import_batches WHERE id=?').get(Number(fields.batch_id));
  assert.equal(batch.status, 'committed');
  assert.equal(batch.imported_count, 4);
  assert.ok(rows.every(r => r.import_batch_id === batch.id));
  const imported = await db.prepare(`SELECT action, after_state FROM tp_events WHERE workspace_id=? AND action='third_party.imported' ORDER BY id`).all(ws);
  assert.equal(imported.length, 4, 'one event per imported third party');
  assert.equal(imported[0].after_state.import_batch_id, batch.id);
  assert.equal(imported[0].after_state.file_line, 2);
  assert.deepEqual(await events.verifyChains(db, ws), []);
  assert.ok(await db.prepare(`SELECT 1 FROM audit_log WHERE action='tprm_third_parties_imported' AND workspace_id=?`).get(ws));
  assert.equal(await count('SELECT COUNT(*) c FROM tp_third_parties WHERE workspace_id=?', ws), 5, 'duplicates are skipped by default');

  const again = await client.post(`/tprm/clients/${ws}/import/commit`, fields);
  assert.equal(again.status, 302);
  assert.match(decodeURIComponent(again.location), /already imported/);
  assert.equal(await count('SELECT COUNT(*) c FROM tp_third_parties WHERE workspace_id=?', ws), 5, 're-committing the same preview adds nothing');
  assert.equal(await count("SELECT COUNT(*) c FROM tp_events WHERE workspace_id=? AND action='third_party.imported'", ws), 4);

  const lfVersion = csv.replace(/^﻿/, '').replace(/\r\n/g, '\n');
  const repeat = await previewCsv(ws, lfVersion, { filename: 'same-file-again.csv' });
  assert.equal(repeat.status, 200);
  assert.match(repeat.text, /data-tprm-import-already/, 'the same content (any line endings) is recognised as already imported');
  assert.doesNotMatch(repeat.text, /data-tprm-import-commit/);

  const register = await client.get(`/tprm/clients/${ws}`);
  assert.match(register.text, /Core Banking Co/);
  assert.match(register.text, /Comma, Quote &#34;Ltd&#34;|Comma, Quote "Ltd"/);
});

test('CSV import: a second preview of the same file cannot import it twice', async () => {
  const ws = await tprmClient('Import Double Preview Client');
  const csv = 'name,status\nTwin Preview Co,in_use\n';
  const first = commitFields((await previewCsv(ws, csv)).text);
  const second = commitFields((await previewCsv(ws, csv)).text);
  assert.notEqual(first.batch_id, second.batch_id);
  assert.equal((await client.post(`/tprm/clients/${ws}/import/commit`, first)).status, 302);
  const late = await client.post(`/tprm/clients/${ws}/import/commit`, second);
  assert.equal(late.status, 302);
  assert.match(decodeURIComponent(late.location), /already imported/);
  assert.equal(await count('SELECT COUNT(*) c FROM tp_third_parties WHERE workspace_id=?', ws), 1);
});

test('CSV import: text the pages display differently, such as an em dash, is imported exactly as in the file', async () => {
  const ws = await tprmClient('Import Em Dash Client');
  const csv = '\ufeff\ufeffname,status,category\r\nDash \u2014 Co,in_use,Cloud \u2014 hosting\r\nCaf\u00e9 \u201cQuotes\u201d \u2026,proposed,\r\n';
  const preview = await previewCsv(ws, csv);
  assert.equal(preview.status, 200);
  assert.doesNotMatch(preview.text, /<textarea name="csv"/);
  const commit = await client.post(`/tprm/clients/${ws}/import/commit`, commitFields(preview.text));
  assert.equal(commit.status, 302);
  assert.match(decodeURIComponent(commit.location), /Imported 2 third parties/);
  const rows = await db.prepare('SELECT name, category FROM tp_third_parties WHERE workspace_id=? ORDER BY id').all(ws);
  assert.deepEqual(rows.map(r => [r.name, r.category]), [['Dash \u2014 Co', 'Cloud \u2014 hosting'], ['Caf\u00e9 \u201cQuotes\u201d \u2026', null]]);
});

test('CSV import: a file changed after preview is rejected and nothing is imported', async () => {
  const ws = await tprmClient('Import Changed File Client');
  const preview = await previewCsv(ws, 'name,status\nOriginal Co,in_use\nSecond Co,proposed\n');
  const fields = commitFields(preview.text);
  const text = decoded(fields.csv_b64);
  const changed = await client.post(`/tprm/clients/${ws}/import/commit`, { ...fields, csv_b64: encoded(text.replace('Original Co', 'Swapped Co')) });
  assert.equal(changed.status, 409);
  assert.match(changed.text, /The file changed after it was previewed, so nothing was imported/);
  const appended = await client.post(`/tprm/clients/${ws}/import/commit`, { ...fields, csv_b64: encoded(text + '\nExtra Co,in_use') });
  assert.equal(appended.status, 409);
  const garbled = await client.post(`/tprm/clients/${ws}/import/commit`, { ...fields, csv_b64: '%%not-the-file%%' });
  assert.equal(garbled.status, 409);
  assert.equal(await count('SELECT COUNT(*) c FROM tp_third_parties WHERE workspace_id=?', ws), 0);
  assert.equal((await db.prepare('SELECT status FROM tp_import_batches WHERE id=?').get(Number(fields.batch_id))).status, 'previewed');
  const crlf = await client.post(`/tprm/clients/${ws}/import/commit`, { batch_id: fields.batch_id, csv: text.replace(/\n/g, '\r\n') });
  assert.equal(crlf.status, 302, 'a preview page opened before the encoded field still imports, and line endings rewritten by a browser are not a change');
  assert.equal(await count('SELECT COUNT(*) c FROM tp_third_parties WHERE workspace_id=?', ws), 2);

  const other = await tprmClient('Import Other Batch Client');
  const foreignBatch = await client.post(`/tprm/clients/${other}/import/commit`, fields);
  assert.equal(foreignBatch.status, 404, 'a batch of another client is a 404');
});

test('CSV import: one bad row blocks the whole file; missing columns and empty files are refused', async () => {
  const ws = await tprmClient('Import Bad Row Client');
  const bad = await previewCsv(ws, 'name,status,last_assessment_date,client_label\n'
    + 'Good One,in_use,2025-01-01,\n'
    + ',in_use,,\n'
    + 'Bad Status Co,active,,\n'
    + 'Bad Date Co,in_use,01/02/2025,\n'
    + 'Good Two,proposed,,\n');
  assert.equal(bad.status, 422);
  assert.match(bad.text, /data-tprm-import-blocked/);
  assert.match(bad.text, /3 rows have errors/);
  assert.match(bad.text, /data-tprm-import-row="3" data-tprm-row-state="error"/);
  assert.match(bad.text, /Name is required/);
  assert.match(bad.text, /Status must be Proposed, In use or Exited/);
  assert.match(bad.text, /Last assessment date must be a date written YYYY-MM-DD/);
  assert.match(bad.text, /data-tprm-import-row="2" data-tprm-row-state="warning"/, "a valid row with no label is only flagged: tier needed");
  assert.doesNotMatch(bad.text, /data-tprm-import-commit/, 'no commit is offered');

  const empty = await previewCsv(ws, 'name,status\n');
  assert.equal(empty.status, 422);
  assert.match(empty.text, /header row but no third parties/);
  const notCsv = await previewCsv(ws, 'name,status\nX,in_use\n', { filename: 'list.xlsx' });
  assert.equal(notCsv.status, 400, 'the upload validation refuses a non-CSV file');
  assert.equal(await count('SELECT COUNT(*) c FROM tp_third_parties WHERE workspace_id=?', ws), 0);
  assert.equal(await count('SELECT COUNT(*) c FROM tp_import_batches WHERE workspace_id=?', ws), 0, 'a file that cannot be imported records no preview');

  const noStatus = await previewCsv(ws, 'name,category\nNo Status Column Co,IT\n');
  assert.equal(noStatus.status, 200, 'a missing status column is not an error');
  assert.doesNotMatch(noStatus.text, /The file has no (&#34;|")status(&#34;|") column/);
  assert.match(noStatus.text, /data-tprm-import-status-default>The file has no status column, so every row is set to In use/);
  assert.match(noStatus.text, /<option value="in_use" selected>In use<\/option>/);
  assert.doesNotMatch(noStatus.text, /Use status column in file/);
  const asProposed = await client.post(`/tprm/clients/${ws}/import/preview`, { csv_b64: (noStatus.text.match(/name="csv_b64" value="([A-Za-z0-9_-]+)"/) || [])[1], filename: 'x.csv', default_status: 'proposed' });
  assert.equal(asProposed.status, 200);
  assert.match(asProposed.text, /every row is set to Not in use yet/);
  const noStatusDone = await client.post(`/tprm/clients/${ws}/import/commit`, commitFields(asProposed.text));
  assert.equal(noStatusDone.status, 302);
  assert.equal((await db.prepare("SELECT status FROM tp_third_parties WHERE workspace_id=? AND name='No Status Column Co'").get(ws)).status, 'proposed');

  const forged = await client.post(`/tprm/clients/${ws}/import/commit`, { batch_id: '999999999', csv: 'name,status\nX,in_use' });
  assert.equal(forged.status, 404);
});

test('CSV import commit is atomic: a failure on any row leaves nothing behind', async () => {
  const ws = await tprmClient('Import Atomic Client');
  const preview = await previewCsv(ws, 'name,status\nFirst Fine Co,in_use\nExplode Ltd,in_use\nThird Fine Co,proposed\n');
  const fields = commitFields(preview.text);
  await db.exec(`CREATE OR REPLACE FUNCTION tp_test_explode_fn() RETURNS trigger LANGUAGE plpgsql AS $fn$
    BEGIN IF NEW.name = 'Explode Ltd' THEN RAISE EXCEPTION 'simulated failure on one row'; END IF; RETURN NEW; END; $fn$`);
  await db.exec('CREATE TRIGGER tp_test_explode BEFORE INSERT ON tp_third_parties FOR EACH ROW EXECUTE FUNCTION tp_test_explode_fn()');
  try {
    const failed = await client.post(`/tprm/clients/${ws}/import/commit`, fields);
    assert.equal(failed.status, 500);
  } finally {
    await db.exec('DROP TRIGGER tp_test_explode ON tp_third_parties');
    await db.exec('DROP FUNCTION tp_test_explode_fn()');
  }
  assert.equal(await count('SELECT COUNT(*) c FROM tp_third_parties WHERE workspace_id=?', ws), 0);
  assert.equal(await count('SELECT COUNT(*) c FROM tp_events WHERE workspace_id=?', ws), 0);
  assert.equal((await db.prepare('SELECT status FROM tp_import_batches WHERE id=?').get(Number(fields.batch_id))).status, 'previewed');

  const retry = await client.post(`/tprm/clients/${ws}/import/commit`, fields);
  assert.equal(retry.status, 302, 'the same preview commits once the fault is gone');
  assert.equal(await count('SELECT COUNT(*) c FROM tp_third_parties WHERE workspace_id=?', ws), 3);
});

test('a client with third-party risk and no ISO programme: the client menus open its third-party risk page, with the client setup page linked from Client settings', async () => {
  const ws = await tprmClient('Only Third Party Risk Client');
  const iso = Number((await db.prepare(`INSERT INTO workspaces (firm_id,client_name,frameworks,engagement_outcome)
    VALUES (?,?,'["iso27001"]','certification_support')`).run(firmId, 'ISO And Third Party Risk Client')).lastInsertRowid);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(iso);

  const page = (await client.get('/tprm')).text;
  assert.match(page, new RegExp(`href="/tprm/clients/${ws}"[^>]*>\\s*<span[^>]*></span>\\s*<span[^>]*>Only Third Party Risk Client`), 'Jump to a client opens the third-party risk page');
  assert.doesNotMatch(page, new RegExp(`href="/workspaces/${ws}"`));
  assert.match(page, new RegExp(`href="/workspaces/${iso}"`), 'a client with ISO still opens on its client overview');

  assert.equal((await client.get(`/tprm/clients/${ws}`)).status, 200);
  const settings = await client.get(`/tprm/clients/${ws}/settings`);
  assert.equal(settings.status, 200);
  assert.match(settings.text, new RegExp(`href="/workspaces/${ws}" data-tprm-client-setup`));
  assert.equal((await client.get(`/workspaces/${ws}`)).status, 200, 'the client setup page opens the services page, where ISO can be switched on');
  assert.doesNotMatch((await client.get(`/tprm/clients/${iso}/settings`)).text, /data-tprm-client-setup/);
  const consultant = await makeUser('register-setup-consultant@test.local', { role: 'consultant', workspaceId: ws });
  const session = await signIn(consultant.email, consultant.password);
  try {
    assert.match((await session.get(`/tprm/clients/${ws}`)).text, new RegExp(`href="/workspaces/${ws}" data-tprm-client-setup>Client setup page<`), 'someone without Client settings still reaches it');
  } finally {
    await session.close();
  }
});

test('a lapsed supplier keeps its real due date and counts as overdue; a never-assessed one has no invented date', async () => {
  const ws = await tprmClient('Register True Due Client');
  await client.post(`/tprm/clients/${ws}/settings`, { label: ['Tier 1'], tier: ['critical'], row_version: '1' });
  const now = await today(ws);
  const lastAssessed = placement.addMonths(now, -22);
  const lapsed = await addThirdParty(ws, { name: 'Lapsed Payments', client_label: 'Tier 1', last_assessment_date: lastAssessed });
  const fresh = await addThirdParty(ws, { name: 'Never Assessed Co', client_label: 'Tier 1' });
  assert.equal((await row(lapsed)).next_due_date, placement.addMonths(lastAssessed, 12), 'last assessed plus the Critical interval, in the past');
  assert.equal((await row(fresh)).next_due_date, null);

  const register = await client.get(`/tprm/clients/${ws}`);
  const rowOf = id => (register.text.match(new RegExp(`<tr data-tprm-row="${id}"[\\s\\S]*?</tr>`)) || [''])[0];
  assert.match(rowOf(lapsed), /<span class="fh-late">[^<]+<\/span><span class="fh-s">reassessment was due<\/span>/, 'the lapsed supplier shows its date as late');
  assert.match(rowOf(fresh), /data-tprm-next="">-<span class="fh-s">none<\/span>/, 'the never-assessed one has no invented date');
  const party = await client.get(`/tprm/clients/${ws}/third-parties/${lapsed}`);
  assert.match(party.text, /data-tprm-due-state="overdue">Due [^<]*, \d+ days overdue</);
  assert.doesNotMatch(party.text, /Due today/);
  assert.match(party.text, /data-tprm-todo[\s\S]*?Reassessment due/, 'what needs doing prompts the reassessment');
  const never = await client.get(`/tprm/clients/${ws}/third-parties/${fresh}`);
  assert.match(never.text, /data-tprm-due-state="not_assessed">Not assessed yet</);
  assert.match(never.text, /data-tprm-todo[\s\S]*?Assess this third party/);

  const due = await client.get(`/tprm/due?client=${ws}`);
  assert.match(due.text, new RegExp(`data-tprm-due-bucket="overdue"(?:(?!data-tprm-due-bucket=)[^])*data-tprm-due-row="${lapsed}"`));
  assert.match(due.text, new RegExp(`data-tprm-due-bucket="no_date"(?:(?!data-tprm-due-bucket=)[^])*data-tprm-due-row="${fresh}"(?:(?!</tr>)[^])*Not assessed yet(?:(?!</tr>)[^])*Start assessment<`));
});

test('the data fix gives rows stamped "due today" on entry their real due date, and records why', async () => {
  const ws = await tprmClient('Register Stamped Due Client');
  await client.post(`/tprm/clients/${ws}/settings`, { label: ['Tier 1'], tier: ['critical'], row_version: '1' });
  const lapsed = await addThirdParty(ws, { name: 'Stamped Lapsed', client_label: 'Tier 1', last_assessment_date: '2024-01-15' });
  const never = await addThirdParty(ws, { name: 'Stamped Never', client_label: 'Tier 1' });
  const triggered = await addThirdParty(ws, { name: 'Stamped Triggered', client_label: 'Tier 1' });
  for (const id of [lapsed, never, triggered]) await db.prepare("UPDATE tp_third_parties SET next_due_date = '2026-11-26' WHERE id = ?").run(id);
  await db.prepare(`INSERT INTO tp_trigger_events (workspace_id, third_party_id, reason, previous_due_date, new_due_date, recorded_by)
    VALUES (?, ?, 'breach', NULL, '2026-11-26', ?)`).run(ws, triggered, managerId);
  const sql = require('fs').readFileSync(require('path').join(__dirname, '..', 'migrations', '159_tprm_true_due_dates.sql'), 'utf8');
  await db.exec(sql);
  assert.equal((await row(lapsed)).next_due_date, '2025-01-15');
  assert.equal((await row(never)).next_due_date, null);
  assert.equal((await row(triggered)).next_due_date, '2026-11-26', 'a date set by an early reassessment trigger is kept');
  const last = (await chain(ws, lapsed)).pop();
  assert.equal(last.action, 'third_party.due_date_corrected');
  assert.deepEqual(last.before_state, { next_due_date: '2026-11-26' });
  assert.deepEqual(await require('../lib/tprm/events').verifyChains(db, ws), []);
  const page = await client.get(`/tprm/clients/${ws}/third-parties/${lapsed}?tab=history`);
  assert.match(page.text, /The next review date was corrected to [^<]*: the last assessment date plus the review interval/);
  assert.doesNotMatch(page.text, /worked out again after the client settings changed/);
});

test('marking a supplier Exited asks for the exit date and reason and cancels its open assessment with a history entry', async () => {
  const ws = await tprmClient('Register Exit Client');
  const id = await addThirdParty(ws, { name: 'Swift Parcels' });
  const started = await client.post(`/tprm/clients/${ws}/third-parties/${id}/assessments`, {});
  assert.equal(started.status, 302);
  const open = await db.prepare("SELECT id FROM tp_assessments WHERE workspace_id=? AND third_party_id=? AND status NOT IN ('completed','cancelled')").get(ws, id);
  assert.ok(open);
  const form = await client.get(`/tprm/clients/${ws}/third-parties/${id}/edit`);
  assert.match(form.text, /data-tprm-exit-fields[\s\S]*name="exit_date"[\s\S]*name="exit_reason"/);
  const rv = String((await row(id)).row_version);
  const missing = await client.post(`/tprm/clients/${ws}/third-parties/${id}`, { name: 'Swift Parcels', status: 'exited', row_version: rv });
  assert.equal(missing.status, 400);
  assert.match(missing.text, /Give the exit date/);
  assert.match(missing.text, /Say why the client is leaving/);
  assert.equal((await row(id)).status, 'in_use', 'nothing is saved');
  const saved = await client.post(`/tprm/clients/${ws}/third-parties/${id}`, { name: 'Swift Parcels', status: 'exited', row_version: rv,
    exit_date: await today(ws), exit_reason: 'Moved couriers to a national carrier' });
  assert.equal(saved.status, 302);
  assert.match(decodeURIComponent(saved.location), /marked exited and its open assessment cancelled/);
  const stored = await row(id);
  assert.deepEqual([stored.status, stored.exit_reason], ['exited', 'Moved couriers to a national carrier']);
  const a = await db.prepare('SELECT status, cancel_reason FROM tp_assessments WHERE id=?').get(open.id);
  assert.equal(a.status, 'cancelled');
  assert.match(a.cancel_reason, /The third party exited: Moved couriers/);
  const history = await client.get(`/tprm/clients/${ws}/third-parties/${id}/assessments/${open.id}?step=history`);
  assert.match(history.text, /cancelled the assessment: The third party exited: Moved couriers to a national carrier/);
  const page = await client.get(`/tprm/clients/${ws}/third-parties/${id}`);
  assert.match(page.text, /data-tprm-position>Now: <b>exited<\/b> on [^<]*: Moved couriers to a national carrier\./);
  assert.doesNotMatch(page.text, /data-tprm-open-assessment/);
});

test('annual spend has a currency, defaulting to the one the firm last used or INR, with grouping that suits the currency', async () => {
  const fmt = require('../lib/tprm/format');
  assert.equal(fmt.money(1200000, 'INR'), '₹12,00,000');
  assert.equal(fmt.money(1200000, 'GBP'), '£1,200,000');
  assert.match(fmt.money(48000.5, 'USD'), /\$48,000\.5$/);
  const ws = await tprmClient('Register Currency Client');
  const id = await addThirdParty(ws, { name: 'Harbour Cleaning' });
  const svcOf = async desc => db.prepare('SELECT annual_spend, spend_currency FROM tp_services WHERE workspace_id=? AND third_party_id=? AND description=?').get(ws, id, desc);
  const firmDefault = await require('../lib/tprm/register').defaultCurrency(db, firmId);
  assert.equal((await client.post(`/tprm/clients/${ws}/third-parties/${id}/services`, { description: 'Office cleaning', annual_spend: '£48,000' })).status, 302);
  assert.deepEqual(await svcOf('Office cleaning'), { annual_spend: 48000, spend_currency: 'GBP' }, 'a pound sign is understood, not refused');
  assert.equal((await client.post(`/tprm/clients/${ws}/third-parties/${id}/services`, { description: 'Window cleaning', annual_spend: '1,200,000', spend_currency: 'GBP' })).status, 302);
  assert.equal((await client.post(`/tprm/clients/${ws}/third-parties/${id}/services`, { description: 'Deep cleaning', annual_spend: '12,00,000' })).status, 302);
  assert.deepEqual(await svcOf('Deep cleaning'), { annual_spend: 1200000, spend_currency: 'GBP' }, 'no currency given: the one the firm last used');
  assert.notEqual(firmDefault, undefined);
  const page = await client.get(`/tprm/clients/${ws}/third-parties/${id}?tab=services`);
  assert.match(page.text, /Window cleaning/);
  assert.doesNotMatch(page.text, /£1,200,000|12,00,000|<th[^>]*>Annual spend/, 'no annual spend in the services list on the firm\'s supplier page');
  const form = await client.get(`/tprm/clients/${ws}/third-parties/new`);
  assert.doesNotMatch(form.text, /name="annual_spend"|name="spend_currency"|Annual spend/, 'no annual spend on the add form');
  assert.doesNotMatch((await client.get(`/tprm/clients/${ws}/third-parties/${id}?tab=services`)).text, /name="annual_spend"|Annual spend/, 'no annual spend on the services form');
  await db.prepare("UPDATE tp_services SET spend_currency = NULL, annual_spend = 4321000 WHERE workspace_id=? AND description='Deep cleaning'").run(ws);
  const legacy = await client.get(`/tprm/clients/${ws}/third-parties/${id}?tab=services`);
  assert.doesNotMatch(legacy.text, />43,21,000</, 'an amount saved before currencies is not shown on the supplier page either');
  const old = await db.prepare("SELECT id, row_version FROM tp_services WHERE workspace_id=? AND description='Deep cleaning'").get(ws);
  assert.equal((await client.post(`/tprm/clients/${ws}/third-parties/${id}/services/${old.id}`, {
    description: 'Deep cleaning, quarterly', annual_spend: '43,21,000', spend_currency: 'GBP', row_version: String(old.row_version) })).status, 302);
  assert.deepEqual(await svcOf('Deep cleaning, quarterly'), { annual_spend: 4321000, spend_currency: null }, 'editing another field does not stamp a currency on old spend');
  const bad = await client.post(`/tprm/clients/${ws}/third-parties/${id}/services`, { description: 'Bad', annual_spend: '10', spend_currency: 'XYZ' });
  assert.equal(bad.status, 400);
});

test('the add form: every field it shows is saved, errors keep what was typed, a duplicate asks first, no annual spend, no scripts needed', async () => {
  const ws = await tprmClient('Add Form Client');
  const form = await client.get(`/tprm/clients/${ws}/third-parties/new`);
  assert.equal(form.status, 200);
  assert.match(form.text, /data-tprm-add-form/);
  assert.match(form.text, /Add a third party to Add Form Client/);
  assert.match(form.text, /<form method="POST" action="\/tprm\/clients\/\d+\/third-parties"/, 'a plain form post, so it works with scripts off');
  assert.match(form.text, /name="status" value="proposed" checked/, 'Not in use yet is picked to start with');
  for (const name of ['name', 'status', 'description', 'data_access', 'hosting_countries', 'notice_period_days', 'contract_start', 'contract_end', 'sole_source',
    'legal_name', 'registration_number', 'website', 'category', 'country', 'client_label', 'primary_contact_name', 'primary_contact_email', 'last_assessment_date']) {
    assert.match(form.text, new RegExp(`name="${name}"`), name);
  }
  assert.doesNotMatch(form.text, /name="annual_spend"|Annual spend|spend_currency/);
  const body = form.text.slice(form.text.indexOf('data-tprm-add-form'));
  assert.doesNotMatch(body, /second person|>Proposed<|\btier\b/i, 'firm words only');
  assert.match(form.text, /href="\/tprm\/clients\/\d+\/import" data-tprm-add-import>Import a list</);

  const typed = { name: 'Orbit Payroll', status: 'in_use', description: '', hosting_countries: 'India', notice_period_days: 'ninety',
    primary_contact_email: 'not-an-email', category: 'Payroll', sole_source: '1', contract_start: '2026-01-01', first_service: '1' };
  const bad = await client.post(`/tprm/clients/${ws}/third-parties`, typed);
  assert.equal(bad.status, 400);
  assert.match(bad.text, /Nothing was added yet/);
  assert.match(bad.text, /Say what they do\./);
  assert.match(bad.text, /Their email is not a valid email address\./);
  assert.match(bad.text, /Notice period must be a whole number of days/);
  assert.match(bad.text, /id="tp-name" name="name"[^>]*value="Orbit Payroll"/);
  assert.match(bad.text, /name="status" value="in_use" checked/);
  assert.match(bad.text, /id="svc-host" name="hosting_countries"[^>]*value="India"/);
  assert.match(bad.text, /id="svc-notice" name="notice_period_days"[^>]*value="ninety"/);
  assert.match(bad.text, /id="tp-category" name="category"[^>]*value="Payroll"/);
  assert.match(bad.text, /name="sole_source" value="1" checked/);
  assert.match(bad.text, /id="svc-start" name="contract_start" type="date"[^>]*value="2026-01-01"/);
  assert.equal(await count('SELECT COUNT(*) c FROM tp_third_parties WHERE workspace_id=?', ws), 0, 'nothing saved');

  const full = { name: 'Orbit Payroll', status: 'in_use', first_service: '1', description: 'Monthly payroll for 240 staff',
    data_access: 'Employee names and bank details', hosting_countries: 'India, Singapore', notice_period_days: '90',
    contract_start: '2025-04-01', contract_end: '2028-03-31', sole_source: '1', legal_name: 'Orbit Payroll Pvt Ltd', registration_number: 'U72900',
    website: 'orbitpayroll.example', category: 'Payroll', country: 'India', client_label: 'Gold', primary_contact_name: 'Meera Shah',
    primary_contact_email: 'meera@orbit.example', last_assessment_date: '2025-06-30' };
  const made = await client.post(`/tprm/clients/${ws}/third-parties`, full);
  assert.equal(made.status, 302);
  const id = tpId(made.location);
  const t = await row(id);
  for (const k of ['name', 'status', 'legal_name', 'registration_number', 'website', 'category', 'country', 'client_label', 'primary_contact_name', 'primary_contact_email', 'last_assessment_date']) {
    assert.equal(String(t[k]), full[k], k);
  }
  const s = await db.prepare(`SELECT description, data_access, hosting_countries, notice_period_days, contract_start::text AS cs, contract_end::text AS ce,
    sole_source, annual_spend FROM tp_services WHERE workspace_id=? AND third_party_id=?`).get(ws, id);
  assert.deepEqual([s.description, s.data_access, s.hosting_countries, Number(s.notice_period_days), s.cs, s.ce, s.sole_source, s.annual_spend],
    [full.description, full.data_access, full.hosting_countries, 90, full.contract_start, full.contract_end, true, null]);
  assert.equal(await count("SELECT COUNT(*) c FROM tp_vendor_people WHERE workspace_id=? AND third_party_id=? AND role='main' AND email='meera@orbit.example'", ws, id), 1);

  const dup = await client.post(`/tprm/clients/${ws}/third-parties`, { ...full, name: ' orbit payroll ' });
  assert.equal(dup.status, 200);
  assert.match(dup.text, /data-tprm-duplicate-warning/);
  assert.match(dup.text, /Add Form Client already has a third party with this name/);
  assert.match(dup.text, /\(in use\)/);
  assert.match(dup.text, /name="confirm_duplicate" value="1"/);
  assert.match(dup.text, />Add it anyway</);
  assert.match(dup.text, /id="tp-legal" name="legal_name"[^>]*value="Orbit Payroll Pvt Ltd"/, 'the typed values stay');
  assert.equal(await count('SELECT COUNT(*) c FROM tp_third_parties WHERE workspace_id=?', ws), 1);
  const again = await client.post(`/tprm/clients/${ws}/third-parties`, { ...full, name: ' orbit payroll ', confirm_duplicate: '1' });
  assert.equal(again.status, 302);
  assert.equal(await count('SELECT COUNT(*) c FROM tp_third_parties WHERE workspace_id=?', ws), 2);
  const names = await client.get(`/tprm/clients/${ws}/third-parties/new`);
  assert.match(names.text, /data-tprm-add-names>\[\{"id":\d+,"name":"Orbit Payroll"\}/, 'names for the similar-name hint come with the page');
});

test('the add form can start the review straight away', async () => {
  const ws = await tprmClient('Add Start Client');
  const res = await client.post(`/tprm/clients/${ws}/third-parties`, { name: 'Start Now Co', status: 'proposed', first_service: '1', description: 'Cloud backup', start_review: '1' });
  assert.equal(res.status, 302);
  const id = tpId(res.location);
  assert.match(String(res.location), new RegExp(`/third-parties/${id}\\?tab=scoping`));
  assert.match(decodeURIComponent(String(res.location)), /and its review started/);
  assert.equal(await count("SELECT COUNT(*) c FROM tp_assessments WHERE workspace_id=? AND third_party_id=? AND status='scoping'", ws, id), 1);
  const plain = await client.post(`/tprm/clients/${ws}/third-parties`, { name: 'Later Co', status: 'proposed', first_service: '1', description: 'Printing' });
  assert.equal(await count('SELECT COUNT(*) c FROM tp_assessments WHERE workspace_id=? AND third_party_id=?', ws, tpId(plain.location)), 0, 'without the tick no review starts');
});

test('editing a service keeps the annual spend stored before, now that the form no longer shows it', async () => {
  const ws = await tprmClient('Spend Kept Client');
  const id = await addThirdParty(ws, { name: 'Spend Kept Co' });
  assert.equal((await client.post(`/tprm/clients/${ws}/third-parties/${id}/services`, { description: 'Hosting', annual_spend: '1200', spend_currency: 'GBP' })).status, 302);
  const svc = await db.prepare('SELECT id, row_version FROM tp_services WHERE workspace_id=? AND third_party_id=?').get(ws, id);
  const saved = await client.post(`/tprm/clients/${ws}/third-parties/${id}/services/${svc.id}`, { description: 'Hosting and backup', row_version: String(svc.row_version) });
  assert.equal(saved.status, 302);
  const after = await db.prepare('SELECT description, annual_spend, spend_currency FROM tp_services WHERE id=?').get(svc.id);
  assert.deepEqual([after.description, Number(after.annual_spend), after.spend_currency], ['Hosting and backup', 1200, 'GBP']);
  const history = await chain(ws, id);
  const last = history[history.length - 1];
  assert.equal(last.action, 'service.updated');
  assert.equal(last.after_state.annual_spend, undefined, 'the spend is not recorded as changed');
});

async function buildXlsx(rows) {
  const JSZip = require('jszip');
  const zip = new JSZip();
  const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const colName = idx => {
    let n = idx + 1;
    let out = '';
    while (n > 0) { const r = (n - 1) % 26; out = String.fromCharCode(65 + r) + out; n = Math.floor((n - 1) / 26); }
    return out;
  };
  const xmlRows = rows.map((cells, rIdx) => {
    const rNum = rIdx + 1;
    const xmlCells = (cells || []).map((val, cIdx) => {
      if (val == null || val === '') return '';
      const ref = `${colName(cIdx)}${rNum}`;
      return `<c r="${ref}" t="inlineStr"><is><t>${esc(val)}</t></is></c>`;
    }).filter(Boolean).join('');
    return `<row r="${rNum}">${xmlCells}</row>`;
  }).join('');
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>');
  zip.file('_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>');
  zip.file('xl/workbook.xml', '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Vendors" sheetId="1" r:id="rId1"/></sheets></workbook>');
  zip.file('xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>');
  zip.file('xl/worksheets/sheet1.xml', `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${xmlRows}</sheetData></worksheet>`);
  return await zip.generateAsync({ type: 'nodebuffer' });
}

function multipartBuffer(token, filename, contentBuffer, mimeType) {
  const boundary = '----tprmbin' + crypto.randomBytes(8).toString('hex');
  const head = Buffer.from(
    (token ? `--${boundary}\r\nContent-Disposition: form-data; name="_csrf"\r\n\r\n${token}\r\n` : '')
    + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mimeType}\r\n\r\n`,
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return { body: Buffer.concat([head, contentBuffer, tail]), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

test('Excel (.xlsx) import handles title rows, client column names, mixed dates, near-duplicates, contract end dates and lead selection', async () => {
  const ws = await tprmClient('Import Excel Client');
  const consultant = await makeUser('import-lead@test.local', { role: 'consultant', workspaceId: ws });
  const xlsx = await buildXlsx([
    ['Harbour Bank Vendor Master Pull'],
    [],
    ['Vendor', 'What they do for us', 'Contact', 'Contract end'],
    ['Ledgerline Payments Pvt Ltd', 'Card payment processing and UPI switch', 'Karthik Subramanian, karthik.s@ledgerline.test', '31-03-2028'],
    ['Kestrel Cloud Hosting LLP', 'Core banking hosting 24x7', 'Neha Joshi, neha.joshi@kestrelcloud.test', '2027/06/30'],
    ['LEDGERLINE PAYMENTS PVT. LTD.', 'card processing (duplicate entry from AP)', 'karthik.s@ledgerline.test', ''],
    ['Saffron Print Solutions', 'Prints account statements', 'accounts@saffronprint.test', '31 Dec 2026'],
    ['BrightDesk IT Services', 'IT helpdesk', '(contact not known)', '30-09-2027'],
    ['Verma & Associates', 'Legal counsel', 'r.verma@vermalaw.test', 'ongoing'],
    ['Nimbus Mail Pvt Ltd', 'Corporate email', 'support@nimbusmail.test', '15/08/2027'],
    ['Kestrel Cloud', 'Same as Kestrel Cloud Hosting', '', ''],
    ['Sunrise Stationery', 'Office stationery', 'orders@sunrise.test', 'n/a'],
  ]);

  await client.get(`/tprm/clients/${ws}/import`);
  const form = multipartBuffer(client.getCsrfToken(), 'vendors.xlsx', xlsx, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  const first = await client.post(`/tprm/clients/${ws}/import/preview`, form.body, { headers: form.headers, csrf: false });
  assert.equal(first.status, 200, 'no status column defaults every row to In use');
  assert.match(first.text, /data-tprm-import-header-row>Using row 3 as headers/);
  assert.match(first.text, /data-tprm-import-mapping/);
  const csvB64 = (first.text.match(/name="csv_b64" value="([A-Za-z0-9_-]+)"/) || [])[1];
  assert.ok(csvB64, 'encoded grid passed to remap step');

  const mapped = await client.post(`/tprm/clients/${ws}/import/preview`, {
    csv_b64: csvB64,
    filename: 'vendors.xlsx',
    header_row: '3',
    default_status: 'in_use',
    lead_id: String(consultant.id),
    'col[0]': 'name',
    'col[1]': 'service_description',
    'col[2]': 'primary_contact_name',
    'col[3]': 'contract_end',
  });
  assert.equal(mapped.status, 200);
  assert.match(mapped.text, /data-tprm-import-ok="1"/);
  assert.match(mapped.text, /data-tprm-import-row="4"[^>]*>[\s\S]*?Ledgerline Payments Pvt Ltd/);
  assert.match(mapped.text, /data-tprm-import-row="6"[^>]*>[\s\S]*?Likely duplicate of (&#34;|")Ledgerline Payments Pvt Ltd(&#34;|") on row 4/);
  assert.match(mapped.text, /data-tprm-import-row="11"[^>]*>[\s\S]*?Likely duplicate of (&#34;|")Kestrel Cloud Hosting LLP(&#34;|") on row 5/);

  const skipped = await client.post(`/tprm/clients/${ws}/import/preview`, {
    csv_b64: csvB64,
    filename: 'vendors.xlsx',
    header_row: '3',
    default_status: 'in_use',
    lead_id: String(consultant.id),
    skip_lines: '6, 11',
    'col[0]': 'name',
    'col[1]': 'service_description',
    'col[2]': 'primary_contact_name',
    'col[3]': 'contract_end',
  });
  assert.equal(skipped.status, 200);
  assert.match(skipped.text, /Import 7 third parties/);

  const fields = commitFields(skipped.text);
  const done = await client.post(`/tprm/clients/${ws}/import/commit`, fields);
  assert.equal(done.status, 302);
  assert.match(decodeURIComponent(done.location), /Imported 7 third parties/);

  const tps = await db.prepare('SELECT id, name, primary_contact_name, primary_contact_email, team_owner_id FROM tp_third_parties WHERE workspace_id=? ORDER BY id').all(ws);
  assert.equal(tps.length, 7);
  assert.ok(tps.every(t => Number(t.team_owner_id) === consultant.id), 'selected lead assigned to every imported row');
  const ledgerline = tps.find(t => t.name === 'Ledgerline Payments Pvt Ltd');
  assert.deepEqual([ledgerline.primary_contact_name, ledgerline.primary_contact_email], ['Karthik Subramanian', 'karthik.s@ledgerline.test']);
  const brightDesk = tps.find(t => t.name === 'BrightDesk IT Services');
  assert.deepEqual([brightDesk.primary_contact_name, brightDesk.primary_contact_email], [null, null]);

  const svcs = await db.prepare(`SELECT t.name, s.description, s.contract_end::text AS contract_end
    FROM tp_services s JOIN tp_third_parties t ON t.id = s.third_party_id WHERE s.workspace_id=? ORDER BY s.id`).all(ws);
  const endBy = Object.fromEntries(svcs.map(s => [s.name, s.contract_end]));
  assert.equal(endBy['Ledgerline Payments Pvt Ltd'], '2028-03-31');
  assert.equal(endBy['Kestrel Cloud Hosting LLP'], '2027-06-30');
  assert.equal(endBy['Saffron Print Solutions'], '2026-12-31');
  assert.equal(endBy['BrightDesk IT Services'], '2027-09-30');
  assert.equal(endBy['Verma & Associates'], null);
  assert.equal(endBy['Nimbus Mail Pvt Ltd'], '2027-08-15');
  assert.equal(endBy['Sunrise Stationery'], null);
  assert.deepEqual(await events.verifyChains(db, ws), []);
});

test('wrongly added vendor with no review can be deleted, and duplicate vendors can be merged with history', async () => {
  const ws = await tprmClient('Delete Merge Client');
  const consultant = await makeUser('dm-consultant@test.local', { role: 'consultant', workspaceId: ws });
  const otherConsultant = await makeUser('dm-other@test.local', { role: 'consultant', workspaceId: ws });
  const cSession = await signIn(consultant.email, consultant.password);
  const oSession = await signIn(otherConsultant.email, otherConsultant.password);
  try {
    const wrongId = await addThirdParty(ws, { name: 'Wrongly Added Co', status: 'proposed' }, cSession);
    const rv = (await row(wrongId)).row_version;

    const forbidden = await oSession.post(`/tprm/clients/${ws}/third-parties/${wrongId}/delete`, { row_version: String(rv) });
    assert.equal(forbidden.status, 403);

    const askDelete = await cSession.post(`/tprm/clients/${ws}/third-parties/${wrongId}/delete`, { row_version: String(rv), reason: 'Added by mistake.' });
    assert.equal(askDelete.status, 200, 'a bare delete asks first');
    assert.match(askDelete.text, /data-tprm-confirm-page/);
    assert.match(askDelete.text, /Delete Wrongly Added Co\?/);
    assert.match(askDelete.text, /This record: Wrongly Added Co \(Proposed, added \d{1,2} [A-Z][a-z]{2} \d{4}\)\./);
    assert.match(askDelete.text, /name="reason" value="Added by mistake\."/, 'the confirm page carries the reason');
    assert.ok(await row(wrongId), 'asking does not delete');
    const deleteForm = await cSession.get(`/tprm/clients/${ws}/third-parties/${wrongId}/edit`);
    assert.match(deleteForm.text, /data-tprm-delete-form[\s\S]*?name="_tp_confirm_title" value="Delete Wrongly Added Co\?"/, 'the delete form asks in the page with JavaScript on');
    const deleted = await cSession.post(`/tprm/clients/${ws}/third-parties/${wrongId}/delete`, { row_version: String(rv), reason: 'Added by mistake.', _tp_confirmed: '1' });
    assert.equal(deleted.status, 302);
    assert.equal(await row(wrongId), undefined);

    const reviewedId = await addThirdParty(ws, { name: 'Reviewed Vendor Co', status: 'in_use' });
    assert.equal((await client.post(`/tprm/clients/${ws}/third-parties/${reviewedId}/assessments`, {})).status, 302);
    const blocked = await client.post(`/tprm/clients/${ws}/third-parties/${reviewedId}/delete`, { row_version: String((await row(reviewedId)).row_version), _tp_confirmed: '1' });
    assert.equal(blocked.status, 302);
    assert.match(decodeURIComponent(blocked.location), /review started/i);
    assert.ok(await row(reviewedId), 'vendor with review started is not deleted');

    const keepId = await addThirdParty(ws, { name: 'Ledgerline Payments Pvt Ltd', status: 'in_use', primary_contact_name: 'Karthik', primary_contact_email: 'karthik@ledgerline.test' });
    const dupId = await addThirdParty(ws, { name: 'LEDGERLINE PAYMENTS PVT. LTD.', status: 'in_use', category: 'Payments', primary_contact_name: 'Riya', primary_contact_email: 'riya@ledgerline.test' });
    assert.equal((await client.post(`/tprm/clients/${ws}/third-parties/${dupId}/services`, { description: 'UPI gateway', contract_end: '2028-03-31' })).status, 302);

    const endedId = await addThirdParty(ws, { name: 'Ended Ledger Co', status: 'in_use' });
    await db.prepare("UPDATE tp_third_parties SET status = 'exited', exit_date = CURRENT_DATE, exit_reason = 'Contract ended.' WHERE id = ?").run(endedId);
    const mergeForm = await client.get(`/tprm/clients/${ws}/third-parties/${dupId}/edit`);
    assert.equal(mergeForm.status, 200);
    const endedOption = (mergeForm.text.match(new RegExp(`<option value="${endedId}">[^<]*</option>`)) || [''])[0];
    assert.match(endedOption, /Ended Ledger Co \(Ended, added /, 'the merge list says Ended, as the rest of the app does');
    assert.doesNotMatch(mergeForm.text, /\(Exited/);
    const bareMerge = await client.post(`/tprm/clients/${ws}/third-parties/${dupId}/merge`, { target_id: String(keepId), reason: 'Duplicate entry from AP list.' });
    assert.equal(bareMerge.status, 200, 'a merge posted without the confirm fields still asks first');
    assert.match(bareMerge.text, /data-tprm-confirm-page/);
    assert.ok(await row(dupId), 'asking does not merge');
    const merged = await client.post(`/tprm/clients/${ws}/third-parties/${dupId}/merge`, { target_id: String(keepId), reason: 'Duplicate entry from AP list.', _tp_confirmed: '1' });
    assert.equal(merged.status, 302);
    assert.equal(await row(dupId), undefined, 'source duplicate removed');
    const kept = await row(keepId);
    assert.equal(kept.category, 'Payments', 'blank metadata filled from merged record');
    const movedServices = await db.prepare('SELECT description, contract_end::text AS contract_end FROM tp_services WHERE workspace_id=? AND third_party_id=?').all(ws, keepId);
    assert.equal(movedServices.length, 1);
    assert.equal(movedServices[0].description, 'UPI gateway');
    assert.equal(movedServices[0].contract_end, '2028-03-31');
    const people = await db.prepare("SELECT email, role FROM tp_vendor_people WHERE workspace_id=? AND third_party_id=? AND status='active' ORDER BY email").all(ws, keepId);
    assert.deepEqual(people.map(p => [p.email, p.role]), [['karthik@ledgerline.test', 'main'], ['riya@ledgerline.test', 'colleague']]);

    const hist = await chain(ws, keepId);
    assert.ok(hist.some(e => e.action === 'third_party.merged' && e.after_state.merged_from_name === 'LEDGERLINE PAYMENTS PVT. LTD.'));
    const histPage = await client.get(`/tprm/clients/${ws}/third-parties/${keepId}?tab=history`);
    assert.match(histPage.text, /merged (&#34;|")LEDGERLINE PAYMENTS PVT\. LTD\.(&#34;|") into this third party/);
    assert.deepEqual(await events.verifyChains(db, ws), []);
  } finally {
    await cSession.close();
    await oSession.close();
  }
});

test('Excel import guesses real AP headings, uses plain field labels, tolerates partial dates, skips duplicates by default and allows per-row update/import', async () => {
  const ws = await tprmClient('Harbour Style Import Client');
  const existingId = await addThirdParty(ws, { name: 'Ledgerline Payments Pvt Ltd', status: 'in_use' });
  const sameNameOtherId = await addThirdParty(ws, { name: 'Ledgerline Payments Pvt Ltd', status: 'proposed', confirm_duplicate: '1' });
  assert.equal((await client.post(`/tprm/clients/${ws}/third-parties/${existingId}/assessments`, {})).status, 302);

  const editPage = await client.get(`/tprm/clients/${ws}/third-parties/${sameNameOtherId}/edit`);
  assert.equal(editPage.status, 200);
  assert.match(editPage.text, /name="_tp_confirm_title" value="Merge /);
  assert.match(editPage.text, /Ledgerline Payments Pvt Ltd \(In use, added \d{1,2} [A-Z][a-z]{2} \d{4} at \d{1,2}:\d{2} [ap]m(, added first)?, open review\)/,
    'a record added the same day as this one shows the time it was added');

  const xlsx = await buildXlsx([
    ['Bank Vendor Master Extract'],
    ['Sr.', 'Vendor / Supplier Name', 'Nature of Service', 'Contact Person', 'E-mail ID', 'Contract Expiry', 'Remarks'],
    ['1', 'Ledgerline Payments Pvt Ltd', 'Card payment processing', 'Karthik S', 'karthik.s@ledgerline.test', '31-03-2028', ''],
    ['2', 'Apex Software Labs', 'Mobile banking app', '', 'dev@apexlabs.test', 'Aug-2027', 'partial date'],
    ['3', 'LEDGERLINE PAYMENTS PVT. LTD.', 'duplicate', '', 'karthik.s@ledgerline.test', '', 'dup'],
    ['4', 'New Cloud Backup Ltd', 'Offsite backup', 'Riya Rao', 'riya@cloudbackup.test', '46568', ''],
  ]);

  await client.get(`/tprm/clients/${ws}/import`);
  const form = multipartBuffer(client.getCsrfToken(), 'ap-extract.xlsx', xlsx, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  const first = await client.post(`/tprm/clients/${ws}/import/preview`, form.body, { headers: form.headers, csrf: false });
  assert.equal(first.status, 200, 'defaults the status while guessing all columns');
  assert.match(first.text, /<option value="primary_contact_email" selected>Contact email<\/option>/);
  assert.match(first.text, /<option value="service_description" selected>Service description<\/option>/);
  assert.match(first.text, /<option value="primary_contact_name" selected>Contact name<\/option>/);
  assert.match(first.text, /<option value="contract_end" selected>Contract end date<\/option>/);
  const csvB64 = (first.text.match(/name="csv_b64" value="([A-Za-z0-9_-]+)"/) || [])[1];

  const previewed = await client.post(`/tprm/clients/${ws}/import/preview`, {
    csv_b64: csvB64,
    filename: 'ap-extract.xlsx',
    header_row: '2',
    default_status: 'in_use',
  });
  assert.equal(previewed.status, 200, 'partial date Aug-2027 does not block the file');
  assert.match(previewed.text, /Contract end date (&#34;|")Aug-2027(&#34;|") could not be read as a full day/);
  assert.match(previewed.text, /data-tprm-dup-action="3"/);
  assert.match(previewed.text, /Import 2 third parties/, 'duplicates skipped by default');

  const withUpdate = await client.post(`/tprm/clients/${ws}/import/preview`, {
    csv_b64: csvB64,
    filename: 'ap-extract.xlsx',
    header_row: '2',
    default_status: 'in_use',
    'dup_action[row_3]': 'update',
  });
  assert.equal(withUpdate.status, 200);
  const fields = commitFields(withUpdate.text);
  const committed = await client.post(`/tprm/clients/${ws}/import/commit`, fields);
  assert.equal(committed.status, 302);
  assert.match(decodeURIComponent(committed.location), /Imported 2 third parties and updated 1 existing/);

  const updatedExisting = await row(existingId);
  assert.equal(updatedExisting.primary_contact_email, 'karthik.s@ledgerline.test');
  const apex = await db.prepare("SELECT id FROM tp_third_parties WHERE workspace_id=? AND name='Apex Software Labs'").get(ws);
  assert.ok(apex, 'row with partial date Aug-2027 imported');
  const apexSvc = await db.prepare('SELECT description, contract_end FROM tp_services WHERE workspace_id=? AND third_party_id=?').get(ws, apex.id);
  assert.equal(apexSvc.description, 'Mobile banking app');
  assert.equal(apexSvc.contract_end, null);
  assert.equal(await count("SELECT COUNT(*) c FROM tp_third_parties WHERE workspace_id=? AND lower(name) LIKE 'ledgerline%'", ws), 2, 'no new duplicate created');
});

test('import uses the default status for blank cells, matches services by description, applies every row on the same record as previewed, and shows the record as it is', async () => {
  const ws = await tprmClient('Import Rows Client');
  const coastal = await addThirdParty(ws, { name: 'Coastal Foods', status: 'in_use' });
  assert.equal((await client.post(`/tprm/clients/${ws}/third-parties/${coastal}/services`, { description: 'Staff canteen' })).status, 302);
  const oldPrint = await addThirdParty(ws, { name: 'Old Print Co', status: 'in_use' });
  await db.prepare("UPDATE tp_third_parties SET status = 'exited', exit_date = CURRENT_DATE, current_tier = 'high', tier_source = 'assessed' WHERE id = ?").run(oldPrint);

  const csv = 'name,status,service_description,contract_end\n'
    + 'Coastal Foods,in_use,Vending machines,2027-05-31\n'
    + 'Coastal Foods,in_use,staff  CANTEEN,2027-06-30\n'
    + 'Coastal Foods,in_use,Staff canteen,2027-09-30\n'
    + 'Old Print Co,in_use,Printing,2027-01-31\n'
    + 'Blank Status Co,,Cleaning,2027-02-28\n'
    + 'Old Print Co,,,\n';
  const first = await previewCsv(ws, csv);
  assert.equal(first.status, 200, 'a blank status cell does not block the file');
  assert.doesNotMatch(first.text, /Status is required/);
  assert.match(first.text, /data-tprm-import-row="6"(?:(?!<\/tr>)[^])*data-tprm-import-status>In use<(?:(?!<\/tr>)[^])*Status is blank, so it is set to In use, the default status\./);
  assert.doesNotMatch(first.text, /Use status column in file/);
  assert.match(first.text, /<option value="in_use" selected>In use<\/option>/);

  const csvB64 = (first.text.match(/name="csv_b64" value="([A-Za-z0-9_-]+)"/) || [])[1];
  const preview = await client.post(`/tprm/clients/${ws}/import/preview`, {
    csv_b64: csvB64, filename: 'rows.csv',
    'dup_action[row_2]': 'update', 'dup_action[row_3]': 'update', 'dup_action[row_4]': 'update', 'dup_action[row_5]': 'update', 'dup_action[row_7]': 'update',
  });
  assert.equal(preview.status, 200);
  const rowOf = line => (preview.text.match(new RegExp(`data-tprm-import-row="${line}"[^]*?</tr>`)) || [''])[0];
  assert.match(rowOf(2), /data-tprm-import-service>Vending machines \(new service on the record\)</);
  assert.match(rowOf(2), /data-tprm-import-contract-end>31 May 2027</);
  assert.match(rowOf(2), /Updates Coastal Foods: adds (&#34;|")Vending machines(&#34;|") as a new service, as it does not match a service already on the record\./);
  assert.match(rowOf(3), /data-tprm-import-service>Staff canteen \(already on the record\)</, 'a description that differs only in case and spacing matches');
  assert.match(rowOf(3), /data-tprm-import-contract-end>30 Jun 2027</);
  assert.match(rowOf(3), /Row 2 of this file also updates Coastal Foods\. This row is applied after it/);
  assert.match(rowOf(4), /data-tprm-import-contract-end>Not used</);
  assert.match(rowOf(4), /Rows 2 and 3 of this file also update Coastal Foods/);
  assert.match(rowOf(4), /already has a contract end date of 30 Jun 2027 \(from row 3 of this file\), so the date in the file is not used/);
  assert.match(rowOf(4), /Updates Coastal Foods: nothing on the record changes\./);
  assert.match(rowOf(5), /data-tprm-import-status>Ended</, 'an update row shows the record\'s own status');
  assert.match(rowOf(5), /data-tprm-import-tier>High</, 'and its own criticality');
  assert.match(rowOf(5), /The file says In use, but updating does not change the status, so it stays Ended\./);
  assert.match(rowOf(5), /Updates Old Print Co: adds (&#34;|")Printing(&#34;|") as its first service\./);
  assert.match(rowOf(7), /data-tprm-import-status>Ended</);
  assert.doesNotMatch(rowOf(7), /Status is blank|does not change the status/, 'a blank status on an update row says nothing about a status it does not set');
  assert.match(rowOf(7), /Row 5 of this file also updates Old Print Co/);
  assert.match(preview.text, /4 with contract end dates/);
  assert.match(preview.text, /1 add a new service to an existing record/);

  const committed = await client.post(`/tprm/clients/${ws}/import/commit`, commitFields(preview.text));
  assert.equal(committed.status, 302);
  const services = await db.prepare(`SELECT t.name, s.description, s.contract_end::text AS contract_end FROM tp_services s
    JOIN tp_third_parties t ON t.id = s.third_party_id WHERE s.workspace_id = ? ORDER BY t.name, s.id`).all(ws);
  assert.deepEqual(services.map(x => [x.name, x.description, x.contract_end]), [
    ['Blank Status Co', 'Cleaning', '2027-02-28'],
    ['Coastal Foods', 'Staff canteen', '2027-06-30'],
    ['Coastal Foods', 'Vending machines', '2027-05-31'],
    ['Old Print Co', 'Printing', '2027-01-31'],
  ], 'what is saved is what the preview said');
  assert.equal(services.filter(x => x.contract_end).length, 4);
  assert.equal((await row(oldPrint)).status, 'exited');
  assert.equal((await db.prepare("SELECT status FROM tp_third_parties WHERE workspace_id=? AND name='Blank Status Co'").get(ws)).status, 'in_use');
});

test('the vendor master extract imports without a status column, flags unreadable dates on the record, names contacts properly and fills dates on Update existing', async () => {
  const ws = await tprmClient('Vendor Master Extract Client');
  const cleanId = await addThirdParty(ws, { name: 'CleanSweep Facilities', status: 'in_use', primary_contact_name: 'Asha Rao', primary_contact_email: 'asha@facilities.test' });
  assert.equal((await client.post(`/tprm/clients/${ws}/third-parties/${cleanId}/services`, { description: 'Housekeeping' })).status, 302);
  const vermaId = await addThirdParty(ws, { name: 'Verma & Associates', status: 'in_use', primary_contact_email: 'r.verma@vermalaw.test' });
  const ledgerId = await addThirdParty(ws, { name: 'Ledgerline Payments Pvt Ltd', status: 'in_use' });

  const file = require('node:fs').readFileSync(require('node:path').join(__dirname, 'fixtures', 'vendor-master-ap-extract.xlsx'));
  await client.get(`/tprm/clients/${ws}/import`);
  const form = multipartBuffer(client.getCsrfToken(), 'vendor-master.xlsx', file, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  const first = await client.post(`/tprm/clients/${ws}/import/preview`, form.body, { headers: form.headers, csrf: false });
  assert.equal(first.status, 200, 'a file with no status column previews straight away');
  assert.match(first.text, /data-tprm-import-ok="1"/);
  assert.match(first.text, /every row is set to In use/);
  assert.match(first.text, /<option value="in_use" selected>In use<\/option>/);
  assert.match(first.text, /data-tprm-import-row="10"[^>]*>[\s\S]*?Verma &amp; Associates/);
  assert.match(first.text, /data-tprm-import-row="10"(?:(?!<\/tr>)[^])*Contract end date (&#34;|")ongoing(&#34;|") was read as no end date; imported without a contract end date/);
  assert.match(first.text, /data-tprm-import-row="24"(?:(?!<\/tr>)[^])*Contract end date (&#34;|")Aug-2027(&#34;|") could not be read as a full day/);
  assert.match(first.text, /data-tprm-import-row="26"(?:(?!<\/tr>)[^])*Contract end date (&#34;|")n\/a(&#34;|") could not be read as a full day; imported without a contract end date/);

  const csvB64 = (first.text.match(/name="csv_b64" value="([A-Za-z0-9_-]+)"/) || [])[1];
  const withUpdate = await client.post(`/tprm/clients/${ws}/import/preview`, {
    csv_b64: csvB64, filename: 'vendor-master.xlsx',
    'dup_action[row_3]': 'update', 'dup_action[row_5]': 'update', 'dup_action[row_10]': 'update', 'dup_action[row_18]': 'update',
  });
  assert.equal(withUpdate.status, 200);
  assert.match(withUpdate.text, /data-tprm-import-row="18"(?:(?!<\/tr>)[^])*data-tprm-import-contract-end>31 Mar 2027</);
  assert.match(withUpdate.text, /data-tprm-import-row="18"(?:(?!<\/tr>)[^])*data-tprm-import-service>Housekeeping at branches \(new service on the record\)</,
    'a different description is added as a new service, not merged into the one service on the record');
  assert.match(withUpdate.text, /22 get a first service/, 'the record that already has a service is not counted');
  const committed = await client.post(`/tprm/clients/${ws}/import/commit`, commitFields(withUpdate.text));
  assert.equal(committed.status, 302);
  assert.match(decodeURIComponent(committed.location), /Imported 20 third parties and updated 4 existing, 22 with a first service/);
  const ledgerServices = await db.prepare('SELECT description, contract_end::text AS contract_end FROM tp_services WHERE workspace_id=? AND third_party_id=?').all(ws, ledgerId);
  assert.deepEqual(ledgerServices.map(x => [x.description, x.contract_end]), [
    ['Card payment processing and UPI switch for all our debit cards; they see full card numbers and transaction data', '2028-03-31'],
    ['card processing', null],
  ], 'two rows updating the same record with different services add both');

  const cleanServices = await db.prepare('SELECT description, contract_end::text AS contract_end FROM tp_services WHERE workspace_id=? AND third_party_id=?').all(ws, cleanId);
  assert.deepEqual(cleanServices, [{ description: 'Housekeeping', contract_end: null }, { description: 'Housekeeping at branches', contract_end: '2027-03-31' }],
    'the existing service keeps its own dates and the new service gets the date from the file');

  const people = await db.prepare(`SELECT t.name AS tp, p.name, p.email FROM tp_vendor_people p JOIN tp_third_parties t ON t.id = p.third_party_id
    WHERE p.workspace_id=? AND p.status='active'`).all(ws);
  const nameOf = email => (people.find(p => p.email === email) || {}).name;
  assert.equal(people.filter(p => p.name.includes('@')).length, 0, 'no contact is named by an email address');
  assert.equal(nameOf('karthik.s@ledgerline.test'), 'Karthik Subramanian');
  assert.equal(nameOf('accounts@saffronprint.test'), 'Saffron Print Solutions team');
  assert.equal(nameOf('cleansweep@facilities.test'), 'CleanSweep Facilities team');
  assert.equal(nameOf('r.verma@vermalaw.test'), 'R. Verma', 'Update existing gives a contact named by its address the name in the file');
  assert.equal(nameOf('asha@facilities.test'), 'Asha Rao');

  const apex = await db.prepare("SELECT id FROM tp_third_parties WHERE workspace_id=? AND name='Apex Software Labs'").get(ws);
  const apexNote = (await chain(ws, apex.id)).find(e => e.action === 'third_party.import_date_unread');
  assert.deepEqual([apexNote.after_state.field, apexNote.after_state.value, apexNote.after_state.kind], ['contract_end', 'Aug-2027', 'unread']);
  const apexHistory = await client.get(`/tprm/clients/${ws}/third-parties/${apex.id}?tab=history`);
  assert.match(apexHistory.text, /The contract end date in the imported file \(row 24\) was (&#34;|")Aug-2027(&#34;|"), which could not be read as a full day, so it was left blank/);
  const vermaNote = (await chain(ws, vermaId)).find(e => e.action === 'third_party.import_date_unread');
  assert.deepEqual([vermaNote.after_state.value, vermaNote.after_state.kind], ['ongoing', 'open']);
  assert.deepEqual(await events.verifyChains(db, ws), []);
});

test('merging leaves out services identical to the target\'s, and the confirm page and toast tell same-named records apart', async () => {
  const ws = await tprmClient('Merge Words Client');
  const keepId = await addThirdParty(ws, { name: 'Apex Software Labs', status: 'in_use' });
  const dupId = await addThirdParty(ws, { name: 'Apex Software Labs', status: 'proposed', confirm_duplicate: '1' });
  await db.prepare("UPDATE tp_third_parties SET created_at = '2026-01-15T10:00:00Z' WHERE id=?").run(keepId);
  const addSvc = async (id, body) => assert.equal((await client.post(`/tprm/clients/${ws}/third-parties/${id}/services`, body)).status, 302);
  await addSvc(keepId, { description: 'Mobile banking app', contract_end: '2027-08-31' });
  await addSvc(dupId, { description: 'mobile banking  app', contract_end: '2027-08-31' });
  await addSvc(dupId, { description: 'Mobile banking app', contract_end: '2028-01-31' });
  await addSvc(dupId, { description: 'API maintenance' });
  assert.equal((await client.post(`/tprm/clients/${ws}/third-parties/${keepId}/assessments`, {})).status, 302);

  const ask = await client.post(`/tprm/clients/${ws}/third-parties/${dupId}/merge`, {
    _tp_confirm_title: 'Merge Apex Software Labs?', _tp_confirm_body: 'Generic words.', _tp_confirm_action: 'Merge third parties', _tp_confirm_tone: 'problem',
    target_id: String(keepId), reason: 'Same vendor added twice.',
  });
  assert.equal(ask.status, 200);
  assert.match(ask.text, /data-tprm-confirm-page/);
  assert.match(ask.text, /Merge Apex Software Labs \(added \d{1,2} [A-Z][a-z]{2} \d{4}\) into Apex Software Labs \(added 15 Jan 2026\)\?/);
  assert.match(ask.text, /This record: Apex Software Labs \(Proposed, added \d{1,2} [A-Z][a-z]{2} \d{4}, no open review\)\. It merges into: Apex Software Labs \(In use, added 15 Jan 2026, open review\)\./);
  assert.doesNotMatch(ask.text, /chosen third party|Generic words/);
  assert.equal((await row(dupId)).id, dupId, 'asking does not merge');

  const done = await client.post(`/tprm/clients/${ws}/third-parties/${dupId}/merge`, { target_id: String(keepId), reason: 'Same vendor added twice.', _tp_confirmed: '1' });
  assert.equal(done.status, 302);
  assert.match(decodeURIComponent(done.location), /Merged Apex Software Labs \(added \d{1,2} [A-Z][a-z]{2} \d{4}\) into Apex Software Labs \(added 15 Jan 2026\)\. 1 identical service was not copied/);
  assert.equal(await row(dupId), undefined);
  const services = await db.prepare('SELECT description, contract_end::text AS contract_end FROM tp_services WHERE workspace_id=? AND third_party_id=? ORDER BY id').all(ws, keepId);
  assert.deepEqual(services.map(s => [s.description, s.contract_end]), [
    ['Mobile banking app', '2027-08-31'], ['Mobile banking app', '2028-01-31'], ['API maintenance', null],
  ]);
  const merged = (await chain(ws, keepId)).find(e => e.action === 'third_party.merged');
  assert.equal(merged.after_state.moved.services, 2);
  assert.equal(merged.after_state.moved.identical_services, 1);

  const twinA = await addThirdParty(ws, { name: 'Kestrel Cloud', status: 'in_use' });
  const twinB = await addThirdParty(ws, { name: 'Kestrel Cloud', status: 'in_use', confirm_duplicate: '1' });
  await db.prepare('UPDATE tp_third_parties SET created_at = (SELECT created_at FROM tp_third_parties WHERE id=?) WHERE id=?').run(twinA, twinB);
  await addSvc(twinA, { description: 'Core banking hosting' });
  const twinAsk = await client.post(`/tprm/clients/${ws}/third-parties/${twinB}/merge`, {
    _tp_confirm_title: 'Merge Kestrel Cloud?', _tp_confirm_body: 'Generic words.', target_id: String(twinA),
  });
  assert.match(twinAsk.text, /Merge Kestrel Cloud \(added \d{1,2} [A-Z][a-z]{2} \d{4}, 0 services\) into Kestrel Cloud \(added \d{1,2} [A-Z][a-z]{2} \d{4}, 1 service\)\?/,
    'records added the same moment with the same status are told apart by what they hold');
  const twinDone = await client.post(`/tprm/clients/${ws}/third-parties/${twinB}/merge`, { target_id: String(twinA), _tp_confirmed: '1' });
  assert.match(decodeURIComponent(twinDone.location), /Merged Kestrel Cloud \(added [^)]*, 0 services\) into Kestrel Cloud \(added [^)]*, 1 service\)/);

  const sameA = await addThirdParty(ws, { name: 'QA3 Twin', status: 'in_use' });
  const sameB = await addThirdParty(ws, { name: 'QA3 Twin', status: 'in_use', confirm_duplicate: '1' });
  await db.prepare('UPDATE tp_third_parties SET created_at = (SELECT created_at FROM tp_third_parties WHERE id=?) WHERE id=?').run(sameA, sameB);
  const twinForm = await client.get(`/tprm/clients/${ws}/third-parties/${sameB}/edit`);
  const twinOption = (twinForm.text.match(new RegExp(`<option value="${sameA}">[^<]*</option>`)) || [''])[0];
  assert.match(twinOption, /QA3 Twin \(In use, added \d{1,2} [A-Z][a-z]{2} \d{4} at \d{1,2}:\d{2} [ap]m, added first, no open review\)/,
    'the merge list gives the time and the order added when two records share a name and a day');
  const sameAsk = await client.post(`/tprm/clients/${ws}/third-parties/${sameB}/merge`, { target_id: String(sameA) });
  assert.match(sameAsk.text, /Merge QA3 Twin \(added \d{1,2} [A-Z][a-z]{2} \d{4}, added second\) into QA3 Twin \(added \d{1,2} [A-Z][a-z]{2} \d{4}, added first\)\?/,
    'records alike in every other way are told apart by the order they were added');
  const sameDone = await client.post(`/tprm/clients/${ws}/third-parties/${sameB}/merge`, { target_id: String(sameA), _tp_confirmed: '1' });
  assert.match(decodeURIComponent(sameDone.location), /Merged QA3 Twin \(added [^)]*, added second\) into QA3 Twin \(added [^)]*, added first\)/);

  const tri = [];
  for (let i = 0; i < 3; i += 1) tri.push(await addThirdParty(ws, { name: 'Triplet Ltd', status: 'in_use', confirm_duplicate: '1' }));
  await db.prepare('UPDATE tp_third_parties SET created_at = (SELECT created_at FROM tp_third_parties WHERE id=?) WHERE id IN (?, ?)').run(tri[0], tri[1], tri[2]);
  const triForm = await client.get(`/tprm/clients/${ws}/third-parties/${tri[2]}/edit`);
  const triOption = (triForm.text.match(new RegExp(`<option value="${tri[1]}">[^<]*</option>`)) || [''])[0];
  assert.match(triOption, /Triplet Ltd \(In use, added [^,]+ at [^,]+, added second, no open review\)/);
  const triAsk = await client.post(`/tprm/clients/${ws}/third-parties/${tri[2]}/merge`, { target_id: String(tri[1]) });
  assert.match(triAsk.text, /Merge Triplet Ltd \(added [^,]+, added third\) into Triplet Ltd \(added [^,]+, added second\)\?/,
    'the confirm page ranks the records as the merge list does');
  const triDone = await client.post(`/tprm/clients/${ws}/third-parties/${tri[2]}/merge`, { target_id: String(tri[1]), _tp_confirmed: '1' });
  assert.match(decodeURIComponent(triDone.location), /Merged Triplet Ltd \(added [^,]+, added third\) into Triplet Ltd \(added [^,]+, added second\)/);
  assert.deepEqual(await events.verifyChains(db, ws), []);
});
