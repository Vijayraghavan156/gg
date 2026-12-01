'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcrypt');
const pg = require('pg');
const { bootClient, makeClient } = require('./helpers');

const PASSWORD = 'request-race-tests-password-1234';

let env;
let db;
let firmId;
let wsId;
let owner;
const sessions = [];

async function makeUser(email, { type = 'firm', role = 'consultant', memberRole = null } = {}) {
  const id = Number((await db.prepare(`INSERT INTO users (email,password_hash,name,user_type,firm_id,firm_role,active)
    VALUES (?,?,?,?,?,?,1)`).run(email, bcrypt.hashSync(PASSWORD, 4), email, type, type === 'firm' ? firmId : null,
    type === 'firm' ? role : null)).lastInsertRowid);
  await db.prepare('INSERT INTO workspace_members (workspace_id,user_id,role) VALUES (?,?,?)').run(wsId, id, memberRole || role);
  return { id, email };
}

async function signIn(user) {
  const session = makeClient(env.app);
  const page = await session.get('/login');
  const csrf = (page.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
  const res = await session.post('/login', { email: user.email, password: PASSWORD, _csrf: csrf }, { csrf: false });
  assert.equal(res.status, 302, `${user.email} signs in`);
  await session.get('/dashboard');
  sessions.push(session);
  return session;
}

async function newRequest(name) {
  const row = await db.prepare(`INSERT INTO tp_client_requests (workspace_id, name, service_description, answers, requested_by)
    VALUES (?, ?, 'Payroll processing', '{}'::jsonb, ?) RETURNING id, row_version`).get(wsId, name, owner.id);
  return { id: Number(row.id), version: String(row.row_version) };
}

async function waitingOnLocks(probe, count) {
  for (let i = 0; i < 200; i++) {
    const r = await probe.query(`SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`);
    if (r.rows[0].n >= count) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`expected ${count} sessions waiting on the request row`);
}

async function raceOn(requestId, actions) {
  const holder = new pg.Client({ connectionString: env.dbUrl });
  await holder.connect();
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM tp_client_requests WHERE id = $1 FOR UPDATE', [requestId]);
    const pending = actions.map(fn => fn());
    await waitingOnLocks(holder, actions.length);
    await holder.query('COMMIT');
    return await Promise.all(pending);
  } finally {
    await holder.end();
  }
}

const suppliersNamed = async name => db.prepare('SELECT id FROM tp_third_parties WHERE workspace_id=? AND name=? ORDER BY id').all(wsId, name);
const servicesOf = async ids => ids.length
  ? db.prepare(`SELECT id FROM tp_services WHERE third_party_id IN (${ids.map(() => '?').join(',')})`).all(...ids)
  : [];

test.before(async () => {
  env = await bootClient();
  db = require('../db').db;
  firmId = (await db.prepare('SELECT id FROM firms ORDER BY id LIMIT 1').get()).id;
  wsId = Number((await db.prepare(`INSERT INTO workspaces (firm_id,client_name,frameworks,engagement_outcome)
    VALUES (?,'Race Client','["iso27001"]','certification_support')`).run(firmId)).lastInsertRowid);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(wsId);
  owner = await makeUser('race-owner@test.local', { type: 'client', memberRole: 'client_owner' });
});

test.after(async () => {
  for (const s of sessions) await s.close();
  if (env && env.client) await env.client.close();
});

test('two reviewers accepting the same supplier request at once leave one supplier and one service', async () => {
  const first = await signIn(await makeUser('race-a@test.local'));
  const second = await signIn(await makeUser('race-b@test.local'));
  const req = await newRequest('Contested Payroll Ltd');
  const accept = s => () => s.post(`/tprm/clients/${wsId}/requests/${req.id}/accept`, { row_version: req.version, confirm_duplicate: '1' });
  const results = await raceOn(req.id, [accept(first), accept(second)]);
  assert.deepEqual(results.map(r => r.status).sort(), [302, 409], results.map(r => `${r.status} ${r.location || ''}`).join(' | '));
  const loser = results.find(r => r.status === 409);
  assert.match(loser.text, /already been dealt with/);

  const suppliers = await suppliersNamed('Contested Payroll Ltd');
  assert.equal(suppliers.length, 1, 'the losing acceptance creates no supplier');
  assert.equal((await servicesOf(suppliers.map(s => Number(s.id)))).length, 1, 'and no extra service');
  const row = await db.prepare('SELECT status, third_party_id FROM tp_client_requests WHERE id=?').get(req.id);
  assert.equal(row.status, 'accepted');
  assert.equal(Number(row.third_party_id), Number(suppliers[0].id));
  const events = await db.prepare(`SELECT count(*)::int AS n FROM tp_events WHERE workspace_id=? AND action='client_request.accepted'
    AND (after_state->>'request_id')::bigint = ?`).get(wsId, req.id);
  assert.equal(events.n, 1, 'one acceptance in the history');
});

test('an acceptance racing a decline ends with exactly one outcome and no orphan supplier', async () => {
  const first = await signIn(await makeUser('race-c@test.local'));
  const second = await signIn(await makeUser('race-d@test.local'));
  const req = await newRequest('Accept Or Decline Ltd');
  const results = await raceOn(req.id, [
    () => first.post(`/tprm/clients/${wsId}/requests/${req.id}/accept`, { row_version: req.version, confirm_duplicate: '1' }),
    () => second.post(`/tprm/clients/${wsId}/requests/${req.id}/decline`, { row_version: req.version, reason: 'Not needed' }),
  ]);
  const statuses = results.map(r => r.status);
  assert.equal(statuses.filter(s => s === 302).length, 1, statuses.join(','));
  assert.equal(statuses.filter(s => s === 409).length, 1, statuses.join(','));
  const row = await db.prepare('SELECT status, third_party_id FROM tp_client_requests WHERE id=?').get(req.id);
  const suppliers = await suppliersNamed('Accept Or Decline Ltd');
  if (row.status === 'accepted') {
    assert.equal(suppliers.length, 1);
    assert.equal(Number(row.third_party_id), Number(suppliers[0].id));
  } else {
    assert.equal(row.status, 'declined');
    assert.equal(suppliers.length, 0, 'a declined request leaves no supplier behind');
  }
});
