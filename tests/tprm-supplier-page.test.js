'use strict';

process.env.EMAIL_DELIVERY_DISABLED = '0';
for (const name of ['RESEND_API_KEY', 'BREVO_API_KEY', 'GMAIL_USER', 'GMAIL_APP_PASSWORD', 'SES_REGION']) process.env[name] = '';
process.env.EMAIL_DEV_OUTBOX = require('node:path').join(require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'tprm-supplier-page-outbox-')), 'outbox.log');

const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcrypt');
const { bootClient, makeClient } = require('./helpers');

const PASSWORD = 'supplier-page-tests-password-5678';
const LOW = { data_handled: 'none', service_stops: 'minor', system_access: 'none', regulated: 'no', replaceability: 'easily', delivery_model: 'vendor_hosted', payments_records: 'no', sites_data: 'no' };
const TABS = ['overview', 'scoping', 'answers', 'findings', 'documents', 'recommendation', 'history'];

let env;
let db;
let firmId;
let consultant;
let consultant2;
let manager;
const sessions = [];

async function makeUser(email, { type = 'firm', role = 'consultant', workspaceId = null, memberRole = null } = {}) {
  const id = Number((await db.prepare(`INSERT INTO users (email,password_hash,name,user_type,firm_id,firm_role,active)
    VALUES (?,?,?,?,?,?,1)`).run(email, bcrypt.hashSync(PASSWORD, 4), email, type, type === 'firm' ? firmId : null,
    type === 'firm' ? role : null)).lastInsertRowid);
  if (workspaceId) await db.prepare('INSERT INTO workspace_members (workspace_id,user_id,role) VALUES (?,?,?)').run(workspaceId, id, memberRole || role);
  return { id, email, firm_role: type === 'firm' ? role : null, user_type: type };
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

async function tprmClient(name) {
  const id = Number((await db.prepare(`INSERT INTO workspaces (firm_id,client_name,frameworks,engagement_outcome)
    VALUES (?,?,'["iso27001"]','certification_support')`).run(firmId, name)).lastInsertRowid);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(id);
  for (const u of [consultant, consultant2, manager]) await db.prepare('INSERT INTO workspace_members (workspace_id,user_id,role) VALUES (?,?,?)').run(id, u.id, u.firm_role);
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const owner = await makeUser(`sp-owner-${slug}@test.local`, { type: 'client', workspaceId: id, memberRole: 'client_owner' });
  return { id, owner };
}

const idIn = (location, pattern) => Number((String(location).match(pattern) || [])[1]);
const tpBase = (ws, tp) => `/tprm/clients/${ws}/third-parties/${tp}`;
const aBase = (ws, tp, a) => `${tpBase(ws, tp)}/assessments/${a}`;
const qRow = async a => db.prepare("SELECT * FROM tp_questionnaires WHERE assessment_id=? AND kind='primary'").get(a);
const shownTab = html => (html.match(/data-tprm-tab-panel="([a-z]+)"/) || [])[1];
const flashOf = async (session, res) => ((await session.get(String(res.location).replace(/#.*$/, ''))).text.match(/data-app-flash="[a-z]*">([^<]*)</) || ['', ''])[1];

async function addThirdParty(ws, name, status = 'in_use', service = {}) {
  const s = await sessionFor(consultant);
  const res = await s.post(`/tprm/clients/${ws}/third-parties`, { name, status, category: 'Payroll' });
  const tp = idIn(res.location, /third-parties\/(\d+)/);
  assert.equal((await s.post(`${tpBase(ws, tp)}/services`, { description: 'Monthly payroll', hosting_countries: 'India', ...service })).status, 302);
  return tp;
}

async function scoped(ws, name, { confirm = true, by = consultant } = {}) {
  const tp = await addThirdParty(ws, name);
  const s = await sessionFor(by);
  const a = idIn((await s.post(`${tpBase(ws, tp)}/assessments`, {})).location, /assessments\/(\d+)/);
  const svc = (await db.prepare('SELECT id FROM tp_services WHERE workspace_id=? AND third_party_id=?').all(ws, tp)).map(r => String(r.id));
  const body = { services: svc, row_version: String((await db.prepare('SELECT row_version FROM tp_assessments WHERE id=?').get(a)).row_version), ...(confirm ? { intent: 'set_tier' } : {}) };
  for (const [q, x] of Object.entries(LOW)) body[`answers[${q}]`] = x;
  assert.equal((await s.post(`${aBase(ws, tp, a)}/scope`, body)).status, 302);
  return { ws, tp, a };
}

async function withSupplier(ws, name) {
  const ctx = await scoped(ws, name);
  const s = await sessionFor(consultant);
  const qBase = `${aBase(ws, ctx.tp, ctx.a)}/questionnaire`;
  assert.equal((await s.post(qBase, {})).status, 302);
  const res = await s.post(`${qBase}/links`, { recipient_name: 'Priya Vendor', recipient_email: 'priya@supplier.example.net', row_version: String((await qRow(ctx.a)).row_version) });
  assert.ok([200, 302].includes(res.status));
  const link = await db.prepare("SELECT * FROM tp_vendor_requests WHERE assessment_id=? AND status='active' ORDER BY id DESC LIMIT 1").get(ctx.a);
  return { ...ctx, link: Number(link.id), expires: new Date(link.expires_at), made: res };
}

test.before(async () => {
  env = await bootClient();
  db = require('../db').db;
  firmId = (await db.prepare('SELECT id FROM firms ORDER BY id LIMIT 1').get()).id;
  consultant = await makeUser('sp-consultant@test.local', { role: 'consultant' });
  consultant2 = await makeUser('sp-consultant2@test.local', { role: 'consultant' });
  manager = await makeUser('sp-manager@test.local', { role: 'manager' });
});

test.after(async () => {
  await db.prepare('UPDATE tp_firm_settings SET consultants_own_only = false, lead_or_manager_decides = false WHERE firm_id = ?').run(firmId);
  for (const s of sessions) await s.close();
  if (env && env.client) await env.client.close();
});

test('the page model: tabs from ?tab=, old tabs and ?step=; history kinds; the CSV export is safe in a spreadsheet', () => {
  const sp = require('../lib/tprm/supplier-page');
  assert.deepEqual(sp.TABS.map(t => t[0]), TABS);
  assert.deepEqual(sp.pickTab({ tab: 'findings' }), { tab: 'findings', part: null });
  assert.deepEqual(sp.pickTab({ tab: 'findings', part: 'conditions' }), { tab: 'findings', part: 'conditions' });
  assert.deepEqual(sp.pickTab({ tab: 'findings', part: 'nonsense' }), { tab: 'findings', part: null });
  for (const [old, tab] of [['people', 'overview'], ['assessments', 'history'], ['issues', 'findings'], ['conditions', 'findings'], ['contracts', 'documents'],
    ['services', 'scoping'], ['exit-plans', 'documents'], ['subprocessors', 'documents'], ['data-location', 'documents'], ['early-reassessment', 'overview']]) {
    assert.equal(sp.pickTab({ tab: old }).tab, tab, `old tab ${old}`);
  }
  for (const [step, tab] of [['scope', 'scoping'], ['questionnaire', 'answers'], ['review', 'answers'], ['evidence', 'findings'], ['contract', 'documents'],
    ['recommendation', 'recommendation'], ['decision', 'recommendation'], ['details', 'overview'], ['history', 'history']]) {
    assert.equal(sp.pickTab({ step }).tab, tab, `step ${step}`);
  }
  assert.deepEqual(sp.pickTab({ tab: '../etc', step: 'x' }), { tab: null, part: null });
  assert.equal(sp.kindOf('questionnaire.sent'), 'questionnaire');
  assert.equal(sp.kindOf('answer.reviewed'), 'answers');
  assert.equal(sp.kindOf('condition.verified'), 'conditions');
  assert.equal(sp.kindOf('service.added'), 'record');
  const csv = sp.historyCsv({ zone: 'UTC', days: [{ label: '2 Dec 2026', rows: [{ time: '9:15 am', subject: '=cmd', text: 'said "hi", then left' }] }] });
  assert.equal(csv, 'Date,Time,Time zone,Who,What\n2 Dec 2026,9:15 am,UTC,\'=cmd,"said ""hi"", then left"\n');
  assert.equal(sp.stageOf(null, null, null), 'not_started');
  assert.equal(sp.stageOf({ status: 'tier_confirmed' }, { status: 'sent' }, null), 'supplier');
  assert.equal(sp.stageOf({ status: 'tier_confirmed' }, { status: 'submitted' }, null), 'firm_review');
  assert.equal(sp.stageOf({ status: 'recommendation_issued' }, null, null), 'decision');
  assert.equal(sp.stageOf({ status: 'completed' }, null, { decision: { outcome: 'approve' } }), 'decided');
});

test('not started: the header, the step line and every tab render, and the main action starts the review', async () => {
  const c = await tprmClient('Supplier Page Fresh');
  const tp = await addThirdParty(c.id, 'Fresh Payroll Ltd', 'proposed');
  const s = await sessionFor(consultant);
  const page = await s.get(tpBase(c.id, tp));
  assert.equal(page.status, 200);
  const t = page.text;
  assert.match(t, /data-tprm-crumbs><a href="\/tprm">Third-party risk<\/a>[\s\S]*?Supplier Page Fresh<\/a>[\s\S]*?Fresh Payroll Ltd<\/span><\/nav>/);
  assert.match(t, /data-tprm-facts-line>Payroll · Not in use yet · <span data-tprm-tier="none">[\s\S]*?Not set<\/span> · No review lead</);
  assert.match(t, /data-tprm-now data-tprm-position>Now: <b>not assessed yet<\/b>\. No review has started\./);
  assert.match(t, /<form method="POST" action="\/tprm\/clients\/\d+\/third-parties\/\d+\/assessments" class="fh-inline" data-tprm-start-assessment data-tprm-main-action="start">[\s\S]*?<button class="fh-btn fh-btn--accent" type="submit">Start the review<\/button>/);
  assert.equal((t.match(/fh-btn--accent/g) || []).length, 1, 'one accent button in the header area');
  assert.deepEqual([...t.matchAll(/data-tprm-step="([a-z]+)" data-tprm-step-state="([a-z]+)"/g)].map(m => `${m[1]}:${m[2]}`),
    ['scope:todo', 'questionnaire:todo', 'review:todo', 'findings:todo', 'recommendation:todo', 'decision:todo'], 'no Contract step until the checklist is started');
  for (const tab of TABS) {
    const res = await s.get(`${tpBase(c.id, tp)}?tab=${tab}`);
    assert.equal(res.status, 200, tab);
    assert.equal(shownTab(res.text), tab);
    assert.equal((res.text.match(/data-tprm-tab-panel=/g) || []).length, 1, 'only the chosen tab is rendered');
  }
  assert.match((await s.get(`${tpBase(c.id, tp)}?tab=answers`)).text, /data-tprm-answers-none>No review has started/);
  assert.match((await s.get(`${tpBase(c.id, tp)}?tab=findings`)).text, /data-tprm-findings-none/);
  const started = await s.post(`${tpBase(c.id, tp)}/assessments`, {});
  assert.equal(started.status, 302);
  const after = await s.get(tpBase(c.id, tp));
  assert.match(after.text, /Now: <b>scoping<\/b>, with sp-consultant@test\.local\. Criticality not set yet\./);
  assert.match(after.text, /data-tprm-main-action="continue" data-tprm-open-assessment>Continue the review</);
  assert.match(after.text, /data-tprm-step="scope" data-tprm-step-state="current"/);
});

test('with the supplier: the Q1 state on the Answers tab, Remind, Extend the link by 14 days, and the header reminder', async () => {
  const c = await tprmClient('Supplier Page Q1');
  const ctx = await withSupplier(c.id, 'Cloud Payroll Ltd');
  const s = await sessionFor(consultant);
  assert.equal(ctx.made.status, 200, 'the new link is shown once, on the page itself');
  const made = ctx.made.text;
  assert.match(made, /data-tprm-new-link[\s\S]*?data-tprm-link-url/);
  assert.ok(made.indexOf('data-tprm-new-link') < made.indexOf('data-tprm-q1>'), 'the link to copy comes before the questionnaire rows');
  assert.match(made, /id="questionnaire-more" open data-tprm-questionnaire-more/);
  const page = await s.get(`${tpBase(c.id, ctx.tp)}?tab=answers`);
  const t = page.text;
  assert.doesNotMatch(t, /data-tprm-link-url/, 'and never again');
  assert.match(t, /data-tprm-stage="supplier"/);
  assert.match(t, /Now: <b>questionnaire with Priya Vendor at Cloud Payroll Ltd<\/b> since [^.]+\. Never opened, 0 of \d+ answered\. The link stops working on [^,]+, in \d+ days\./);
  assert.match(t, /<form method="POST" action="[^"]*\/questionnaire\/email-preview" class="fh-inline" data-tprm-main-action="remind">[\s\S]*?Send a reminder</);
  assert.match(t, /data-tprm-step="questionnaire" data-tprm-step-state="current"[\s\S]*?0 of \d+ answered/);
  assert.match(t, /data-tprm-tab="answers">Answers <span class="rg-tab-n">0 of \d+<\/span>/);
  const row = (t.match(/<tr data-tprm-q1-row="\d+"[\s\S]*?<\/tr>/) || [''])[0];
  assert.match(row, /Priya Vendor<span class="fh-s">priya@supplier\.example\.net · sent /);
  assert.match(row, /data-tprm-q1-progress>0 of \d+ answered · never opened</);
  assert.match(row, /data-tprm-q1-remind=/);
  assert.match(row, new RegExp(`data-tprm-q1-extend="${ctx.link}"[\\s\\S]*?name="one" value="${c.id}:${ctx.link}"[\\s\\S]*?name="back" value="${tpBase(c.id, ctx.tp)}\\?tab=answers"[\\s\\S]*?Extend link by 14 days`));
  assert.match(row, /<details class="sp-menu" data-tprm-q1-more="\d+">\s*<summary class="fh-btn">More<\/summary>[\s\S]*?Enter answers for them[\s\S]*?Send a new link[\s\S]*?data-tprm-q1-not-returned/);
  assert.match(t, /data-tprm-q1-link>[\s\S]*?Goes to<\/dt><dd>Priya Vendor[\s\S]*?Last opened<\/dt><dd data-tprm-q1-opened>Never</);
  assert.match(t, /data-tprm-q1-advice>[\s\S]*?Cloud Payroll Ltd is Low and has not opened the link in 0 days\. Options, in order:/);
  assert.match(t, /data-tprm-q1-asked>[\s\S]*?What we asked[\s\S]*?Base questions/);

  const ext = await s.post('/tprm/links', { intent: 'extend', one: `${c.id}:${ctx.link}`, back: `${tpBase(c.id, ctx.tp)}?tab=answers` });
  assert.equal(ext.status, 302);
  assert.match(ext.location, new RegExp(`^${tpBase(c.id, ctx.tp)}\\?tab=answers`), 'Extend comes back to the supplier page');
  assert.match(await flashOf(s, ext), /1 link extended by 14 days: Cloud Payroll Ltd to /);
  const moved = new Date((await db.prepare('SELECT expires_at FROM tp_vendor_requests WHERE id=?').get(ctx.link)).expires_at);
  assert.equal(Math.round((moved - ctx.expires) / 86400000), 14);
  assert.ok(await db.prepare("SELECT 1 FROM audit_log WHERE action='tprm_questionnaire_link_extended' AND entity_id=?").get(ctx.link), 'audit-logged as on the firm home');
  assert.match((await s.get(`${tpBase(c.id, ctx.tp)}?tab=history`)).text, /extended the link for Priya Vendor by 14 days/);

  const evil = await s.post('/tprm/links', { intent: 'extend', one: `${c.id}:${ctx.link}`, back: 'https://evil.example/x' });
  assert.equal(evil.location.split('?')[0], '/tprm', 'an outside address is never followed');

  const remind = await s.post(`${aBase(c.id, ctx.tp, ctx.a)}/questionnaire/remind`, {});
  assert.equal(remind.status, 302);
  assert.match(remind.location, /\?step=questionnaire#questionnaire/);
  const back = await s.get(remind.location.replace(/#.*$/, ''));
  assert.equal(shownTab(back.text), 'answers', 'the old ?step=questionnaire address opens the Answers tab');
  assert.match(back.text, /data-tprm-q1>/);
});

test('remind and extend: a client user, a consultant who cannot see the third party, and another client are refused', async () => {
  const c = await tprmClient('Supplier Page Refused');
  const ctx = await withSupplier(c.id, 'Guarded Payroll Ltd');
  const before = (await db.prepare('SELECT expires_at FROM tp_vendor_requests WHERE id=?').get(ctx.link)).expires_at;
  const owner = await sessionFor(c.owner);
  assert.ok([403, 404].includes((await owner.get(tpBase(c.id, ctx.tp))).status));
  assert.equal((await owner.post('/tprm/links', { intent: 'extend', one: `${c.id}:${ctx.link}` })).status, 403);
  assert.ok([403, 404].includes((await owner.post(`${aBase(c.id, ctx.tp, ctx.a)}/questionnaire/remind`, {})).status));

  await db.prepare(`INSERT INTO tp_firm_settings (firm_id, consultants_own_only) VALUES (?, true)
    ON CONFLICT (firm_id) DO UPDATE SET consultants_own_only = true`).run(firmId);
  try {
    const other = await sessionFor(consultant2);
    assert.equal((await other.get(tpBase(c.id, ctx.tp))).status, 404, 'a consultant who is not on it does not see the page');
    assert.equal((await other.get(`${aBase(c.id, ctx.tp, ctx.a)}?tab=answers`)).status, 404);
    const res = await other.post('/tprm/links', { intent: 'extend', one: `${c.id}:${ctx.link}`, back: `${tpBase(c.id, ctx.tp)}?tab=answers` });
    assert.match(await flashOf(other, { location: '/tprm' }), /Not extended: one that was not found/);
    assert.equal(res.status, 302);
    assert.equal((await other.post(`${aBase(c.id, ctx.tp, ctx.a)}/questionnaire/remind`, {})).status, 404);
    assert.equal((await (await sessionFor(consultant)).get(tpBase(c.id, ctx.tp))).status, 200, 'the lead still sees it');
  } finally {
    await db.prepare('UPDATE tp_firm_settings SET consultants_own_only = false WHERE firm_id = ?').run(firmId);
  }
  assert.equal(String((await db.prepare('SELECT expires_at FROM tp_vendor_requests WHERE id=?').get(ctx.link)).expires_at), String(before), 'nothing was extended');
  const elsewhere = await tprmClient('Supplier Page Elsewhere');
  assert.equal((await (await sessionFor(consultant)).get(tpBase(elsewhere.id, ctx.tp))).status, 404, 'a third party read through another client is not found');
});

test('the tabs show the review\'s real content: scoping, findings, documents and contract, recommendation and history', async () => {
  const c = await tprmClient('Supplier Page Content');
  const ctx = await scoped(c.id, 'Content Payroll Ltd');
  const s = await sessionFor(consultant);
  const sid = (await db.prepare('SELECT id, row_version FROM tp_services WHERE third_party_id=?').get(ctx.tp));
  assert.equal((await s.post(`${tpBase(c.id, ctx.tp)}/services/${sid.id}`, { description: 'Monthly payroll', hosting_countries: 'India', contract_start: '2025-01-01', contract_end: '2030-12-31', notice_period_days: '45', row_version: String(sid.row_version) })).status, 302);
  assert.equal((await s.post(`${aBase(c.id, ctx.tp, ctx.a)}/findings`, { severity: 'medium', title: 'No penetration test', description: 'Never tested independently', control_ref: 'A.8.29' })).status, 302);

  const scoping = (await s.get(`${tpBase(c.id, ctx.tp)}?tab=scoping`)).text;
  assert.match(scoping, /How the criticality was set/);
  assert.match(scoping, /data-tprm-confirmed-note>Low, because of one answer\. Set by sp-consultant@test\.local on /);
  assert.match(scoping, /data-tprm-deciding[\s\S]*?This answer set the criticality/);
  assert.match(scoping, /data-tprm-scoping-services>[\s\S]*?Monthly payroll[\s\S]*?Hosted in<\/dt><dd>India/);

  const findings = (await s.get(`${tpBase(c.id, ctx.tp)}?tab=findings`)).text;
  assert.match(findings, /data-tprm-findings-box>[\s\S]*?1 open, none closed/);
  assert.match(findings, /<tr data-tprm-party-finding="\d+" data-tprm-finding-row-status="open">[\s\S]*?Medium[\s\S]*?No penetration test[\s\S]*?Raised by hand[\s\S]*?Not shared/);
  assert.doesNotMatch(findings.slice(findings.indexOf('data-tprm-findings-box'), findings.indexOf('data-tprm-conditions-box')), /A\.8\.29/);
  assert.match(findings, /data-tprm-conditions-none>None yet/);
  assert.match(findings, /data-tprm-severity>[\s\S]*?Medium<\/span><span class="sp-sev-bar"><i style="width:100%/);
  assert.match(findings, /data-tprm-tab="findings">Findings and conditions <span class="rg-tab-n">1<\/span>/);

  const docs = (await s.get(`${tpBase(c.id, ctx.tp)}?tab=documents`)).text;
  assert.match(docs, /data-tprm-contract-box>[\s\S]*?Started<\/dt><dd>1 Jan 2025[\s\S]*?Ends<\/dt><dd>31 Dec 2030, in \d+ days[\s\S]*?Notice period<\/dt><dd>45 days/);
  assert.match(docs, /data-tprm-contract-start-new>[\s\S]*?Start the contract checklist/);
  assert.match(docs, /data-tprm-party-assurance>/);
  assert.match(docs, /data-tprm-documents-on-file>/);
  const docsPanel = docs.slice(docs.indexOf('data-tprm-tab-panel'), docs.indexOf('id="appConfirmOk"'));
  assert.equal((docsPanel.match(/fh-btn--accent|btn-primary|tpa-btn--primary/g) || []).length, 0, 'the Documents tab body has no accent button');
  assert.match(docsPanel, /<button class="fh-btn" type="submit">Start the contract checklist<\/button>/);
  assert.match(docsPanel, /<button class="fh-btn" type="submit" data-tprm-file-document>File the document<\/button>/);
  assert.equal((docs.slice(0, docs.indexOf('data-tprm-tab-panel')).match(/fh-btn--accent/g) || []).length, 1, 'the header keeps the main button');
  assert.doesNotMatch(docs, /data-tprm-step="contract"/, 'no Contract step before the checklist is started');
  assert.equal([...docs.matchAll(/data-tprm-step="([a-z]+)"/g)].length, 6);
  assert.equal((await s.post(`${aBase(c.id, ctx.tp, ctx.a)}/contract-review/start`, {})).status, 302);
  const started = (await s.get(`${tpBase(c.id, ctx.tp)}?tab=documents`)).text;
  assert.match(started, /data-tprm-step="findings"[\s\S]*?data-tprm-step="contract" data-tprm-step-state="current"[\s\S]*?<span class="sp-step-fact">0 of \d+ clauses<\/span>[\s\S]*?data-tprm-step="recommendation"/);
  assert.equal([...started.matchAll(/data-tprm-step="([a-z]+)"/g)].length, 7);

  const rec = (await s.get(`${tpBase(c.id, ctx.tp)}?tab=recommendation`)).text;
  assert.match(rec, /data-tprm-client-decision-box>[\s\S]*?No decision yet\./);

  const hist = await s.get(`${tpBase(c.id, ctx.tp)}?tab=history`);
  assert.match(hist.text, /<tr class="fh-group"><th colspan="2" scope="rowgroup"><b>\d{1,2} [A-Z][a-z]{2} \d{4}<\/b><\/th><\/tr>/, 'grouped by day');
  assert.match(hist.text, /data-tprm-history-action="finding\.added"/);
  assert.match(hist.text, /data-tprm-history-action="assessment\.tier_set"[\s\S]*?confirmed the criticality: Low/);
  const kinds = (await s.get(`${tpBase(c.id, ctx.tp)}?tab=history&kind=findings`)).text;
  assert.match(kinds, /data-tprm-history-kind-row="findings"/);
  assert.doesNotMatch(kinds, /data-tprm-history-kind-row="review"/);
  const earlier = (await s.get(`${tpBase(c.id, ctx.tp)}?tab=history&scope=earlier`)).text;
  assert.match(earlier, /data-tprm-history-action="service\.updated"/, 'earlier reviews and the record');
  const csv = await s.get(`${tpBase(c.id, ctx.tp)}?tab=history&export=csv`);
  assert.equal(csv.status, 200);
  assert.match(csv.headers['content-type'], /text\/csv/);
  assert.match(csv.text, /^Date,Time,Time zone,Who,What\n/);
  assert.match(csv.text, /confirmed the criticality: Low/);
  assert.match(hist.text, /data-tprm-assessments>[\s\S]*?Assessment<\/b> <span class="fh-muted">\(shown\)/);
  assert.doesNotMatch([scoping, findings, docs, rec, hist.text].join('\n'), /[–—]/, 'no dashes');
});

test('old addresses still open: old tabs, assessment steps and anchors land on the new tabs', async () => {
  const c = await tprmClient('Supplier Page Old');
  const ctx = await scoped(c.id, 'Old Address Ltd');
  const s = await sessionFor(consultant);
  const people = (await s.get(`${tpBase(c.id, ctx.tp)}?tab=people`)).text;
  assert.equal(shownTab(people), 'overview');
  assert.match(people, /<details class="fh-box sp-more" id="people" open data-tprm-people-section>/);
  assert.match(people, /data-tprm-people>/);
  assert.match(people, /data-tprm-assessment-details/, 'the review details and cancel sit with the people');
  assert.equal(shownTab((await s.get(`${tpBase(c.id, ctx.tp)}?tab=issues`)).text), 'findings');
  const ev = (await s.get(`${aBase(c.id, ctx.tp, ctx.a)}?step=evidence`)).text;
  assert.equal(shownTab(ev), 'findings');
  assert.match(ev, /id="findings-manage" open data-tprm-findings-manage/);
  assert.equal(shownTab((await s.get(`${aBase(c.id, ctx.tp, ctx.a)}?step=decision`)).text), 'recommendation');
  assert.equal(shownTab((await s.get(`${aBase(c.id, ctx.tp, ctx.a)}?step=details`)).text), 'overview');
  assert.equal(shownTab((await s.get(`${aBase(c.id, ctx.tp, ctx.a)}`)).text), 'answers', 'the review address opens where the work is');
  assert.equal(shownTab((await s.get(tpBase(c.id, ctx.tp))).text), 'overview', 'the supplier address opens on Overview');
  const page = (await s.get(tpBase(c.id, ctx.tp))).text;
  const anchors = JSON.parse((page.match(/<script type="application\/json" data-tprm-anchor-tabs>([^<]*)<\/script>/) || [])[1]);
  assert.equal(anchors.conditions, 'recommendation');
  assert.equal(anchors['questionnaire-answers'], 'answers');
  assert.equal(anchors.services, 'scoping');
});

test('without JavaScript: tabs and steps are links, actions are forms with buttons, menus are details', async () => {
  const c = await tprmClient('Supplier Page No JS');
  const ctx = await withSupplier(c.id, 'Plain Payroll Ltd');
  const s = await sessionFor(consultant);
  for (const tab of TABS) {
    const t = (await s.get(`${tpBase(c.id, ctx.tp)}?tab=${tab}`)).text;
    for (const key of TABS) assert.match(t, new RegExp(`<a href="${tpBase(c.id, ctx.tp)}\\?tab=${key}" class="rg-tab[^"]*"[^>]*data-tprm-tab="${key}"`));
    assert.match(t, /<li class="sp-step[^"]*" data-tprm-step="scope"[^>]*>\s*<a href="[^"]*\?tab=scoping">/);
    assert.doesNotMatch(t, /href="#"|href="javascript:/);
    for (const form of t.match(/<form method="POST"[\s\S]*?<\/form>/g) || []) assert.match(form, /<button[^>]*type="submit"/, 'every form has its own button');
  }
  const answers = (await s.get(`${tpBase(c.id, ctx.tp)}?tab=answers`)).text;
  assert.match(answers, /<summary class="fh-btn">More<\/summary>/);
  const history = (await s.get(`${tpBase(c.id, ctx.tp)}?tab=history`)).text;
  const filters = (history.match(/<form method="GET"[\s\S]*?<\/form>/) || [''])[0];
  assert.match(filters, /name="tab" value="history"[\s\S]*?name="q"[\s\S]*?name="who"[\s\S]*?name="kind"[\s\S]*?name="scope"[\s\S]*?<button class="fh-btn" type="submit">Show<\/button>/);
});

test('who confirms: with the setting on, a consultant who is not the lead sees no Confirm button and is told who can', async () => {
  const c = await tprmClient('Supplier Page Deciders');
  const ctx = await scoped(c.id, 'Decided By Lead Ltd', { confirm: false });
  await db.prepare(`INSERT INTO tp_firm_settings (firm_id, lead_or_manager_decides) VALUES (?, true)
    ON CONFLICT (firm_id) DO UPDATE SET lead_or_manager_decides = true`).run(firmId);
  try {
    const other = (await (await sessionFor(consultant2)).get(`${tpBase(c.id, ctx.tp)}?tab=scoping`)).text;
    assert.doesNotMatch(other, /data-tprm-propose>/);
    assert.match(other, /data-tprm-confirm-tier-note>Only the review lead, sp-consultant@test\.local, or a manager can confirm the criticality\./);
    const overview = (await (await sessionFor(consultant2)).get(tpBase(c.id, ctx.tp))).text;
    assert.match(overview, /data-tprm-todo-item>[\s\S]*?Confirm the criticality[\s\S]*?Only the review lead/);
    assert.match((await (await sessionFor(consultant)).get(`${tpBase(c.id, ctx.tp)}?tab=scoping`)).text, /data-tprm-propose>Confirm the criticality</);
    assert.match((await (await sessionFor(manager)).get(`${tpBase(c.id, ctx.tp)}?tab=scoping`)).text, /data-tprm-propose>Confirm the criticality</);
  } finally {
    await db.prepare('UPDATE tp_firm_settings SET lead_or_manager_decides = false WHERE firm_id = ?').run(firmId);
  }
});
