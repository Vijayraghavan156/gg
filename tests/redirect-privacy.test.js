'use strict';

for (const name of ['RESEND_API_KEY', 'BREVO_API_KEY', 'GMAIL_USER', 'GMAIL_APP_PASSWORD', 'SES_REGION']) process.env[name] = '';
process.env.EMAIL_DEV_OUTBOX = require('node:path').join(require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'redirect-privacy-outbox-')), 'outbox.log');

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { bootClient, flashOf } = require('./helpers');

let env;
let client;
let db;
let firmId;
let userId;

const PERSONAL = /@|%40|Ira|Invitee|Ready|Cleo|Approver|Rita|Reader/;

async function flashed(res, expected) {
  assert.equal(res.status, 302, `got ${res.status}`);
  assert.doesNotMatch(String(res.location), PERSONAL, `nothing personal in ${res.location}`);
  assert.doesNotMatch(String(res.location), /[?&](?:toast|notice|msg)=/);
  const text = await flashOf(client, res);
  assert.match(text, expected);
  return text;
}

test.before(async () => {
  env = await bootClient();
  client = env.client;
  db = require('../db').db;
  firmId = (await db.prepare('SELECT id FROM firms ORDER BY id LIMIT 1').get()).id;
  userId = (await db.prepare('SELECT id FROM users WHERE email=?').get(env.login.email)).id;
});

test.after(async () => { if (client) await client.close(); });

test('admin user actions show their message once, on the next page, with no name or address in the URL', async () => {
  await flashed(await client.post('/admin/users/invite', { email: 'invitee.private@example.test', name: 'Ira Invitee', user_type: 'firm', firm_role: 'consultant' }),
    /^Invitation sent to Ira Invitee\. Link expires in 7 days\.$/);
  assert.ok(await db.prepare('SELECT 1 FROM user_invitations WHERE email=?').get('invitee.private@example.test'), 'the invitation is still created');

  await flashed(await client.post('/admin/users/create', { email: 'al.ready@example.test', name: 'Al Ready', password: 'temporary-pass-1234', firm_role: 'consultant' }),
    /^Created Al Ready\. Share the temp password with them\. They can set their own password with Forgot password on the sign-in page\.$/);
  const al = await db.prepare('SELECT id FROM users WHERE email=?').get('al.ready@example.test');

  await flashed(await client.post('/admin/users/send-reset', { email: 'al.ready@example.test' }), /^Password-reset link sent to Al Ready\. Expires in 1 hour\.$/);
  await flashed(await client.post(`/admin/users/${al.id}/firm-role`, { firm_role: 'manager' }), /^Updated Al Ready to /);
  await db.prepare('UPDATE users SET active=0 WHERE id=?').run(al.id);
  await flashed(await client.post(`/admin/users/${al.id}/reactivate`, {}), /^Reactivated Al Ready\./);

  const unknown = await client.post('/admin/users/send-reset', { email: 'nobody.here@example.test' });
  assert.doesNotMatch(String(unknown.location), /@|%40/);
});

test('inviting an address that already has an account offers the reset without putting the address in the URL', async () => {
  const res = await client.post('/admin/users/invite', { email: 'al.ready@example.test', name: 'Al Ready', user_type: 'firm', firm_role: 'consultant' });
  assert.equal(res.status, 302);
  assert.doesNotMatch(String(res.location), /@|%40/);
  const page = await client.get(res.location);
  assert.match(page.text, /An active account already exists for that email address/);
  assert.match(page.text, /name="email" value="al\.ready@example\.test"/, 'the page still offers a reset for that account');
});

test('a client invitation from the workspace Team page shows its message once with nothing personal in the URL', async () => {
  const ws = Number((await db.prepare(`INSERT INTO workspaces (firm_id,client_name,frameworks,engagement_outcome)
    VALUES (?,'Privacy Client','["iso27001"]','certification_support')`).run(firmId)).lastInsertRowid);
  await flashed(await client.post(`/workspaces/${ws}/team/invite-client`, { email: 'client.person@example.test', name: 'Cleo Client', role: 'contributor' }),
    /^Invitation sent to Cleo Client\. Link expires in 7 days\.$/);
  const taken = await client.post(`/workspaces/${ws}/team/invite-client`, { email: 'al.ready@example.test', name: 'Al', role: 'contributor' });
  assert.doesNotMatch(String(taken.location), /@|%40/);
});

test('document approver and acknowledgement links show their message once with nothing personal in the URL', async () => {
  const ws = Number((await db.prepare(`INSERT INTO workspaces (firm_id,client_name,frameworks,engagement_outcome)
    VALUES (?,'Approver Client','["iso27001"]','certification_support')`).run(firmId)).lastInsertRowid);
  const doc = Number((await db.prepare(`INSERT INTO generated_docs (workspace_id, name, created_by) VALUES (?, 'Access Policy', ?)`).run(ws, userId)).lastInsertRowid);
  const version = Number((await db.prepare(`INSERT INTO doc_versions (workspace_id, document_id, version, name, content, content_hash, created_by)
    VALUES (?, ?, 1, 'Access Policy', '<p>x</p>', 'h', ?)`).run(ws, doc, userId)).lastInsertRowid);
  const ea = Number((await db.prepare(`INSERT INTO external_approvers (workspace_id, document_id, version_id, sequence, email, name, token_hash, expires_at)
    VALUES (?, ?, ?, 1, 'ann.approver@example.test', 'Ann Approver', ?, '2099-01-01 00:00:00')`).run(ws, doc, version, crypto.randomBytes(16).toString('hex'))).lastInsertRowid);
  await flashed(await client.post(`/workspaces/${ws}/documents/${doc}/external-approvers/${ea}/resend`, {}), /^Approval link resent to Ann Approver$/);
  await flashed(await client.post(`/workspaces/${ws}/documents/${doc}/external-approvers/${ea}/revoke`, {}), /^Approval link revoked for Ann Approver: it no longer works$/);

  const campaign = Number((await db.prepare(`INSERT INTO doc_ack_campaigns (workspace_id, document_id, version_id, name, created_by)
    VALUES (?, ?, ?, 'Read the policy', ?)`).run(ws, doc, version, userId)).lastInsertRowid);
  const reader = Number((await db.prepare(`INSERT INTO doc_ack_recipients (campaign_id, recipient_name, recipient_email, token)
    VALUES (?, 'Rita Reader', 'rita.reader@example.test', ?)`).run(campaign, crypto.randomBytes(16).toString('hex'))).lastInsertRowid);
  await flashed(await client.post(`/workspaces/${ws}/documents/${doc}/acknowledgements/recipients/${reader}/reissue`, {}), /^New link issued for Rita Reader$/);
});

test('a toast never carries an email address, even from an error message', () => {
  const { withToast } = require('../lib/http-helpers');
  const url = withToast('/x?y=1#z', 'Send failed: 550 mailbox jo.bloggs+tag@mail.example.co.uk unavailable', 'error');
  assert.doesNotMatch(url, /@|%40/);
  assert.match(decodeURIComponent(url), /Send failed: 550 mailbox the recipient unavailable/);
  assert.match(url, /#z$/);
});

test('a flash message is stored without addresses and taken only once', () => {
  const { withFlash, takeFlash } = require('../lib/flash');
  const req = { session: {} };
  assert.equal(withFlash(req, '/back', 'Sent to jo@example.test', 'warn'), '/back');
  assert.deepEqual(takeFlash(req, { locals: {} }), { message: 'Sent to the recipient', kind: 'warn' });
  assert.equal(takeFlash(req, { locals: {} }), null);
});
