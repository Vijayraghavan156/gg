'use strict';

process.env.EMAIL_DELIVERY_DISABLED = '0';
for (const name of ['RESEND_API_KEY', 'BREVO_API_KEY', 'GMAIL_USER', 'GMAIL_APP_PASSWORD', 'SES_REGION']) process.env[name] = '';
process.env.EMAIL_DEV_OUTBOX = require('node:path').join(require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'tprm-mq-outbox-')), 'outbox.log');
for (const name of ['ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY', 'AI_PROVIDER', 'ANTHROPIC_MODEL', 'OPENROUTER_MODEL']) delete process.env[name];

const ANTHROPIC = 'https://api.anthropic.com/v1/messages';
const DUMMY_KEY = 'test-dummy-key-not-a-real-credential';
const aiCalls = [];
let aiReply = () => toolReply([]);
const realFetch = global.fetch;
global.fetch = async (url, options = {}) => {
  if (String(url) !== ANTHROPIC) {
    if (/^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(String(url))) return realFetch(url, options);
    throw new Error(`Unexpected outbound request in tests: ${url}`);
  }
  const sent = JSON.parse(String(options.body));
  aiCalls.push(sent);
  const msg = aiReply(sent).json;
  if (sent.stream !== true) return new Response(JSON.stringify(msg), { status: 200, headers: { 'content-type': 'application/json' } });
  const ev = [{ type: 'message_start', message: { id: 'msg_test', type: 'message', role: 'assistant', model: msg.model, content: [], stop_reason: null, stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 1 } } }];
  msg.content.forEach((block, index) => {
    if (block.type === 'thinking') {
      ev.push({ type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } });
      ev.push({ type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: 'sig' } });
    } else {
      ev.push({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } });
      ev.push({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
    }
    ev.push({ type: 'content_block_stop', index });
  });
  ev.push({ type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 42 } });
  ev.push({ type: 'message_stop' });
  const body = ev.map(e => `event: ${e.type}\r\ndata: ${JSON.stringify(e)}\r\n\r\n`).join('');
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
};
function toolReply(suggestions, { conclusions = [] } = {}) {
  return { json: { model: 'claude-opus-5-5', stop_reason: 'tool_use',
    content: [{ type: 'thinking', thinking: '', signature: 'sig' },
      { type: 'tool_use', id: 'toolu_test', name: 'record_review_suggestions', input: { suggestions, conclusions } }] } };
}
const sentText = body => JSON.stringify(body.messages);

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const bcrypt = require('bcrypt');
const { bootClient, makeClient, allSteps } = require('./helpers');

const ROOT = path.join(__dirname, '..');
const PASSWORD = 'multi-questionnaire-tests-password-1234';
const LOW = { data_handled: 'none', service_stops: 'minor', system_access: 'none', regulated: 'no', replaceability: 'easily',
  delivery_model: 'vendor_hosted', payments_records: 'no', sites_data: 'no' };
const TBASE = '/tprm/settings/questionnaires';

let env;
let client;
let db;
let firmId;
let consultant;
let senior;
let vendorRoute;
let EMPTY;
const templates = {};
const sessions = [];
const createdPaths = new Set();

test.before(async () => {
  env = await bootClient();
  client = env.client;
  db = require('../db').db;
  vendorRoute = require('../routes/tprm-vendor');
  EMPTY = require('../lib/tprm/vendor-answers').answerHash(null);
  firmId = (await db.prepare('SELECT id FROM firms ORDER BY id LIMIT 1').get()).id;
  await db.prepare("UPDATE firms SET name = 'Test Advisory Partners' WHERE id = ?").run(firmId);
  consultant = await makeUser('mq-consultant@test.local', { role: 'consultant' });
  senior = await makeUser('mq-senior@test.local', { role: 'senior_consultant' });
  for (const u of [consultant, senior]) u.session = await signIn(u.email);
  templates.privacy = await makeTemplate('Privacy addendum', 'PRA', 'Do you keep a record of processing?', 'yes_no_na');
  templates.continuity = await makeTemplate('Continuity checks', 'CNX', 'Upload your latest recovery test report.', 'file');
  templates.payments = await makeTemplate('Payments review', 'PAY', 'Are card payments handled by a certified provider?', 'yes_no_na');
});

test.after(async () => {
  for (const p of await db.prepare('SELECT stored_path FROM tp_evidence').all()) createdPaths.add(p.stored_path);
  for (const stored of createdPaths) {
    for (const dir of fs.existsSync(path.join(ROOT, 'uploads')) ? fs.readdirSync(path.join(ROOT, 'uploads')) : []) {
      try { fs.unlinkSync(path.join(ROOT, 'uploads', dir, stored)); } catch (_) {}
    }
  }
  for (const s of sessions) await s.close();
  for (const u of [consultant, senior]) if (u && u.session) await u.session.close();
  if (client) await client.close();
});

test.beforeEach(() => { for (const l of [vendorRoute.limiter, vendorRoute.postLimiter]) if (l) l.reset(); });

async function makeUser(email, { type = 'firm', role = 'consultant', workspaceId = null, memberRole = null } = {}) {
  const id = Number((await db.prepare(`INSERT INTO users (email,password_hash,name,user_type,firm_id,firm_role,active)
    VALUES (?,?,?,?,?,?,1)`).run(email, bcrypt.hashSync(PASSWORD, 4), email, type, type === 'firm' ? firmId : null, type === 'firm' ? role : null)).lastInsertRowid);
  if (workspaceId) await db.prepare('INSERT INTO workspace_members (workspace_id,user_id,role) VALUES (?,?,?)').run(workspaceId, id, memberRole || role);
  return { id, email, firm_role: role };
}

async function signIn(email) {
  const session = makeClient(env.app);
  const page = await session.get('/login');
  const csrf = (page.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
  const res = await session.post('/login', { email, password: PASSWORD, _csrf: csrf }, { csrf: false });
  assert.equal(res.status, 302, `${email} signs in`);
  await session.get('/dashboard');
  return session;
}

const idIn = (location, pattern) => Number((String(location).match(pattern) || [])[1]);
const toast = res => decodeURIComponent(String(res.location || '').replace(/\+/g, ' '));
const aBase = ctx => `/tprm/clients/${ctx.ws}/third-parties/${ctx.tp}/assessments/${ctx.a}`;
const qBase = ctx => `${aBase(ctx)}/questionnaire`;
const assessmentRow = async id => db.prepare('SELECT * FROM tp_assessments WHERE id=?').get(id);
const primaryOf = async a => db.prepare("SELECT * FROM tp_questionnaires WHERE assessment_id=? AND kind='primary'").get(a);
const extrasOf = async a => db.prepare("SELECT * FROM tp_questionnaires WHERE assessment_id=? AND kind='extra' ORDER BY id").all(a);
const linksOf = async qid => db.prepare('SELECT * FROM tp_vendor_requests WHERE questionnaire_id=? ORDER BY id').all(qid);
const tokensIn = text => [...String(text).matchAll(/value="[^"]*\/vendor\/q\/([A-Za-z0-9_-]{43})"/g)].map(m => m[1]);
const hash = t => crypto.createHash('sha256').update(t, 'utf8').digest('hex');

async function makeTemplate(name, prefix, question, type) {
  const made = await client.post(TBASE, { name, prefix });
  assert.equal(made.status, 302, toast(made));
  const id = idIn(made.location, /questionnaires\/(\d+)/);
  const fields = { section: 's1', required: '1', answer_type: type, question };
  if (type === 'file') fields.evidence = 'The report';
  assert.equal((await client.post(`${TBASE}/${id}/questions`, fields)).status, 302);
  const draft = await db.prepare('SELECT row_version FROM tp_q_templates WHERE id = ?').get(id);
  assert.match(toast(await client.post(`${TBASE}/${id}/publish`, { row_version: String(draft.row_version) })), /Version 1 published/);
  return id;
}

async function setup(name, { owner = false, status = 'in_use' } = {}) {
  const ws = Number((await db.prepare(`INSERT INTO workspaces (firm_id,client_name,frameworks,engagement_outcome)
    VALUES (?,?,'["iso27001"]','certification_support')`).run(firmId, `${name} Client`)).lastInsertRowid);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(ws);
  for (const u of [consultant, senior]) await db.prepare('INSERT INTO workspace_members (workspace_id,user_id,role) VALUES (?,?,?)').run(ws, u.id, u.firm_role);
  const res = await client.post(`/tprm/clients/${ws}/third-parties`, { name, status });
  const tp = idIn(res.location, /third-parties\/(\d+)/);
  assert.equal((await client.post(`/tprm/clients/${ws}/third-parties/${tp}/services`, { description: 'Hosted service' })).status, 302);
  const started = await consultant.session.post(`/tprm/clients/${ws}/third-parties/${tp}/assessments`, {});
  const a = idIn(started.location, /assessments\/(\d+)/);
  const ctx = { ws, tp, a };
  const svc = (await db.prepare('SELECT id FROM tp_services WHERE workspace_id=? AND third_party_id=?').all(ws, tp)).map(r => String(r.id));
  const scope = { services: svc, intent: 'set_tier', row_version: String((await assessmentRow(a)).row_version) };
  for (const [q, x] of Object.entries(LOW)) scope[`answers[${q}]`] = x;
  assert.equal((await consultant.session.post(`${aBase(ctx)}/scope`, scope)).status, 302);
  if (owner) {
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    ctx.owner = await makeUser(`mq-owner-${slug}@test.local`, { type: 'client', workspaceId: ws, memberRole: 'client_owner' });
    assert.equal((await consultant.session.post(`${aBase(ctx)}/details`, {
      client_decision_owner_id: String(ctx.owner.id), due_date: '', row_version: String((await assessmentRow(a)).row_version) })).status, 302);
  }
  return ctx;
}

function request(method, urlPath, { body = null, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const server = env.app.listen(0, '127.0.0.1', () => {
      const h = { ...headers };
      if (body != null && h['content-length'] == null) h['content-length'] = Buffer.byteLength(body);
      const req = http.request({ hostname: '127.0.0.1', port: server.address().port, method, path: urlPath, headers: h }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => { server.close(); resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8'), location: res.headers.location || null, headers: res.headers }); });
      });
      req.on('error', err => { server.close(); reject(err); });
      if (body != null) req.write(body);
      req.end();
    });
  });
}
const vget = (token, s = '') => request('GET', `/vendor/q/${token}${s}`);
const aftOf = text => (String(text).replace(/<form[^>]*data-vendor-sign-out[\s\S]*?<\/form>/g, '').match(/name="_aft" value="([^"]+)"/) || [])[1];
function multipart(fields, files = []) {
  const boundary = '----tprmmq' + crypto.randomBytes(8).toString('hex');
  const parts = [];
  for (const [k, v] of fields) parts.push(`--${boundary}`, `Content-Disposition: form-data; name="${k}"`, '', String(v));
  for (const f of files) parts.push(`--${boundary}`, `Content-Disposition: form-data; name="${f.field}"; filename="${f.filename}"`, `Content-Type: ${f.type || 'text/plain'}`, '', f.content);
  parts.push(`--${boundary}--`, '');
  return { body: parts.join('\r\n'), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
async function vsave(token, fields, files = []) {
  const form = multipart([['_aft', aftOf((await vget(token)).text)], ...fields, ['intent', 'save']], files);
  const res = await request('POST', `/vendor/q/${token}/save`, { body: form.body, headers: form.headers });
  for (const r of await db.prepare('SELECT stored_path FROM tp_evidence').all()) createdPaths.add(r.stored_path);
  return res;
}
async function vsubmit(token) {
  const body = new URLSearchParams([['_aft', aftOf((await vget(token)).text)]]).toString();
  return request('POST', `/vendor/q/${token}/submit`, { body, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
}

async function sendPrimaryWithExtras(ctx, extras, body = {}, email = 'priya@thirdparty.example.net') {
  const prep = await consultant.session.post(qBase(ctx), { extra_template_ids: extras.map(String), ...body });
  assert.equal(prep.status, 302, toast(prep));
  const primary = await primaryOf(ctx.a);
  const res = await consultant.session.post(`${qBase(ctx)}/links`, {
    recipient_name: 'Priya Vendor', recipient_email: email, row_version: String(primary.row_version), send_email: '1' });
  assert.equal(res.status, 200, res.text.slice(0, 300));
  return { res, primary, tokens: tokensIn(res.text) };
}

test('one primary per assessment: extras are added beside it, the kind never changes, and a second primary is refused', async () => {
  const ctx = await setup('Kind Rules');
  const prep = await consultant.session.post(qBase(ctx), { extra_template_ids: [String(templates.privacy), String(templates.payments)] });
  assert.equal(prep.status, 302, toast(prep));
  assert.match(toast(prep), /and 2 more questionnaires prepared with it, sent with its link/);
  const primary = await primaryOf(ctx.a);
  const extras = await extrasOf(ctx.a);
  assert.equal(primary.status, 'draft');
  assert.deepEqual(extras.map(e => [e.status, e.template.name, e.vendor_question_count]), [['draft', 'Privacy addendum', 1], ['draft', 'Payments review', 1]]);
  assert.deepEqual(extras.map(e => e.rulebooks), [[], []]);
  await assert.rejects(db.prepare(`INSERT INTO tp_questionnaires (workspace_id, assessment_id, kind, bank_version_id, bank_version, tier, delivery_model,
      delivery_model_source, sections, vendor_question_count) SELECT workspace_id, assessment_id, 'primary', bank_version_id, bank_version, tier, delivery_model,
      delivery_model_source, sections, vendor_question_count FROM tp_questionnaires WHERE id = ?`).run(primary.id), /tp_questionnaires_one_primary/);
  await assert.rejects(db.prepare("UPDATE tp_questionnaires SET kind = 'extra' WHERE id = ?").run(primary.id), /never changes/);
  await assert.rejects(db.prepare(`INSERT INTO tp_questionnaires (workspace_id, assessment_id, kind, bank_version_id, bank_version, tier, delivery_model,
      delivery_model_source, sections, vendor_question_count) SELECT workspace_id, assessment_id, 'extra', bank_version_id, bank_version, tier, delivery_model,
      delivery_model_source, sections, vendor_question_count FROM tp_questionnaires WHERE id = ?`).run(primary.id), /one of the firm's questionnaires/);
  assert.match(toast(await consultant.session.post(qBase(ctx), {})), /already prepared/);
  assert.equal((await db.prepare('SELECT COUNT(*)::int AS n FROM tp_questionnaires WHERE assessment_id = ?').get(ctx.a)).n, 3);
});

test('sending the primary with two extras in one go: three questionnaires, three links, one email listing all three', async () => {
  const ctx = await setup('One Go');
  const before = (await db.prepare("SELECT COUNT(*)::int AS n FROM email_outbox WHERE workspace_id = ?").get(ctx.ws)).n;
  const { res, primary, tokens } = await sendPrimaryWithExtras(ctx, [templates.privacy, templates.payments]);
  assert.equal(tokens.length, 3, 'three links are shown once');
  assert.match(res.text, /Copy these links now/);
  assert.match(res.text, /data-tprm-link-emailed>Emailed to priya@thirdparty\.example\.net, every link in one email\./);
  const extras = await extrasOf(ctx.a);
  for (const q of [primary, ...extras]) {
    const links = await linksOf(q.id);
    assert.equal(links.length, 1);
    assert.equal(links[0].status, 'active');
    assert.ok(links[0].emailed_at, 'each link is marked emailed');
  }
  assert.deepEqual((await extrasOf(ctx.a)).map(e => e.status), ['sent', 'sent']);
  const mails = await db.prepare("SELECT * FROM email_outbox WHERE workspace_id = ? ORDER BY id").all(ctx.ws);
  assert.equal(mails.length - before, 1, 'one email');
  const mail = mails[mails.length - 1];
  assert.match(mail.subject, /^3 questionnaires from .+ for One Go Client$/);
  for (const t of ['Security questionnaire', 'Privacy addendum', 'Payments review']) assert.ok(mail.body_text.includes(t), `${t} is listed`);
  for (const token of tokens) {
    for (const table of ['email_outbox', 'tp_events']) {
      const found = await db.prepare(`SELECT COUNT(*)::int AS c FROM ${table} x WHERE x.workspace_id = ? AND x::text LIKE ?`).get(ctx.ws, `%${token}%`);
      assert.equal(found.c, 0, `${table} never holds a link`);
    }
  }
  assert.equal((await vget(tokens[1])).status, 200);

  const page = await consultant.session.get(`${aBase(ctx)}?step=questionnaire`);
  assert.match(page.text, /<h2>Questionnaire for the third party<\/h2>/);
  assert.match(page.text, new RegExp(`data-tprm-questionnaire-id="${primary.id}" data-tprm-questionnaire-kind="primary"`));
  const rows = [...page.text.matchAll(/data-tprm-questionnaire-row="(\d+)" data-tprm-questionnaire-kind="(\w+)"/g)].map(m => [Number(m[1]), m[2]]);
  assert.deepEqual(rows, [[Number(primary.id), 'primary'], ...extras.map(e => [Number(e.id), 'extra'])]);

  const questionnaires = require('../lib/tprm/questionnaires');
  const key = await questionnaires.questionnaireKeyFor(db, ctx.ws, ctx.a);
  assert.equal(key.tokenHash, (await linksOf(primary.id))[0].token_hash, 'the supplier\'s review opens the primary, not the newest link');
  const target = await questionnaires.firmEntryTarget(db, ctx.ws, ctx.tp, ctx.a);
  assert.equal(target.questionnaireId, Number(primary.id));
  const extraTarget = await questionnaires.firmEntryTarget(db, ctx.ws, ctx.tp, ctx.a, extras[0].id);
  assert.equal(extraTarget.questionnaireId, Number(extras[0].id));
  const gate = await questionnaires.recommendationGate(db, ctx.ws, ctx.a);
  assert.equal(gate.status, 'sent');
  assert.ok(gate.blocked);

  const detail = await consultant.session.get(`${aBase(ctx)}?step=questionnaire&q=${extras[0].id}`);
  assert.equal(detail.status, 200);
  assert.match(detail.text, /<h2>Privacy addendum<\/h2>/);
  assert.match(detail.text, /sent as its own questionnaire/);
  assert.doesNotMatch(detail.text, /data-tprm-consultant-checks/);
  assert.match(detail.text, new RegExp(`action="${aBase(ctx)}/questionnaires/${extras[0].id}/links/\\d+/revoke"`));
});

test('template only: the first ticked questionnaire becomes the primary and no automatic questions are sent', async () => {
  const ctx = await setup('Template Only');
  const prep = await consultant.session.post(qBase(ctx), { questionnaire_mode: 'instead', extra_template_ids: [String(templates.payments), String(templates.privacy)] });
  assert.equal(prep.status, 302, toast(prep));
  const primary = await primaryOf(ctx.a);
  assert.equal(primary.template.name, 'Payments review');
  assert.equal(primary.template.mode, 'instead');
  assert.ok(primary.sections.every(s => s.kind === 'template' || s.kind === 'rulebook'));
  assert.deepEqual((await extrasOf(ctx.a)).map(e => e.template.name), ['Privacy addendum']);
});

test('adding two questionnaires at once to an assessment: one recipient, one expiry, one email, and the primary is untouched', async () => {
  const ctx = await setup('Add Later');
  assert.equal((await consultant.session.post(qBase(ctx), {})).status, 302);
  const primary = await primaryOf(ctx.a);
  const none = await consultant.session.post(`${aBase(ctx)}/questionnaires`, { recipient_name: 'Sam', recipient_email: 'sam@thirdparty.example.net' });
  assert.match(toast(none), /Tick at least one/);
  const before = (await db.prepare("SELECT COUNT(*)::int AS n FROM email_outbox WHERE workspace_id = ?").get(ctx.ws)).n;
  const res = await consultant.session.post(`${aBase(ctx)}/questionnaires`, {
    template_ids: [String(templates.privacy), String(templates.continuity)], recipient_name: 'Sam Vendor', recipient_email: 'sam@thirdparty.example.net',
    expires_in_days: '10', send_email: '1' });
  assert.equal(res.status, 200, toast(res));
  assert.match(res.text, /data-tprm-new-links-added/);
  assert.equal(tokensIn(res.text).length, 2);
  const extras = await extrasOf(ctx.a);
  assert.deepEqual(extras.map(e => [e.template.name, e.status]), [['Privacy addendum', 'sent'], ['Continuity checks', 'sent']]);
  for (const e of extras) {
    const [l] = await linksOf(e.id);
    assert.equal(l.recipient_email, 'sam@thirdparty.example.net');
    const days = Math.round((new Date(l.expires_at) - new Date(l.created_at)) / 86400000);
    assert.equal(days, 10);
  }
  assert.equal((await db.prepare("SELECT COUNT(*)::int AS n FROM email_outbox WHERE workspace_id = ?").get(ctx.ws)).n - before, 1);
  const after = await primaryOf(ctx.a);
  assert.deepEqual([after.status, after.row_version], [primary.status, primary.row_version], 'the primary is not changed');
  const single = await consultant.session.post(`${aBase(ctx)}/questionnaires`, {
    template_ids: String(templates.payments), recipient_name: 'Sam Vendor', recipient_email: 'sam@thirdparty.example.net', send_email: '1' });
  assert.equal(single.status, 200);
  const mail = await db.prepare("SELECT * FROM email_outbox WHERE workspace_id = ? ORDER BY id DESC LIMIT 1").get(ctx.ws);
  assert.match(mail.subject, /^Payments review from .+ for Add Later Client$/);
  assert.match(mail.body_text, /asks you to answer a questionnaire, Payments review/);
});

test('extras do not hold up the recommendation, survive completion, and can be answered, uploaded to and submitted afterwards; cancel closes them all', async () => {
  const ctx = await setup('After Done', { owner: true });
  const { primary, tokens } = await sendPrimaryWithExtras(ctx, [templates.continuity]);
  const [extra] = await extrasOf(ctx.a);
  const extraLink = (await linksOf(extra.id))[0];
  const tokenOfExtra = tokens.find(t => hash(t) === extraLink.token_hash);
  assert.ok(tokenOfExtra);
  const p = await primaryOf(ctx.a);
  assert.equal((await consultant.session.post(`${qBase(ctx)}/not-returned`, { reason: 'No answer.', row_version: String(p.row_version) })).status, 302);
  const questionnaires = require('../lib/tprm/questionnaires');
  assert.equal((await questionnaires.recommendationGate(db, ctx.ws, ctx.a)).blocked, null, 'the open extra does not block the recommendation');

  assert.equal((await consultant.session.post(`${aBase(ctx)}/recommendations`, { row_version: String((await assessmentRow(ctx.a)).row_version) })).status, 302);
  ctx.rid = Number((await db.prepare("SELECT id FROM tp_recommendations WHERE assessment_id=? AND status='draft'").get(ctx.a)).id);
  const body = { outcome: 'approve', residual_rating: 'medium', rationale: 'Adequate.', valid_until: '2099-12-31',
    row_version: String((await db.prepare('SELECT row_version FROM tp_recommendations WHERE id=?').get(ctx.rid)).row_version) };
  const saved = await consultant.session.post(`${aBase(ctx)}/recommendations/${ctx.rid}`, body);
  assert.equal(saved.status, 302, String(saved.text).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 400));
  const issued = await consultant.session.post(`${aBase(ctx)}/recommendations/${ctx.rid}/issue`, {
    row_version: String((await db.prepare('SELECT row_version FROM tp_recommendations WHERE id=?').get(ctx.rid)).row_version) });
  assert.equal(issued.status, 302, toast(issued));
  const owner = await signIn(ctx.owner.email);
  sessions.push(owner);
  const recPage = `/workspaces/${ctx.ws}/client-portal/third-party-risk/recommendations/${ctx.rid}`;
  await owner.get(recPage);
  assert.equal((await owner.post(`${recPage}/decision`, { outcome: 'approve' })).status, 302);
  assert.equal((await assessmentRow(ctx.a)).status, 'completed');
  assert.equal((await linksOf(extra.id))[0].status, 'active', 'completion leaves the extra\'s link working');
  assert.equal((await linksOf(primary.id)).every(l => l.status !== 'active'), true);

  const open = await vget(tokenOfExtra);
  assert.equal(open.status, 200);
  assert.match(open.text, /Continuity checks/);
  const saved2 = await vsave(tokenOfExtra, [['v[CNX-01]', EMPTY]], [{ field: 'file__CNX-01', filename: 'dr-test.txt', content: 'DR test report, 2026' }]);
  assert.equal(saved2.status, 303, saved2.text.slice(0, 300));
  assert.equal((await db.prepare("SELECT COUNT(*)::int AS n FROM tp_evidence WHERE assessment_id = ? AND source = 'vendor'").get(ctx.a)).n, 1);
  assert.equal((await vsubmit(tokenOfExtra)).status, 303);
  const done = await db.prepare('SELECT * FROM tp_questionnaires WHERE id = ?').get(extra.id);
  assert.equal(done.status, 'submitted');
  const extraRuns = await db.prepare('SELECT questionnaire_id, run_trigger, status FROM tp_ai_reviews WHERE assessment_id = ?').all(ctx.a);
  assert.deepEqual(extraRuns.map(r => [Number(r.questionnaire_id), r.run_trigger, r.status]), [[Number(extra.id), 'on_submission', 'not_configured']],
    'the extra gets its own automatic review after completion (recorded as not set up here)');
  const report = require('../lib/tprm/report');
  const wsRow = await db.prepare('SELECT * FROM workspaces WHERE id = ?').get(ctx.ws);
  const snapBefore = await report.getSnapshot(db, ctx.ws, ctx.rid);
  const data = await report.reportData(db, wsRow, ctx.rid);
  assert.match(data.otherQuestionnaires[0], /^Continuity checks: submitted on /);
  assert.match(report.renderHtml(data, { displayName: 'Northwind', addressLines: [], contactLine: '' }), /data-report-other-questionnaires>Further questionnaires, which do not change this recommendation: Continuity checks: submitted on /);
  assert.equal((await report.getSnapshot(db, ctx.ws, ctx.rid)).content_sha256, snapBefore.content_sha256, 'the issued snapshot is unchanged');
  assert.equal(JSON.parse(snapBefore.content).otherQuestionnaires, undefined);
  const decision = await db.prepare('SELECT outcome FROM tp_client_decisions WHERE recommendation_id = ?').get(ctx.rid);
  assert.equal(decision.outcome, 'approve');
  assert.equal((await assessmentRow(ctx.a)).status, 'completed');

  const ans = await db.prepare('SELECT id, row_version FROM tp_answers WHERE questionnaire_id = ? AND question_id = ?').get(extra.id, 'CNX-01');
  const concl = await consultant.session.post(`${aBase(ctx)}/questionnaires/${extra.id}/answers/${ans.id}/review`, {
    conclusion: 'satisfactory', comment: '', row_version: String(ans.row_version) });
  assert.equal(concl.status, 302, toast(concl));
  assert.match(toast(concl), /Conclusion saved for Question 1 \("Upload your latest recovery test report\."\): Satisfactory/);
  assert.doesNotMatch(toast(concl), /CNX-01/, 'the toast names the question, not its code');
  assert.match(concl.location, new RegExp(`q=${extra.id}`));
  const q2 = await db.prepare('SELECT row_version FROM tp_questionnaires WHERE id = ?').get(extra.id);
  assert.match(toast(await consultant.session.post(`${aBase(ctx)}/questionnaires/${extra.id}/close`, { row_version: String(q2.row_version) })), /Review of the answers closed/);
  assert.equal((await db.prepare('SELECT status FROM tp_questionnaires WHERE id = ?').get(extra.id)).status, 'closed');
  const review = await consultant.session.get(`${aBase(ctx)}?step=review&q=${extra.id}`);
  assert.match(review.text, new RegExp(`data-tprm-extra-answers="${extra.id}"`));

  const late = await consultant.session.post(`${aBase(ctx)}/questionnaires`, {
    template_ids: String(templates.payments), recipient_name: 'Lata Vendor', recipient_email: 'lata@afterdone.example', send_email: '1' });
  assert.equal(late.status, 200, 'a questionnaire is added after the review is complete');
  const lateQ = (await extrasOf(ctx.a)).find(e => e.template.name === 'Payments review');
  const [lateLink] = await linksOf(lateQ.id);
  assert.equal(lateLink.status, 'active');
  assert.ok(lateLink.emailed_at);
  const lateToken = tokensIn(late.text).find(t => hash(t) === lateLink.token_hash);
  assert.equal((await vget(lateToken)).status, 200);
  const cookie = await codeSignIn('lata@afterdone.example');
  const home = await vgetc('/vendor/p/home', cookie);
  assert.match(home.text, new RegExp(`data-vendor-home-questionnaire="${lateQ.id}" data-vendor-home-review="${ctx.a}">[\\s\\S]*?Not started[\\s\\S]*?data-vendor-list-action="start"`));
  assert.equal((await vgetc(`/vendor/p/q/${lateQ.id}`, cookie)).status, 200);
  assert.equal((await consultant.session.post(`${aBase(ctx)}/questionnaires/${lateQ.id}/remind`, {})).status, 302);
  const remindMail = await db.prepare("SELECT subject FROM email_outbox WHERE workspace_id = ? AND subject LIKE 'Reminder:%' ORDER BY id DESC LIMIT 1").get(ctx.ws);
  assert.match(remindMail.subject, /^Reminder: Payments review for After Done Client, due /);
  assert.equal((await vsave(lateToken, [['r[PAY-01]', 'no'], ['d[PAY-01]', 'We take cards ourselves.'], ['v[PAY-01]', EMPTY]])).status, 303);
  assert.equal((await vsubmit(lateToken)).status, 303);
  const receipt = await db.prepare("SELECT subject FROM email_outbox WHERE workspace_id = ? AND subject LIKE 'Received:%' ORDER BY id DESC LIMIT 1").get(ctx.ws);
  assert.equal(receipt.subject, 'Received: your Payments review for After Done Client');

  const lateBase = `${aBase(ctx)}/questionnaires/${lateQ.id}`;
  assert.match(toast(await consultant.session.post(`${lateBase}/clarifications`, { question_id: 'PAY-01', body: 'Which provider tokenises the cards?' })), /Follow-up on Question \d+ \("[^"]+"\) saved/);
  const before = fs.readFileSync(process.env.EMAIL_DEV_OUTBOX, 'utf8').length;
  const sent = await consultant.session.post(`${lateBase}/clarifications/send`, {});
  assert.equal(sent.status, 302);
  assert.match(sent.location, new RegExp(`q=${lateQ.id}`));
  const fresh = fs.readFileSync(process.env.EMAIL_DEV_OUTBOX, 'utf8').slice(before);
  assert.match(fresh, /SUBJ: A question about your answers to Payments review for After Done Client/);
  const clarToken = (fresh.match(/\/vendor\/q\/([A-Za-z0-9_-]{43})/) || [])[1];
  assert.ok(clarToken, 'a new link came with the follow-up');
  const clar = await db.prepare('SELECT id FROM tp_clarifications WHERE questionnaire_id = ?').get(lateQ.id);
  const clarPage = await vget(clarToken);
  assert.equal(clarPage.status, 200);
  const form = multipart([['_aft', aftOf(clarPage.text)], ['response', 'Our provider is a certified card processor.']]);
  assert.equal((await request('POST', `/vendor/q/${clarToken}/clarifications/${clar.id}`, { body: form.body, headers: form.headers })).status, 303);
  const answered = await db.prepare('SELECT status, row_version FROM tp_clarifications WHERE id = ?').get(clar.id);
  assert.equal(answered.status, 'answered');
  assert.match(toast(await consultant.session.post(`${lateBase}/clarifications/${clar.id}/close`, { row_version: String(answered.row_version) })), /Clarification on Question \d+ \("[^"]+"\) closed/);
  assert.equal((await assessmentRow(ctx.a)).status, 'completed');
  for (const table of ['email_outbox', 'tp_events']) {
    for (const t of [lateToken, clarToken]) {
      const found = await db.prepare(`SELECT COUNT(*)::int AS c FROM ${table} x WHERE x.workspace_id = ? AND x::text LIKE ?`).get(ctx.ws, `%${t}%`);
      assert.equal(found.c, 0, `${table} never holds a link`);
    }
  }

  const ctx2 = await setup('Cancel All');
  await sendPrimaryWithExtras(ctx2, [templates.privacy, templates.payments]);
  const cancelled = await consultant.session.post(`${aBase(ctx2)}/cancel`, { reason: 'Contract not signed.', row_version: String((await assessmentRow(ctx2.a)).row_version) });
  assert.equal(cancelled.status, 302, toast(cancelled));
  assert.equal((await assessmentRow(ctx2.a)).status, 'cancelled');
  const all = await db.prepare('SELECT id, status FROM tp_questionnaires WHERE assessment_id = ?').all(ctx2.a);
  assert.equal(all.length, 3);
  assert.ok(all.every(q => q.status === 'closed'));
  assert.equal((await db.prepare("SELECT COUNT(*)::int AS n FROM tp_vendor_requests WHERE assessment_id = ? AND status = 'active'").get(ctx2.a)).n, 0);
});

const FORM = { 'content-type': 'application/x-www-form-urlencoded' };
const vpost = (url, fields, cookie) => request('POST', url, { body: new URLSearchParams(fields).toString(), headers: { ...FORM, ...(cookie ? { cookie } : {}) } });
const vgetc = (url, cookie) => request('GET', url, { headers: cookie ? { cookie } : {} });
const cookieOf = res => (res.headers['set-cookie'] || []).map(c => c.split(';')[0]).find(c => c.startsWith('tpv_sid=')) || null;

async function codeSignIn(email) {
  const asked = await vpost('/vendor/p/sign-in', [['email', email]]);
  assert.equal(asked.status, 200);
  assert.match(asked.text, /data-vendor-sign-in="code"/);
  const text = fs.readFileSync(process.env.EMAIL_DEV_OUTBOX, 'utf8');
  const codes = text.split('\n===== ').filter(b => /SUBJ: Your sign-in code/.test(b)).map(b => (b.match(/Your sign-in code is (\d{6})/) || [])[1]);
  const verified = await vpost('/vendor/p/verify', [['email', email], ['code', codes[codes.length - 1]]]);
  assert.equal(verified.status, 303, verified.text.slice(0, 300));
  return cookieOf(verified);
}

test('the supplier sees one row per questionnaire, each with its own page, Submit and thank-you, and documents shared across them', async () => {
  const ctx = await setup('Rows Co');
  const { primary, tokens } = await sendPrimaryWithExtras(ctx, [templates.privacy, templates.continuity], {}, 'rows@rowsco.example');
  const [privacy, continuity] = await extrasOf(ctx.a);
  const byHash = new Map(tokens.map(t => [hash(t), t]));
  const tPrivacy = byHash.get((await linksOf(privacy.id))[0].token_hash);
  const tContinuity = byHash.get((await linksOf(continuity.id))[0].token_hash);
  const tPrimary = byHash.get((await linksOf(primary.id))[0].token_hash);
  assert.ok(tPrivacy && tContinuity && tPrimary);

  const cookie = await codeSignIn('rows@rowsco.example');
  const home = await vgetc('/vendor/p/home', cookie);
  assert.equal(home.status, 200);
  const rows = [...home.text.matchAll(/<tr data-vendor-home-questionnaire="(\d*)" data-vendor-home-review="(\d+)">\s*<td class="vq-list-q">(?:<a href="([^"]+)"[^>]*>|<span class="vq-list-qname">)([^<]+)</g)]
    .map(m => [Number(m[2]), Number(m[1]), m[3], m[4]]);
  assert.deepEqual(rows, [
    [ctx.a, Number(primary.id), `/vendor/p/a/${ctx.a}`, 'Security questionnaire'],
    [ctx.a, Number(privacy.id), `/vendor/p/q/${privacy.id}`, 'Privacy addendum'],
    [ctx.a, Number(continuity.id), `/vendor/p/q/${continuity.id}`, 'Continuity checks'],
  ]);
  const own = await vgetc(`/vendor/p/q/${privacy.id}`, cookie);
  assert.equal(own.status, 200);
  assert.match(own.text, /data-vendor-cover-title>Privacy addendum</);
  assert.doesNotMatch(own.text, /Contract clauses/);
  assert.match((await vgetc(`/vendor/p/a/${ctx.a}`, cookie)).text, /data-vendor-cover-title>Security questionnaire</);
  assert.equal((await vgetc(`/vendor/p/q/${privacy.id}`, null)).status, 303, 'signed out, the page asks you to sign in');

  const other = await setup('Rows Other Co');
  await sendPrimaryWithExtras(other, [templates.privacy], {}, 'someone@else.example');
  const [foreign] = await extrasOf(other.a);
  assert.equal((await vgetc(`/vendor/p/q/${foreign.id}`, cookie)).status, 404, 'another supplier\'s questionnaire does not open');

  assert.equal((await vsave(tContinuity, [['v[CNX-01]', EMPTY]], [{ field: 'file__CNX-01', filename: 'shared-report.txt', content: 'Shared recovery report' }])).status, 303);
  const shelf = await vget(tPrimary, '?view=documents');
  assert.match(shelf.text, /shared-report\.txt/, 'a file added on one questionnaire is on the shelf of the others');
  const again = await vsave(tPrivacy, [['r[PRA-01]', 'yes'], ['v[PRA-01]', EMPTY]], [{ field: 'file__PRA-01', filename: 'shared-report.txt', content: 'Shared recovery report' }]);
  assert.equal(again.status, 303);
  assert.equal((await db.prepare("SELECT COUNT(*)::int AS n FROM tp_evidence WHERE assessment_id = ? AND source = 'vendor'").get(ctx.a)).n, 1, 'the same file is kept once');

  assert.equal((await vsubmit(tPrivacy)).status, 303);
  assert.equal((await db.prepare('SELECT status FROM tp_questionnaires WHERE id = ?').get(privacy.id)).status, 'submitted');
  assert.equal((await primaryOf(ctx.a)).status, 'sent', 'the primary is still being answered');
  const thanks = await vgetc(`/vendor/p/q/${privacy.id}`, cookie);
  assert.match(thanks.text, /data-vendor-submitted-title>Privacy addendum submitted</);
  const thanksLink = await vget(tPrivacy);
  assert.match(thanksLink.text, /data-vendor-submitted-title>Privacy addendum submitted</);
  const after = await vgetc('/vendor/p/home', cookie);
  assert.match(after.text, new RegExp(`data-vendor-home-questionnaire="${privacy.id}" data-vendor-home-review="${ctx.a}">[\\s\\S]*?Submitted, being reviewed`));
  const receipt = await db.prepare("SELECT subject FROM email_outbox WHERE workspace_id = ? AND subject LIKE 'Received:%' ORDER BY id DESC LIMIT 1").get(ctx.ws);
  assert.equal(receipt.subject, 'Received: your Privacy addendum for Rows Co Client');
});

test('Questionnaires out lists each questionnaire on its own row; remind, reopen and cancel act on that questionnaire only, and reminders name it', async () => {
  const ctx = await setup('Tracker Co');
  assert.equal((await consultant.session.post(qBase(ctx), {})).status, 302);
  const primary = await primaryOf(ctx.a);
  assert.equal((await consultant.session.post(`${qBase(ctx)}/links`, {
    recipient_name: 'Priya Vendor', recipient_email: 'priya@trackerco.example', row_version: String(primary.row_version) })).status, 200);
  assert.equal((await consultant.session.post(`${aBase(ctx)}/questionnaires`, {
    template_ids: [String(templates.privacy), String(templates.payments)], recipient_name: 'Priya Vendor', recipient_email: 'priya@trackerco.example',
    expires_in_days: '2' })).status, 200);
  const [privacy, payments] = await extrasOf(ctx.a);
  const page = await consultant.session.get('/tprm/questionnaires?q=Tracker');
  assert.equal(page.status, 200);
  const rows = [...page.text.matchAll(/data-tprm-out-questionnaire="(\d+)" data-tprm-out-row="(\d+)"/g)].map(m => [Number(m[1]), Number(m[2])]);
  assert.deepEqual(rows.map(r => r[0]).sort((x, y) => x - y), [Number(primary.id), Number(privacy.id), Number(payments.id)]);
  assert.ok(rows.every(r => r[1] === ctx.a));
  assert.match(page.text, new RegExp(`action="/tprm/clients/${ctx.ws}/questionnaires-out/${ctx.a}/q/${privacy.id}/remind-preview"`));
  assert.match(page.text, new RegExp(`action="/tprm/clients/${ctx.ws}/questionnaires-out/${ctx.a}/remind-preview"`));
  const shown = await consultant.session.post(`/tprm/clients/${ctx.ws}/questionnaires-out/${ctx.a}/q/${privacy.id}/remind-preview`, { show: 'all' });
  assert.equal(shown.status, 200, 'Remind on the list shows the email first');
  assert.match(shown.text, /data-tprm-preview-subject><strong>Reminder: Privacy addendum for Tracker Co Client, due /);
  assert.match(shown.text, new RegExp(`action="/tprm/clients/${ctx.ws}/questionnaires-out/${ctx.a}/q/${privacy.id}/remind"[^>]*data-tprm-preview-send-form`));
  assert.match(shown.text, /<input type="hidden" name="show" value="all">/);
  assert.match(page.text, /data-tprm-out-title>Payments review</);

  const reminded = await consultant.session.post(`/tprm/clients/${ctx.ws}/questionnaires-out/${ctx.a}/q/${privacy.id}/remind`, {});
  assert.equal(reminded.status, 302);
  const mail = await db.prepare("SELECT subject, related_id FROM email_outbox WHERE workspace_id = ? AND subject LIKE 'Reminder:%' ORDER BY id DESC LIMIT 1").get(ctx.ws);
  assert.match(mail.subject, /^Reminder: Privacy addendum for Tracker Co Client, due /);

  const pay = await db.prepare('SELECT row_version FROM tp_questionnaires WHERE id = ?').get(payments.id);
  const cancelled = await consultant.session.post(`/tprm/clients/${ctx.ws}/questionnaires-out/${ctx.a}/q/${payments.id}/cancel`, { reason: 'Not needed after all.', row_version: String(pay.row_version) });
  assert.equal(cancelled.status, 302, toast(cancelled));
  const states = await db.prepare('SELECT id, status, not_returned FROM tp_questionnaires WHERE assessment_id = ? ORDER BY id').all(ctx.a);
  assert.deepEqual(states.map(s => [Number(s.id), s.status, s.not_returned]), [
    [Number(primary.id), 'sent', false], [Number(privacy.id), 'sent', false], [Number(payments.id), 'closed', true]]);

  const messages = require('../lib/tprm/messages');
  await db.prepare('UPDATE tp_client_settings SET vendor_reminders = true WHERE workspace_id = ?').run(ctx.ws);
  await messages.reminders(db, { now: new Date(Date.now() + 30 * 3600 * 1000) });
  const due = await db.prepare("SELECT subject FROM email_outbox WHERE workspace_id = ? AND subject LIKE 'Due tomorrow:%' ORDER BY id").all(ctx.ws);
  assert.deepEqual(due.map(m => m.subject), ['Due tomorrow: Privacy addendum for Tracker Co Client']);
});

test('the firm answers an extra for the supplier on its own page, and its submitted answers wait in the review queue under its title', async () => {
  const ctx = await setup('Entry Co');
  assert.equal((await consultant.session.post(`${aBase(ctx)}/questionnaires`, {
    template_ids: String(templates.privacy), recipient_name: 'Priya Vendor', recipient_email: 'priya@entryco.example' })).status, 200);
  const [privacy] = await extrasOf(ctx.a);
  const entry = `${aBase(ctx)}/questionnaires/${privacy.id}/answer-for-supplier`;
  const page = await consultant.session.get(entry);
  assert.equal(page.status, 200);
  assert.match(page.text, /data-vendor-cover-title>Privacy addendum</);
  assert.equal((await consultant.session.get(`${aBase(ctx)}/answer-for-supplier`)).status, 404, 'no main questionnaire, so the main entry does not open');
  const firmPost = async (suffix, fields) => {
    const form = multipart(fields, []);
    const res = await fetch(`${await consultant.session.baseUrl()}${entry}${suffix}`, { method: 'POST', body: form.body, redirect: 'manual',
      headers: { ...form.headers, cookie: consultant.session.getCookies() } });
    return { status: res.status, location: res.headers.get('location'), text: await res.text() };
  };
  const aft = aftOf((await consultant.session.get(`${entry}?s=1`)).text);
  assert.ok(aft);
  const saved = await firmPost('/save', [['_aft', aft], ['r[PRA-01]', 'yes'], ['v[PRA-01]', EMPTY], ['intent', 'save']]);
  assert.equal(saved.status, 303, (String(saved.text).match(/<title>[^<]*<\/title>/g) || []).join(' '));
  const submitted = await firmPost('/submit', [['_aft', aft]]);
  assert.equal(submitted.status, 303, (String(submitted.text).match(/<title>[^<]*<\/title>|<main[\s\S]{0,600}/g) || []).join(' '));
  assert.match(submitted.location, new RegExp(`step=review&q=${privacy.id}&toast=`));
  assert.equal((await db.prepare('SELECT status FROM tp_questionnaires WHERE id = ?').get(privacy.id)).status, 'submitted');
  const queue = await consultant.session.get('/tprm/review');
  assert.match(queue.text, new RegExp(`assessments/${ctx.a}\\?step=review&amp;q=${privacy.id}#questionnaire-answers"><strong>Entry Co</strong></a><div class="meta text-xs" data-tprm-queue-questionnaire-title>Privacy addendum<`));
});

test('a questionnaire already on the assessment is not offered again and is refused; once cancelled it can be sent again', async () => {
  const ctx = await setup('No Twice Co');
  assert.equal((await consultant.session.post(qBase(ctx), { questionnaire_mode: 'instead', template_id: String(templates.payments) })).status, 302);
  const add = body => consultant.session.post(`${aBase(ctx)}/questionnaires`, { recipient_name: 'Nia Vendor', recipient_email: 'nia@notwice.example', ...body });
  assert.equal((await add({ template_ids: String(templates.privacy) })).status, 200);
  const page = await consultant.session.get(`${aBase(ctx)}?step=questionnaire`);
  const offered = [...(page.text.match(/data-tprm-add-templates>[\s\S]*?<\/fieldset>/) || [''])[0].matchAll(/name="template_ids" value="(\d+)"/g)].map(m => Number(m[1]));
  assert.deepEqual(offered, [templates.continuity], 'only the questionnaire not yet on the assessment is offered');
  const again = await add({ template_ids: [String(templates.privacy), String(templates.continuity)] });
  assert.equal(again.status, 302);
  assert.match(toast(again), /"Privacy addendum" is already on this assessment\. Cancel it there first to send it again\./);
  const main = await add({ template_ids: String(templates.payments) });
  assert.match(toast(main), /"Payments review" is already on this assessment/, 'the main questionnaire counts too');
  assert.equal((await extrasOf(ctx.a)).length, 1, 'nothing was added');
  const [privacy] = await extrasOf(ctx.a);
  assert.equal((await consultant.session.post(`${aBase(ctx)}/questionnaires/${privacy.id}/not-returned`, { reason: 'Sent to the wrong person.', row_version: String(privacy.row_version) })).status, 302);
  assert.equal((await add({ template_ids: String(templates.privacy) })).status, 200, 'a cancelled one can be sent again');
  assert.deepEqual((await extrasOf(ctx.a)).map(e => [e.template.name, e.status]), [['Privacy addendum', 'closed'], ['Privacy addendum', 'sent']]);
});

test('Brevis reviews each questionnaire on its own: runs, input, suggestions, accepting and limits are per questionnaire', async () => {
  process.env.ANTHROPIC_API_KEY = DUMMY_KEY;
  const aiReview = require('../lib/tprm/ai-review');
  try {
    const ctx = await setup('Brevis Co');
    await db.prepare(`INSERT INTO tp_marking_guides (firm_id, question_id, satisfactory) VALUES (?, 'PRA-01', 'GUIDE-FOR-BANK-ONLY')
      ON CONFLICT (firm_id, question_id) DO UPDATE SET satisfactory = EXCLUDED.satisfactory`).run(firmId);
    const { primary, tokens } = await sendPrimaryWithExtras(ctx, [templates.privacy], { questionnaire_mode: 'instead', template_id: String(templates.payments) }, 'brevis@brevisco.example');
    const [extra] = await extrasOf(ctx.a);
    const byHash = new Map(tokens.map(t => [hash(t), t]));
    const tMain = byHash.get((await linksOf(primary.id))[0].token_hash);
    const tExtra = byHash.get((await linksOf(extra.id))[0].token_hash);
    assert.equal((await vsave(tMain, [['r[PAY-01]', 'yes'], ['v[PAY-01]', EMPTY]], [{ field: 'file__PAY-01', filename: 'main-only-file.txt', content: 'Main questionnaire file' }])).status, 303);
    assert.equal((await vsubmit(tMain)).status, 303);
    assert.equal((await vsave(tExtra, [['r[PRA-01]', 'yes'], ['v[PRA-01]', EMPTY]])).status, 303);
    assert.equal((await vsubmit(tExtra)).status, 303);
    const queued = await db.prepare('SELECT questionnaire_id, run_trigger, status FROM tp_ai_reviews WHERE assessment_id = ? ORDER BY id').all(ctx.a);
    assert.deepEqual(queued.map(r => [Number(r.questionnaire_id), r.run_trigger, r.status]),
      [[Number(primary.id), 'on_submission', 'queued'], [Number(extra.id), 'on_submission', 'queued']], 'each submission queues its own run, and both wait together');

    aiReply = body => (sentText(body).includes('PRA-01')
      ? toolReply([], { conclusions: [{ question_id: 'PRA-01', conclusion: 'unsatisfactory', rationale: 'EXTRA-RATIONALE-11' }] })
      : toolReply([], { conclusions: [{ question_id: 'PAY-01', conclusion: 'satisfactory', rationale: 'MAIN-RATIONALE-22' }] }));
    aiCalls.length = 0;
    await aiReview.processQueue(db);
    assert.deepEqual((await db.prepare('SELECT status FROM tp_ai_reviews WHERE assessment_id = ? ORDER BY id').all(ctx.a)).map(r => r.status), ['succeeded', 'succeeded']);
    assert.equal(aiCalls.length, 2);
    const extraCall = aiCalls.find(c => sentText(c).includes('PRA-01'));
    const mainCall = aiCalls.find(c => sentText(c).includes('PAY-01'));
    assert.ok(extraCall && mainCall && extraCall !== mainCall);
    assert.doesNotMatch(sentText(extraCall), /PAY-01/, 'the extra\'s input holds only its own answers');
    assert.doesNotMatch(sentText(mainCall), /PRA-01/);
    assert.doesNotMatch(sentText(extraCall), /GUIDE-FOR-BANK-ONLY/, 'a firm marking guide is not applied to a template question');
    assert.match(sentText(mainCall), /main-only-file\.txt/);
    assert.doesNotMatch(sentText(extraCall), /main-only-file\.txt/, 'an added questionnaire\'s run reads only its own files');

    const mainPage = await consultant.session.get(`${aBase(ctx)}?step=review&answers=all#questionnaire-answers`);
    assert.match(mainPage.text, /MAIN-RATIONALE-22/);
    assert.doesNotMatch(mainPage.text, /EXTRA-RATIONALE-11/);
    const extraPage = await consultant.session.get(`${aBase(ctx)}?step=review&q=${extra.id}&answers=all#questionnaire-answers`);
    assert.match(extraPage.text, /EXTRA-RATIONALE-11/);
    assert.doesNotMatch(extraPage.text, /MAIN-RATIONALE-22/);
    assert.match(extraPage.text, new RegExp(`action="${aBase(ctx)}/questionnaires/${extra.id}/ai-review"`), 'the extra has its own Run Brevis');

    const sg = await db.prepare(`SELECT s.id FROM tp_ai_suggestions s JOIN tp_ai_reviews r ON r.id = s.review_id
      WHERE r.questionnaire_id = ? AND s.kind = 'conclusion'`).get(extra.id);
    const accepted = await consultant.session.post(`${aBase(ctx)}/ai-suggestions/${sg.id}/accept`, {});
    assert.equal(accepted.status, 302, toast(accepted));
    assert.match(accepted.location, new RegExp(`q=${extra.id}`));
    const answers = await db.prepare('SELECT question_id, review_conclusion FROM tp_answers WHERE assessment_id = ? ORDER BY question_id').all(ctx.a);
    assert.deepEqual(answers.map(a => [a.question_id, a.review_conclusion]), [['PAY-01', 'not_reviewed'], ['PRA-01', 'unsatisfactory']],
      'accepting changes only that questionnaire\'s answer');
    const extraPra = answers.find(a => a.question_id === 'PRA-01');
    assert.ok(extraPra);
    const extraTable = (await consultant.session.get(`${aBase(ctx)}?step=review&q=${extra.id}`)).text;
    assert.match(extraTable, new RegExp(`data-tprm-extra-answers="${extra.id}"[\\s\\S]*?: the supplier(&#39;|')s answers`), 'the added questionnaire has its own answers table');
    assert.doesNotMatch(extraTable, /data-tprm-bulk-accept-form/, 'nothing left to accept on it');
    const mainTable = (await consultant.session.get(`${aBase(ctx)}?step=review`)).text;
    const pay = await db.prepare("SELECT id FROM tp_answers WHERE assessment_id = ? AND question_id = 'PAY-01'").get(ctx.a);
    assert.match(mainTable, new RegExp(`data-tprm-bulk-accept-form>[\\s\\S]*?name="ids" value="${pay.id}"`));
    const wrong = await consultant.session.post(`${aBase(ctx)}/ai-suggestions/accept-many`, { ids: String(pay.id), questionnaire_id: String(extra.id) });
    assert.match(toast(wrong), /No Brevis suggestion was accepted/, 'an answer of the main questionnaire is not accepted through an added one');
    assert.match(wrong.location, new RegExp(`q=${extra.id}`));
    const bulk = await consultant.session.post(`${aBase(ctx)}/ai-suggestions/accept-many`, { ids: String(pay.id) });
    assert.match(toast(bulk), /Brevis accepted for 1 answer: PAY-01/);
    assert.equal((await db.prepare("SELECT review_conclusion FROM tp_answers WHERE id = ?").get(pay.id)).review_conclusion, 'satisfactory');

    const runExtra = () => consultant.session.post(`${aBase(ctx)}/questionnaires/${extra.id}/ai-review`, {});
    const runMain = () => consultant.session.post(`${aBase(ctx)}/ai-review`, {});
    assert.match(toast(await runExtra()), /Brevis is reviewing/);
    assert.match(toast(await runExtra()), /already reviewing/, 'one active run per questionnaire');
    assert.match(toast(await runMain()), /Brevis is reviewing/, 'the main questionnaire can run beside it');
    const active = await db.prepare("SELECT questionnaire_id FROM tp_ai_reviews WHERE assessment_id = ? AND status = 'queued' ORDER BY id").all(ctx.a);
    assert.deepEqual(active.map(r => Number(r.questionnaire_id)), [Number(extra.id), Number(primary.id)]);
    await aiReview.processQueue(db);
    assert.match(toast(await runExtra()), /Brevis is reviewing/);
    await aiReview.processQueue(db);
    assert.match(toast(await runExtra()), /This questionnaire has had 3 Brevis reviews in the last 24 hours/, 'the limit counts this questionnaire\'s runs');
    assert.match(toast(await runMain()), /Brevis is reviewing/, 'the main questionnaire keeps its own count');
    await aiReview.processQueue(db);
  } finally {
    delete process.env.ANTHROPIC_API_KEY;
    aiReply = () => toolReply([]);
  }
});

test('submitting and issuing a recommendation warns, without blocking, about added questionnaires still with the supplier', async () => {
  const ctx = await setup('Warn Co', { owner: true });
  const { primary } = await sendPrimaryWithExtras(ctx, [templates.privacy, templates.payments]);
  const p = await primaryOf(ctx.a);
  assert.equal((await consultant.session.post(`${qBase(ctx)}/not-returned`, { reason: 'No answer.', row_version: String(p.row_version) })).status, 302);
  assert.ok(primary);
  assert.equal((await consultant.session.post(`${aBase(ctx)}/recommendations`, { row_version: String((await assessmentRow(ctx.a)).row_version) })).status, 302);
  const rid = Number((await db.prepare("SELECT id FROM tp_recommendations WHERE assessment_id=? AND status='draft'").get(ctx.a)).id);
  const day = require('../lib/tprm/format').forZone('UTC').day(new Date());
  const text = `2 added questionnaires are still with the supplier: Privacy addendum (sent ${day}), Payments review (sent ${day}). Their answers will not be part of this recommendation.`;
  const esc = t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const draft = await consultant.session.get(`${aBase(ctx)}?step=recommendation`);
  assert.match(draft.text, new RegExp(`data-tprm-rec-extras-out="page">${esc(text)}<`));
  const saved = await consultant.session.post(`${aBase(ctx)}/recommendations/${rid}`, { outcome: 'approve', residual_rating: 'medium', rationale: 'Adequate.',
    valid_until: '2099-12-31', row_version: String((await db.prepare('SELECT row_version FROM tp_recommendations WHERE id=?').get(rid)).row_version) });
  assert.equal(saved.status, 302);
  const review = await consultant.session.get(`${aBase(ctx)}?step=recommendation`);
  assert.match(review.text, new RegExp(`data-tprm-rec-extras-out="issue">${esc(text)}<`));
  const issued = await consultant.session.post(`${aBase(ctx)}/recommendations/${rid}/issue`, {
    row_version: String((await db.prepare('SELECT row_version FROM tp_recommendations WHERE id=?').get(rid)).row_version) });
  assert.equal(issued.status, 302, toast(issued));
  assert.equal((await assessmentRow(ctx.a)).status, 'recommendation_issued', 'the warning does not block issuing');
});

test('a finding from an added questionnaire after issue is labelled and told to the client; after the decision a reviewer revises the recommendation, the client decides again and the earlier decision is marked replaced', async () => {
  const ctx = await setup('Revise Co', { owner: true });
  const { tokens } = await sendPrimaryWithExtras(ctx, [templates.privacy]);
  const p = await primaryOf(ctx.a);
  assert.equal((await consultant.session.post(`${qBase(ctx)}/not-returned`, { reason: 'No answer.', row_version: String(p.row_version) })).status, 302);
  assert.equal((await consultant.session.post(`${aBase(ctx)}/recommendations`, { row_version: String((await assessmentRow(ctx.a)).row_version) })).status, 302);
  const v1 = Number((await db.prepare("SELECT id FROM tp_recommendations WHERE assessment_id=? AND status='draft'").get(ctx.a)).id);
  const recRow = async id => db.prepare('SELECT * FROM tp_recommendations WHERE id=?').get(id);
  const saved = await consultant.session.post(`${aBase(ctx)}/recommendations/${v1}`, { outcome: 'approve_with_conditions', residual_rating: 'medium', rationale: 'Adequate with a fix.',
    valid_until: '2099-12-31', 'conditions[0][description]': 'Encrypt the backups', 'conditions[0][owner]': 'vendor', 'conditions[0][due_date]': '2099-01-31',
    row_version: String((await recRow(v1)).row_version) });
  assert.equal(saved.status, 302);
  assert.equal((await consultant.session.post(`${aBase(ctx)}/recommendations/${v1}/issue`, { row_version: String((await recRow(v1)).row_version) })).status, 302);
  const snap = await db.prepare('SELECT content_sha256 FROM tp_recommendation_snapshots WHERE recommendation_id = ?').get(v1);

  const [extra] = await extrasOf(ctx.a);
  const tExtra = tokens.find(t => hash(t) === null) || tokens.find(Boolean);
  const byHash = new Map(tokens.map(t => [hash(t), t]));
  const token = byHash.get((await linksOf(extra.id))[0].token_hash);
  assert.ok(tExtra && token);
  assert.equal((await vsave(token, [['r[PRA-01]', 'no'], ['d[PRA-01]', 'We do not keep one yet.'], ['v[PRA-01]', EMPTY]])).status, 303);
  assert.equal((await vsubmit(token)).status, 303);
  const ans = await db.prepare("SELECT id FROM tp_answers WHERE questionnaire_id = ? AND question_id = 'PRA-01'").get(extra.id);

  const refused = await consultant.session.post(`${aBase(ctx)}/findings`, { severity: 'medium', title: 'Not from an answer', description: 'x' });
  assert.equal(refused.status, 409, 'other findings stay frozen');
  const mailsBefore = (await db.prepare("SELECT COUNT(*)::int AS n FROM email_outbox WHERE workspace_id = ?").get(ctx.ws)).n;
  const raised = await consultant.session.post(`${aBase(ctx)}/findings`, { severity: 'high', title: 'No record of processing', description: 'The supplier keeps no record.',
    return_to: 'review', return_answer: String(ans.id) });
  assert.equal(raised.status, 302, raised.text && raised.text.slice(0, 300));
  assert.match(toast(raised), /found after the recommendation, and the client decision owner was told/);
  assert.match(raised.location, /step=decision&toast=[^#]*#after-recommendation$/);
  const finding = await db.prepare("SELECT * FROM tp_findings WHERE assessment_id = ? AND title = 'No record of processing'").get(ctx.a);
  assert.equal(Number(finding.after_recommendation_id), v1);
  assert.equal(Number(finding.source_answer_id), Number(ans.id));
  const told = await db.prepare("SELECT subject, to_email FROM email_outbox WHERE workspace_id = ? ORDER BY id DESC LIMIT 1").get(ctx.ws);
  assert.equal((await db.prepare("SELECT COUNT(*)::int AS n FROM email_outbox WHERE workspace_id = ?").get(ctx.ws)).n, mailsBefore + 1);
  assert.equal(told.subject, 'New finding after the recommendation: Revise Co');
  assert.equal(told.to_email, ctx.owner.email);
  assert.equal((await db.prepare('SELECT content_sha256 FROM tp_recommendation_snapshots WHERE recommendation_id = ?').get(v1)).content_sha256, snap.content_sha256, 'the issued snapshot is unchanged');
  await assert.rejects(db.prepare('UPDATE tp_findings SET after_recommendation_id = NULL WHERE id = ?').run(finding.id), /never change/);
  let step = await consultant.session.get(`${aBase(ctx)}?step=decision`);
  assert.match(step.text, new RegExp(`data-tprm-after-finding="${finding.id}"`));
  assert.match(step.text, /data-tprm-after-new-version>Issue a new version of the recommendation</);
  const evidenceStep = await consultant.session.get(`${aBase(ctx)}?step=evidence`);
  assert.match(evidenceStep.text, /No record of processing<\/strong>[\s\S]{0,400}data-tprm-finding-after>Found after the recommendation</);

  const owner = await signIn(ctx.owner.email);
  sessions.push(owner);
  const portal = rid => `/workspaces/${ctx.ws}/client-portal/third-party-risk/recommendations/${rid}`;
  const portalV1 = await owner.get(portal(v1));
  assert.match(portalV1.text, new RegExp(`data-tprm-portal-finding="${finding.id}"[\\s\\S]{0,600}data-tprm-portal-finding-after>Found after the recommendation<`));
  assert.equal((await owner.post(`${portal(v1)}/decision`, { outcome: 'approve_with_conditions' })).status, 302);
  assert.equal((await assessmentRow(ctx.a)).status, 'completed');

  const rbac = require('../lib/rbac');
  const wsRow = await db.prepare('SELECT * FROM workspaces WHERE id = ?').get(ctx.ws);
  const actor = { user: { id: consultant.id, name: consultant.email, user_type: 'firm', firm_id: firmId, firm_role: 'consultant' }, perms: new Set(rbac.rolePermissions('consultant')), ws: wsRow };
  const link = await require('../lib/tprm/condition-links').create(db, actor, ctx.tp, ctx.a, { recipient_name: 'Priya Vendor', recipient_email: 'priya@thirdparty.example.net' });
  assert.equal((await db.prepare('SELECT status FROM tp_condition_links WHERE id = ?').get(link.link.id)).status, 'active');

  await assert.rejects(db.prepare("UPDATE tp_assessments SET status = 'recommendation_draft' WHERE id = ?").run(ctx.a), /reopens only when its recommendation is revised/);
  step = await consultant.session.get(`${aBase(ctx)}?step=decision`);
  assert.doesNotMatch(step.text, /data-tprm-after-revise>|data-tprm-revise>/, 'a consultant cannot revise a decided recommendation');
  assert.equal((await consultant.session.post(`${aBase(ctx)}/recommendations/revise`, { reason: 'x' })).status, 403);
  const seniorStep = await senior.session.get(`${aBase(ctx)}?step=decision`);
  assert.match(seniorStep.text, /data-tprm-after-revise>Revise the recommendation</);
  assert.match(toast(await senior.session.post(`${aBase(ctx)}/recommendations/revise`, { reason: ' ' })), /Say why the recommendation is revised/);
  const revised = await senior.session.post(`${aBase(ctx)}/recommendations/revise`, { reason: 'New findings were raised from the privacy questionnaire.' });
  assert.equal(revised.status, 302, toast(revised));
  assert.match(toast(revised), /Recommendation revised: version 2 started as a draft/);
  assert.equal((await assessmentRow(ctx.a)).status, 'recommendation_draft');
  const linkAfter = await db.prepare('SELECT status, revoke_reason FROM tp_condition_links WHERE id = ?').get(link.link.id);
  assert.deepEqual([linkAfter.status, linkAfter.revoke_reason], ['revoked', 'The recommendation is being revised after the client decided']);
  await assert.rejects(require('../lib/tprm/condition-links').create(db, actor, ctx.tp, ctx.a, { recipient_name: 'Priya Vendor', recipient_email: 'priya@thirdparty.example.net' }),
    /being revised/);
  const v1Conditions = await db.prepare('SELECT COUNT(*)::int AS n FROM tp_conditions WHERE recommendation_id = ?').get(v1);
  assert.equal(v1Conditions.n, 1, 'the earlier version keeps its conditions as history');
  const v2 = await db.prepare("SELECT * FROM tp_recommendations WHERE assessment_id = ? AND status = 'draft'").get(ctx.a);
  assert.equal(v2.version, 2);
  assert.equal(Number(v2.author_id), senior.id);
  assert.equal((await db.prepare('SELECT COUNT(*)::int AS n FROM tp_recommendation_revisions WHERE assessment_id = ?').get(ctx.a)).n, 1);
  await assert.rejects(db.prepare('UPDATE tp_recommendation_revisions SET reason = ? WHERE assessment_id = ?').run('changed', ctx.a), /insert-only/);
  const portalRevising = await owner.get(portal(v1));
  assert.match(portalRevising.text, /data-tprm-portal-revising-decided>/);

  const saved2 = await senior.session.post(`${aBase(ctx)}/recommendations/${v2.id}`, { outcome: 'reject', residual_rating: 'high', rationale: 'No record of processing.',
    valid_until: '2099-12-31', row_version: String((await recRow(v2.id)).row_version) });
  assert.equal(saved2.status, 302);
  const issued2 = await senior.session.post(`${aBase(ctx)}/recommendations/${v2.id}/issue`, { row_version: String((await recRow(v2.id)).row_version) });
  assert.equal(issued2.status, 302, toast(issued2));
  assert.equal((await assessmentRow(ctx.a)).status, 'recommendation_issued');
  const changedMail = await db.prepare("SELECT subject, to_email FROM email_outbox WHERE workspace_id = ? AND subject LIKE 'The recommendation changed:%' ORDER BY id DESC LIMIT 1").get(ctx.ws);
  assert.deepEqual([changedMail.subject, changedMail.to_email], ['The recommendation changed: Revise Co', ctx.owner.email]);
  assert.equal((await recRow(v1)).status, 'withdrawn');
  assert.equal(Number((await recRow(v1)).superseded_by_id), Number(v2.id));

  assert.equal((await owner.post(`${portal(v2.id)}/decision`, { outcome: 'reject' })).status, 302);
  assert.equal((await assessmentRow(ctx.a)).status, 'completed');
  const firstDecision = await db.prepare('SELECT id FROM tp_client_decisions WHERE recommendation_id = ?').get(v1);
  assert.ok(firstDecision, 'the earlier decision is kept');
  const decisionStep = await consultant.session.get(`${aBase(ctx)}?step=decision`);
  assert.match(decisionStep.text, /data-tprm-earlier-decision="1">[^]*?data-tprm-earlier-decision-replaced>Replaced by the decision on version 2\.</);
  assert.doesNotMatch(decisionStep.text, new RegExp(`data-tprm-client-decision="${firstDecision.id}"`), 'the earlier decision is shown once, under the earlier versions');
  assert.match((await owner.get(portal(v1))).text, /data-tprm-portal-decision-replaced>Replaced by the decision on version 2</);
  const history = await consultant.session.get(`${aBase(ctx)}?step=history`);
  assert.match(history.text, /data-tprm-history-decision-replaced>Replaced by the decision on version 2</);
  const report = require('../lib/tprm/report');
  const data2 = await report.reportData(db, wsRow, v2.id);
  assert.match(report.renderHtml(data2, { displayName: 'Northwind', addressLines: [], contactLine: '' }),
    /data-report-status-earlier-decision="1">Earlier decision on version 1: [^<]+, recorded [^<]+\. Replaced by the decision on version 2\.</);
  assert.equal(data2.status.findingsAfter.length, 0, 'the new version includes the finding, so it is not after it');
  assert.ok(JSON.stringify(data2).includes('No record of processing'), 'the new version carries the finding');
  const approval = await require('../lib/tprm/decisions').currentApproval(db, wsRow, ctx.tp);
  assert.equal((await assessmentRow(ctx.a)).type, 'reassessment');
  assert.equal(approval.state, 'exiting', 'the new decision is the one that counts: a rejected reassessment sets exiting');
});

test('revising an onboarding the client approved: a rejection on the new version puts the third party back to proposed', async () => {
  const ctx = await setup('Onboard Revise Co', { owner: true, status: 'proposed' });
  assert.equal((await assessmentRow(ctx.a)).type, 'onboarding');
  assert.equal((await consultant.session.post(qBase(ctx), {})).status, 302);
  const p = await primaryOf(ctx.a);
  assert.equal((await consultant.session.post(`${qBase(ctx)}/links`, { recipient_name: 'Ona Vendor', recipient_email: 'ona@onboard.example', row_version: String(p.row_version) })).status, 200);
  const p2 = await primaryOf(ctx.a);
  assert.equal((await consultant.session.post(`${qBase(ctx)}/not-returned`, { reason: 'No answer.', row_version: String(p2.row_version) })).status, 302);
  const recRow = async id => db.prepare('SELECT * FROM tp_recommendations WHERE id=?').get(id);
  const owner = await signIn(ctx.owner.email);
  sessions.push(owner);
  const portal = rid => `/workspaces/${ctx.ws}/client-portal/third-party-risk/recommendations/${rid}`;
  const issueAs = async (author, rid, outcome) => {
    assert.equal((await author.post(`${aBase(ctx)}/recommendations/${rid}`, { outcome, residual_rating: 'medium', rationale: 'Reasoned.', valid_until: '2099-12-31',
      row_version: String((await recRow(rid)).row_version) })).status, 302);
    assert.equal((await author.post(`${aBase(ctx)}/recommendations/${rid}/issue`, { row_version: String((await recRow(rid)).row_version) })).status, 302);
  };
  assert.equal((await consultant.session.post(`${aBase(ctx)}/recommendations`, { row_version: String((await assessmentRow(ctx.a)).row_version) })).status, 302);
  const v1 = Number((await db.prepare("SELECT id FROM tp_recommendations WHERE assessment_id=? AND status='draft'").get(ctx.a)).id);
  await issueAs(consultant.session, v1, 'approve');
  await owner.get(portal(v1));
  assert.equal((await owner.post(`${portal(v1)}/decision`, { outcome: 'approve' })).status, 302);
  const tpRow = async () => db.prepare('SELECT status, next_due_date FROM tp_third_parties WHERE id = ?').get(ctx.tp);
  assert.equal((await tpRow()).status, 'in_use');
  assert.equal((await senior.session.post(`${aBase(ctx)}/recommendations/revise`, { reason: 'The supplier changed its hosting.' })).status, 302);
  const v2 = Number((await db.prepare("SELECT id FROM tp_recommendations WHERE assessment_id=? AND status='draft'").get(ctx.a)).id);
  await issueAs(senior.session, v2, 'reject');
  await owner.get(portal(v2));
  assert.equal((await owner.post(`${portal(v2)}/decision`, { outcome: 'reject' })).status, 302);
  const after = await tpRow();
  assert.equal(after.status, 'proposed', 'the earlier approval had put it in use, so the rejection takes that back');
  assert.equal(after.next_due_date, null);
  const ev = await db.prepare(`SELECT after_state FROM tp_events WHERE chain_type = 'assessment' AND chain_id = ? AND action = 'client_decision.recorded' ORDER BY chain_seq DESC LIMIT 1`).get(ctx.a);
  assert.equal(ev.after_state.replaces_decision.version, 1);
});

test('revising keeps proved conditions done: a verified condition stays met through revise and issue, with its proof, while an open one stays open', async () => {
  const ctx = await setup('Keep Done Co', { owner: true });
  assert.equal((await consultant.session.post(qBase(ctx), {})).status, 302);
  const p = await primaryOf(ctx.a);
  assert.equal((await consultant.session.post(`${qBase(ctx)}/links`, { recipient_name: 'Kim Vendor', recipient_email: 'kim@keepdone.example', row_version: String(p.row_version) })).status, 200);
  const p2 = await primaryOf(ctx.a);
  assert.equal((await consultant.session.post(`${qBase(ctx)}/not-returned`, { reason: 'No answer.', row_version: String(p2.row_version) })).status, 302);
  const recRow = async id => db.prepare('SELECT * FROM tp_recommendations WHERE id=?').get(id);
  const owner = await signIn(ctx.owner.email);
  sessions.push(owner);
  const portal = rid => `/workspaces/${ctx.ws}/client-portal/third-party-risk/recommendations/${rid}`;
  const conds = {
    'conditions[0][description]': 'Encrypt the backups', 'conditions[0][owner]': 'vendor', 'conditions[0][due_date]': '2099-01-31',
    'conditions[1][description]': 'Name a security contact', 'conditions[1][owner]': 'vendor', 'conditions[1][due_date]': '2099-02-28',
  };
  assert.equal((await consultant.session.post(`${aBase(ctx)}/recommendations`, { row_version: String((await assessmentRow(ctx.a)).row_version) })).status, 302);
  const v1 = Number((await db.prepare("SELECT id FROM tp_recommendations WHERE assessment_id=? AND status='draft'").get(ctx.a)).id);
  assert.equal((await consultant.session.post(`${aBase(ctx)}/recommendations/${v1}`, { outcome: 'approve_with_conditions', residual_rating: 'medium', rationale: 'Two fixes.',
    valid_until: '2099-12-31', ...conds, row_version: String((await recRow(v1)).row_version) })).status, 302);
  assert.equal((await consultant.session.post(`${aBase(ctx)}/recommendations/${v1}/issue`, { row_version: String((await recRow(v1)).row_version) })).status, 302);
  await owner.get(portal(v1));
  assert.equal((await owner.post(`${portal(v1)}/decision`, { outcome: 'approve_with_conditions' })).status, 302);

  const rbac = require('../lib/rbac');
  const wsRow = await db.prepare('SELECT * FROM workspaces WHERE id = ?').get(ctx.ws);
  const actorOf = (u, role) => ({ user: { id: u.id, name: u.email, user_type: 'firm', firm_id: firmId, firm_role: role }, perms: new Set(rbac.rolePermissions(role)), ws: wsRow });
  const conditionsLib = require('../lib/tprm/conditions');
  const [encrypt, contact] = await db.prepare('SELECT * FROM tp_conditions WHERE recommendation_id = ? ORDER BY position').all(v1);
  await conditionsLib.submitProof(db, actorOf(consultant, 'consultant'), { via: 'firm', conditionId: encrypt.id, thirdPartyId: ctx.tp, assessmentId: ctx.a }, [],
    { note: 'PROOF-NOTE-BACKUPS: the backup vault is encrypted.', row_version: String(encrypt.row_version) });
  const proofed = await db.prepare('SELECT row_version FROM tp_conditions WHERE id = ?').get(encrypt.id);
  await conditionsLib.verify(db, actorOf(senior, 'senior_consultant'), ctx.tp, ctx.a, encrypt.id, { row_version: String(proofed.row_version) });
  const met = await db.prepare('SELECT status, verified_by, verified_at FROM tp_conditions WHERE id = ?').get(encrypt.id);
  assert.equal(met.status, 'verified');

  assert.equal((await senior.session.post(`${aBase(ctx)}/recommendations/revise`, { reason: 'The supplier changed its hosting.' })).status, 302);
  const v2 = Number((await db.prepare("SELECT id FROM tp_recommendations WHERE assessment_id=? AND status='draft'").get(ctx.a)).id);
  let carried = await db.prepare('SELECT * FROM tp_conditions WHERE recommendation_id = ? ORDER BY position').all(v2);
  assert.deepEqual(carried.map(c => [c.description, c.status, Number(c.carried_from_condition_id) || null]),
    [['Encrypt the backups', 'verified', Number(encrypt.id)], ['Name a security contact', 'open', null]], 'the met one stays met, the open one stays open');
  assert.equal(Number(carried[0].verified_by), Number(met.verified_by));
  await assert.rejects(db.prepare(`INSERT INTO tp_conditions (workspace_id, recommendation_id, position, description, owner, due_date, status, verified_by, verified_at, carried_from_condition_id)
    VALUES (?, ?, 9, 'Forged', 'vendor', '2099-01-01', 'verified', ?, now(), ?)`).run(ctx.ws, v2, senior.id, contact.id), /starts open|carried over only as met/);
  await assert.rejects(db.prepare('UPDATE tp_conditions SET carried_from_condition_id = NULL WHERE id = ?').run(carried[0].id), /never changes/);

  const draftPage = await senior.session.get(`${aBase(ctx)}?step=recommendation`);
  assert.match(draftPage.text, new RegExp(`data-tprm-rec-condition-carried="${carried[0].id}">Met on an earlier version`));
  const save = extra => senior.session.post(`${aBase(ctx)}/recommendations/${v2}`, { outcome: 'approve_with_conditions', residual_rating: 'medium', rationale: 'Two fixes, one done.',
    valid_until: '2099-12-31', ...conds, ...extra });
  assert.equal((await save({ intent: 'save', 'conditions[0][description]': 'Encrypt the backups and the logs', 'conditions[0][carried_from]': String(encrypt.id),
    row_version: String((await recRow(v2)).row_version) })).status, 302);
  carried = await db.prepare('SELECT * FROM tp_conditions WHERE recommendation_id = ? ORDER BY position').all(v2);
  assert.equal(carried[0].status, 'open', 'an edited condition follows the normal rules and is open again');
  assert.equal((await save({ 'conditions[0][carried_from]': String(encrypt.id), row_version: String((await recRow(v2)).row_version) })).status, 302);
  carried = await db.prepare('SELECT * FROM tp_conditions WHERE recommendation_id = ? ORDER BY position').all(v2);
  assert.deepEqual(carried.map(c => c.status), ['verified', 'open'], 'unchanged, it is met again');
  assert.equal((await senior.session.post(`${aBase(ctx)}/recommendations/${v2}/issue`, { row_version: String((await recRow(v2)).row_version) })).status, 302);
  await owner.get(portal(v2));
  assert.equal((await owner.post(`${portal(v2)}/decision`, { outcome: 'approve_with_conditions' })).status, 302);
  assert.equal((await assessmentRow(ctx.a)).status, 'completed');
  assert.deepEqual((await db.prepare('SELECT status FROM tp_conditions WHERE recommendation_id = ? ORDER BY position').all(v2)).map(c => c.status), ['verified', 'open']);

  const firm = await consultant.session.get(`${aBase(ctx)}?step=decision`);
  assert.match(firm.text, new RegExp(`data-tprm-condition="${carried[0].id}" data-tprm-condition-status="verified"[\\s\\S]*?data-tprm-condition-carried="1">Met on version 1 and kept on this one<[\\s\\S]*?PROOF-NOTE-BACKUPS`));
  assert.match(firm.text, new RegExp(`data-tprm-condition="${carried[1].id}" data-tprm-condition-status="open"`));
  const portalV2 = await owner.get(portal(v2));
  assert.match(portalV2.text, /data-tprm-portal-condition-carried="1">Met on version 1 and kept on this one</);
  const report = require('../lib/tprm/report');
  const data = await report.reportData(db, wsRow, v2);
  assert.match(data.status.conditions[0].status, /, met on an earlier version$/);
  assert.doesNotMatch(data.status.conditions[1].status, /met on an earlier version/);
  assert.match(data.status.conditionsSummary || '', /1 of 2/);
});
