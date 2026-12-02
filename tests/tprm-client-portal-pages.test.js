'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcrypt');
const { bootClient, makeClient } = require('./helpers');

const ROOT = path.resolve(__dirname, '..');
let env;
let client;
let db;
let firmId;
let dates;
let consultant;
let senior;
const createdPaths = new Set();
const sessions = [];

const PASSWORD = 'client-portal-pages-tests-password-1234';
const LOW = { data_handled: 'none', service_stops: 'minor', system_access: 'none', regulated: 'no', replaceability: 'easily' };
const VALID_UNTIL = '2099-12-31';
const DUE = '2099-06-30';

test.before(async () => {
  env = await bootClient();
  client = env.client;
  db = require('../db').db;
  dates = require('../lib/dates');
  firmId = (await db.prepare('SELECT id FROM firms ORDER BY id LIMIT 1').get()).id;
  consultant = await makeUser('cvp-consultant@test.local', { role: 'consultant' });
  senior = await makeUser('cvp-senior@test.local', { role: 'senior_consultant' });
  for (const u of [consultant, senior]) u.session = await signIn(u.email, u.password);
});

test.after(async () => {
  for (const p of await db.prepare('SELECT stored_path FROM tp_condition_proof_files').all()) createdPaths.add(p.stored_path);
  for (const stored of createdPaths) {
    for (const dir of fs.existsSync(path.join(ROOT, 'uploads')) ? fs.readdirSync(path.join(ROOT, 'uploads')) : []) {
      try { fs.unlinkSync(path.join(ROOT, 'uploads', dir, stored)); } catch (_) {}
    }
  }
  for (const s of sessions) await s.close();
  for (const u of [consultant, senior]) if (u && u.session) await u.session.close();
  if (client) await client.close();
});

async function makeUser(email, { type = 'firm', role = 'consultant', firm = firmId, workspaceId = null, memberRole = null } = {}) {
  const id = Number((await db.prepare(`INSERT INTO users (email,password_hash,name,user_type,firm_id,firm_role,active)
    VALUES (?,?,?,?,?,?,1)`).run(email, bcrypt.hashSync(PASSWORD, 4), email, type, type === 'firm' ? firm : null,
    type === 'firm' ? role : null)).lastInsertRowid);
  if (workspaceId) await db.prepare('INSERT INTO workspace_members (workspace_id,user_id,role) VALUES (?,?,?)').run(workspaceId, id, memberRole || role);
  return { id, email, password: PASSWORD, firm_id: type === 'firm' ? firm : null, firm_role: type === 'firm' ? role : null, user_type: type };
}

async function signIn(email, password) {
  const session = makeClient(env.app);
  const page = await session.get('/login');
  const csrf = (page.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
  const res = await session.post('/login', { email, password, _csrf: csrf }, { csrf: false });
  assert.equal(res.status, 302, `${email} signs in`);
  await session.get('/dashboard');
  return session;
}

async function tprmClient(name, { firm = firmId } = {}) {
  const id = Number((await db.prepare(`INSERT INTO workspaces (firm_id,client_name,frameworks,engagement_outcome)
    VALUES (?,?,'["iso27001"]','certification_support')`).run(firm, name)).lastInsertRowid);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(id);
  if (firm === firmId) {
    for (const u of [consultant, senior]) {
      await db.prepare('INSERT INTO workspace_members (workspace_id,user_id,role) VALUES (?,?,?)').run(id, u.id, u.firm_role);
    }
  }
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const owner = await makeUser(`cvp-owner-${slug}@test.local`, { type: 'client', workspaceId: id, memberRole: 'client_owner' });
  const other = await makeUser(`cvp-coord-${slug}@test.local`, { type: 'client', workspaceId: id, memberRole: 'isms_manager' });
  const contributor = await makeUser(`cvp-contrib-${slug}@test.local`, { type: 'client', workspaceId: id, memberRole: 'contributor' });
  return { id, owner, other, contributor };
}

async function sessionFor(user) {
  if (!user.session) {
    user.session = await signIn(user.email, user.password);
    sessions.push(user.session);
  }
  return user.session;
}

const idIn = (location, pattern) => Number((String(location).match(pattern) || [])[1]);
const toast = res => decodeURIComponent(String(res.location || '').replace(/\+/g, ' '));
const aBase = (ws, tp, a) => `/tprm/clients/${ws}/third-parties/${tp}/assessments/${a}`;
const rBase = (ws, tp, a) => `${aBase(ws, tp, a)}/recommendations`;
const portal = ws => `/workspaces/${ws}/client-portal/third-party-risk`;
const recPage = (ws, rid) => `${portal(ws)}/recommendations/${rid}`;
const assessmentRow = async id => db.prepare('SELECT *, due_date::text AS due_date FROM tp_assessments WHERE id=?').get(id);
const recRow = async id => db.prepare('SELECT *, valid_until::text AS valid_until FROM tp_recommendations WHERE id=?').get(id);
const recsOf = async a => db.prepare('SELECT * FROM tp_recommendations WHERE assessment_id=? ORDER BY version').all(a);
const tpRow = async id => db.prepare(`SELECT *, next_due_date::text AS next_due_date, last_assessment_date::text AS last_assessment_date
  FROM tp_third_parties WHERE id=?`).get(id);
const decisionsOf = async a => db.prepare('SELECT *, risk_acceptance_until::text AS risk_acceptance_until FROM tp_client_decisions WHERE assessment_id=? ORDER BY id').all(a);
const chain = async (ws, type, id) => db.prepare(`SELECT action, actor_user_id, before_state, after_state FROM tp_events
  WHERE workspace_id=? AND chain_type=? AND chain_id=? ORDER BY chain_seq`).all(ws, type, id);
const wsRow = async id => db.prepare('SELECT * FROM workspaces WHERE id=?').get(id);
const today = async ws => dates.todayFor(await wsRow(ws));

function multipart(token, files, fields = {}) {
  const boundary = '----tprmfix' + crypto.randomBytes(8).toString('hex');
  const parts = [];
  if (token) parts.push(`--${boundary}`, 'Content-Disposition: form-data; name="_csrf"', '', token);
  for (const [k, v] of Object.entries(fields)) parts.push(`--${boundary}`, `Content-Disposition: form-data; name="${k}"`, '', String(v));
  for (const f of files) {
    parts.push(`--${boundary}`, `Content-Disposition: form-data; name="files"; filename="${f.filename}"`,
      `Content-Type: ${f.type || 'text/plain'}`, '', f.content);
  }
  parts.push(`--${boundary}--`, '');
  return { body: parts.join('\r\n'), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

async function uploadOne(ctx, filename, content, session = consultant.session) {
  const form = multipart(session.getCsrfToken(), [{ filename, content }]);
  const res = await session.post(`${aBase(ctx.ws, ctx.tp, ctx.a)}/evidence`, form.body, { headers: form.headers });
  assert.equal(res.status, 302, `upload redirects (got ${res.status})`);
  const row = await db.prepare('SELECT * FROM tp_evidence WHERE workspace_id=? AND assessment_id=? AND original_name=?').get(ctx.ws, ctx.a, filename);
  assert.ok(row, `${filename} stored`);
  createdPaths.add(row.stored_path);
  return row;
}

async function release(ctx, ev, session = consultant.session) {
  const res = await session.post(`${aBase(ctx.ws, ctx.tp, ctx.a)}/evidence/${ev.id}/release`, { row_version: String(ev.row_version) });
  assert.equal(res.status, 302);
}

async function addFinding(ctx, fields) {
  const res = await consultant.session.post(`${aBase(ctx.ws, ctx.tp, ctx.a)}/findings`, { status: 'open', ...fields });
  assert.equal(res.status, 302, `finding added (${res.status})`);
}

async function addThirdParty(ws, name, status) {
  const res = await client.post(`/tprm/clients/${ws}/third-parties`, { name, status });
  assert.equal(res.status, 302);
  const tp = idIn(res.location, /third-parties\/(\d+)/);
  assert.equal((await client.post(`/tprm/clients/${ws}/third-parties/${tp}/services`, { description: 'Hosting' })).status, 302);
  return tp;
}

async function nameOwner(ctx, ownerId) {
  const res = await consultant.session.post(`${aBase(ctx.ws, ctx.tp, ctx.a)}/details`, {
    client_decision_owner_id: ownerId == null ? '' : String(ownerId), due_date: '', row_version: String((await assessmentRow(ctx.a)).row_version),
  });
  assert.equal(res.status, 302, `details saved (${toast(res)})`);
}

async function confirmed(c, name, { status = 'in_use', owner = true } = {}) {
  const ws = c.id;
  const tp = await addThirdParty(ws, name, status);
  const started = await consultant.session.post(`/tprm/clients/${ws}/third-parties/${tp}/assessments`, {});
  assert.equal(started.status, 302);
  const a = idIn(started.location, /assessments\/(\d+)/);
  const svc = (await db.prepare('SELECT id FROM tp_services WHERE workspace_id=? AND third_party_id=?').all(ws, tp)).map(r => String(r.id));
  const body = { services: svc, intent: 'propose', row_version: String((await assessmentRow(a)).row_version) };
  for (const [q, x] of Object.entries(LOW)) body[`answers[${q}]`] = x;
  assert.equal((await consultant.session.post(`${aBase(ws, tp, a)}/scope`, body)).status, 302);
  assert.equal((await senior.session.post(`${aBase(ws, tp, a)}/confirm`, { row_version: String((await assessmentRow(a)).row_version) })).status, 302);
  assert.equal((await assessmentRow(a)).status, 'tier_confirmed');
  const ctx = { ws, tp, a, c };
  if (owner) await nameOwner(ctx, c.owner.id);
  return ctx;
}

function draftBody(outcome, extra = {}) {
  const body = { outcome, residual_rating: 'medium', rationale: 'Controls are adequate.', valid_until: VALID_UNTIL, ...extra };
  if (outcome === 'approve_with_conditions') {
    Object.assign(body, { 'conditions[0][description]': 'Enforce MFA for all admin accounts', 'conditions[0][owner]': 'vendor', 'conditions[0][due_date]': DUE });
  }
  return body;
}

async function issued(ctx, outcome, { rid = null, extra = {}, issueExtra = {} } = {}) {
  let id = rid;
  if (!id) {
    const res = await consultant.session.post(rBase(ctx.ws, ctx.tp, ctx.a), { row_version: String((await assessmentRow(ctx.a)).row_version) });
    assert.equal(res.status, 302, `draft created (${toast(res)})`);
    const rows = await recsOf(ctx.a);
    id = Number(rows[rows.length - 1].id);
  }
  const saved = await consultant.session.post(`${rBase(ctx.ws, ctx.tp, ctx.a)}/${id}`, {
    ...draftBody(outcome, extra), intent: 'submit', row_version: String((await recRow(id)).row_version) });
  assert.equal(saved.status, 302);
  assert.equal((await recRow(id)).status, 'in_review', `submitted (${toast(saved)})`);
  const res = await senior.session.post(`${rBase(ctx.ws, ctx.tp, ctx.a)}/${id}/issue`, { row_version: String((await recRow(id)).row_version), ...issueExtra });
  assert.equal(res.status, 302);
  assert.equal((await recRow(id)).status, 'issued', `issued (${toast(res)})`);
  return id;
}

async function decide(session, ws, rid, body, { csrf } = {}) {
  await session.get(recPage(ws, rid));
  return await session.post(`${recPage(ws, rid)}/decision`, { ...body }, csrf === false ? { csrf: false } : undefined);
}

const PDF = '%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n';
const CLIENT_COND = { 'conditions[1][description]': 'Sign the data processing agreement', 'conditions[1][owner]': 'client', 'conditions[1][due_date]': DUE };
const condsOf = async rid => db.prepare('SELECT *, due_date::text AS due_date FROM tp_conditions WHERE recommendation_id=? ORDER BY position').all(rid);
const unusedWaitingCount = text => { const m = text.match(/data-tprm-cv-nav="needs"><span>To do<\/span>(?:<span class="cv-nav-n">(\d+)<\/span>)?/); return m ? Number(m[1] || 0) : NaN; };
const quoteless = text => String(text).replace(/&#34;|&quot;/g, '"').replace(/&#39;/g, '\'');

async function portalProof(session, ws, rid, cid) {
  await session.get(recPage(ws, rid));
  const row = await db.prepare('SELECT row_version FROM tp_conditions WHERE id=?').get(cid);
  const form = multipart(session.getCsrfToken(), [{ filename: 'signed.pdf', content: `${PDF}% fix\n`, type: 'application/pdf' }],
    { note: 'Signed copy', row_version: row.row_version });
  const res = await session.post(`${portal(ws)}/conditions/${cid}/proofs`, form.body, { headers: form.headers });
  for (const f of await db.prepare('SELECT stored_path FROM tp_condition_proof_files WHERE condition_id=?').all(cid)) createdPaths.add(f.stored_path);
  return res;
}

const visible = html => String(html).replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<style[\s\S]*?<\/style>/g, ' ')
  .replace(/<[^>]*>/g, ' ').replace(/&#39;|&#34;|&quot;|&amp;/g, ' ');
const BANNED = [/\btiers?\b/i, /\bresidual\b/i, /\bproofs?\b/i, /before controls|after controls/i, /\bA\.\d+\.\d+\b/, /\bspend\b/i];
const pagesOf = (ws, tp, rid) => [
  portal(ws), `${portal(ws)}/needs-you`, `${portal(ws)}/third-parties`, `${portal(ws)}/coming-up`, `${portal(ws)}/requests`,
  `${portal(ws)}/reports`, `${portal(ws)}/account`, `${portal(ws)}/requests/new`, `${portal(ws)}/concentration`, `${portal(ws)}/findings`,
  ...(tp ? ['', '?tab=issues', '?tab=conditions', '?tab=questionnaires', '?tab=documents', '?tab=scoping', '?tab=contracts', '?tab=reviews']
    .map(t => `${portal(ws)}/third-parties/${tp}${t}`) : []),
  ...(rid ? [recPage(ws, rid)] : []),
];
const count = (text, re) => Number((text.match(re) || [])[1]);

test('every client page renders without tier, residual, proof, control references or spend in what the client reads', async () => {
  const c = await tprmClient('Pages Wording Client');
  const ctx = await confirmed(c, 'Wording Co', { status: 'proposed' });
  await addFinding(ctx, { severity: 'high', title: 'Admin accounts lack MFA', description: 'Seen by the client', control_ref: 'A.5.17' });
  const rid = await issued(ctx, 'approve_with_conditions', { extra: CLIENT_COND });
  await addThirdParty(c.id, 'Plain Wording Co', 'in_use');
  const owner = await sessionFor(c.owner);
  for (const url of pagesOf(c.id, ctx.tp, rid)) {
    const res = await owner.get(url);
    assert.equal(res.status, 200, url);
    assert.match(res.text, /data-tprm-client-view/, url);
    assert.match(res.text, /data-tprm-cv-footer/, `${url} has the firm footer`);
    const text = visible(res.text);
    for (const re of BANNED) assert.doesNotMatch(text, re, `${url}: ${re}`);
  }
  assert.equal((await decide(owner, ctx.ws, rid, { outcome: 'approve_with_conditions' })).status, 302);
  for (const url of [`${portal(c.id)}/needs-you`, `${portal(c.id)}/third-parties/${ctx.tp}?tab=conditions`, recPage(ctx.ws, rid)]) {
    const text = visible((await owner.get(url)).text);
    for (const re of BANNED) assert.doesNotMatch(text, re, `${url} after the decision: ${re}`);
  }
});

test('an empty client sees an honest Overview and Needs you, with no names and nothing invented', async () => {
  const c = await tprmClient('Pages Empty Client');
  const owner = await sessionFor(c.owner);
  const home = (await owner.get(portal(c.id))).text;
  assert.match(home, /data-tprm-cv-nothing-waiting/);
  assert.match(home, /Nothing needs you right now/);
  assert.equal((home.match(/data-tprm-cv-stage-count="0"/g) || []).length, 6);
  assert.match(home, /Nobody is in the Act zone\./);
  assert.match(home, /data-tprm-cv-attention-none/);
  assert.match(home, /Nothing is due in the next 90 days/);
  assert.doesNotMatch(home, /NaN|undefined|Infinity/);
  const needs = (await owner.get(`${portal(c.id)}/needs-you`)).text;
  assert.match(needs, /data-tprm-cv-no-decisions/);
  assert.match(needs, /data-tprm-cv-no-own-conditions/);
  assert.doesNotMatch(needs, /Questions from/);
  for (const url of pagesOf(c.id)) assert.equal((await owner.get(url)).status, 200, url);
});

test('the board, the donut, the list and Reports count the same third parties, and the old links open the new pages', async () => {
  const c = await tprmClient('Pages Totals Client');
  await addThirdParty(c.id, 'Totals Plain Co', 'in_use');
  await addThirdParty(c.id, 'Totals Proposed Co', 'proposed');
  const ctx = await confirmed(c, 'Totals Review Co', { status: 'in_use' });
  const waiting = await confirmed(c, 'Totals Waiting Co', { status: 'proposed' });
  await issued(waiting, 'approve');
  const ended = await addThirdParty(c.id, 'Totals Ended Co', 'in_use');
  await db.prepare("UPDATE tp_third_parties SET status='exited' WHERE id=?").run(ended);
  const owner = await sessionFor(c.owner);
  const home = (await owner.get(portal(c.id))).text;
  const board = [...home.matchAll(/data-tprm-cv-stage-count="(\d+)"/g)].reduce((n, m) => n + Number(m[1]), 0);
  const donut = count(home, /<text x="100" y="106"[^>]*>(\d+)<\/text>/);
  const list = (await owner.get(`${portal(c.id)}/third-parties`)).text;
  const listed = count(list, /data-tprm-cv-count>(\d+) third part/);
  const reports = (await owner.get(`${portal(c.id)}/reports`)).text;
  const covered = [...reports.matchAll(/data-tprm-cv-coverage-total="(\d+)"/g)].reduce((n, m) => n + Number(m[1]), 0);
  assert.deepEqual([board, donut, listed, covered], [4, 4, 4, 4], 'an ended third party is in none of them');
  assert.match(home, /data-tprm-cv-stage-col="decision" data-tprm-cv-stage-count="1"/);
  assert.match(home, /data-tprm-cv-stage-col="not_started" data-tprm-cv-stage-count="2"/);
  assert.ok(ctx.a);
  const stage = (await owner.get(`${portal(c.id)}/third-parties?stage=not_started`)).text;
  assert.equal(count(stage, /data-tprm-cv-count>(\d+) third part/), 2);
  await db.prepare('UPDATE tp_third_parties SET last_assessment_date = ?::date, next_due_date = NULL WHERE workspace_id = ? AND name = ?').run('2025-01-01', c.id, 'Totals Plain Co');
  const csv = (await owner.get(`${portal(c.id)}/register.csv?stage=not_started`)).text;
  assert.match(csv, /No date until the criticality is set/);
  assert.doesNotMatch(csv, /\btier\b|Residual/i, 'the client export uses the client wording');
  assert.equal(csv.trim().split('\n').length, 3, 'the export holds the same filtered list');
  const endedList = (await owner.get(`${portal(c.id)}/third-parties?use=ended`)).text;
  assert.match(endedList, new RegExp(`data-tprm-portal-row="${ended}"`));
  const menu = count(home, /data-tprm-cv-nav="parties"><span>Third parties<\/span><span class="cv-nav-n">(\d+)</);
  assert.equal(menu, 4);
  assert.equal(count(home, /data-tprm-cv-nav="needs"><span>To do<\/span><span class="cv-nav-n">(\d+)</), 1);
});

test('the risk map shades by criticality and risk that remains and names who is in the Act zone', async () => {
  const c = await tprmClient('Pages Risk Client');
  const ctx = await confirmed(c, 'Risky Remains Co', { status: 'proposed' });
  await issued(ctx, 'approve', { extra: { residual_rating: 'high' } });
  await db.prepare("UPDATE tp_third_parties SET current_tier='critical' WHERE id=?").run(ctx.tp);
  const calm = await confirmed(c, 'Calm Remains Co', { status: 'proposed' });
  await issued(calm, 'approve', { extra: { residual_rating: 'low' } });
  await addThirdParty(c.id, 'No Result Co', 'in_use');
  const home = (await (await sessionFor(c.owner)).get(portal(c.id))).text;
  const map = home.slice(home.indexOf('data-tprm-cv-risk-map'), home.indexOf('data-tprm-cv-attention'));
  assert.match(map, /data-tprm-cv-risk-cell="critical:high"/);
  assert.match(map, /data-tprm-cv-risk-cell="low:low"/);
  assert.match(map, /Acceptable[\s\S]*Watch[\s\S]*Act/);
  assert.match(map, /data-tprm-cv-act-zone="1"/);
  assert.match(map, /In the Act zone: <a[^>]*>Risky Remains Co<\/a>\./);
  assert.doesNotMatch(map.slice(map.indexOf('In the Act zone')), /Calm Remains Co/);
  assert.match(map, /1 still waiting for a result is not on the map/);
  const href = (map.match(/<a href="([^"]+)" data-tprm-cv-risk-cell="critical:high"/) || [])[1];
  assert.equal(href, `${portal(c.id)}/third-parties?tier=critical&amp;risk=high`, 'the bubble opens the filtered list inside the portal');
  const list = (await (await sessionFor(c.owner)).get(href.replace(/&amp;/g, '&'))).text;
  assert.match(list, /Risky Remains Co/);
  assert.doesNotMatch(list, /Calm Remains Co/);
});

test('supplier evidence stays hidden: a supplier condition shows its status only, the client sees its own files', async () => {
  const c = await tprmClient('Pages Evidence Client');
  const ctx = await confirmed(c, 'Evidence Co', { status: 'proposed' });
  const rid = await issued(ctx, 'approve_with_conditions', { extra: CLIENT_COND });
  const owner = await sessionFor(c.owner);
  assert.equal((await decide(owner, ctx.ws, rid, { outcome: 'approve_with_conditions' })).status, 302);
  const conds = await condsOf(rid);
  const vendorCond = conds.find(x => x.owner === 'vendor');
  const clientCond = conds.find(x => x.owner === 'client');
  assert.equal((await portalProof(owner, ctx.ws, rid, clientCond.id)).status, 302);
  const proof = Number((await db.prepare(`INSERT INTO tp_condition_proofs (workspace_id, recommendation_id, condition_id, submitted_by_kind, submitted_by, note)
    VALUES (?,?,?,?,?,?)`).run(ctx.ws, rid, vendorCond.id, 'consultant', consultant.id, 'SUPPLIER-ONLY-NOTE')).lastInsertRowid);
  const stored = `cvp-${crypto.randomBytes(6).toString('hex')}.pdf`;
  const file = Number((await db.prepare(`INSERT INTO tp_condition_proof_files (workspace_id, condition_id, proof_id, original_name, stored_path, size_bytes, mime_type, sha256)
    VALUES (?,?,?,?,?,?,?,?)`).run(ctx.ws, vendorCond.id, proof, 'supplier-secret.pdf', stored, 10, 'application/pdf', crypto.randomBytes(32).toString('hex'))).lastInsertRowid);
  await db.prepare("UPDATE tp_conditions SET status='proof_submitted' WHERE id=?").run(vendorCond.id);
  const clientFile = await db.prepare('SELECT id FROM tp_condition_proof_files WHERE condition_id=?').get(clientCond.id);
  for (const url of [`${portal(c.id)}/third-parties/${ctx.tp}?tab=conditions`, recPage(ctx.ws, rid)]) {
    const page = (await owner.get(url)).text;
    assert.doesNotMatch(page, /supplier-secret\.pdf|SUPPLIER-ONLY-NOTE/, url);
    assert.doesNotMatch(page, new RegExp(`/conditions/files/${file}/download`), url);
    assert.match(page, new RegExp(`/conditions/files/${clientFile.id}/download`), `${url} keeps the client's own evidence`);
  }
  const tab = (await owner.get(`${portal(c.id)}/third-parties/${ctx.tp}?tab=conditions`)).text;
  const vendorRow = tab.slice(tab.indexOf(`data-tprm-cv-condition="${vendorCond.id}"`), tab.indexOf('</tr>', tab.indexOf(`data-tprm-cv-condition="${vendorCond.id}"`)));
  assert.match(vendorRow, /Evidence sent/);
  assert.match(vendorRow, /<td><span class="cv-s">-<\/span><\/td>/, 'no evidence link for the supplier condition');
  assert.equal((await owner.get(`${portal(c.id)}/conditions/files/${file}/download`)).status, 404);
});

test('the request form works without JavaScript and shows the likely criticality after Check criticality', async () => {
  const c = await tprmClient('Pages Request Client');
  const owner = await sessionFor(c.owner);
  const form = (await owner.get(`${portal(c.id)}/requests/new`)).text;
  assert.match(form, /formaction="[^"]+\/requests\/check"/);
  const answers = { 'answers[data_handled]': 'personal', 'answers[service_stops]': 'minor', 'answers[system_access]': 'none', 'answers[regulated]': 'no', 'answers[replaceability]': 'easily' };
  const res = await owner.post(`${portal(c.id)}/requests/check`, { name: 'Checked Co', service_description: 'Payroll', ...answers });
  assert.equal(res.status, 200);
  assert.match(res.text, /data-tprm-cv-likely="(critical|high|medium|low)"/);
  assert.match(res.text, / because you answered /);
  assert.match(res.text, /value="Checked Co"/, 'what was typed is kept');
  assert.equal((await db.prepare('SELECT COUNT(*)::int n FROM tp_client_requests WHERE workspace_id=?').get(c.id)).n, 0, 'checking saves nothing');
  const partial = await owner.post(`${portal(c.id)}/requests/check`, { name: 'Checked Co', service_description: 'Payroll' });
  assert.match(partial.text, /Answer every question under How much it matters/);
  const contributor = await sessionFor(c.contributor);
  assert.notEqual((await contributor.post(`${portal(c.id)}/requests/check`, { name: 'X' })).status, 200, 'a contributor cannot use the request form');
});

test('Needs you, Coming up and the menu agree on what waits for the client', async () => {
  const c = await tprmClient('Pages Needs Client');
  const ctx = await confirmed(c, 'Needs Co', { status: 'proposed' });
  const rid = await issued(ctx, 'approve_with_conditions', { extra: CLIENT_COND });
  const owner = await sessionFor(c.owner);
  let needs = (await owner.get(`${portal(c.id)}/needs-you`)).text;
  assert.match(needs, new RegExp(`data-tprm-portal-waiting-link="${ctx.tp}"`));
  assert.match(needs, /None yet\. If you decide Needs Co "with conditions"/);
  const coming = (await owner.get(`${portal(c.id)}/coming-up?type=condition&range=all`)).text;
  assert.match(coming, /only if you decide with conditions/);
  assert.equal((await decide(owner, ctx.ws, rid, { outcome: 'approve_with_conditions' })).status, 302);
  needs = (await owner.get(`${portal(c.id)}/needs-you`)).text;
  assert.match(needs, /data-tprm-portal-own-condition=/);
  assert.match(needs, /data-tprm-cv-done-item="decision"/);
  assert.match(needs, /data-tprm-cv-nav="needs"><span>To do<\/span><span class="cv-nav-n">1</);
  const home = (await owner.get(portal(c.id))).text;
  assert.doesNotMatch(home, /Nothing needs you right now/, 'the banner does not say nothing is needed while evidence is owed');
  assert.match(home, /data-tprm-cv-evidence-waiting="1"[\s\S]*?1 condition needs your evidence[\s\S]*?Needs Co:/);
  assert.match(home, /class="cv-btn cv-btn-p" href="[^"]*\/recommendations\/\d+#condition-\d+" data-tprm-cv-evidence-link>Send evidence</);
});

test('the Account password link posts to the reset page and answers with the usual notice', async () => {
  const c = await tprmClient('Pages Account Client');
  const owner = await sessionFor(c.owner);
  const page = (await owner.get(`${portal(c.id)}/account`)).text;
  const form = page.slice(page.indexOf('data-tprm-cv-password'), page.indexOf('</form>', page.indexOf('data-tprm-cv-password')));
  assert.match(page, /<form method="POST" action="\/forgot" data-tprm-cv-password>/);
  assert.match(form, new RegExp(`name="email" value="${c.owner.email.replace(/\./g, '\\.')}"`));
  const res = await owner.post('/forgot', { email: c.owner.email });
  assert.ok([200, 302, 303].includes(res.status), `the reset request is accepted (${res.status})`);
  assert.doesNotMatch(String(res.text || ''), /Email is required/);
  assert.equal((await db.prepare('SELECT COUNT(*)::int n FROM password_reset_tokens WHERE user_id=?').get(c.owner.id)).n, 1, 'a reset link is issued');
});

test('findings are clickable: the severity bars open a list across third parties, each finding links to its supplier', async () => {
  const c = await tprmClient('Pages Findings Client');
  const one = await confirmed(c, 'Alpha Print Co', { status: 'proposed' });
  await addFinding(one, { severity: 'medium', title: 'Alpha files not encrypted', description: 'Print files sit unencrypted.' });
  await addFinding(one, { severity: 'high', title: 'Alpha admin without MFA', description: 'One admin account.' });
  await issued(one, 'approve');
  const two = await confirmed(c, 'Beta Payroll Co', { status: 'proposed' });
  await addFinding(two, { severity: 'medium', title: 'Beta logs kept too briefly', description: 'Seven days only.' });
  await issued(two, 'approve');
  const s = await sessionFor(c.owner);
  const home = (await s.get(portal(c.id))).text;
  const card = home.slice(home.indexOf('data-tprm-cv-findings'), home.indexOf('data-tprm-cv-findings') + 4000);
  assert.match(card, new RegExp(`href="${portal(c.id)}/findings\\?severity=medium" data-tprm-cv-bar="medium"`));
  assert.doesNotMatch(card, /data-tprm-cv-bar="critical"/, 'a severity with no findings is not a link');
  const medium = (await s.get(`${portal(c.id)}/findings?severity=medium`));
  assert.equal(medium.status, 200);
  const rows = (medium.text.match(/data-tprm-cv-finding-row="\d+"/g) || []).length;
  assert.equal(rows, 2, 'both Medium findings are listed, one per supplier');
  assert.match(medium.text, /Alpha files not encrypted[\s\S]*Alpha Print Co/);
  assert.match(medium.text, /Beta logs kept too briefly[\s\S]*Beta Payroll Co/);
  assert.doesNotMatch(medium.text, /Alpha admin without MFA/);
  const fid = Number((medium.text.match(/data-tprm-cv-finding-row="(\d+)"/) || [])[1]);
  assert.match(medium.text, new RegExp(`/third-parties/\\d+\\?tab=issues#issue-${fid}"`), 'each finding opens on its supplier page');
  const onlyBeta = (await s.get(`${portal(c.id)}/findings?tp=${two.tp}`)).text;
  assert.equal((onlyBeta.match(/data-tprm-cv-finding-row=/g) || []).length, 1);
  assert.match(onlyBeta, /Beta logs kept too briefly/);
  const closed = (await s.get(`${portal(c.id)}/findings?status=closed`)).text;
  assert.match(closed, /No findings match\./);
  const party = (await s.get(`${portal(c.id)}/third-parties/${one.tp}`)).text;
  assert.match(party, /href="\?tab=issues#issue-\d+" data-tprm-cv-bar="high"/, 'the supplier chart jumps to that finding');
});
