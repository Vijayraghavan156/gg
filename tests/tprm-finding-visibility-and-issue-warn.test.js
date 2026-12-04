'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcrypt');
const { bootClient, makeClient } = require('./helpers');

let env;
let db;
let firmId;
let consultant;
let clientOwner;
let ws;

test.before(async () => {
  env = await bootClient();
  db = env.db;
  firmId = (await db.prepare('SELECT id FROM firms ORDER BY id LIMIT 1').get()).id;
  consultant = await db.prepare(`INSERT INTO users (email, name, password_hash, firm_role, firm_id, user_type)
    VALUES ('vis-consultant@test.local', 'Rohan Lead', ?, 'consultant', ?, 'firm') RETURNING id, email, name, firm_role, firm_id, user_type`)
    .get(await bcrypt.hash('VisPass!2026#9', 4), firmId);
  ws = await db.prepare(`INSERT INTO workspaces (client_name, firm_id, timezone) VALUES ('Visibility Bank', ?, 'UTC') RETURNING *`).get(firmId);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(ws.id);
  await db.prepare(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'consultant')`).run(ws.id, consultant.id);
  clientOwner = await db.prepare(`INSERT INTO users (email, name, password_hash, firm_role, firm_id, user_type)
    VALUES ('vis-owner@test.local', 'Kavya CISO', ?, 'member', ?, 'client') RETURNING id, email, name, firm_role, firm_id, user_type`)
    .get(await bcrypt.hash('VisOwner!2026#9', 4), firmId);
  await db.prepare(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'client_owner')`).run(ws.id, clientOwner.id);
});

test.after(async () => {
  if (env && env.client) await env.client.close();
});

async function signIn(sess, email, password) {
  const p = await sess.get('/login');
  const csrf = (p.text.match(/name="_csrf" value="([^"]+)"/) || [])[1] || '';
  const r = await sess.post('/login', { _csrf: csrf, email, password });
  assert.equal(r.status, 302);
}

test('clients see findings as soon as shared with supplier; issuing warns on open supplier issues and states released files', async () => {
  const register = require('../lib/tprm/register');
  const assessments = require('../lib/tprm/assessments');
  const findings = require('../lib/tprm/findings');
  const issues = require('../lib/tprm/issues');
  const recommendations = require('../lib/tprm/recommendations');

  const firmActor = {
    user: consultant,
    ws,
    perms: new Set(['tp.view', 'tp.manage', 'tp.review', 'tp.settings']),
  };

  const created = await register.createThirdParty(db, firmActor, { name: 'ClearPay Ltd', status: 'in_use' }, { firstService: { description: 'Payment gateway' } });
  const tpId = Number(created.thirdParty.id);
  const assessment = await assessments.start(db, firmActor, tpId);
  await db.prepare(`UPDATE tp_assessments SET status = 'tier_confirmed', final_tier = 'high', scored_tier = 'high',
    proposed_by = ?, proposed_at = now(), confirmed_by = ?, confirmed_at = now(), client_decision_owner_id = ? WHERE id = ?`).run(consultant.id, consultant.id, clientOwner.id, assessment.id);

  const fShared = await findings.addFinding(db, firmActor, tpId, assessment.id, { title: 'No annual DR failover test', severity: 'high', description: 'DR failover has not been tested in 18 months.' });
  const fPrivate = await findings.addFinding(db, firmActor, tpId, assessment.id, { title: 'Unshared draft gap', severity: 'medium', description: 'Still under internal check.' });

  const ownerSess = makeClient(env.app);
  const firmSess = makeClient(env.app);
  await signIn(ownerSess, 'vis-owner@test.local', 'VisOwner!2026#9');
  await signIn(firmSess, 'vis-consultant@test.local', 'VisPass!2026#9');
  try {
    const portalBase = `/workspaces/${ws.id}/client-portal/third-party-risk`;
    const beforeShare = await ownerSess.get(`${portalBase}/third-parties/${tpId}?tab=issues`);
    assert.equal(beforeShare.status, 200);
    assert.doesNotMatch(beforeShare.text, /No annual DR failover test/, 'not visible to client before sharing with supplier');
    assert.doesNotMatch(beforeShare.text, /Unshared draft gap/);

    const shared = await issues.share(db, firmActor, tpId, assessment.id, fShared.id, { title: 'Annual DR failover test missing', body: 'Please share your DR test plan.' });

    const afterShare = await ownerSess.get(`${portalBase}/third-parties/${tpId}?tab=issues`);
    assert.equal(afterShare.status, 200);
    assert.match(afterShare.text, /No annual DR failover test/, 'visible to client at the moment it is shared with supplier');
    assert.match(afterShare.text, /data-tprm-cv-comment-form/, 'client can comment immediately');
    assert.doesNotMatch(afterShare.text, /Unshared draft gap/, 'unshared findings remain hidden until recommendation is issued');

    const globalFindings = await ownerSess.get(`${portalBase}/findings`);
    assert.equal(globalFindings.status, 200);
    assert.match(globalFindings.text, /No annual DR failover test/, 'shared finding appears on client Findings page before recommendation issue');

    const aRow = await db.prepare('SELECT row_version FROM tp_assessments WHERE id = ?').get(assessment.id);
    const questionnaires = require('../lib/tprm/questionnaires');
    const prep = await questionnaires.prepare(db, firmActor, tpId, assessment.id, { delivery_model: 'vendor_hosted' });
    const qFull = await db.prepare('SELECT id, sections, vendor_question_count FROM tp_questionnaires WHERE id = ?').get(prep.id);
    const secs = typeof qFull.sections === 'string' ? JSON.parse(qFull.sections) : (qFull.sections || []);
    const allQIds = [...new Set([...secs.flatMap(s => s.ids || []), 'AIS-01'])];
    await db.prepare(`UPDATE tp_questionnaires SET status = 'sent', sent_at = now() WHERE id = ?`).run(prep.id);
    for (const qid of allQIds) {
      await db.prepare(`INSERT INTO tp_answers (workspace_id, assessment_id, questionnaire_id, question_id, response, detail)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (workspace_id, questionnaire_id, question_id) DO UPDATE SET response = EXCLUDED.response, detail = EXCLUDED.detail`)
        .run(ws.id, assessment.id, prep.id, qid, qid === 'AIS-01' ? 'no' : 'na', qid === 'AIS-01' ? 'No AI.' : 'Not applicable');
    }
    await db.prepare(`UPDATE tp_answers SET submitted_at = now() WHERE workspace_id = ? AND questionnaire_id = ?`).run(ws.id, prep.id);
    await db.prepare(`UPDATE tp_questionnaires SET status = 'submitted', submitted_at = now() WHERE id = ?`).run(prep.id);
    const firstQId = allQIds[0] || 'GOV-01';
    await db.prepare(`INSERT INTO tp_clarifications (workspace_id, assessment_id, questionnaire_id, question_id, body, asked_by)
      VALUES (?, ?, ?, ?, 'Please confirm board approval date.', ?)`).run(ws.id, assessment.id, prep.id, firstQId, consultant.id);
    const draft = await recommendations.createDraft(db, firmActor, tpId, assessment.id, { row_version: aRow.row_version });
    await recommendations.saveDraft(db, firmActor, tpId, assessment.id, draft.id, {
      row_version: draft.row_version,
      outcome: 'approve_with_conditions',
      residual_rating: 'medium',
      rationale: 'Acceptable once DR failover test is done.',
      valid_until: '2027-06-01',
      conditions: [{ description: 'Run DR failover test', owner: 'vendor', due_date: '2027-02-01' }],
    });

    const recPageWithClar = await firmSess.get(`/tprm/clients/${ws.id}/third-parties/${tpId}?tab=recommendation`);
    assert.equal(recPageWithClar.status, 200);
    assert.match(recPageWithClar.text, /data-tprm-rec-open-supplier="page"/);
    assert.match(recPageWithClar.text, /Clarification on Question 1: /, 'clarification warning shows question number and text instead of raw code');
    assert.doesNotMatch(recPageWithClar.text, new RegExp(`Clarification on ${firstQId}\\b`));
    await db.prepare(`UPDATE tp_clarifications SET status = 'closed', closed_at = now(), closed_by = ? WHERE assessment_id = ?`).run(consultant.id, assessment.id);
    await db.prepare(`UPDATE tp_answers SET review_conclusion = 'satisfactory', reviewed_by = ?, reviewed_at = now() WHERE workspace_id = ? AND questionnaire_id = ?`).run(consultant.id, ws.id, prep.id);
    await db.prepare(`UPDATE tp_questionnaires SET status = 'closed', closed_at = now(), closed_reason = 'Reviewed' WHERE id = ?`).run(prep.id);

    const recPage = await firmSess.get(`/tprm/clients/${ws.id}/third-parties/${tpId}?tab=recommendation`);
    assert.equal(recPage.status, 200);
    assert.match(recPage.text, /data-tprm-rec-open-supplier="issue"/, 'issue block warns about open supplier replies');
    const sharedId = shared.issueId || shared.id || Number((await db.prepare('SELECT id FROM tp_issues WHERE workspace_id=? AND finding_id=?').get(ws.id, fShared.id)).id);
    assert.match(recPage.text, new RegExp(`data-tprm-rec-open-issue="${sharedId}"`), 'warning lists the open supplier issue');
    assert.match(recPage.text, /Annual DR failover test missing/);
    assert.match(recPage.text, /data-tprm-rec-no-files/, 'recommendation states plainly that no files are released');
    assert.match(recPage.text, /data-tprm-rec-issue/, 'lead can still proceed to issue');

    const rRow = await db.prepare('SELECT row_version FROM tp_recommendations WHERE id = ?').get(draft.id);
    await recommendations.issue(db, firmActor, tpId, assessment.id, draft.id, { row_version: rRow.row_version });

    const clientRec = await ownerSess.get(`${portalBase}/recommendations/${draft.id}`);
    assert.equal(clientRec.status, 200);
    assert.match(clientRec.text, /No files have been shared with you with this recommendation\./);
  } finally {
    await ownerSess.close();
    await firmSess.close();
  }
});
