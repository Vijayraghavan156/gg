'use strict';

process.env.EMAIL_DELIVERY_DISABLED = '0';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const bcrypt = require('bcrypt');
const { bootClient, makeClient } = require('./helpers');

let env;
let client;
let db;
let firmId;
let lead;
let other;
let manager;

const PASSWORD = 'lead-or-manager-tests-password-1234';
const LOW = { data_handled: 'none', service_stops: 'minor', system_access: 'none', regulated: 'no', replaceability: 'easily' };
const MIGRATION = path.join(__dirname, '..', 'migrations', '187_tprm_lead_or_manager_decides.sql');
const SETTINGS = '/tprm/settings/confirm-and-issue';

test.before(async () => {
  env = await bootClient();
  client = env.client;
  db = require('../db').db;
  firmId = (await db.prepare('SELECT id FROM firms ORDER BY id LIMIT 1').get()).id;
  lead = await makeUser('lom-lead@test.local', 'consultant', 'Lena Lead');
  other = await makeUser('lom-other@test.local', 'consultant', 'Omar Other');
  manager = await makeUser('lom-manager@test.local', 'manager', 'Maya Manager');
  for (const u of [lead, other, manager]) u.session = await signIn(u.email);
});

test.after(async () => {
  if (db) await db.prepare('UPDATE tp_firm_settings SET lead_or_manager_decides = false WHERE firm_id = ?').run(firmId);
  for (const u of [lead, other, manager]) if (u && u.session) await u.session.close();
  if (client) await client.close();
});

async function makeUser(email, role, name, { type = 'firm', workspaceId = null, memberRole = null } = {}) {
  const id = Number((await db.prepare(`INSERT INTO users (email,password_hash,name,user_type,firm_id,firm_role,active)
    VALUES (?,?,?,?,?,?,1)`).run(email, bcrypt.hashSync(PASSWORD, 4), name, type, type === 'firm' ? firmId : null, type === 'firm' ? role : null)).lastInsertRowid);
  if (workspaceId) await db.prepare('INSERT INTO workspace_members (workspace_id,user_id,role) VALUES (?,?,?)').run(workspaceId, id, memberRole);
  return { id, email, name };
}

async function signIn(email) {
  const session = makeClient(env.app);
  const page = await session.get('/login');
  const csrf = (page.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
  const res = await session.post('/login', { email, password: PASSWORD, _csrf: csrf }, { csrf: false });
  assert.equal(res.status, 302, `${email} signs in`);
  await session.get('/dashboard');
  return session;
}

const idIn = (location, pattern) => Number((String(location).match(pattern) || [])[1]);
const aBase = ctx => `/tprm/clients/${ctx.ws}/third-parties/${ctx.tp}/assessments/${ctx.a}`;
const assessmentRow = id => db.prepare('SELECT * FROM tp_assessments WHERE id=?').get(id);
const recRow = id => db.prepare('SELECT * FROM tp_recommendations WHERE id=?').get(id);
const firmRow = () => db.prepare('SELECT * FROM tp_firm_settings WHERE firm_id=?').get(firmId);

async function setToggle(on) {
  const row = await firmRow();
  const body = { row_version: String(row ? row.row_version : 0) };
  if (on) body.lead_or_manager_decides = '1';
  const res = await manager.session.post(SETTINGS, body);
  assert.equal(res.status, 302);
  assert.equal(!!(await firmRow()).lead_or_manager_decides, on);
}

async function workspace(name) {
  const ws = Number((await db.prepare(`INSERT INTO workspaces (firm_id,client_name,frameworks,engagement_outcome)
    VALUES (?,?,'["iso27001"]','certification_support')`).run(firmId, name)).lastInsertRowid);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(ws);
  for (const u of [lead, other, manager]) await db.prepare('INSERT INTO workspace_members (workspace_id,user_id,role) VALUES (?,?,?)').run(ws, u.id, 'consultant');
  const owner = await makeUser(`lom-owner-${ws}@test.local`, null, `Owner ${ws}`, { type: 'client', workspaceId: ws, memberRole: 'client_owner' });
  return { ws, owner };
}

async function started(name) {
  const c = await workspace(`${name} Client`);
  const res = await client.post(`/tprm/clients/${c.ws}/third-parties`, { name, status: 'in_use' });
  const tp = idIn(res.location, /third-parties\/(\d+)/);
  assert.equal((await client.post(`/tprm/clients/${c.ws}/third-parties/${tp}/services`, { description: 'Payroll processing' })).status, 302);
  const s = await lead.session.post(`/tprm/clients/${c.ws}/third-parties/${tp}/assessments`, {});
  const a = idIn(s.location, /assessments\/(\d+)/);
  assert.equal(Number((await assessmentRow(a)).lead_consultant_id), lead.id, 'the lead is set');
  const ctx = { ws: c.ws, tp, a, owner: c.owner };
  assert.equal((await lead.session.post(`${aBase(ctx)}/details`, { client_decision_owner_id: String(c.owner.id), due_date: '',
    row_version: String((await assessmentRow(a)).row_version) })).status, 302);
  return ctx;
}

async function confirmTier(ctx, session) {
  const svc = (await db.prepare('SELECT id FROM tp_services WHERE workspace_id=? AND third_party_id=?').all(ctx.ws, ctx.tp)).map(r => String(r.id));
  const body = { services: svc, intent: 'set_tier', row_version: String((await assessmentRow(ctx.a)).row_version) };
  for (const [q, x] of Object.entries(LOW)) body[`answers[${q}]`] = x;
  return await session.post(`${aBase(ctx)}/scope`, body);
}

async function draftBy(ctx, session) {
  assert.equal((await session.post(`${aBase(ctx)}/recommendations`, { row_version: String((await assessmentRow(ctx.a)).row_version) })).status, 302);
  const rid = Number((await db.prepare('SELECT id FROM tp_recommendations WHERE assessment_id=?').get(ctx.a)).id);
  assert.equal((await session.post(`${aBase(ctx)}/recommendations/${rid}`, {
    outcome: 'approve', residual_rating: 'low', rationale: 'Adequate controls.', valid_until: '2099-12-31',
    row_version: String((await recRow(rid)).row_version) })).status, 302);
  return rid;
}

const issue = async (ctx, rid, session) => session.post(`${aBase(ctx)}/recommendations/${rid}/issue`, { row_version: String((await recRow(rid)).row_version) });
const scopePage = async (ctx, session) => (await session.get(`${aBase(ctx)}?step=scope`)).text;
const recPage = async (ctx, session) => (await session.get(`${aBase(ctx)}?step=recommendation`)).text;
const issuedMail = ws => db.prepare(`SELECT to_email FROM email_outbox WHERE workspace_id=? AND related_type = 'tprm:consultant_recommendation_issued' ORDER BY id`).all(ws);

test('off by default: anyone who manages third parties confirms a tier, and the author issues', async () => {
  const row = await firmRow();
  assert.ok(!row || row.lead_or_manager_decides === false);
  const ctx = await started('Default Rules Supplier');
  assert.match(await scopePage(ctx, other.session), /data-tprm-propose>Confirm the criticality</);
  assert.equal((await confirmTier(ctx, other.session)).status, 302);
  assert.equal(Number((await assessmentRow(ctx.a)).confirmed_by), other.id);
  const rid = await draftBy(ctx, other.session);
  const page = await recPage(ctx, other.session);
  assert.match(page, /data-tprm-rec-issue-form/);
  assert.doesNotMatch(page, /data-tprm-rec-issue-note/);
  const leadPage = await recPage(ctx, lead.session);
  assert.doesNotMatch(leadPage, /data-tprm-rec-issue-form/, 'only the author issues');
  const refused = await issue(ctx, rid, lead.session);
  assert.equal(refused.status, 403);
  assert.match(refused.text, /Only the author of this recommendation can issue it/);
  assert.equal((await issue(ctx, rid, other.session)).status, 302);
  assert.deepEqual([(await recRow(rid)).status, Number((await recRow(rid)).reviewer_id)], ['issued', other.id]);
  assert.deepEqual((await issuedMail(ctx.ws)).map(r => r.to_email), [lead.email], 'the lead hears the author issued it');
});

test('on: a consultant who is not the lead cannot confirm the tier or issue, sees no button, and is told who can', async () => {
  const ctx = await started('Restricted Supplier');
  await setToggle(true);
  try {
    const scope = await scopePage(ctx, other.session);
    assert.doesNotMatch(scope, /data-tprm-propose/);
    assert.match(scope, /data-tprm-confirm-tier-note[^>]*>Only the review lead, Lena Lead, or a manager can confirm the criticality\./);
    assert.match(scope, /data-tprm-save>Save</, 'the scope can still be saved');
    const refused = await confirmTier(ctx, other.session);
    assert.equal(refused.status, 403);
    assert.match(refused.text, /Only the review lead, Lena Lead, or a manager can confirm the criticality\./);
    assert.equal((await assessmentRow(ctx.a)).status, 'scoping');

    assert.match(await scopePage(ctx, lead.session), /data-tprm-propose>Confirm the criticality</);
    assert.equal((await confirmTier(ctx, lead.session)).status, 302);
    assert.deepEqual([(await assessmentRow(ctx.a)).status, Number((await assessmentRow(ctx.a)).confirmed_by)], ['tier_confirmed', lead.id]);

    const rid = await draftBy(ctx, other.session);
    const page = await recPage(ctx, other.session);
    assert.match(page, /data-tprm-rec-form/, 'the draft stays with its author');
    assert.doesNotMatch(page, /data-tprm-rec-issue-form/);
    assert.doesNotMatch(page, /data-tprm-rec-issue>/);
    assert.match(page, /data-tprm-rec-issue-note[^>]*>Only the review lead, Lena Lead, or a manager can issue this recommendation\./);
    const overview = (await other.session.get(`/tprm/clients/${ctx.ws}/third-parties/${ctx.tp}`)).text;
    assert.match(overview, /data-tprm-todo-item>[\s\S]*?Finish the recommendation<\/span><span class="fh-s">[^<]*Only the review lead, Lena Lead, or a manager can issue this recommendation\./);
    assert.doesNotMatch(overview, /Finish and issue the recommendation/, 'the supplier page does not offer issuing to someone who cannot');
    const blocked = await issue(ctx, rid, other.session);
    assert.equal(blocked.status, 403);
    assert.match(blocked.text, /Only the review lead, Lena Lead, or a manager can issue this recommendation\./);
    assert.equal((await recRow(rid)).status, 'draft');

    const url = `/tprm/clients/${ctx.ws}/form-drafts/tprm-recommendation/${rid}`;
    const put = await other.session.put(url, { payload: { rationale: 'Edited but not saved' }, baseVersion: String((await recRow(rid)).row_version),
      generation: 0, expectedDraftVersion: 0, clientSaveId: 'lom-unsaved-1', contextKey: '' }, { json: true, csrf: true });
    assert.equal(put.status, 200, put.text);
    const waiting = await recPage(ctx, lead.session);
    assert.doesNotMatch(waiting, /data-tprm-rec-issue-form/);
    assert.match(waiting, /data-tprm-rec-unsaved[^>]*>Omar Other has changes to this draft that are not saved yet/);
    const unsaved = await issue(ctx, rid, lead.session);
    assert.equal(unsaved.status, 409);
    assert.match(unsaved.text, /Omar Other has changes to this draft that are not saved yet/);
    assert.equal((await other.session.post(`${aBase(ctx)}/recommendations/${rid}`, {
      outcome: 'approve', residual_rating: 'low', rationale: 'Edited and saved', valid_until: '2099-12-31',
      row_version: String((await recRow(rid)).row_version) })).status, 302);

    const leadPage = await recPage(ctx, lead.session);
    assert.match(leadPage, /data-tprm-rec-issue-form/, 'the lead is offered the issue form for a draft they did not write');
    assert.match(leadPage, /as Omar Other last saved it/);
    assert.equal((await issue(ctx, rid, lead.session)).status, 302);
    const issued = await recRow(rid);
    assert.deepEqual([issued.status, Number(issued.author_id), Number(issued.reviewer_id)], ['issued', other.id, lead.id]);
    assert.deepEqual((await issuedMail(ctx.ws)).map(r => r.to_email), [other.email], 'the author hears the lead issued it');
  } finally {
    await setToggle(false);
  }
});

test('on: a manager confirms the tier and issues a consultant\'s draft, and the lead and author hear of it', async () => {
  const ctx = await started('Manager Decides Supplier');
  await setToggle(true);
  try {
    assert.match(await scopePage(ctx, manager.session), /data-tprm-propose>Confirm the criticality</);
    assert.equal((await confirmTier(ctx, manager.session)).status, 302);
    assert.equal(Number((await assessmentRow(ctx.a)).confirmed_by), manager.id);
    const rid = await draftBy(ctx, other.session);
    assert.match(await recPage(ctx, manager.session), /data-tprm-rec-issue-form/);
    assert.equal((await issue(ctx, rid, manager.session)).status, 302);
    assert.equal(Number((await recRow(rid)).reviewer_id), manager.id);
    assert.deepEqual((await issuedMail(ctx.ws)).map(r => r.to_email).sort(), [lead.email, other.email].sort());
  } finally {
    await setToggle(false);
  }
});

test('on: the lead who wrote the draft issues it as before', async () => {
  const ctx = await started('Lead Writes Supplier');
  await setToggle(true);
  try {
    assert.equal((await confirmTier(ctx, lead.session)).status, 302);
    const rid = await draftBy(ctx, lead.session);
    const page = await recPage(ctx, lead.session);
    assert.match(page, /data-tprm-rec-issue-form/);
    assert.match(page, /Save the draft first if you changed it/);
    assert.equal((await issue(ctx, rid, lead.session)).status, 302);
    assert.deepEqual((await issuedMail(ctx.ws)).map(r => r.to_email), [], 'nobody else to tell');
  } finally {
    await setToggle(false);
  }
});

test('on: with no lead consultant set, only a manager confirms and issues, and the page says so', async () => {
  const ctx = await started('No Lead Supplier');
  await db.prepare('UPDATE tp_assessments SET lead_consultant_id = NULL WHERE id = ?').run(ctx.a);
  await setToggle(true);
  try {
    const scope = await scopePage(ctx, lead.session);
    assert.doesNotMatch(scope, /data-tprm-propose/);
    assert.match(scope, /No review lead is set for this assessment, so only a manager can confirm the criticality\./);
    const refused = await confirmTier(ctx, lead.session);
    assert.equal(refused.status, 403);
    assert.match(refused.text, /so only a manager can confirm the criticality/);
    assert.equal((await confirmTier(ctx, manager.session)).status, 302);
    const rid = await draftBy(ctx, lead.session);
    const page = await recPage(ctx, lead.session);
    assert.doesNotMatch(page, /data-tprm-rec-issue-form/);
    assert.match(page, /No review lead is set for this assessment, so only a manager can issue this recommendation\./);
    assert.equal((await issue(ctx, rid, lead.session)).status, 403);
    assert.equal((await issue(ctx, rid, manager.session)).status, 302);
    assert.equal((await recRow(rid)).status, 'issued');
  } finally {
    await setToggle(false);
  }
});

test('the settings page: only a manager opens or saves it, it is a plain form, changes are audited, and a stale page saves nothing', async () => {
  const index = await manager.session.get('/tprm/settings');
  assert.match(index.text, /href="\/tprm\/settings\/confirm-and-issue" data-tprm-deciders-link>Who confirms and issues<\/a>/);
  assert.match(index.text, /Who sees what[\s\S]*Who confirms and issues/, 'next to Who sees what');
  assert.doesNotMatch((await other.session.get('/tprm/settings')).text, /data-tprm-deciders-link/);
  assert.equal((await other.session.get(SETTINGS)).status, 403);
  const before = await firmRow();
  const refused = await other.session.post(SETTINGS, { lead_or_manager_decides: '1', row_version: String(before ? before.row_version : 0) });
  assert.equal(refused.status, 403);
  assert.match(refused.text, /Only a manager can change who confirms the criticality and issues recommendations/);
  assert.ok(!(await firmRow()) || (await firmRow()).lead_or_manager_decides === false);

  const page = await manager.session.get(SETTINGS);
  assert.equal(page.status, 200);
  assert.match(page.text, /<h1 class="page-title[^"]*">Who confirms and issues<\/h1>/);
  assert.match(page.text, /<form method="POST" action="\/tprm\/settings\/confirm-and-issue"[^>]*data-tprm-deciders-form>/);
  assert.match(page.text, /name="_csrf"/);
  assert.match(page.text, /name="row_version" value="\d+"/);
  assert.match(page.text, /<input type="checkbox" name="lead_or_manager_decides" value="1"\s+data-tprm-lead-or-manager>\s*Only the lead or a manager confirms the criticality and issues the recommendation/);
  assert.match(page.text, /data-tprm-deciders-save>Save</);
  assert.doesNotMatch(page.text, /\u2014/);

  const rv = (page.text.match(/name="row_version" value="(\d+)"/) || [])[1];
  const auditCount = async () => Number((await db.prepare(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'tprm_decider_setting_changed'`).get()).n);
  const audited = await auditCount();
  const saved = await manager.session.post(SETTINGS, { lead_or_manager_decides: '1', row_version: rv });
  assert.equal(saved.status, 302);
  assert.equal((await firmRow()).lead_or_manager_decides, true);
  assert.match((await manager.session.get(SETTINGS)).text, /name="lead_or_manager_decides" value="1" checked/);
  const audit = await db.prepare(`SELECT details FROM audit_log WHERE action = 'tprm_decider_setting_changed' AND entity_type = 'firm' AND entity_id = ? ORDER BY id DESC`).all(String(firmId));
  assert.equal(await auditCount(), audited + 1);
  assert.match(String(audit[0].details), /"lead_or_manager_decides":\s*true/);

  const stale = await manager.session.post(SETTINGS, { row_version: rv });
  assert.equal(stale.status, 302);
  assert.equal((await firmRow()).lead_or_manager_decides, true, 'a stale page saves nothing');
  assert.match(decodeURIComponent(stale.location), /toast=Someone else changed this setting after you opened the page[\s\S]*toastKind=error/);

  const current = String((await firmRow()).row_version);
  assert.equal((await manager.session.post(SETTINGS, { lead_or_manager_decides: '1', row_version: current })).status, 302);
  assert.equal(String((await firmRow()).row_version), current, 'no change, no new version');
  assert.equal((await manager.session.post(SETTINGS, { row_version: current })).status, 302);
  assert.equal((await firmRow()).lead_or_manager_decides, false);
  assert.equal(await auditCount(), audited + 2);
});

test('the migration adds the setting off and can run again', async () => {
  const sql = fs.readFileSync(MIGRATION, 'utf8');
  await db.exec(sql);
  await db.exec(sql);
  const col = await db.prepare(`SELECT data_type, is_nullable, column_default FROM information_schema.columns
    WHERE table_name = 'tp_firm_settings' AND column_name = 'lead_or_manager_decides'`).get();
  assert.deepEqual([col.data_type, col.is_nullable, col.column_default], ['boolean', 'NO', 'false']);
});
