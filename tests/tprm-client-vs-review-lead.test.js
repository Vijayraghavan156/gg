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

test('Client lead vs Review lead are clearly labelled, explained when unset, and Client lead can be set from the client page', async () => {
  const pw = 'LeadDist!2026#9';
  const hash = await bcrypt.hash(pw, 4);
  const c1 = await db.prepare(`INSERT INTO users (email, name, password_hash, firm_role, firm_id, user_type, active)
    VALUES ('lead1@test.local', 'Riya Consultant', ?, 'consultant', ?, 'firm', 1) RETURNING *`).get(hash, firmId);
  const c2 = await db.prepare(`INSERT INTO users (email, name, password_hash, firm_role, firm_id, user_type, active)
    VALUES ('lead2@test.local', 'Dev Manager', ?, 'manager', ?, 'firm', 1) RETURNING *`).get(hash, firmId);
  const ws = await db.prepare(`INSERT INTO workspaces (client_name, firm_id, frameworks, timezone) VALUES ('LeadClear Bank', ?, '[]', 'UTC') RETURNING *`).get(firmId);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(ws.id);
  await db.prepare(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'consultant')`).run(ws.id, c1.id);
  await db.prepare(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'manager')`).run(ws.id, c2.id);

  const register = require('../lib/tprm/register');
  const assessments = require('../lib/tprm/assessments');
  const actor = { user: c1, ws, perms: new Set(['tp.view', 'tp.manage', 'tp.review']) };
  const created = await register.createThirdParty(db, actor, { name: 'ClearLead Vendor', status: 'proposed' }, { firstService: { description: 'SaaS' } });
  const tpId = Number(created.thirdParty.id);
  await assessments.start(db, actor, tpId);

  const s = makeClient(env.app);
  try {
    const lp = await s.get('/login');
    const csrf = (lp.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
    assert.equal((await s.post('/login', { email: c1.email, password: pw, _csrf: csrf }, { csrf: false })).status, 302);

    const homeBefore = await s.get('/tprm');
    assert.equal(homeBefore.status, 200);
    assert.match(homeBefore.text, /No client lead \(reviews assigned individually\)/);
    assert.match(homeBefore.text, /Review lead for this assessment/);

    const clientBefore = await s.get(`/tprm/clients/${ws.id}`);
    assert.equal(clientBefore.status, 200);
    assert.match(clientBefore.text, /No client lead set \(client requests go to any manager or consultant, and each review has its own review lead\)/);
    assert.match(clientBefore.text, /data-tprm-client-lead-form/);
    assert.match(clientBefore.text, /Review lead/);

    const setLead = await s.post(`/tprm/clients/${ws.id}/client-lead`, { lead_consultant_id: String(c2.id) });
    assert.equal(setLead.status, 302);
    assert.equal(Number((await db.prepare('SELECT lead_consultant_id FROM workspaces WHERE id = ?').get(ws.id)).lead_consultant_id), Number(c2.id));

    const clientAfter = await s.get(`/tprm/clients/${ws.id}`);
    assert.match(clientAfter.text, /Client lead: Dev Manager\./);

    const homeAfter = await s.get('/tprm');
    assert.match(homeAfter.text, /Client lead: Dev Manager/);

    const supplier = await s.get(`/tprm/clients/${ws.id}/third-parties/${tpId}`);
    assert.equal(supplier.status, 200);
    assert.match(supplier.text, /<dt>Review lead<\/dt><dd>Riya Consultant<\/dd>/);
    assert.match(supplier.text, /<dt>Client lead<\/dt><dd>Dev Manager<\/dd>/);

    const detailsTab = await s.get(`/tprm/clients/${ws.id}/third-parties/${tpId}?step=details`);
    assert.equal(detailsTab.status, 200);
    assert.match(detailsTab.text, /<dt>Review lead<\/dt>/);
    assert.doesNotMatch(detailsTab.text, /<dt>Lead consultant<\/dt>/);

    const peopleTab = await s.get(`/tprm/clients/${ws.id}/third-parties/${tpId}?tab=people`);
    assert.equal(peopleTab.status, 200);
    assert.match(peopleTab.text, /data-tprm-team-lead><dt>Review lead<\/dt><dd>Riya Consultant<span class="fh-s">Leads the current review</);
    assert.match(peopleTab.text, /data-tprm-team-owner><dt>Default review lead<\/dt><dd>None set</);
    assert.match(peopleTab.text, /<dt>Review lead<\/dt><dd>Riya Consultant<\/dd>/);
    assert.doesNotMatch(peopleTab.text, /No review lead named|Current review lead|Review lead on the current review/);
    assert.doesNotMatch(peopleTab.text, /<dt>Owner<\/dt>|<dt>Lead now<\/dt>/);

    const cleared = await s.post(`/tprm/clients/${ws.id}/client-lead`, { lead_consultant_id: '' });
    assert.equal(cleared.status, 302);
    assert.equal((await db.prepare('SELECT lead_consultant_id FROM workspaces WHERE id = ?').get(ws.id)).lead_consultant_id, null);
  } finally {
    await s.close();
  }
});
