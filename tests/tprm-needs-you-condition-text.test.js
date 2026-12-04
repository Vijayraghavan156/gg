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

test('Needs-you row names the condition text, the supplier, and the client instead of a bare condition number', async () => {
  const pw = 'CondText!2026#9';
  const hash = await bcrypt.hash(pw, 4);
  const consultant = await db.prepare(`INSERT INTO users (email, name, password_hash, firm_role, firm_id, user_type, active)
    VALUES ('condtxt-c@test.local', 'Riya Consultant', ?, 'consultant', ?, 'firm', 1) RETURNING *`).get(hash, firmId);
  const owner = await db.prepare(`INSERT INTO users (email, name, password_hash, firm_role, firm_id, user_type, active)
    VALUES ('condtxt-o@test.local', 'Arjun Owner', ?, NULL, ?, 'client', 1) RETURNING *`).get(hash, firmId);
  const ws = await db.prepare(`INSERT INTO workspaces (client_name, firm_id, frameworks, timezone) VALUES ('ClearName Bank', ?, '[]', 'UTC') RETURNING *`).get(firmId);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(ws.id);
  await db.prepare(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'consultant')`).run(ws.id, consultant.id);
  await db.prepare(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'client_owner')`).run(ws.id, owner.id);

  const register = require('../lib/tprm/register');
  const assessments = require('../lib/tprm/assessments');
  const recommendations = require('../lib/tprm/recommendations');
  const decisions = require('../lib/tprm/decisions');
  const conditions = require('../lib/tprm/conditions');

  const actor = { user: consultant, ws, perms: new Set(['tp.view', 'tp.manage', 'tp.review']) };
  const clientActor = { user: owner, ws, perms: new Set(require('../lib/rbac').rolePermissions('client_owner')) };
  const created = await register.createThirdParty(db, actor, { name: 'VaultCloud Ltd', status: 'proposed' }, { firstService: { description: 'SaaS' } });
  const tpId = Number(created.thirdParty.id);
  const a = await assessments.start(db, actor, tpId);
  await db.prepare(`UPDATE tp_assessments SET status = 'tier_confirmed', final_tier = 'low', scored_tier = 'low',
    client_decision_owner_id = ?, proposed_by = ?, proposed_at = now(), confirmed_by = ?, confirmed_at = now() WHERE id = ?`)
    .run(owner.id, consultant.id, consultant.id, a.id);
  const a1 = await db.prepare('SELECT row_version FROM tp_assessments WHERE id = ?').get(a.id);
  const v1 = await recommendations.createDraft(db, actor, tpId, a.id, { row_version: String(a1.row_version) });
  await recommendations.saveDraft(db, actor, tpId, a.id, v1.id, {
    outcome: 'approve_with_conditions', residual_rating: 'low', rationale: 'Good with two fixes.', valid_until: '2099-12-31',
    conditions: [
      { description: 'Publish annual penetration test summary', owner: 'client', due_date: '2099-06-30' },
      { description: 'Enforce MFA for all production support engineers', owner: 'client', due_date: '2099-07-31' },
    ],
    row_version: String(v1.row_version),
  });
  const v1Now = await db.prepare('SELECT row_version FROM tp_recommendations WHERE id = ?').get(v1.id);
  await recommendations.issue(db, actor, tpId, a.id, v1.id, { row_version: String(v1Now.row_version) });
  await decisions.recordDecision(db, clientActor, v1.id, { outcome: 'approve_with_conditions' });
  const c2 = await db.prepare('SELECT * FROM tp_conditions WHERE recommendation_id = ? AND position = 2').get(v1.id);
  await conditions.submitProof(db, clientActor, { via: 'portal', conditionId: c2.id, thirdPartyId: tpId, assessmentId: a.id }, [], { note: 'MFA enforced across all engineers.', row_version: String(c2.row_version) });

  const c = makeClient(env.app);
  try {
    const lp = await c.get('/login');
    const csrf = (lp.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
    assert.equal((await c.post('/login', { email: consultant.email, password: pw, _csrf: csrf }, { csrf: false })).status, 302);

    const home = await c.get('/tprm');
    assert.equal(home.status, 200);
    assert.match(home.text, /Check evidence: Enforce MFA for all production support engineers/);
    assert.match(home.text, /VaultCloud Ltd/);
    assert.match(home.text, /ClearName Bank/);
    assert.doesNotMatch(home.text, /Check the evidence for condition 2/);
  } finally {
    await c.close();
  }
});
