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

test('Conditions page hides Remind for supplier conditions without an evidence link and shows Remind once a link exists', async () => {
  const pw = 'CondRemPass!2026#9';
  const hash = await bcrypt.hash(pw, 4);
  const consultant = await db.prepare(`INSERT INTO users (email, name, password_hash, firm_role, firm_id, user_type, active)
    VALUES ('condrem-c@test.local', 'Riya Consultant', ?, 'consultant', ?, 'firm', 1) RETURNING *`).get(hash, firmId);
  const owner = await db.prepare(`INSERT INTO users (email, name, password_hash, firm_role, firm_id, user_type, active)
    VALUES ('condrem-o@test.local', 'Arjun Owner', ?, NULL, ?, 'client', 1) RETURNING *`).get(hash, firmId);
  const ws = await db.prepare(`INSERT INTO workspaces (client_name, firm_id, frameworks, timezone) VALUES ('CondRem Bank', ?, '[]', 'UTC') RETURNING *`).get(firmId);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(ws.id);
  await db.prepare(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'consultant')`).run(ws.id, consultant.id);
  await db.prepare(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'client_owner')`).run(ws.id, owner.id);

  const register = require('../lib/tprm/register');
  const assessments = require('../lib/tprm/assessments');
  const recommendations = require('../lib/tprm/recommendations');
  const decisions = require('../lib/tprm/decisions');
  const conditionLinks = require('../lib/tprm/condition-links');

  const actor = { user: consultant, ws, perms: new Set(['tp.view', 'tp.manage', 'tp.review']) };
  const clientActor = { user: owner, ws, perms: new Set(require('../lib/rbac').rolePermissions('client_owner')) };
  const created = await register.createThirdParty(db, actor, { name: 'NoLink Vendor', status: 'proposed' }, { firstService: { description: 'SaaS' } });
  const tpId = Number(created.thirdParty.id);
  await db.prepare(`INSERT INTO tp_vendor_people (workspace_id, third_party_id, email, name, role) VALUES (?, ?, 'rep@nolink.example', 'Vendor Rep', 'main')`).run(ws.id, tpId);
  const a = await assessments.start(db, actor, tpId);
  await db.prepare(`UPDATE tp_assessments SET status = 'tier_confirmed', final_tier = 'low', scored_tier = 'low',
    client_decision_owner_id = ?, proposed_by = ?, proposed_at = now(), confirmed_by = ?, confirmed_at = now() WHERE id = ?`)
    .run(owner.id, consultant.id, consultant.id, a.id);
  const a1 = await db.prepare('SELECT row_version FROM tp_assessments WHERE id = ?').get(a.id);
  const v1 = await recommendations.createDraft(db, actor, tpId, a.id, { row_version: String(a1.row_version) });
  await recommendations.saveDraft(db, actor, tpId, a.id, v1.id, {
    outcome: 'approve_with_conditions', residual_rating: 'low', rationale: 'Good with one fix.', valid_until: '2099-12-31',
    conditions: [{ description: 'Send SOC 2 bridge letter', owner: 'vendor', due_date: '2099-06-30' }],
    row_version: String(v1.row_version),
  });
  const v1Now = await db.prepare('SELECT row_version FROM tp_recommendations WHERE id = ?').get(v1.id);
  await recommendations.issue(db, actor, tpId, a.id, v1.id, { row_version: String(v1Now.row_version) });
  await decisions.recordDecision(db, clientActor, v1.id, { outcome: 'approve_with_conditions' });
  const cond = await db.prepare('SELECT id FROM tp_conditions WHERE recommendation_id = ?').get(v1.id);

  const c = makeClient(env.app);
  try {
    const lp = await c.get('/login');
    const csrf = (lp.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
    assert.equal((await c.post('/login', { email: consultant.email, password: pw, _csrf: csrf }, { csrf: false })).status, 302);

    const before = await c.get(`/tprm/conditions?client=${ws.id}`);
    assert.equal(before.status, 200);
    const rowBefore = (before.text.match(new RegExp(`<tr id="condition-row-${cond.id}"[\\s\\S]*?</tr>`)) || [''])[0];
    assert.match(rowBefore, /No evidence link sent to them yet/);
    assert.match(rowBefore, /Send the evidence link/);
    assert.doesNotMatch(rowBefore, /data-tprm-condition-remind/, 'Remind is hidden while no evidence link exists');

    await conditionLinks.create(db, actor, tpId, a.id, { recipient_name: 'Vendor Rep', recipient_email: 'rep@nolink.example', expires_in_days: '30' });
    const after = await c.get(`/tprm/conditions?client=${ws.id}`);
    const rowAfter = (after.text.match(new RegExp(`<tr id="condition-row-${cond.id}"[\\s\\S]*?</tr>`)) || [''])[0];
    assert.match(rowAfter, /data-tprm-condition-remind/, 'Remind appears once an evidence link is active');
  } finally {
    await c.close();
  }
});
