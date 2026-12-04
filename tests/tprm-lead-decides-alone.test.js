'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const bcrypt = require('bcrypt');
const { bootClient, makeClient, allSteps } = require('./helpers');

let env;
let client;
let db;
let events;
let firmId;
let lead;
let senior;

const PASSWORD = 'lead-alone-tests-password-1234';
const LOW = { data_handled: 'none', service_stops: 'minor', system_access: 'none', regulated: 'no', replaceability: 'easily' };
const HIGH = { ...LOW, data_handled: 'confidential' };
const MIGRATION = path.join(__dirname, '..', 'migrations', '185_tprm_lead_decides_alone.sql');

test.before(async () => {
  env = await bootClient();
  client = env.client;
  db = require('../db').db;
  events = require('../lib/tprm/events');
  firmId = (await db.prepare('SELECT id FROM firms ORDER BY id LIMIT 1').get()).id;
  lead = await makeUser('alone-lead@test.local', 'consultant');
  senior = await makeUser('alone-senior@test.local', 'senior_consultant');
  for (const u of [lead, senior]) u.session = await signIn(u.email);
});

test.after(async () => {
  for (const u of [lead, senior]) if (u && u.session) await u.session.close();
  if (client) await client.close();
});

async function makeUser(email, role, { type = 'firm', workspaceId = null, memberRole = null } = {}) {
  const id = Number((await db.prepare(`INSERT INTO users (email,password_hash,name,user_type,firm_id,firm_role,active)
    VALUES (?,?,?,?,?,?,1)`).run(email, bcrypt.hashSync(PASSWORD, 4), email, type, type === 'firm' ? firmId : null, type === 'firm' ? role : null)).lastInsertRowid);
  if (workspaceId) await db.prepare('INSERT INTO workspace_members (workspace_id,user_id,role) VALUES (?,?,?)').run(workspaceId, id, memberRole);
  return { id, email };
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
const aBase = (ws, tp, a) => `/tprm/clients/${ws}/third-parties/${tp}/assessments/${a}`;
const assessmentRow = id => db.prepare('SELECT * FROM tp_assessments WHERE id=?').get(id);
const recRow = id => db.prepare('SELECT * FROM tp_recommendations WHERE id=?').get(id);
const chain = (ws, a) => db.prepare(`SELECT action, actor_user_id, before_state, after_state FROM tp_events
  WHERE workspace_id=? AND chain_type='assessment' AND chain_id=? ORDER BY chain_seq`).all(ws, a);
const movedCount = async () => Number((await db.prepare(`SELECT count(*)::int AS n FROM tp_events
  WHERE action IN ('assessment.tier_returned_to_lead', 'recommendation.returned_to_draft')`).get()).n);

async function workspace(name) {
  const ws = Number((await db.prepare(`INSERT INTO workspaces (firm_id,client_name,frameworks,engagement_outcome)
    VALUES (?,?,'["iso27001"]','certification_support')`).run(firmId, name)).lastInsertRowid);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(ws);
  for (const u of [lead, senior]) await db.prepare('INSERT INTO workspace_members (workspace_id,user_id,role) VALUES (?,?,?)').run(ws, u.id, 'consultant');
  const owner = await makeUser(`alone-owner-${ws}@test.local`, null, { type: 'client', workspaceId: ws, memberRole: 'client_owner' });
  return { ws, owner };
}

async function started(c, name) {
  const res = await client.post(`/tprm/clients/${c.ws}/third-parties`, { name, status: 'in_use' });
  const tp = idIn(res.location, /third-parties\/(\d+)/);
  assert.equal((await client.post(`/tprm/clients/${c.ws}/third-parties/${tp}/services`, { description: 'Payroll processing' })).status, 302);
  const s = await lead.session.post(`/tprm/clients/${c.ws}/third-parties/${tp}/assessments`, {});
  const a = idIn(s.location, /assessments\/(\d+)/);
  return { ws: c.ws, tp, a, owner: c.owner };
}

async function scope(ctx, intent, answers = HIGH, session = lead.session) {
  const svc = (await db.prepare('SELECT id FROM tp_services WHERE workspace_id=? AND third_party_id=?').all(ctx.ws, ctx.tp)).map(r => String(r.id));
  const body = { services: svc, intent, row_version: String((await assessmentRow(ctx.a)).row_version) };
  for (const [q, x] of Object.entries(answers)) body[`answers[${q}]`] = x;
  return await session.post(`${aBase(ctx.ws, ctx.tp, ctx.a)}/scope`, body);
}

async function savedDraft(ctx) {
  assert.equal((await scope(ctx, 'set_tier', LOW)).status, 302);
  assert.equal((await lead.session.post(`${aBase(ctx.ws, ctx.tp, ctx.a)}/details`, {
    client_decision_owner_id: String(ctx.owner.id), due_date: '', row_version: String((await assessmentRow(ctx.a)).row_version) })).status, 302);
  assert.equal((await lead.session.post(`${aBase(ctx.ws, ctx.tp, ctx.a)}/recommendations`, { row_version: String((await assessmentRow(ctx.a)).row_version) })).status, 302);
  const rid = Number((await db.prepare('SELECT id FROM tp_recommendations WHERE assessment_id=?').get(ctx.a)).id);
  assert.equal((await lead.session.post(`${aBase(ctx.ws, ctx.tp, ctx.a)}/recommendations/${rid}`, {
    outcome: 'approve', residual_rating: 'low', rationale: 'Adequate controls.', valid_until: '2099-12-31',
    row_version: String((await recRow(rid)).row_version) })).status, 302);
  return rid;
}

async function legacy(fn) {
  await db.exec('ALTER TABLE tp_recommendations DISABLE TRIGGER tp_recommendations_check');
  try { await fn(); } finally { await db.exec('ALTER TABLE tp_recommendations ENABLE TRIGGER tp_recommendations_check'); }
}

async function runMigration() {
  const sql = fs.readFileSync(MIGRATION, 'utf8');
  await db.transaction(async () => { await db.exec(sql); })();
}

test('the migration hands work waiting on a second person back to its lead, keeps the history, and changes nothing when run again', async () => {
  const c = await workspace('Waiting Work Client');

  const proposed = await started(c, 'Brightline Payroll');
  assert.equal((await scope(proposed, 'save')).status, 302);
  const before = await assessmentRow(proposed.a);
  assert.equal(before.final_tier, 'high');
  await db.prepare(`UPDATE tp_assessments SET status = 'tier_proposed', proposed_by = ?, proposed_at = now(), row_version = row_version + 1 WHERE id = ?`)
    .run(lead.id, proposed.a);
  await events.appendEvent(db, { workspaceId: c.ws, thirdPartyId: proposed.tp, assessmentId: proposed.a, actorId: lead.id,
    action: 'assessment.tier_proposed', before: { status: 'scoping' }, after: { status: 'tier_proposed', final_tier: 'high' } });

  const inReview = await started(c, 'In Review Print');
  const r1 = await savedDraft(inReview);
  await legacy(async () => {
    await db.prepare(`UPDATE tp_recommendations SET status = 'in_review', submitted_at = now(), row_version = row_version + 1 WHERE id = ?`).run(r1);
  });
  await db.prepare(`UPDATE tp_assessments SET status = 'recommendation_in_review', row_version = row_version + 1 WHERE id = ?`).run(inReview.a);
  await events.appendEvent(db, { workspaceId: c.ws, thirdPartyId: inReview.tp, assessmentId: inReview.a, actorId: lead.id,
    action: 'recommendation.submitted', before: { status: 'draft' }, after: { recommendation_id: r1, version: 1, status: 'in_review' } });

  const changes = await started(c, 'Changes Requested Hosting');
  const r2 = await savedDraft(changes);
  await legacy(async () => {
    await db.prepare(`UPDATE tp_recommendations SET status = 'changes_requested', submitted_at = now(), reviewer_id = ?, reviewed_at = now(),
      review_comment = 'Name the clause', row_version = row_version + 1 WHERE id = ?`).run(senior.id, r2);
  });

  const untouched = await started(c, 'Already Set Co');
  assert.equal((await scope(untouched, 'set_tier', LOW)).status, 302);
  const untouchedBefore = await assessmentRow(untouched.a);

  const moved = await movedCount();
  await runMigration();

  const a = await assessmentRow(proposed.a);
  assert.deepEqual([a.status, a.proposed_by, a.final_tier, a.scored_tier, Number(a.lead_consultant_id)], ['scoping', null, 'high', 'high', lead.id]);
  assert.deepEqual(a.answers, before.answers, 'the answers wait for the lead as they were');
  assert.equal(a.returned_by, null, 'not shown as sent back');
  const aChain = await chain(c.ws, proposed.a);
  assert.deepEqual(aChain.slice(-2).map(e => e.action), ['assessment.tier_proposed', 'assessment.tier_returned_to_lead']);
  const back = aChain.at(-1);
  assert.equal(back.actor_user_id, null);
  assert.deepEqual([back.before_state.status, Number(back.before_state.proposed_by), back.after_state.status, Number(back.after_state.lead_consultant_id)],
    ['tier_proposed', lead.id, 'scoping', lead.id]);

  const rec1 = await recRow(r1);
  assert.deepEqual([rec1.status, rec1.submitted_at, Number(rec1.author_id)], ['draft', null, lead.id]);
  assert.equal((await assessmentRow(inReview.a)).status, 'recommendation_draft');
  const rChain = await chain(c.ws, inReview.a);
  assert.deepEqual(rChain.slice(-2).map(e => e.action), ['recommendation.submitted', 'recommendation.returned_to_draft']);
  assert.deepEqual([rChain.at(-1).before_state.status, rChain.at(-1).after_state.status, rChain.at(-1).after_state.assessment_status],
    ['in_review', 'draft', 'recommendation_draft']);
  const rec2 = await recRow(r2);
  assert.equal(rec2.status, 'draft');
  assert.equal(rec2.review_comment, 'Name the clause', 'the old review comment is kept on the row');
  assert.equal((await assessmentRow(changes.a)).status, 'recommendation_draft');
  assert.deepEqual(await assessmentRow(untouched.a), untouchedBefore, 'work not waiting on anyone is left alone');
  assert.equal(await movedCount(), moved + 3);
  assert.deepEqual(await events.verifyChains(db, c.ws), []);

  await runMigration();
  assert.equal(await movedCount(), moved + 3, 'running it again moves nothing');
  assert.equal((await assessmentRow(proposed.a)).row_version, a.row_version);
  assert.equal((await recRow(r1)).row_version, rec1.row_version);

  const stages = await require('../lib/tprm/pipeline').stagesForClient(db, c.ws);
  for (const ctx of [proposed, inReview, changes]) assert.equal(stages.get(ctx.tp).waiting, 'consultant', 'with the lead');
  assert.equal(stages.get(proposed.tp).waitingName, 'alone-lead@test.local');

  const page = await allSteps(lead.session, aBase(c.ws, proposed.tp, proposed.a));
  assert.match(page.text, /proposed the criticality: High/);
  assert.match(page.text, /The proposed criticality High went back to the lead to confirm/);
  assert.match(page.text, /data-tprm-propose>Confirm the criticality</);
  assert.equal((await scope(proposed, 'set_tier')).status, 302);
  const confirmed = await assessmentRow(proposed.a);
  assert.deepEqual([confirmed.status, Number(confirmed.proposed_by), Number(confirmed.confirmed_by)], ['tier_confirmed', lead.id, lead.id]);

  const recPage = await allSteps(lead.session, aBase(c.ws, inReview.tp, inReview.a));
  assert.match(recPage.text, /sent recommendation version 1 for review/);
  assert.match(recPage.text, /Recommendation version 1 went back to draft with its author/);
  const issued = await lead.session.post(`${aBase(c.ws, inReview.tp, inReview.a)}/recommendations/${r1}/issue`, { row_version: String((await recRow(r1)).row_version) });
  assert.equal(issued.status, 302);
  assert.deepEqual([(await recRow(r1)).status, Number((await recRow(r1)).reviewer_id)], ['issued', lead.id]);
  assert.deepEqual(await events.verifyChains(db, c.ws), []);
});

test('the database lets one person confirm a tier and issue a recommendation, and nothing new can wait on a second person', async () => {
  const c = await workspace('Database Rules Client');
  const ctx = await started(c, 'Db Rules Co');
  const rid = await savedDraft(ctx);
  await assert.rejects(db.prepare(`UPDATE tp_recommendations SET status = 'in_review', submitted_at = now() WHERE id = ?`).run(rid), /draft cannot become in_review/);
  const constraints = (await db.prepare(`SELECT conname FROM pg_constraint WHERE conname IN ('tp_assessments_maker_checker', 'tp_recommendations_maker_checker')`).all());
  assert.deepEqual(constraints, []);
  await db.prepare(`UPDATE tp_recommendations SET status = 'issued', submitted_at = now(), reviewer_id = author_id, reviewed_at = now(), issued_at = now() WHERE id = ?`).run(rid);
  assert.equal((await recRow(rid)).status, 'issued');
  const row = await assessmentRow(ctx.a);
  assert.equal(Number(row.proposed_by), Number(row.confirmed_by));
});

test('withdrawing a revised draft after the questionnaire went out during it goes back to the issued version', async () => {
  const c = await workspace('Withdraw Revised Client');
  const ctx = await started(c, 'Revised Supplier');
  const v1 = await savedDraft(ctx);
  const recs = `${aBase(ctx.ws, ctx.tp, ctx.a)}/recommendations`;
  assert.equal((await lead.session.post(`${recs}/${v1}/issue`, { row_version: String((await recRow(v1)).row_version) })).status, 302);
  assert.equal((await lead.session.post(`${recs}/new-version`, { reason: 'New evidence' })).status, 302);
  const v2 = Number((await db.prepare(`SELECT id FROM tp_recommendations WHERE assessment_id=? AND status='draft'`).get(ctx.a)).id);
  const qb = `${aBase(ctx.ws, ctx.tp, ctx.a)}/questionnaire`;
  assert.equal((await lead.session.post(qb, { delivery_model: 'vendor_hosted' })).status, 302);
  const q = await db.prepare('SELECT * FROM tp_questionnaires WHERE assessment_id=?').get(ctx.a);
  assert.equal((await lead.session.post(`${qb}/links`, { recipient_name: 'Priya Vendor', recipient_email: 'priya@thirdparty.example.net',
    row_version: String(q.row_version) })).status, 200);
  assert.equal((await db.prepare('SELECT status FROM tp_questionnaires WHERE id=?').get(q.id)).status, 'sent');
  const res = await lead.session.post(`${recs}/${v2}/withdraw`, { reason: 'Not needed after all', row_version: String((await recRow(v2)).row_version) });
  assert.equal(res.status, 302);
  assert.equal((await assessmentRow(ctx.a)).status, 'recommendation_issued');
  assert.deepEqual([(await recRow(v1)).status, (await recRow(v2)).status], ['issued', 'withdrawn']);
});

test('the lead cannot issue while the draft form holds changes that are not saved', async () => {
  const c = await workspace('Unsaved Changes Client');
  const ctx = await started(c, 'Unsaved Supplier');
  const rid = await savedDraft(ctx);
  const step = `${aBase(ctx.ws, ctx.tp, ctx.a)}?step=recommendation`;
  assert.match((await lead.session.get(step)).text, /data-tprm-rec-issue-form/);
  const url = `/tprm/clients/${ctx.ws}/form-drafts/tprm-recommendation/${rid}`;
  const put = await lead.session.put(url, { payload: { rationale: 'Edited but not saved' }, baseVersion: String((await recRow(rid)).row_version),
    generation: 0, expectedDraftVersion: 0, clientSaveId: 'unsaved-1', contextKey: '' }, { json: true, csrf: true });
  assert.equal(put.status, 200, put.text);
  const page = (await lead.session.get(step)).text;
  assert.doesNotMatch(page, /data-tprm-rec-issue-form/);
  assert.match(page, /data-tprm-rec-unsaved[^>]*>You have changes to this draft that are not saved yet/);
  const refused = await lead.session.post(`${aBase(ctx.ws, ctx.tp, ctx.a)}/recommendations/${rid}/issue`, { row_version: String((await recRow(rid)).row_version) });
  assert.equal(refused.status, 409);
  assert.match(refused.text, /not saved yet/);
  assert.equal((await recRow(rid)).status, 'draft');
  assert.equal((await lead.session.post(`${aBase(ctx.ws, ctx.tp, ctx.a)}/recommendations/${rid}`, {
    outcome: 'approve', residual_rating: 'low', rationale: 'Edited and saved', valid_until: '2099-12-31',
    row_version: String((await recRow(rid)).row_version) })).status, 302);
  assert.match((await lead.session.get(step)).text, /data-tprm-rec-issue-form/, 'saving the draft brings the issue form back');
  assert.equal((await lead.session.post(`${aBase(ctx.ws, ctx.tp, ctx.a)}/recommendations/${rid}/issue`, { row_version: String((await recRow(rid)).row_version) })).status, 302);
  assert.deepEqual([(await recRow(rid)).status, (await recRow(rid)).rationale], ['issued', 'Edited and saved']);
});
