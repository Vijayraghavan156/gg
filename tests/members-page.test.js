'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcrypt');
const { bootClient, makeClient } = require('./helpers');

let env;
let db;
let firmId;
let wsId;

test.before(async () => {
  env = await bootClient();
  db = env.db;
  firmId = (await db.prepare('SELECT id FROM firms ORDER BY id LIMIT 1').get()).id;
  wsId = Number((await db.prepare(`INSERT INTO workspaces (firm_id, client_name, frameworks, engagement_outcome)
    VALUES (?, 'Members Page Bank', '["iso27001"]', 'certification_support')`).run(firmId)).lastInsertRowid);
});

test.after(async () => {
  if (env && env.client) await env.client.close();
});

test('a weak password re-renders the members page with the policy message and keeps the typed name, email and role', async () => {
  const res = await env.client.post(`/workspaces/${wsId}/members/client`, {
    name: 'Kept Name', email: 'kept.member@bank.test', password: 'Butterflies12', role: 'contributor',
  });
  assert.equal(res.status, 400);
  assert.doesNotMatch(res.text, /Something went wrong/);
  assert.match(res.text, /data-members-client-form>[\s\S]*?data-members-client-error>[^<]+</);
  assert.match(res.text, /name="name" value="Kept Name"/);
  assert.match(res.text, /name="email" type="email" value="kept\.member@bank\.test"/);
  assert.match(res.text, /<option value="contributor" selected>/);
  assert.doesNotMatch(res.text, /<option value="isms_manager" selected>/);
  assert.doesNotMatch(res.text, /Butterflies12/, 'the password is never sent back');
  assert.match(res.text, /name="password" type="password"[^>]*aria-invalid="true" aria-describedby="client-user-error"/);
  assert.equal(await db.prepare('SELECT id FROM users WHERE email = ?').get('kept.member@bank.test'), undefined);
});

test('a consultant without members.add does not see the add forms or remove buttons', async () => {
  const pw = 'MembersPagePass!2026#7';
  const consultant = await db.prepare(`INSERT INTO users (email, name, password_hash, firm_role, firm_id, user_type, active)
    VALUES ('members-c@test.local', 'Plain Consultant', ?, 'consultant', ?, 'firm', 1) RETURNING *`).get(await bcrypt.hash(pw, 4), firmId);
  await db.prepare(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'consultant')`).run(wsId, consultant.id);
  const c = makeClient(env.app);
  try {
    const lp = await c.get('/login');
    const csrf = (lp.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
    assert.equal((await c.post('/login', { email: consultant.email, password: pw, _csrf: csrf }, { csrf: false })).status, 302);
    const page = await c.get(`/workspaces/${wsId}/members`);
    assert.equal(page.status, 200);
    assert.match(page.text, /Plain Consultant/);
    assert.doesNotMatch(page.text, /data-members-client-form|Invite a client user/);
    assert.doesNotMatch(page.text, /Add firm consultant/);
    assert.doesNotMatch(page.text, /\/members\/\d+\/remove/);
  } finally {
    await c.close();
  }
  const manager = await env.client.get(`/workspaces/${wsId}/members`);
  assert.match(manager.text, /data-members-client-form/);
  assert.match(manager.text, /<option value="isms_manager" selected>/);
});
