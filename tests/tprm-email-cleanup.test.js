'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const bcrypt = require('bcrypt');
const { bootClient, makeClient } = require('./helpers');

let env;
let db;
let firmId;
let manager;
let ws;
let outboxPath;

test.before(async () => {
  outboxPath = path.join(os.tmpdir(), `email-cleanup-outbox-${process.pid}-${Date.now()}.log`);
  process.env.EMAIL_DEV_OUTBOX = outboxPath;
  env = await bootClient();
  db = env.db;
  firmId = (await db.prepare('SELECT id FROM firms ORDER BY id LIMIT 1').get()).id;
  manager = await db.prepare(`INSERT INTO users (email, name, password_hash, firm_role, firm_id, user_type)
    VALUES ('em-mgr@test.local', 'Ritu Manager', ?, 'manager', ?, 'firm') RETURNING id, email, name, firm_role, firm_id, user_type`)
    .get(await bcrypt.hash('EmailMgr!2026#9', 4), firmId);
  ws = await db.prepare(`INSERT INTO workspaces (client_name, firm_id, timezone) VALUES ('Ledgerline Bank', ?, 'UTC') RETURNING *`).get(firmId);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(ws.id);
  await db.prepare(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'consultant')`).run(ws.id, manager.id);
});

test.after(async () => {
  if (env && env.client) await env.client.close();
  try { fs.unlinkSync(outboxPath); } catch (_) {}
});

test('decision email maps request_more_information to plain words and truncates long rationales at a word boundary', () => {
  const email = require('../lib/email');
  const std = require('../lib/tprm/email-standard');
  const render = require('../lib/tprm/email-render');
  const longReason = `${'wordblock '.repeat(59)}supercalifragilisticexpialidocious trailing`;

  const rendered = email.renderTprmEmail('consultant_client_decided', {
    toName: 'Ritu',
    clientName: 'Ledgerline Bank',
    thirdPartyName: 'Ledgerline Payments Pvt Ltd',
    outcomeLabel: 'request_more_information',
    recommendedLabel: 'approve_with_conditions',
    version: 1,
    deciderName: 'Vikram CISO',
    diverges: false,
    rationale: longReason,
    url: 'https://example.test/assessment',
  });
  assert.equal(rendered.subject, '[Ledgerline Bank] Decision on Ledgerline Payments Pvt Ltd: Need more information');
  assert.doesNotMatch(rendered.subject, /request_more_information/);
  assert.doesNotMatch(rendered.text, /request_more_information/);
  assert.match(rendered.text, /wordblock\.\.\./, 'truncates at word boundary with ellipsis');
  assert.doesNotMatch(rendered.text, /supercali\.\.\./, 'does not cut mid-word');

  const stdRendered = render.render(std.defFor('consultant_client_decided'), std.standardWording('consultant_client_decided'), {
    toName: 'Ritu',
    clientName: 'Ledgerline Bank',
    thirdPartyName: 'Ledgerline Payments Pvt Ltd',
    outcomeLabel: 'request_more_information',
    recommendedLabel: 'approve_with_conditions',
    version: 1,
    deciderName: 'Vikram CISO',
    diverges: false,
    rationale: longReason,
    url: 'https://example.test/assessment',
  });
  assert.equal(stdRendered.subject, rendered.subject);
  assert.match(stdRendered.text, /wordblock\.\.\./);
  assert.doesNotMatch(stdRendered.text, /supercali\.\.\./);
});

test('invitations never print My firm and always use the firm letterhead display name when set', async () => {
  const emailLib = require('../lib/email');
  await db.prepare(`UPDATE firms SET name = 'My firm' WHERE id = ?`).run(firmId);
  await db.prepare('DELETE FROM tp_letterheads WHERE firm_id = ?').run(firmId);

  const beforeLen = fs.existsSync(outboxPath) ? fs.readFileSync(outboxPath, 'utf8').length : 0;
  await emailLib.sendInviteEmail({
    toEmail: 'first-invite@test.local',
    toName: 'Arun',
    inviterName: 'Ritu Manager',
    firmName: 'My firm',
    role: 'Client sponsor',
    token: 'tok-no-name-1',
    expiresAt: new Date(Date.now() + 86400000).toISOString(),
    firmId,
  });
  const firstEntry = fs.readFileSync(outboxPath, 'utf8').slice(beforeLen);
  assert.doesNotMatch(firstEntry, /My firm/, 'never prints placeholder My firm');

  await db.prepare(`INSERT INTO tp_letterheads (firm_id, display_name) VALUES (?, 'NopalCyber')`).run(firmId);
  const midLen = fs.readFileSync(outboxPath, 'utf8').length;
  await emailLib.sendInviteEmail({
    toEmail: 'second-invite@test.local',
    toName: 'Divya',
    inviterName: 'Ritu Manager',
    firmName: 'My firm',
    role: 'Client sponsor',
    token: 'tok-with-name-2',
    expiresAt: new Date(Date.now() + 86400000).toISOString(),
    firmId,
  });
  const secondEntry = fs.readFileSync(outboxPath, 'utf8').slice(midLen);
  assert.match(secondEntry, /NopalCyber/, 'uses letterhead display name on invitations');
  assert.doesNotMatch(secondEntry, /My firm/);
});

test('spec text is removed from client and firm screens, email editor warns when saved wording differs, and hand-sent emails preview', async () => {
  const viewsDir = path.join(__dirname, '..', 'views');
  for (const f of fs.readdirSync(viewsDir)) {
    if (!f.endsWith('.ejs')) continue;
    const text = fs.readFileSync(path.join(viewsDir, f), 'utf8');
    assert.doesNotMatch(text, /at most 3 per stage/i, `${f} has no spec text`);
    assert.doesNotMatch(text, /At most .* cards per column/i, `${f} has no board spec text`);
  }

  const register = require('../lib/tprm/register');
  const assessments = require('../lib/tprm/assessments');
  const firmActor = { user: manager, ws, perms: new Set(['tp.view', 'tp.manage', 'tp.review', 'tp.settings']) };
  const created = await register.createThirdParty(db, firmActor, { name: 'Preview Vendor Ltd', status: 'proposed' }, { firstService: { description: 'Hosting' } });
  const tpId = Number(created.thirdParty.id);
  const a = await assessments.start(db, firmActor, tpId);

  await db.prepare(`INSERT INTO tp_email_templates (firm_id, kind, subject, headline, opening, closing, format, config, updated_by)
    VALUES (?, 'vendor_invitation', 'Custom subject for {client}', 'Custom heading', 'Custom note', '', 'plain', '{}'::jsonb, ?)
    ON CONFLICT (firm_id, kind) DO UPDATE SET subject = EXCLUDED.subject, headline = EXCLUDED.headline`).run(firmId, manager.id);

  const sess = makeClient(env.app);
  try {
    const loginPage = await sess.get('/login');
    const csrf = (loginPage.text.match(/name="_csrf" value="([^"]+)"/) || [])[1] || '';
    const logged = await sess.post('/login', { _csrf: csrf, email: 'em-mgr@test.local', password: 'EmailMgr!2026#9' });
    assert.equal(logged.status, 302);

    const editor = await sess.get('/tprm/settings/emails/vendor_invitation/edit');
    assert.equal(editor.status, 200);
    assert.match(editor.text, /<p class="fh-sub" role="status" data-tprm-email-differs-warning>/, 'editor warning uses plain text, not a tinted box');
    assert.doesNotMatch(editor.text, /<div class="em-note"[^>]*data-tprm-email-differs-warning/);
    assert.match(editor.text, /NopalCyber/, 'sidebar shows firm display name');
    assert.doesNotMatch(editor.text, />My firm</, 'sidebar never shows placeholder My firm');

    await db.prepare(`UPDATE tp_assessments SET status = 'tier_confirmed', final_tier = 'medium', scored_tier = 'medium',
      proposed_by = ?, proposed_at = now(), confirmed_by = ?, confirmed_at = now() WHERE id = ?`).run(manager.id, manager.id, a.id);
    const questionnaires = require('../lib/tprm/questionnaires');
    const prep = await questionnaires.prepare(db, firmActor, tpId, a.id, { delivery_model: 'vendor_hosted' });
    const realTotal = Number(prep.vendor_question_count);

    const editCsrf = (editor.text.match(/name="_csrf" value="([^"]+)"/) || [])[1] || '';
    const preview = await sess.post(`/tprm/clients/${ws.id}/third-parties/${tpId}/assessments/${a.id}/questionnaire/email-preview`, {
      _csrf: editCsrf,
      preview_kind: 'vendor_invitation',
      row_version: String(prep.row_version),
      recipient_name: 'Sam Vendor',
      recipient_email: 'sam@vendor.test',
      expires_in_days: '14',
      send_email: '1',
    });
    assert.equal(preview.status, 200);
    assert.match(preview.text, /data-tprm-hand-email-preview/);
    assert.match(preview.text, /<p class="fh-sub" role="status" data-tprm-preview-differs>/, 'preview warning uses plain text');
    assert.match(preview.text, /Custom subject for Ledgerline Bank/);
    assert.match(preview.text, /data-tprm-preview-to>Sam Vendor &lt;sam@vendor\.test&gt;</);
    assert.doesNotMatch(preview.text, /Preview Person/);

    await questionnaires.createLink(db, firmActor, tpId, a.id, {
      row_version: prep.row_version, recipient_name: 'Sam Vendor', recipient_email: 'sam@vendor.test', expires_in_days: '14',
    });
    const remPreview = await sess.post(`/tprm/clients/${ws.id}/third-parties/${tpId}/assessments/${a.id}/questionnaire/email-preview`, {
      _csrf: editCsrf,
      preview_kind: 'vendor_reminder_7',
    });
    assert.equal(remPreview.status, 200);
    assert.match(remPreview.text, new RegExp(`0 of ${realTotal} questions`), 'reminder preview shows real answered and total counts, not sample 28 of 66');
    assert.doesNotMatch(remPreview.text, /28 of 66/);
    assert.match(remPreview.text, /data-tprm-preview-to>Sam Vendor &lt;sam@vendor\.test&gt;</);

    await db.prepare('DELETE FROM tp_letterheads WHERE firm_id = ?').run(firmId);
    const noNamePage = await sess.get('/tprm');
    assert.equal(noNamePage.status, 200);
    assert.match(noNamePage.text, /data-firm-name-missing>Set firm name</);
    assert.doesNotMatch(noNamePage.text, />My firm</);
  } finally {
    await sess.close();
  }
});
