'use strict';

process.env.EMAIL_DELIVERY_DISABLED = '0';
for (const name of ['RESEND_API_KEY', 'BREVO_API_KEY', 'GMAIL_USER', 'GMAIL_APP_PASSWORD', 'SES_REGION']) process.env[name] = '';
process.env.EMAIL_DEV_OUTBOX = require('node:path').join(require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'tprm-sig-outbox-')), 'outbox.log');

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
  await db.prepare("UPDATE firms SET name = 'Test Advisory Partners' WHERE id = ?").run(firmId);
});

test.after(async () => {
  if (env && env.client) await env.client.close();
});

test('sidebar user name links to /tprm/profile and sending a reminder without a signature shows a one-time notice', async () => {
  const pw = 'SigTestPass!2026#9';
  const user = await db.prepare(`INSERT INTO users (email, name, password_hash, firm_role, firm_id, user_type, active)
    VALUES ('sig-cons@test.local', 'Riya Consultant', ?, 'consultant', ?, 'firm', 1) RETURNING *`).get(await bcrypt.hash(pw, 4), firmId);
  const ws = await db.prepare(`INSERT INTO workspaces (client_name, firm_id, frameworks, timezone) VALUES ('Sig Bank', ?, '[]', 'UTC') RETURNING *`).get(firmId);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(ws.id);
  await db.prepare(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'consultant')`).run(ws.id, user.id);

  const register = require('../lib/tprm/register');
  const assessments = require('../lib/tprm/assessments');
  const questionnaires = require('../lib/tprm/questionnaires');
  const actor = { user, ws, perms: new Set(['tp.view', 'tp.manage', 'tp.review']) };

  async function makeSentVendor(name, email) {
    const created = await register.createThirdParty(db, actor, { name, status: 'proposed' }, { firstService: { description: 'SaaS' } });
    const tpId = Number(created.thirdParty.id);
    const a = await assessments.start(db, actor, tpId);
    await db.prepare(`UPDATE tp_assessments SET status = 'tier_confirmed', final_tier = 'low', scored_tier = 'low',
      proposed_by = ?, proposed_at = now(), confirmed_by = ?, confirmed_at = now() WHERE id = ?`).run(user.id, user.id, a.id);
    const prep = await questionnaires.prepare(db, actor, tpId, a.id, { delivery_model: 'vendor_hosted' });
    await questionnaires.createLink(db, actor, tpId, a.id, {
      row_version: prep.row_version, recipient_name: 'Vendor Rep', recipient_email: email, expires_in_days: '14',
    });
    return { tpId, aId: a.id };
  }

  const v1 = await makeSentVendor('Sig Vendor One', 'v1@sig.example');
  const v2 = await makeSentVendor('Sig Vendor Two', 'v2@sig.example');

  const c = makeClient(env.app);
  try {
    const lp = await c.get('/login');
    const csrf = (lp.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
    assert.equal((await c.post('/login', { email: user.email, password: pw, _csrf: csrf }, { csrf: false })).status, 302);

    const home = await c.get('/tprm');
    assert.equal(home.status, 200);
    assert.match(home.text, /<a href="\/profile"[^>]*data-firm-profile-name[^>]*>Riya Consultant<\/a>/);
    const profRedir = await c.get('/profile');
    assert.equal(profRedir.status, 302);
    assert.equal(profRedir.location, '/tprm/profile');
    assert.doesNotMatch(home.text, /data-tprm-no-signature-notice/);

    const remind1 = await c.post(`/tprm/clients/${ws.id}/third-parties/${v1.tpId}/assessments/${v1.aId}/questionnaire/remind`, {});
    assert.equal(remind1.status, 302);
    const after1 = await c.get(remind1.location);
    assert.equal(after1.status, 200);
    assert.match(after1.text, /data-tprm-no-signature-notice/);
    assert.match(after1.text, /href="\/tprm\/profile" data-tprm-no-signature-link/);

    const remind2 = await c.post(`/tprm/clients/${ws.id}/third-parties/${v2.tpId}/assessments/${v2.aId}/questionnaire/remind`, {});
    assert.equal(remind2.status, 302);
    const after2 = await c.get(remind2.location);
    assert.equal(after2.status, 200);
    assert.doesNotMatch(after2.text, /data-tprm-no-signature-notice/, 'notice is shown only once per session');
  } finally {
    await c.close();
  }
});
