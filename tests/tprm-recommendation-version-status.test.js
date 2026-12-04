'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcrypt');
const { bootClient, makeClient } = require('./helpers');

let env;
let db;
let firmId;

test.before(async () => {
  env = await bootClient();
  db = env.db;
  firmId = (await db.prepare('SELECT id FROM firms ORDER BY id LIMIT 1').get()).id;
});

test.after(async () => {
  if (env && env.client) await env.client.close();
});

test('when v2 is issued after v1 Need more information, current decision box shows no decision yet on v2 and v1 decision appears only as version history without repeated blocks', async () => {
  const pw = 'RecVerPass!2026#9';
  const hash = await bcrypt.hash(pw, 4);
  const consultant = await db.prepare(`INSERT INTO users (email, name, password_hash, firm_role, firm_id, user_type, active)
    VALUES ('recver-c@test.local', 'Riya Consultant', ?, 'consultant', ?, 'firm', 1) RETURNING *`).get(hash, firmId);
  const owner = await db.prepare(`INSERT INTO users (email, name, password_hash, firm_role, firm_id, user_type, active)
    VALUES ('recver-o@test.local', 'Arjun Sponsor', ?, NULL, ?, 'client', 1) RETURNING *`).get(hash, firmId);
  const ws = await db.prepare(`INSERT INTO workspaces (client_name, firm_id, frameworks, timezone) VALUES ('RecVer Bank', ?, '[]', 'UTC') RETURNING *`).get(firmId);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(ws.id);
  await db.prepare(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'consultant')`).run(ws.id, consultant.id);
  await db.prepare(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'client_owner')`).run(ws.id, owner.id);

  const register = require('../lib/tprm/register');
  const assessments = require('../lib/tprm/assessments');
  const questionnaires = require('../lib/tprm/questionnaires');
  const recommendations = require('../lib/tprm/recommendations');
  const decisions = require('../lib/tprm/decisions');

  const actor = { user: consultant, ws, perms: new Set(['tp.view', 'tp.manage', 'tp.review']) };
  const clientActor = { user: owner, ws, perms: new Set(require('../lib/rbac').rolePermissions('client_owner')) };
  const created = await register.createThirdParty(db, actor, { name: 'VerTwo Vendor', status: 'proposed' }, { firstService: { description: 'SaaS' } });
  const tpId = Number(created.thirdParty.id);
  const a = await assessments.start(db, actor, tpId);
  await db.prepare(`UPDATE tp_assessments SET status = 'tier_confirmed', final_tier = 'medium', scored_tier = 'medium',
    client_decision_owner_id = ?, proposed_by = ?, proposed_at = now(), confirmed_by = ?, confirmed_at = now() WHERE id = ?`)
    .run(owner.id, consultant.id, consultant.id, a.id);
  const a1 = await db.prepare('SELECT row_version FROM tp_assessments WHERE id = ?').get(a.id);
  const v1 = await recommendations.createDraft(db, actor, tpId, a.id, { row_version: String(a1.row_version) });
  await recommendations.saveDraft(db, actor, tpId, a.id, v1.id, {
    outcome: 'approve_with_conditions', residual_rating: 'medium', rationale: 'Initial rationale v1.', valid_until: '2099-12-31',
    conditions: [{ description: 'Encrypt customer backups', owner: 'vendor', due_date: '2099-06-30' }],
    row_version: String(v1.row_version),
  });
  const v1Now = await db.prepare('SELECT row_version FROM tp_recommendations WHERE id = ?').get(v1.id);
  await recommendations.issue(db, actor, tpId, a.id, v1.id, { row_version: String(v1Now.row_version) });
  await decisions.recordDecision(db, clientActor, v1.id, { outcome: 'request_more_information', rationale: 'Need penetration test dates.' });

  const v2 = await recommendations.startNewVersion(db, actor, tpId, a.id, { reason: 'Added penetration test dates.' });
  await recommendations.saveDraft(db, actor, tpId, a.id, v2.id, {
    outcome: 'approve_with_conditions', residual_rating: 'low', rationale: 'Updated rationale v2 with pen-test dates.', valid_until: '2099-12-31',
    conditions: [{ description: 'Encrypt customer backups', owner: 'vendor', due_date: '2099-06-30' }],
    row_version: String(v2.row_version),
  });
  const v2Now = await db.prepare('SELECT row_version FROM tp_recommendations WHERE id = ?').get(v2.id);
  await recommendations.issue(db, actor, tpId, a.id, v2.id, { row_version: String(v2Now.row_version) });

  const c = makeClient(env.app);
  try {
    const lp = await c.get('/login');
    const csrf = (lp.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
    assert.equal((await c.post('/login', { email: consultant.email, password: pw, _csrf: csrf }, { csrf: false })).status, 302);

    const tab = await c.get(`/tprm/clients/${ws.id}/third-parties/${tpId}?tab=recommendation`);
    assert.equal(tab.status, 200);
    const decBox = (tab.text.match(/data-tprm-client-decision-box>[\s\S]*?<\/div>\s*<\/div>/) || [''])[0];
    assert.match(decBox, /version 2/i);
    assert.match(decBox, /no decision yet on version 2/i);
    assert.doesNotMatch(decBox, /Need more information/, 'v1 decision must not show as current decision');
    assert.match(tab.text, /data-tprm-earlier-decision="1">Decision on version 1: <b>Need more information<\/b>/);
    assert.match(tab.text, /data-tprm-version-decision="1">Version 1 decision: Need more information/);
    assert.match(tab.text, /data-tprm-version-decision="2">No decision yet/);

    const tabPanel = tab.text.slice(tab.text.indexOf('data-tprm-tab-panel="recommendation"'), tab.text.indexOf('data-tprm-anchor-tabs'));
    assert.equal((tabPanel.match(/Updated rationale v2 with pen-test dates\./g) || []).length, 1, 'v2 rationale shown once across the entire tab including details');
    assert.equal((tabPanel.match(/Encrypt customer backups/g) || []).length, 1, 'v2 condition shown once across the entire tab including details');
  } finally {
    await c.close();
  }
});
