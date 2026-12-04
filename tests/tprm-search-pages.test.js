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

async function signIn(email, password) {
  const c = makeClient(env.app);
  const lp = await c.get('/login');
  const csrf = (lp.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
  const r = await c.post('/login', { email, password, _csrf: csrf }, { csrf: false });
  assert.equal(r.status, 302);
  return c;
}

test('global search finds main TPRM pages and respects firm vs manager vs client permissions', async () => {
  const pw = 'SearchPerm!2026#9';
  const hash = await bcrypt.hash(pw, 4);
  const ws = await db.prepare(`INSERT INTO workspaces (client_name, firm_id, frameworks, timezone) VALUES ('Search Bank', ?, '[]', 'UTC') RETURNING id`).get(firmId);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(ws.id);
  const consultant = await db.prepare(`INSERT INTO users (email, name, password_hash, firm_role, firm_id, user_type, active)
    VALUES ('srch-cons@test.local', 'Cons User', ?, 'consultant', ?, 'firm', 1) RETURNING id`).get(hash, firmId);
  const manager = await db.prepare(`INSERT INTO users (email, name, password_hash, firm_role, firm_id, user_type, active)
    VALUES ('srch-mgr@test.local', 'Mgr User', ?, 'manager', ?, 'firm', 1) RETURNING id`).get(hash, firmId);
  const clientUser = await db.prepare(`INSERT INTO users (email, name, password_hash, firm_role, firm_id, user_type, active)
    VALUES ('srch-cli@test.local', 'Cli User', ?, NULL, ?, 'client', 1) RETURNING id`).get(hash, firmId);
  await db.prepare(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'consultant')`).run(ws.id, consultant.id);
  await db.prepare(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'manager')`).run(ws.id, manager.id);
  await db.prepare(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'client_sponsor')`).run(ws.id, clientUser.id);

  const cCons = await signIn('srch-cons@test.local', pw);
  const cMgr = await signIn('srch-mgr@test.local', pw);
  const cCli = await signIn('srch-cli@test.local', pw);
  try {
    const search = async (c, q, extra = '') => JSON.parse((await c.get(`/api/search?q=${encodeURIComponent(q)}${extra}`)).text);

    const consCond = await search(cCons, 'conditions');
    assert.ok(consCond.some(r => r.type === 'Page' && r.href === '/tprm/conditions'), 'consultant finds Conditions');
    const consProfile = await search(cCons, 'profile');
    assert.ok(consProfile.some(r => r.type === 'Page' && r.href === '/tprm/profile'), 'consultant finds Your profile');
    const consSettings = await search(cCons, 'settings');
    assert.ok(consSettings.some(r => r.type === 'Page' && r.href === '/tprm/settings'), 'consultant finds TPRM Settings');
    const consLetterhead = await search(cCons, 'letterhead');
    assert.ok(!consLetterhead.some(r => r.href === '/tprm/settings/letterhead'), 'consultant does not see manager-only Letterhead');
    const consConc = await search(cCons, 'concentration');
    assert.ok(!consConc.some(r => r.href === '/tprm/concentration'), 'consultant does not see manager-only Concentration');

    const mgrLetterhead = await search(cMgr, 'letterhead');
    assert.ok(mgrLetterhead.some(r => r.type === 'Page' && r.href === '/tprm/settings/letterhead'), 'manager finds Letterhead');
    const mgrConc = await search(cMgr, 'concentration');
    assert.ok(mgrConc.some(r => r.type === 'Page' && r.href === '/tprm/concentration'), 'manager finds Concentration');

    const cliSearch = await search(cCli, 'settings', `&wsId=${ws.id}`);
    assert.ok(!cliSearch.some(r => String(r.href || '').startsWith('/tprm')), 'client user never sees firm TPRM pages');
  } finally {
    await cCons.close();
    await cMgr.close();
    await cCli.close();
  }
});
