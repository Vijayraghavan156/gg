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

test('after confirming criticality, the tab is named Questionnaire, Continue leads to it, and Email the link to them is ticked by default', async () => {
  const pw = 'QStepPass!2026#9';
  const user = await db.prepare(`INSERT INTO users (email, name, password_hash, firm_role, firm_id, user_type, active)
    VALUES ('qstep@test.local', 'Riya Consultant', ?, 'consultant', ?, 'firm', 1) RETURNING *`).get(await bcrypt.hash(pw, 4), firmId);
  const ws = await db.prepare(`INSERT INTO workspaces (client_name, firm_id, frameworks, timezone) VALUES ('QStep Bank', ?, '[]', 'UTC') RETURNING *`).get(firmId);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(ws.id);
  await db.prepare(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'consultant')`).run(ws.id, user.id);

  const register = require('../lib/tprm/register');
  const assessments = require('../lib/tprm/assessments');
  const questionnaires = require('../lib/tprm/questionnaires');
  const actor = { user, ws, perms: new Set(['tp.view', 'tp.manage', 'tp.review']) };
  const created = await register.createThirdParty(db, actor, { name: 'QStep Vendor', status: 'proposed' }, { firstService: { description: 'SaaS' } });
  const tpId = Number(created.thirdParty.id);
  const a = await assessments.start(db, actor, tpId);
  await db.prepare(`UPDATE tp_assessments SET status = 'tier_confirmed', final_tier = 'low', scored_tier = 'low',
    proposed_by = ?, proposed_at = now(), confirmed_by = ?, confirmed_at = now() WHERE id = ?`).run(user.id, user.id, a.id);
  await questionnaires.prepare(db, actor, tpId, a.id, { delivery_model: 'vendor_hosted' });

  const c = makeClient(env.app);
  try {
    const lp = await c.get('/login');
    const csrf = (lp.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
    assert.equal((await c.post('/login', { email: user.email, password: pw, _csrf: csrf }, { csrf: false })).status, 302);

    const overview = await c.get(`/tprm/clients/${ws.id}/third-parties/${tpId}`);
    assert.equal(overview.status, 200);
    assert.match(overview.text, /data-tprm-tab="answers">Questionnaire<\/a>/);
    assert.match(overview.text, /href="[^"]*\?tab=answers&amp;step=questionnaire#questionnaire" data-tprm-main-action="continue"/);
    assert.doesNotMatch(overview.text, /&amp;amp;/, 'stepper link is never double-escaped');
    assert.match(overview.text, /data-tprm-step="questionnaire"[\s\S]*?href="[^"]*\?tab=answers&amp;step=questionnaire#questionnaire"/);

    const qPage = await c.get(`/tprm/clients/${ws.id}/third-parties/${tpId}?tab=answers&step=questionnaire`);
    assert.equal(qPage.status, 200);
    assert.match(qPage.text, /<input type="checkbox" name="send_email" value="1" checked> <span>Email the link to them<\/span>/);
    assert.doesNotMatch(qPage.text, /for the confirmed tier/i);

    const detailsPage = await c.get(`/tprm/clients/${ws.id}/third-parties/${tpId}?step=details`);
    assert.equal(detailsPage.status, 200);
    assert.doesNotMatch(detailsPage.text, /Status<\/dt><dd>[^<]*\bTier\b/);
  } finally {
    await c.close();
  }
});
