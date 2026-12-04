'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcrypt');
const { bootClient, makeClient, authenticate } = require('./helpers');

let env;
let db;
let firmId;
let consultant;
let clientOwner;
let otherClientOwner;
let ws;
let otherWs;

test.before(async () => {
  env = await bootClient();
  db = env.db;
  firmId = (await db.prepare('SELECT id FROM firms ORDER BY id LIMIT 1').get()).id;
  const hash = await bcrypt.hash('HistPass!2026#9', 4);
  consultant = await db.prepare(`INSERT INTO users (email, name, password_hash, firm_role, firm_id, user_type)
    VALUES ('hist-consultant@test.local', 'Meera Consultant', ?, 'consultant', ?, 'firm') RETURNING id, email, name, firm_role, firm_id, user_type`)
    .get(hash, firmId);
  ws = await db.prepare(`INSERT INTO workspaces (client_name, firm_id, timezone) VALUES ('History Bank', ?, 'Asia/Kolkata') RETURNING *`).get(firmId);
  otherWs = await db.prepare(`INSERT INTO workspaces (client_name, firm_id, timezone) VALUES ('Other Bank', ?, 'UTC') RETURNING *`).get(firmId);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(ws.id);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(otherWs.id);
  await db.prepare(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'consultant')`).run(ws.id, consultant.id);
  clientOwner = await db.prepare(`INSERT INTO users (email, name, password_hash, firm_role, firm_id, user_type)
    VALUES ('hist-owner@test.local', 'Neha CISO', ?, 'member', ?, 'client') RETURNING id, email, name, firm_role, firm_id, user_type`)
    .get(await bcrypt.hash('HistOwner!2026#9', 4), firmId);
  await db.prepare(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'client_owner')`).run(ws.id, clientOwner.id);
  otherClientOwner = await db.prepare(`INSERT INTO users (email, name, password_hash, firm_role, firm_id, user_type)
    VALUES ('other-owner@test.local', 'Other CISO', ?, 'member', ?, 'client') RETURNING id, email, name, firm_role, firm_id, user_type`)
    .get(await bcrypt.hash('HistOther!2026#9', 4), firmId);
  await db.prepare(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'client_owner')`).run(otherWs.id, otherClientOwner.id);
});

test.after(async () => {
  if (env && env.client) await env.client.close();
});

test('client history keeps v1 and its decision after v2, includes all client events with time zone, exports CSV, and populates Account Recent activity', async () => {
  const register = require('../lib/tprm/register');
  const assessments = require('../lib/tprm/assessments');
  const findings = require('../lib/tprm/findings');
  const recommendations = require('../lib/tprm/recommendations');
  const decisions = require('../lib/tprm/decisions');
  const findingComments = require('../lib/tprm/finding-comments');
  const clientRequests = require('../lib/tprm/client-requests');
  const events = require('../lib/tprm/events');

  const firmActor = {
    user: consultant,
    ws,
    perms: new Set(['tp.view', 'tp.manage', 'tp.review', 'tp.settings']),
  };
  const clientActor = {
    user: clientOwner,
    ws,
    perms: new Set(['tp.view', 'tp.client_decide']),
  };

  const created = await register.createThirdParty(db, firmActor, { name: 'Chrono Payroll Ltd', status: 'in_use' }, { firstService: { description: 'Payroll processing' } });
  const tpId = Number(created.thirdParty.id);
  const assessment = await assessments.start(db, firmActor, tpId);
  await db.prepare(`UPDATE tp_assessments SET status = 'tier_confirmed', final_tier = 'high', scored_tier = 'high',
    proposed_by = ?, proposed_at = now(), confirmed_by = ?, confirmed_at = now(), client_decision_owner_id = ? WHERE id = ?`).run(consultant.id, consultant.id, clientOwner.id, assessment.id);
  await events.appendEvent(db, { workspaceId: ws.id, thirdPartyId: tpId, assessmentId: assessment.id, actorId: consultant.id, action: 'assessment.tier_confirmed', after: { final_tier: 'high' } });
  await events.appendEvent(db, { workspaceId: ws.id, thirdPartyId: tpId, assessmentId: assessment.id, actorId: consultant.id, action: 'questionnaire.sent', after: { vendor_question_count: 10 } });
  await events.appendEvent(db, { workspaceId: ws.id, thirdPartyId: tpId, assessmentId: assessment.id, actorId: consultant.id, action: 'ai_review.succeeded', after: { suggestions: 3 } });
  await events.appendEvent(db, { workspaceId: ws.id, thirdPartyId: tpId, assessmentId: assessment.id, actorId: consultant.id, action: 'issue.noted_internally', after: { title: 'Internal secret note' } });
  await events.appendEvent(db, { workspaceId: ws.id, thirdPartyId: tpId, assessmentId: assessment.id, actorId: null, action: 'evidence.uploaded', after: { evidence_id: 7001, name: 'supplier-soc2.pdf', source: 'vendor' } });
  await events.appendEvent(db, { workspaceId: ws.id, thirdPartyId: tpId, assessmentId: assessment.id, actorId: consultant.id, action: 'evidence.uploaded', after: { evidence_id: 7002, name: 'internal-workpaper.pdf', source: 'consultant' } });

  const f = await findings.addFinding(db, firmActor, tpId, assessment.id, { title: 'Missing MFA on admin console', severity: 'high', description: 'Admins sign in with password only.' });

  const aRow1 = await db.prepare('SELECT row_version FROM tp_assessments WHERE id = ?').get(assessment.id);
  const v1Draft = await recommendations.createDraft(db, firmActor, tpId, assessment.id, { row_version: aRow1.row_version });
  const v1Saved = await recommendations.saveDraft(db, firmActor, tpId, assessment.id, v1Draft.id, {
    row_version: v1Draft.row_version,
    outcome: 'approve_with_conditions',
    residual_rating: 'medium',
    rationale: 'Initial rationale.',
    valid_until: '2027-06-01',
    conditions: [{ description: 'Enable MFA', owner: 'vendor', due_date: '2027-01-15' }],
  });
  const v1Row = await db.prepare('SELECT row_version FROM tp_recommendations WHERE id = ?').get(v1Draft.id);
  await recommendations.issue(db, firmActor, tpId, assessment.id, v1Draft.id, { row_version: v1Row.row_version });

  await decisions.recordDecision(db, clientActor, v1Draft.id, { outcome: 'request_more_information', rationale: 'Need penetration test report date.' });
  await findingComments.clientAdd(db, ws, clientActor.user, f.id, { body: 'Please confirm MFA rollout window.' });

  const aRow2 = await db.prepare('SELECT row_version FROM tp_assessments WHERE id = ?').get(assessment.id);
  const v2Draft = await recommendations.startNewVersion(db, firmActor, tpId, assessment.id, { row_version: aRow2.row_version, reason: 'Added penetration test date.' });
  await recommendations.saveDraft(db, firmActor, tpId, assessment.id, v2Draft.id, {
    row_version: v2Draft.row_version,
    outcome: 'approve',
    residual_rating: 'low',
    rationale: 'Updated after pen test.',
    valid_until: '2027-06-01',
    conditions: [],
  });
  const v2Row = await db.prepare('SELECT row_version FROM tp_recommendations WHERE id = ?').get(v2Draft.id);
  await recommendations.issue(db, firmActor, tpId, assessment.id, v2Draft.id, { row_version: v2Row.row_version });
  await decisions.recordDecision(db, clientActor, v2Draft.id, { outcome: 'approve', rationale: 'Accepted.' });

  const req = await clientRequests.requestReassessment(db, ws, clientActor.user, tpId, { reason: 'Scope expanded to payments' });
  const row = await clientRequests.get(db, ws.id, req.id);
  await clientRequests.withdraw(db, ws, clientActor.user, req.id, { row_version: row.row_version });

  const ownerSess = makeClient(env.app);
  const otherSess = makeClient(env.app);
  const signIn = async (sess, email, password) => {
    const page = await sess.get('/login');
    const csrf = (page.text.match(/name="_csrf" value="([^"]+)"/) || [])[1] || '';
    const res = await sess.post('/login', { _csrf: csrf, email, password });
    assert.equal(res.status, 302);
  };
  await signIn(ownerSess, 'hist-owner@test.local', 'HistOwner!2026#9');
  await signIn(otherSess, 'other-owner@test.local', 'HistOther!2026#9');
  try {
    const portalBase = `/workspaces/${ws.id}/client-portal/third-party-risk`;
    const histPage = await ownerSess.get(`${portalBase}/third-parties/${tpId}?tab=reviews`);
    assert.equal(histPage.status, 200);
    assert.match(histPage.text, new RegExp(`data-tprm-cv-review="${v1Draft.id}"`), 'v1 remains visible after v2');
    assert.match(histPage.text, new RegExp(`data-tprm-cv-review="${v2Draft.id}"`), 'v2 visible');
    assert.match(histPage.text, /Superseded/, 'v1 marked superseded');
    assert.match(histPage.text, /Asia\/Kolkata/, 'time zone stated');
    assert.match(histPage.text, /\bIST\b/, 'timestamps show client time zone');
    assert.match(histPage.text, /confirmed the criticality: High/, 'criticality change shown');
    assert.match(histPage.text, /moved the review stage from/, 'stage changes recorded and shown');
    assert.match(histPage.text, /sent the questionnaire/, 'questionnaire event shown');
    assert.match(histPage.text, /Missing MFA on admin console/, 'finding and finding comment shown');
    assert.match(histPage.text, /commented on the finding/, 'finding comment event shown');
    assert.match(histPage.text, /withdrew the reassessment request/, 'withdrawal event shown');
    assert.match(histPage.text, /The third party uploaded a file/, 'client sees that the supplier uploaded evidence');
    assert.doesNotMatch(histPage.text, /supplier-soc2\.pdf/, 'the name of a file not released to the client is withheld');
    assert.doesNotMatch(histPage.text, /internal-workpaper\.pdf/, 'unreleased internal firm uploads stay hidden from client');
    assert.doesNotMatch(histPage.text, /Brevis finished/, 'AI events hidden from client');
    assert.doesNotMatch(histPage.text, /Internal secret note/, 'internal notes hidden from client');
    assert.match(histPage.text, /data-tprm-cv-history-export/, 'export CSV link shown');

    const historyMod = require('../lib/tprm/history');
    const longLine = historyMod.entries([{
      id: 9991, action: 'condition.changes_requested', actor_name: 'Riya', created_at: new Date().toISOString(),
      after_state: { position: 1, reason: `${'within 15 working '.repeat(12)}days please` }, before_state: {},
    }]).list[0].text;
    assert.match(longLine, /evidence for condition 1/);
    assert.doesNotMatch(longLine, /proof/i);
    assert.doesNotMatch(longLine, /working d\.\.\./, 'never clips mid-word');
    const agreedLine = historyMod.entries([{
      id: 9992, action: 'issue.agreed', actor_name: 'Riya', created_at: new Date().toISOString(),
      after_state: { title: 'Fix SLA', agreed_date: '2027-01-15' }, before_state: {},
    }]).list[0].text;
    assert.match(agreedLine, /due 15 Jan 2027/);
    assert.doesNotMatch(agreedLine, /2027-01-15/);

    const csvRes = await ownerSess.get(`${portalBase}/third-parties/${tpId}/history.csv`);
    assert.equal(csvRes.status, 200);
    assert.match(csvRes.headers['content-type'], /text\/csv/);
    assert.match(csvRes.text, /^Date,Time,Time zone,Who,What\n/);
    assert.match(csvRes.text, /Asia\/Kolkata/);
    assert.match(csvRes.text, /recorded the client's decision/);
    assert.doesNotMatch(csvRes.text, /Internal secret note/);

    const cross = await otherSess.get(`${portalBase}/third-parties/${tpId}/history.csv`);
    assert.ok([403, 404].includes(cross.status), 'cross-workspace history CSV blocked');

    const acct = await ownerSess.get(`${portalBase}/account`);
    assert.equal(acct.status, 200);
    assert.doesNotMatch(acct.text, /data-tprm-cv-activity-empty/, 'Recent activity is no longer empty');
    assert.match(acct.text, /Chrono Payroll Ltd/, 'Recent activity mentions third party');
    assert.match(acct.text, /recorded the client(&#39;|')s decision/, 'Recent activity includes recorded decision');
    assert.match(acct.text, /\bIST\b/, 'Recent activity includes timestamp in client time zone');
  } finally {
    await ownerSess.close();
    await otherSess.close();
  }
});

test('the not-returned line shows the typed reason to the firm and the plain sentence to the client', async () => {
  const register = require('../lib/tprm/register');
  const assessments = require('../lib/tprm/assessments');
  const events = require('../lib/tprm/events');
  const history = require('../lib/tprm/history');
  const firmActor = { user: consultant, ws, perms: new Set(['tp.view', 'tp.manage', 'tp.review', 'tp.settings']) };
  const created = await register.createThirdParty(db, firmActor, { name: 'Quiet Courier Ltd', status: 'in_use' }, { firstService: { description: 'Courier' } });
  const tpId = Number(created.thirdParty.id);
  const assessment = await assessments.start(db, firmActor, tpId);
  await events.appendEvent(db, { workspaceId: ws.id, thirdPartyId: tpId, assessmentId: assessment.id, actorId: consultant.id, action: 'questionnaire.not_returned',
    after: { status: 'closed', reason: 'Not returned by the third party', not_returned_reason: 'Supplier contact left and nobody replied' } });
  const raw = await db.prepare("SELECT e.*, 'Meera Consultant' AS actor_name FROM tp_events e WHERE e.workspace_id = ? AND e.assessment_id = ? AND e.action = 'questionnaire.not_returned'").all(ws.id, assessment.id);
  const firm = history.entries(raw).list[0].text;
  assert.equal(firm, 'Meera Consultant closed the questionnaire as not returned: Supplier contact left and nobody replied');
  const client = (await history.clientHistory(db, ws, tpId)).find(x => x.action === 'questionnaire.not_returned');
  assert.ok(client, 'the client sees the event');
  assert.doesNotMatch(client.text, /Supplier contact left/, 'the consultant\'s typed reason stays with the firm');
  assert.match(client.text, /closed the questionnaire as not returned$/);
});
