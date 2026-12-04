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

const shown = text => text.replace(/<textarea[^>]*>[\s\S]*?<\/textarea>/g, '').replace(/<input[^>]*>/g, '');
const count = (text, needle) => shown(text).split(needle).length - 1;

function tabPanel(text) {
  const start = text.indexOf('data-tprm-tab-panel="recommendation"');
  assert.ok(start > -1, 'the recommendation tab is shown');
  const end = text.indexOf('data-tprm-anchor-tabs', start);
  return text.slice(start, end > -1 ? end : undefined);
}

async function getFollow(c, url) {
  let res = await c.get(url);
  for (let i = 0; i < 3 && res.status === 302; i += 1) res = await c.get(res.headers.location);
  assert.equal(res.status, 200, url);
  return res;
}

test('the recommendation tab shows each condition and each decision reason once, also with the details opened by the step', async () => {
  const pw = 'RecRepeatPass!2026#4';
  const hash = await bcrypt.hash(pw, 4);
  const consultant = await db.prepare(`INSERT INTO users (email, name, password_hash, firm_role, firm_id, user_type, active)
    VALUES ('recrep-c@test.local', 'Repeat Consultant', ?, 'consultant', ?, 'firm', 1) RETURNING *`).get(hash, firmId);
  const owner = await db.prepare(`INSERT INTO users (email, name, password_hash, firm_role, firm_id, user_type, active)
    VALUES ('recrep-o@test.local', 'Repeat Sponsor', ?, NULL, ?, 'client', 1) RETURNING *`).get(hash, firmId);
  const ws = await db.prepare(`INSERT INTO workspaces (client_name, firm_id, frameworks, timezone) VALUES ('RecRepeat Bank', ?, '[]', 'UTC') RETURNING *`).get(firmId);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(ws.id);
  await db.prepare(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'consultant')`).run(ws.id, consultant.id);
  await db.prepare(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'client_owner')`).run(ws.id, owner.id);

  const register = require('../lib/tprm/register');
  const assessments = require('../lib/tprm/assessments');
  const recommendations = require('../lib/tprm/recommendations');
  const decisions = require('../lib/tprm/decisions');

  const actor = { user: consultant, ws, perms: new Set(['tp.view', 'tp.manage', 'tp.review']) };
  const clientActor = { user: owner, ws, perms: new Set(require('../lib/rbac').rolePermissions('client_owner')) };
  const created = await register.createThirdParty(db, actor, { name: 'Repeat Vendor', status: 'proposed' }, { firstService: { description: 'SaaS' } });
  const tpId = Number(created.thirdParty.id);
  const a = await assessments.start(db, actor, tpId);
  await db.prepare(`UPDATE tp_assessments SET status = 'tier_confirmed', final_tier = 'medium', scored_tier = 'medium',
    client_decision_owner_id = ?, proposed_by = ?, proposed_at = now(), confirmed_by = ?, confirmed_at = now() WHERE id = ?`)
    .run(owner.id, consultant.id, consultant.id, a.id);
  const rowOf = async (table, id) => String((await db.prepare(`SELECT row_version FROM ${table} WHERE id = ?`).get(id)).row_version);

  const v1 = await recommendations.createDraft(db, actor, tpId, a.id, { row_version: await rowOf('tp_assessments', a.id) });
  await recommendations.saveDraft(db, actor, tpId, a.id, v1.id, {
    outcome: 'approve_with_conditions', residual_rating: 'medium', rationale: 'First rationale.', valid_until: '2099-12-31',
    conditions: [{ description: 'Rotate the signing keys every quarter', owner: 'vendor', due_date: '2099-06-30' }],
    row_version: await rowOf('tp_recommendations', v1.id),
  });
  await recommendations.issue(db, actor, tpId, a.id, v1.id, { row_version: await rowOf('tp_recommendations', v1.id) });
  await decisions.recordDecision(db, clientActor, v1.id, { outcome: 'request_more_information', rationale: 'Send the penetration test dates first.' });

  const c = makeClient(env.app);
  try {
    const lp = await c.get('/login');
    const csrf = (lp.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
    assert.equal((await c.post('/login', { email: consultant.email, password: pw, _csrf: csrf }, { csrf: false })).status, 302);
    const tpBase = `/tprm/clients/${ws.id}/third-parties/${tpId}`;
    const aBase = `${tpBase}/assessments/${a.id}`;

    for (const url of [`${tpBase}?tab=recommendation`, `${aBase}?step=decision`]) {
      const panel = tabPanel((await getFollow(c, url)).text);
      assert.equal(count(panel, 'Send the penetration test dates first.'), 1, `the question is shown once on ${url}`);
      assert.equal(count(panel, 'Rotate the signing keys every quarter'), 1, `the condition is shown once on ${url}`);
    }

    const v2 = await recommendations.startNewVersion(db, actor, tpId, a.id, { reason: 'Added the penetration test dates.' });
    await recommendations.saveDraft(db, actor, tpId, a.id, v2.id, {
      outcome: 'approve_with_conditions', residual_rating: 'low', rationale: 'Second rationale.', valid_until: '2099-12-31',
      conditions: [{ description: 'Encrypt the customer backups at rest', owner: 'vendor', due_date: '2099-06-30' }],
      row_version: await rowOf('tp_recommendations', v2.id),
    });
    await recommendations.issue(db, actor, tpId, a.id, v2.id, { row_version: await rowOf('tp_recommendations', v2.id) });
    await decisions.recordDecision(db, clientActor, v2.id, { outcome: 'approve_with_conditions', rationale: 'Accepted while the backups are encrypted.' });

    const urls = [
      `${tpBase}?tab=recommendation`,
      `${tpBase}?tab=recommendation&step=decision`,
      `${aBase}?step=decision`,
      `${aBase}?step=recommendation`,
      `${tpBase}?tab=recommendation&part=revise`,
    ];
    for (const url of urls) {
      const page = (await getFollow(c, url)).text;
      const panel = tabPanel(page);
      assert.equal(count(panel, 'Encrypt the customer backups at rest'), 1, `the condition is shown once on ${url}`);
      assert.equal(count(panel, 'Accepted while the backups are encrypted.'), 1, `the current decision reasons are shown once on ${url}`);
      assert.equal(count(panel, 'Send the penetration test dates first.'), 1, `the version 1 decision reasons are shown once on ${url}`);
      assert.match(panel, /data-tprm-client-decision-box>[\s\S]*?Accepted while the backups are encrypted\./);
      assert.match(panel, /data-tprm-earlier-decision="1">[^<]*<b>Need more information<\/b>[^<]*Send the penetration test dates first\./);
    }
    const opened = tabPanel((await getFollow(c, `${aBase}?step=decision`)).text);
    assert.match(opened, /id="recommendation-more" open data-tprm-recommendation-more/);
    assert.match(opened, /data-tprm-condition="\d+"/);
    assert.doesNotMatch(opened, /data-tprm-rec-condition[ >]/);
    assert.match(opened, /data-tprm-rec-conditions-below>Its condition is listed under <a href="#conditions">Conditions<\/a>/);
  } finally {
    await c.close();
  }
});
