'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcrypt');
const { bootClient, makeClient } = require('./helpers');

const PASSWORD = 'tprm-team-tests-password-1234';

let env;
let db;
let firmId;
let manager;
let owner;
let reviewer;
let outsider;
const sessions = [];

test.before(async () => {
  env = await bootClient();
  db = require('../db').db;
  firmId = (await db.prepare('SELECT id FROM firms ORDER BY id LIMIT 1').get()).id;
  manager = await makeUser('team-manager@test.local', 'manager', 'Mona Manager');
  owner = await makeUser('team-owner@test.local', 'consultant', 'Omar Owner');
  reviewer = await makeUser('team-reviewer@test.local', 'senior_consultant', 'Rhea Reviewer');
  outsider = await makeUser('team-outsider@test.local', 'consultant', 'Oscar Outsider');
});

test.after(async () => {
  for (const s of sessions) await s.close();
  if (env && env.client) await env.client.close();
});

async function makeUser(email, role, name) {
  const id = Number((await db.prepare(`INSERT INTO users (email,password_hash,name,user_type,firm_id,firm_role,active)
    VALUES (?,?,?,'firm',?,?,1)`).run(email, bcrypt.hashSync(PASSWORD, 4), name, firmId, role)).lastInsertRowid);
  return { id, email, firm_role: role, user_type: 'firm', firm_id: firmId, name };
}

async function sessionFor(user) {
  if (user.session) return user.session;
  const session = makeClient(env.app);
  const page = await session.get('/login');
  const csrf = (page.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
  const res = await session.post('/login', { email: user.email, password: PASSWORD, _csrf: csrf }, { csrf: false });
  assert.equal(res.status, 302, `${user.email} signs in`);
  await session.get('/dashboard');
  sessions.push(session);
  user.session = session;
  return session;
}

async function clientWithThirdParty(name) {
  const ws = Number((await db.prepare(`INSERT INTO workspaces (firm_id,client_name,frameworks,engagement_outcome)
    VALUES (?,?,'["iso27001"]','certification_support')`).run(firmId, `${name} Client`)).lastInsertRowid);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(ws);
  for (const u of [owner, reviewer]) await db.prepare('INSERT INTO workspace_members (workspace_id,user_id,role) VALUES (?,?,?)').run(ws, u.id, u.firm_role);
  const m = await sessionFor(manager);
  const res = await m.post(`/tprm/clients/${ws}/third-parties`, { name, status: 'in_use' });
  assert.equal(res.status, 302);
  const tp = Number((String(res.location).match(/third-parties\/(\d+)/) || [])[1]);
  return { ws, tp, base: `/tprm/clients/${ws}/third-parties/${tp}` };
}

const teamOf = async (ws, tp) => require('../lib/tprm/team').forThirdParty(db, ws, tp);
const openOf = async (ws, tp) => db.prepare(`SELECT id, lead_consultant_id, reviewer_id FROM tp_assessments
  WHERE workspace_id = ? AND third_party_id = ? AND status NOT IN ('completed', 'cancelled')`).get(ws, tp);

test('a manager names the owner; the page shows them and history records the change; there is no reviewer to name', async () => {
  const c = await clientWithThirdParty('Harbour Couriers');
  const m = await sessionFor(manager);
  const before = await m.get(c.base);
  assert.equal(before.status, 200);
  assert.match(before.text, /data-tprm-team-owner><dt>Default review lead<\/dt><dd>None set<span class="fh-s">New reviews are led by whoever starts them</);
  assert.doesNotMatch(before.text, /No review lead named|Current review lead/);
  assert.doesNotMatch(before.text, /data-tprm-team-reviewer|team_reviewer_id|confirms the (tier|criticality) and checks the recommendation/);
  assert.match(before.text, /The review lead sets the criticality and issues the recommendation\./);
  const res = await m.post(`${c.base}/team`, { team_owner_id: String(owner.id), team_reviewer_id: String(reviewer.id) });
  assert.equal(res.status, 302);
  const team = await teamOf(c.ws, c.tp);
  assert.deepEqual(team, { owner: { id: owner.id, name: 'Omar Owner', active: true } });
  const stored = await db.prepare('SELECT team_owner_id, team_reviewer_id FROM tp_third_parties WHERE id = ?').get(c.tp);
  assert.deepEqual([Number(stored.team_owner_id), stored.team_reviewer_id], [owner.id, null], 'a posted reviewer is ignored');
  const page = await m.get(c.base);
  assert.match(page.text, /data-tprm-team-owner><dt>Default review lead<\/dt><dd>Omar Owner<span class="fh-s">New reviews of this third party start with this review lead</);
  const ev = await db.prepare(`SELECT after_state FROM tp_events WHERE workspace_id = ? AND third_party_id = ? AND action = 'third_party.team_changed'`).get(c.ws, c.tp);
  assert.deepEqual(ev.after_state, { team_owner_id: owner.id });
  const history = require('../lib/tprm/history');
  const line = e => history.sentenceOf({ action: 'third_party.team_changed', actor_name: 'Mona Manager', after_state: e }, { tier: t => t }).text;
  assert.equal(line({ team_owner_id: owner.id }), 'Mona Manager changed the owner at the firm');
  assert.equal(line({ team_owner_id: owner.id, team_reviewer_id: reviewer.id }), 'Mona Manager changed the owner or reviewer at the firm', 'an earlier change still reads');
});

test('the owner must be someone who works on the client', async () => {
  const c = await clientWithThirdParty('Pinecrest Analytics');
  const m = await sessionFor(manager);
  const stranger = await m.post(`${c.base}/team`, { team_owner_id: String(outsider.id) });
  assert.equal(stranger.status, 400);
  assert.match(stranger.text, /people at your firm who work on this client/);
  const team = await teamOf(c.ws, c.tp);
  assert.equal(team.owner, null);
});

test('a new review starts with the owner as lead and names no reviewer', async () => {
  const c = await clientWithThirdParty('Lattice Payroll');
  const m = await sessionFor(manager);
  await db.prepare('UPDATE tp_third_parties SET team_reviewer_id = ? WHERE id = ?').run(reviewer.id, c.tp);
  assert.equal((await m.post(`${c.base}/team`, { team_owner_id: String(owner.id) })).status, 302);
  const started = await m.post(`${c.base}/assessments`, {});
  assert.equal(started.status, 302);
  let open = await openOf(c.ws, c.tp);
  assert.deepEqual([Number(open.lead_consultant_id), open.reviewer_id], [owner.id, null], 'an old reviewer on the third party is not used');

  assert.equal((await m.post(`/tprm/clients/${c.ws}/third-parties/bulk-lead`, { ids: String(c.tp), lead: String(reviewer.id) })).status, 302);
  open = await openOf(c.ws, c.tp);
  assert.deepEqual([Number(open.lead_consultant_id), open.reviewer_id], [reviewer.id, null]);
});

test('without a team, the person who starts the review leads it', async () => {
  const c = await clientWithThirdParty('Quarry Facilities');
  const m = await sessionFor(manager);
  assert.equal((await m.post(`${c.base}/assessments`, {})).status, 302);
  const open = await openOf(c.ws, c.tp);
  assert.deepEqual([Number(open.lead_consultant_id), open.reviewer_id], [manager.id, null]);
});

test('"waiting for me": a review waits for its lead, never for a second person', async () => {
  const other = await makeUser(`team-senior-${Date.now()}@test.local`, 'senior_consultant', 'Sita Senior');
  const c = await clientWithThirdParty('Orchard Couriers');
  await db.prepare('INSERT INTO workspace_members (workspace_id,user_id,role) VALUES (?,?,?)').run(c.ws, other.id, other.firm_role);
  const m = await sessionFor(manager);
  assert.equal((await m.post(`${c.base}/services`, { description: 'Parcel delivery' })).status, 302);
  assert.equal((await m.post(`${c.base}/team`, { team_owner_id: String(owner.id) })).status, 302);
  const o = await sessionFor(owner);
  const started = await o.post(`${c.base}/assessments`, {});
  const a = Number((String(started.location).match(/assessments\/(\d+)/) || [])[1]);
  const waitingFor = async user => new RegExp(`data-tprm-work-party="${c.tp}"`).test((await (await sessionFor(user)).get(`/tprm?client=${c.ws}`)).text);
  assert.equal(await waitingFor(owner), true, 'the lead, while scoping');
  const svc = (await db.prepare('SELECT id FROM tp_services WHERE workspace_id=? AND third_party_id=?').all(c.ws, c.tp)).map(r => String(r.id));
  const LOW = { data_handled: 'none', service_stops: 'minor', system_access: 'none', regulated: 'no', replaceability: 'easily', delivery_model: 'vendor_hosted', payments_records: 'no', sites_data: 'no' };
  const body = { services: svc, intent: 'set_tier', row_version: String((await db.prepare('SELECT row_version FROM tp_assessments WHERE id=?').get(a)).row_version) };
  for (const [q, x] of Object.entries(LOW)) body[`answers[${q}]`] = x;
  assert.equal((await o.post(`${c.base}/assessments/${a}/scope`, body)).status, 302);
  assert.equal((await db.prepare('SELECT status FROM tp_assessments WHERE id=?').get(a)).status, 'tier_confirmed');
  for (const user of [reviewer, other]) assert.equal(await waitingFor(user), false, `${user.name} is never a second person`);
  assert.equal(await waitingFor(owner), true, 'the lead sends the questionnaire next');
  const home = await (await sessionFor(manager)).get('/tprm');
  assert.doesNotMatch(home.text, /Second person|second person|value="reviewer"/);
  assert.match((await (await sessionFor(manager)).get(`/tprm?client=${c.ws}`)).text, new RegExp(`data-tprm-waiting-row="team" data-tprm-waiting-party="${c.tp}"[\\s\\S]*?Send the questionnaire`), 'the manager sees it waiting on the team');
});

const selectOf = (html, id) => (html.match(new RegExp(`<select[^>]*id="${id}"[\\s\\S]*?</select>`)) || [''])[0];
function submittedValue(select) {
  const options = [...select.matchAll(/<option value="([^"]*)"([^>]*)>([^<]*)</g)];
  const chosen = options.find(o => /\bselected\b/.test(o[2])) || options[0];
  return chosen ? chosen[1] : '';
}

test('lead pickers offer everyone who can open the client, keep the current lead, and history says what changed', async () => {
  const senior = await makeUser(`team-crossview-${Date.now()}@test.local`, 'senior_consultant', 'Vera Crossview');
  const clientUser = Number((await db.prepare(`INSERT INTO users (email,password_hash,name,user_type,firm_id,active)
    VALUES (?,?,?,'client',?,1)`).run(`team-client-${Date.now()}@test.local`, bcrypt.hashSync(PASSWORD, 4), 'Cleo Client', firmId)).lastInsertRowid);
  const c = await clientWithThirdParty('Meadow Freight');
  await db.prepare('INSERT INTO workspace_members (workspace_id,user_id,role) VALUES (?,?,?)').run(c.ws, clientUser, 'client_owner');
  const m = await sessionFor(manager);

  const register = await m.get(`/tprm/clients/${c.ws}`);
  const bulk = selectOf(register.text, 'bulk-lead');
  assert.match(bulk, /Vera Crossview/, 'a senior who reaches the client by cross-view is offered');
  assert.doesNotMatch(bulk, /Cleo Client/, 'a client user is never offered as lead');
  assert.doesNotMatch(bulk, /Oscar Outsider/, 'a consultant who cannot open the client is not offered');
  const party = await m.get(c.base);
  assert.match(selectOf(party.text, 'team_owner_id'), /Vera Crossview/);

  assert.equal((await m.post(`${c.base}/assessments`, {})).status, 302);
  const open = await openOf(c.ws, c.tp);
  assert.equal((await m.post(`/tprm/clients/${c.ws}/third-parties/bulk-lead`, { ids: String(c.tp), lead: String(senior.id) })).status, 302);
  assert.equal(Number((await openOf(c.ws, c.tp)).lead_consultant_id), senior.id, 'setLead accepts the senior');
  const refused = await m.post(`/tprm/clients/${c.ws}/third-parties/bulk-lead`, { ids: String(c.tp), lead: String(outsider.id) });
  assert.match(decodeURIComponent(String(refused.location)), /people at your firm who work on this client/);
  assert.equal(Number((await openOf(c.ws, c.tp)).lead_consultant_id), senior.id);

  await db.prepare('DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?').run(c.ws, owner.id);
  await db.prepare('UPDATE tp_assessments SET lead_consultant_id = ? WHERE id = ?').run(owner.id, open.id);
  const aUrl = `${c.base}/assessments/${open.id}`;
  const details = await m.get(`${aUrl}?step=details`);
  const leadSelect = selectOf(details.text, 'lead-consultant');
  assert.equal(submittedValue(leadSelect), String(owner.id), 'the current lead is offered and selected even when no longer on the list');
  const rv = (await db.prepare('SELECT row_version FROM tp_assessments WHERE id = ?').get(open.id)).row_version;
  const saved = await m.post(`${aUrl}/details`, { row_version: String(rv), due_date: '2027-01-15',
    client_decision_owner_id: submittedValue(selectOf(details.text, 'decision-owner')), lead_consultant_id: submittedValue(leadSelect) });
  assert.equal(saved.status, 302);
  const after = await db.prepare('SELECT lead_consultant_id, due_date::text AS due_date FROM tp_assessments WHERE id = ?').get(open.id);
  assert.deepEqual([Number(after.lead_consultant_id), after.due_date], [owner.id, '2027-01-15'], 'saving the due date keeps the lead');

  const rv2 = (await db.prepare('SELECT row_version FROM tp_assessments WHERE id = ?').get(open.id)).row_version;
  assert.equal((await m.post(`${aUrl}/details`, { row_version: String(rv2), due_date: '2027-01-15', lead_consultant_id: String(senior.id) })).status, 302);
  const history = await m.get(`${aUrl}?step=history`);
  assert.match(history.text, /set the due date to 15 Jan 2027/);
  assert.match(history.text, /changed the lead from Omar Owner to Vera Crossview/);
  assert.doesNotMatch(history.text, /updated the assessment details/);
});

test('team setup and the activity log show times in the client\'s zone, named, in the same format as third-party risk pages', async () => {
  const c = await clientWithThirdParty('Zone Couriers');
  await db.prepare("UPDATE workspaces SET timezone = 'Asia/Kolkata' WHERE id = ?").run(c.ws);
  await db.prepare(`INSERT INTO audit_log (workspace_id, user_id, action, entity_type, created_at) VALUES (?, ?, 'zone_check', 'workspace', '2026-11-26 17:55:30')`)
    .run(c.ws, manager.id);
  const m = await sessionFor(manager);
  const log = await m.get(`/workspaces/${c.ws}/activity-log`);
  assert.equal(log.status, 200);
  assert.match(log.text, /data-activity-when><time datetime="2026-11-26T17:55:30.000Z">26 Nov 2026, 11:25 pm IST<\/time>/);
  assert.doesNotMatch(log.text, />2026-11-26 17:55:30</, 'the stored text is not shown raw');
  await db.prepare('UPDATE users SET last_active_at = ? WHERE id = ?').run('2026-11-26T17:55:30.000Z', owner.id).catch(() => {});
  const team = await m.get(`/workspaces/${c.ws}/team`);
  assert.equal(team.status, 200);
  assert.doesNotMatch(team.text, /\d{1,2}\/\d{1,2}\/\d{4}/, 'no US-style dates');
  const party = await m.get(c.base);
  assert.match(party.text, /<html lang="en"[^>]*data-time-zone="Asia\/Kolkata"/, 'the page clock uses the same zone');
});
