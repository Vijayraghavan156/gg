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

test('dashboard Attention column shows the same TPRM needs-you count as /tprm and links to /tprm?client=...#needs', async () => {
  const pw = 'DashAttPass!2026#9';
  const user = await db.prepare(`INSERT INTO users (email, name, password_hash, firm_role, firm_id, user_type, active)
    VALUES ('dash-att@test.local', 'Riya Consultant', ?, 'consultant', ?, 'firm', 1) RETURNING *`).get(await bcrypt.hash(pw, 4), firmId);
  const ws = await db.prepare(`INSERT INTO workspaces (client_name, firm_id, frameworks, timezone)
    VALUES ('Att Bank', ?, '[]', 'UTC') RETURNING *`).get(firmId);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(ws.id);
  await db.prepare(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'consultant')`).run(ws.id, user.id);

  const register = require('../lib/tprm/register');
  const assessments = require('../lib/tprm/assessments');
  const actor = { user, ws, perms: new Set(['tp.view', 'tp.manage', 'tp.review']) };
  for (const name of ['Vendor Alpha', 'Vendor Beta']) {
    const created = await register.createThirdParty(db, actor, { name, status: 'proposed' }, { firstService: { description: 'Cloud service' } });
    await assessments.start(db, actor, Number(created.thirdParty.id));
  }

  const c = makeClient(env.app);
  try {
    const loginPage = await c.get('/login');
    const csrf = (loginPage.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
    const login = await c.post('/login', { email: user.email, password: pw, _csrf: csrf }, { csrf: false });
    assert.equal(login.status, 302);

    const tprm = await c.get('/tprm');
    assert.equal(tprm.status, 200);
    assert.match(tprm.text, /2 things need you\./);

    const dash = await c.get('/dashboard');
    assert.equal(dash.status, 200);
    assert.match(dash.text, new RegExp(`href="/tprm\\?client=${ws.id}#needs">2 need you</a>`));
  } finally {
    await c.close();
  }
});
