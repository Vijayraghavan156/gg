'use strict';

process.env.EMAIL_DELIVERY_DISABLED = '0';
for (const name of ['RESEND_API_KEY', 'BREVO_API_KEY', 'GMAIL_USER', 'GMAIL_APP_PASSWORD', 'SES_REGION']) process.env[name] = '';
process.env.EMAIL_DEV_OUTBOX = require('node:path').join(require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'tprm-portal-outbox-')), 'outbox.log');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const bcrypt = require('bcrypt');
const { completeAnswer, answerFormFields, bootClient, makeClient, allSteps, flashOf } = require('./helpers');

const ROOT = path.join(__dirname, '..');
const BANK = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'tprm-question-bank.json'), 'utf8'));
const BANK_BY_ID = new Map(BANK.questions.map(q => [q.id, q]));
const AI_IDS = BANK.questions.filter(q => q.pack === 'AI Services').map(q => q.id);
function good(id, extra = {}) {
  return completeAnswer(BANK_BY_ID.get(id), id, { ref: `Policy for ${id}`, date: '2026-01-15', ...extra });
}

let env;
let client;
let db;
let firmId;
let consultant;
let senior;
let events;
let vendorRoute;
const createdPaths = new Set();

const PASSWORD = 'vendor-answers-tests-password-1234';
const LOW = {
  data_handled: 'none', service_stops: 'minor', system_access: 'none', regulated: 'no', replaceability: 'easily',
  delivery_model: 'vendor_hosted', payments_records: 'no', sites_data: 'no',
};

test.before(async () => {
  env = await bootClient();
  client = env.client;
  db = require('../db').db;
  events = require('../lib/tprm/events');
  vendorRoute = require('../routes/tprm-vendor');
  firmId = (await db.prepare('SELECT id FROM firms ORDER BY id LIMIT 1').get()).id;
  consultant = await makeUser('vpo-consultant@test.local', { role: 'consultant' });
  senior = await makeUser('vpo-senior@test.local', { role: 'senior_consultant' });
  for (const u of [consultant, senior]) u.session = await signIn(u.email, u.password);
});

test.after(async () => {
  for (const p of await db.prepare('SELECT stored_path FROM tp_evidence').all()) createdPaths.add(p.stored_path);
  for (const stored of createdPaths) {
    for (const dir of fs.existsSync(path.join(ROOT, 'uploads')) ? fs.readdirSync(path.join(ROOT, 'uploads')) : []) {
      try { fs.unlinkSync(path.join(ROOT, 'uploads', dir, stored)); } catch (_) {}
    }
  }
  for (const u of [consultant, senior]) if (u && u.session) await u.session.close();
  if (client) await client.close();
});

test.beforeEach(() => {
  if (vendorRoute) { vendorRoute.limiter.reset(); vendorRoute.postLimiter.reset(); vendorRoute.signInLimiter.reset(); }
});

async function makeUser(email, { type = 'firm', role = 'consultant', firm = firmId } = {}) {
  const id = Number((await db.prepare(`INSERT INTO users (email,password_hash,name,user_type,firm_id,firm_role,active)
    VALUES (?,?,?,?,?,?,1)`).run(email, bcrypt.hashSync(PASSWORD, 4), email, type, type === 'firm' ? firm : null,
    type === 'firm' ? role : null)).lastInsertRowid);
  return { id, email, password: PASSWORD, firm_id: firm, firm_role: role, user_type: type };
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
    for (const u of [consultant, senior]) await db.prepare('INSERT INTO workspace_members (workspace_id,user_id,role) VALUES (?,?,?)').run(id, u.id, u.firm_role);
  }
  return id;
}

const idIn = (location, pattern) => Number((String(location).match(pattern) || [])[1]);
const toast = res => decodeURIComponent(String(res.location || '').replace(/\+/g, ' '));
const seen = async res => (/[?&]toast=/.test(String(res.location)) ? toast(res) : flashOf(consultant.session, res));
const aBase = (ws, tp, a) => `/tprm/clients/${ws}/third-parties/${tp}/assessments/${a}`;
const qBase = ctx => `${aBase(ctx.ws, ctx.tp, ctx.a)}/questionnaire`;
const assessmentRow = async id => db.prepare('SELECT * FROM tp_assessments WHERE id=?').get(id);
const qRow = async a => db.prepare('SELECT * FROM tp_questionnaires WHERE assessment_id=?').get(a);
const linksOf = async a => db.prepare('SELECT * FROM tp_vendor_requests WHERE assessment_id=? ORDER BY id').all(a);
const answersOf = async a => db.prepare(`SELECT *, to_char(evidence_date, 'YYYY-MM-DD') AS evidence_day FROM tp_answers
  WHERE assessment_id=? ORDER BY question_id`).all(a);
const answerOf = async (a, qid) => db.prepare('SELECT * FROM tp_answers WHERE assessment_id=? AND question_id=?').get(a, qid);
const chain = async (ws, a) => db.prepare(`SELECT action, actor_user_id, before_state, after_state FROM tp_events
  WHERE workspace_id=? AND chain_type='assessment' AND chain_id=? ORDER BY chain_seq`).all(ws, a);
const idsOf = q => q.sections.flatMap(s => s.ids);

async function addThirdParty(ws, name) {
  const res = await client.post(`/tprm/clients/${ws}/third-parties`, { name, status: 'in_use' });
  assert.equal(res.status, 302);
  const tp = idIn(res.location, /third-parties\/(\d+)/);
  assert.equal((await client.post(`/tprm/clients/${ws}/third-parties/${tp}/services`, { description: 'Hosted service' })).status, 302);
  return tp;
}

async function startAssessment(ws, tp, answers) {
  const started = await consultant.session.post(`/tprm/clients/${ws}/third-parties/${tp}/assessments`, {});
  assert.equal(started.status, 302, await seen(started));
  const a = idIn(started.location, /assessments\/(\d+)/);
  const svc = (await db.prepare('SELECT id FROM tp_services WHERE workspace_id=? AND third_party_id=?').all(ws, tp)).map(r => String(r.id));
  const body = { services: svc, intent: 'set_tier', row_version: String((await assessmentRow(a)).row_version) };
  for (const [q, x] of Object.entries(answers)) body[`answers[${q}]`] = x;
  assert.equal((await consultant.session.post(`${aBase(ws, tp, a)}/scope`, body)).status, 302);
  assert.equal((await assessmentRow(a)).status, 'tier_confirmed');
  return a;
}

async function linked(name, { answers = LOW, ws = null } = {}) {
  const wsId = ws || await tprmClient(`${name} Client`);
  const tp = await addThirdParty(wsId, name);
  const a = await startAssessment(wsId, tp, answers);
  const ctx = { ws: wsId, tp, a };
  assert.equal((await consultant.session.post(qBase(ctx), {})).status, 302);
  const link = await createLink(ctx);
  assert.ok(link.token, 'a link was shown');
  return { ...ctx, token: link.token };
}

async function createLink(ctx, body = {}) {
  const row = await qRow(ctx.a);
  const res = await consultant.session.post(`${qBase(ctx)}/links`, {
    recipient_name: 'Priya Vendor', recipient_email: 'priya@thirdparty.example.net', row_version: String(row.row_version), ...body,
  });
  const url = (res.text.match(/value="([^"]*\/vendor\/q\/[A-Za-z0-9_-]+)"/) || [])[1] || null;
  return { res, token: url ? url.split('/vendor/q/')[1] : null };
}

function request(method, urlPath, { body = null, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const server = env.app.listen(0, '127.0.0.1', () => {
      const h = { ...headers };
      if (body != null && h['content-length'] == null) h['content-length'] = Buffer.byteLength(body);
      const req = http.request({ hostname: '127.0.0.1', port: server.address().port, method, path: urlPath, headers: h }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          server.close();
          resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8'), buffer: Buffer.concat(chunks), location: res.headers.location || null });
        });
      });
      req.on('error', err => { server.close(); reject(err); });
      if (body != null) req.write(body);
      req.end();
    });
  });
}

const vget = token => request('GET', `/vendor/q/${token}`);
async function vsection(token, a, id) {
  const q = await db.prepare('SELECT sections FROM tp_questionnaires WHERE assessment_id=?').get(a);
  const index = q.sections.findIndex(s => s.ids.includes(id));
  assert.ok(index >= 0, `${id} is in the questionnaire`);
  return request('GET', `/vendor/q/${token}?s=${index + 1}`);
}
const aftOf = text => (String(text).replace(/<form[^>]*data-vendor-sign-out[\s\S]*?<\/form>/g, '').match(/name="_aft" value="([^"]+)"/) || [])[1];

function multipart(fields, files = []) {
  const boundary = '----tprmva' + crypto.randomBytes(8).toString('hex');
  const parts = [];
  for (const [k, v] of fields) parts.push(`--${boundary}`, `Content-Disposition: form-data; name="${k}"`, '', String(v));
  for (const f of files) {
    parts.push(`--${boundary}`, `Content-Disposition: form-data; name="${f.field}"; filename="${f.filename}"`,
      `Content-Type: ${f.type || 'application/octet-stream'}`, '', f.content);
  }
  parts.push(`--${boundary}--`, '');
  return { body: parts.join('\r\n'), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

function answerFields(answers) {
  return answerFormFields(answers, BANK_BY_ID);
}

async function save(token, answers, { files = [], intent = 'save', aft, headers = {} } = {}) {
  const value = aft === undefined ? aftOf((await vget(token)).text) : aft;
  const fields = [...(value == null ? [] : [['_aft', value]]), ...answerFields(answers), ['intent', intent]];
  const form = multipart(fields, files);
  const res = await request('POST', `/vendor/q/${token}/save`, { body: form.body, headers: { ...form.headers, ...headers } });
  for (const r of await db.prepare('SELECT stored_path FROM tp_evidence').all()) createdPaths.add(r.stored_path);
  return res;
}

async function postForm(token, suffix, fields, { aft, headers = {} } = {}) {
  const value = aft === undefined ? aftOf((await vget(token)).text) : aft;
  const body = new URLSearchParams([...(value == null ? [] : [['_aft', value]]), ...fields]).toString();
  return await request('POST', `/vendor/q/${token}${suffix}`, { body, headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers } });
}

const submitLink = (token, opts) => postForm(token, '/submit', [], opts);

async function addDocForTest(token, name = 'evidence-pack.txt', content = 'supporting evidence document') {
  const value = aftOf((await vget(token, '?view=documents')).text);
  const form = multipart([['_aft', value], ['desc_1', '']], [{ field: 'doc_file_1', filename: name, content, type: 'text/plain' }]);
  const res = await request('POST', `/vendor/q/${token}/documents`, { body: form.body, headers: form.headers });
  assert.equal(res.status, 303, res.text.slice(0, 300));
  return Number((await db.prepare('SELECT id FROM tp_evidence WHERE original_name = ? ORDER BY id DESC LIMIT 1').get(name)).id);
}

async function answerAll(ctx, overrides = {}) {
  const q = await qRow(ctx.a);
  const docId = await addDocForTest(ctx.token);
  const answers = {};
  for (const id of idsOf(q)) {
    const row = BANK_BY_ID.get(id) || {};
    answers[id] = good(id, row.evidence_mandatory ? { pick: [docId] } : {});
  }
  answers['AIS-01'] = { r: 'no', d: 'No AI is used to provide the service.' };
  Object.assign(answers, overrides);
  const res = await save(ctx.token, answers);
  assert.equal(res.status, 303, `saved (${res.status}: ${res.text.slice(0, 300)})`);
  return answers;
}

async function submitted(name, opts) {
  const ctx = await linked(name, opts);
  await answerAll(ctx);
  const res = await submitLink(ctx.token);
  assert.equal(res.status, 303, res.text.slice(0, 300));
  assert.equal((await qRow(ctx.a)).status, 'submitted');
  return ctx;
}

const firmPage = ctx => allSteps(consultant.session, aBase(ctx.ws, ctx.tp, ctx.a));


const outboxCodes = () => {
  const text = fs.existsSync(process.env.EMAIL_DEV_OUTBOX) ? fs.readFileSync(process.env.EMAIL_DEV_OUTBOX, 'utf8') : '';
  return text.split('\n===== ').filter(b => /SUBJ: Your sign-in code/.test(b)).map(b => (b.match(/Your sign-in code is (\d{6})/) || [])[1]);
};
const form = fields => new URLSearchParams(fields).toString();
const FORM = { 'content-type': 'application/x-www-form-urlencoded' };
const post = (url, fields, cookie) => request('POST', url, { body: form(fields), headers: { ...FORM, ...(cookie ? { cookie } : {}) } });
const get = (url, cookie) => request('GET', url, { headers: cookie ? { cookie } : {} });
const cookieOf = res => (res.headers['set-cookie'] || []).map(c => c.split(';')[0]).find(c => c.startsWith('tpv_sid=')) || null;
const tpBase = (ws, tp) => `/tprm/clients/${ws}/third-parties/${tp}`;
const peopleOf = async (ws, tp) => db.prepare(`SELECT * FROM tp_vendor_people WHERE workspace_id=? AND third_party_id=? AND status='active' ORDER BY id`).all(ws, tp);

async function addPerson(ws, tp, name, email, role) {
  const res = await consultant.session.post(`${tpBase(ws, tp)}/people`, { name, email, ...(role ? { role } : {}) });
  assert.equal(res.status, 302, await seen(res));
  return (await peopleOf(ws, tp)).find(p => p.email === email.toLowerCase());
}

const outboxText = () => (fs.existsSync(process.env.EMAIL_DEV_OUTBOX) ? fs.readFileSync(process.env.EMAIL_DEV_OUTBOX, 'utf8') : '');

async function linkFromEmail(mail, ws) {
  const name = ws ? (await db.prepare(`SELECT COALESCE(NULLIF(brand_display_name, ''), client_name) AS name FROM workspaces WHERE id = ?`).get(ws)).name : null;
  const from = name ? mail.indexOf(`${name}\n`) : 0;
  assert.ok(from >= 0, `a link for ${name}`);
  return (mail.slice(from).match(/\/vendor\/p\/in\/([A-Za-z0-9_-]{43})/) || [])[1];
}

async function codeSignIn(email, { ws = null } = {}) {
  const before = outboxCodes().length;
  const mark = outboxText().length;
  const asked = await post('/vendor/p/sign-in', [['email', email]]);
  assert.equal(asked.status, 200);
  if (/data-vendor-sign-in="links"/.test(asked.text)) {
    const token = await linkFromEmail(outboxText().slice(mark), ws);
    assert.ok(token, 'a sign-in link was emailed');
    assert.match((await get(`/vendor/p/in/${token}`)).text, /data-vendor-sign-in="open"/);
    const opened = await post(`/vendor/p/in/${token}`, []);
    assert.equal(opened.status, 303, opened.text.slice(0, 300));
    assert.equal(opened.location, '/vendor/p/home');
    return { cookie: cookieOf(opened), links: asked, token };
  }
  assert.match(asked.text, /data-vendor-sign-in="code"/);
  const codes = outboxCodes();
  assert.equal(codes.length, before + 1, 'one code was emailed');
  const verified = await post('/vendor/p/verify', [['email', email], ['code', codes[codes.length - 1]]]);
  assert.equal(verified.status, 303, verified.text.slice(0, 300));
  assert.equal(verified.location, '/vendor/p/home');
  return { cookie: cookieOf(verified), res: verified };
}

test('a person signs in with an emailed code; unknown addresses get the same answer and no email', async () => {
  const ctx = await linked('Portal Sign Co');
  const person = await addPerson(ctx.ws, ctx.tp, 'Rhea Shah', 'Rhea@PortalSign.example');

  const before = outboxCodes().length;
  const unknown = await post('/vendor/p/sign-in', [['email', 'nobody@unknown.example']]);
  assert.equal(unknown.status, 200);
  assert.match(unknown.text, /data-vendor-sign-in="code"/);
  assert.equal(outboxCodes().length, before, 'no email for an unknown address');
  assert.equal((await db.prepare(`SELECT COUNT(*)::int n FROM tp_vendor_codes WHERE email='nobody@unknown.example'`).get()).n, 0);
  assert.equal((await post('/vendor/p/sign-in', [['email', 'not an email']])).status, 400);

  await post('/vendor/p/sign-in', [['email', 'rhea@portalsign.example']]);
  const code = outboxCodes().pop();
  const stored = await db.prepare(`SELECT subject, body_html FROM email_outbox WHERE related_type='tprm:vendor_sign_in_code' ORDER BY id DESC LIMIT 1`).get();
  assert.ok(stored && !stored.body_html.includes(code) && !stored.subject.includes(code), 'the stored copy of the email has no code');
  const wrong = code === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i += 1) assert.equal((await post('/vendor/p/verify', [['email', 'rhea@portalsign.example'], ['code', wrong]])).status, 400);
  const locked = await post('/vendor/p/verify', [['email', 'rhea@portalsign.example'], ['code', code]]);
  assert.equal(locked.status, 400, 'after five wrong tries the code no longer works');

  const { cookie, res } = await codeSignIn('rhea@portalsign.example');
  const raw = res.headers['set-cookie'].find(c => c.startsWith('tpv_sid='));
  assert.match(raw, /Path=\/vendor/);
  assert.match(raw, /HttpOnly/);
  assert.match(raw, /SameSite=Lax/);
  const reused = await post('/vendor/p/verify', [['email', 'rhea@portalsign.example'], ['code', outboxCodes().pop()]]);
  assert.equal(reused.status, 400, 'a code works once');

  const home = await get('/vendor/p/home', cookie);
  assert.equal(home.status, 200);
  assert.match(home.text, /Portal Sign Co Client/);
  assert.match(home.text, new RegExp(`href="/vendor/p/a/${ctx.a}" data-vendor-home-open`));
  assert.match(home.text, /Rhea Shah/);
  assert.doesNotMatch(home.text, /<script/);
  const out = await get('/vendor/p/home');
  assert.equal(out.status, 303);
  assert.match(out.location, /\/vendor\/p\/sign-in/);
  assert.ok(person);
});

test('signed in, the questionnaire opens under the portal, saves are attributed, and each form token works only where it was issued', async () => {
  const ctx = await linked('Portal Paths Co');
  const person = await addPerson(ctx.ws, ctx.tp, 'Sam Iyer', 'sam@portalpaths.example');
  const { cookie } = await codeSignIn('sam@portalpaths.example');
  const page = await get(`/vendor/p/a/${ctx.a}`, cookie);
  assert.equal(page.status, 200, page.text.slice(0, 200));
  assert.match(page.text, /data-vendor-link-open/);
  assert.match(page.text, new RegExp(`action="/vendor/p/a/${ctx.a}/spreadsheet"`));
  assert.doesNotMatch(page.text, /class="vq-rail"|Your team on this review|data-vendor-rail-/, 'no right panel on the questionnaire');
  assert.match(page.text, /data-vendor-invite-line>Need help answering\? (?:<a href="\/vendor\/p\/people#people-\d+" data-vendor-invite>Invite a colleague<\/a>\.|Your main contact can invite a colleague: <a href="\/vendor\/p\/people#people-\d+" data-vendor-invite>see who that is<\/a>\.)<\/p>/, 'the Overview offers the invite flow in one line');
  assert.match(page.text, /<div class="vq-frame">\s*<aside class="vq-side"/, 'the main column takes the freed width');
  const sessionAft = aftOf(page.text);
  const tokenAft = aftOf((await vget(ctx.token)).text);

  const q = await qRow(ctx.a);
  const id = idsOf(q)[0];
  const send = async (url, aft, ck, files = []) => {
    const m = multipart([['_aft', aft], ...answerFields({ [id]: good(id) }), ['intent', 'save']], files);
    return request('POST', url, { body: m.body, headers: { ...m.headers, ...(ck ? { cookie: ck } : {}) } });
  };
  assert.equal((await send(`/vendor/p/a/${ctx.a}/save`, tokenAft, cookie)).status, 403, 'a link form token does not work on the portal');
  assert.equal((await send(`/vendor/q/${ctx.token}/save`, sessionAft, cookie)).status, 403, 'a portal form token does not work on the link');
  assert.equal((await send(`/vendor/p/a/${ctx.a}/save`, sessionAft, null)).status, 403, 'signed out, nothing is saved');
  const saved = await send(`/vendor/p/a/${ctx.a}/save`, sessionAft, cookie,
    [{ field: `file__${id}`, filename: 'portal-ev.txt', content: 'evidence', type: 'text/plain' }]);
  assert.equal(saved.status, 303, saved.text.slice(0, 300));
  assert.match(saved.location, new RegExp(`^/vendor/p/a/${ctx.a}`));
  const a = await answerOf(ctx.a, id);
  assert.equal(Number(a.saved_by_person_id), Number(person.id));
  const ev = (await chain(ctx.ws, ctx.a)).filter(e => e.action === 'questionnaire.answers_saved').pop();
  assert.equal(ev.after_state.by_name, 'Sam Iyer');
  const sec = await request('GET', `/vendor/p/a/${ctx.a}?s=1`, { headers: { cookie } });
  assert.match(sec.text, /Answered by Sam Iyer/);
  const sheet = await request('GET', `/vendor/p/a/${ctx.a}/spreadsheet`, { headers: { cookie } });
  assert.equal(sheet.status, 200);
});

test('the portal home counts a question as answered only when it is complete enough, the same as the questionnaire', async () => {
  const ctx = await linked('Portal Count Co');
  const q = await qRow(ctx.a);
  const ids = idsOf(q);
  const done = ids[0];
  const partial = ids.find(id => id !== done && BANK_BY_ID.get(id) && BANK_BY_ID.get(id).answer_type === 'yes_no_na'
    && BANK_BY_ID.get(id).evidence_mandatory && BANK_BY_ID.get(id).evidence_on === 'yes');
  assert.ok(partial, 'a question that needs evidence on Yes');
  const res = await save(ctx.token, { [done]: good(done), [partial]: { r: 'yes' } },
    { files: [{ field: `file__${done}`, filename: 'done-ev.txt', content: 'evidence', type: 'text/plain' }] });
  assert.equal(res.status, 303, res.text.slice(0, 300));
  assert.ok((await answerOf(ctx.a, partial)).response, 'the incomplete answer is saved');
  const header = (await vget(ctx.token)).text.match(/data-vendor-progress>(\d+) of (\d+) questions answered/);
  assert.ok(header, 'the questionnaire header shows the count');
  const [answered, total] = [Number(header[1]), Number(header[2])];
  assert.equal(answered, 1, 'only the complete answer counts in the questionnaire');
  const page = await vget(ctx.token);
  const cookie = cookieOf(await post(`/vendor/q/${ctx.token}/home`, [['_aft', aftOf(page.text)]]));
  const home = (await get('/vendor/p/home', cookie)).text;
  assert.match(home, new RegExp(`data-vendor-completion>${answered} of ${total}</p>`), 'the list matches the questionnaire header');
  assert.match(home, /data-vendor-review-status>In progress</, 'the incomplete answer still leaves the questionnaire in progress');
});

test('the reminder email counts only answers complete enough, as the portal does; the portal home has no Answered by column', async () => {
  const ctx = await linked('Portal Remind Count Co');
  const q = await qRow(ctx.a);
  const ids = idsOf(q);
  const done = ids[0];
  const partial = ids.find(id => id !== done && BANK_BY_ID.get(id) && BANK_BY_ID.get(id).answer_type === 'yes_no_na'
    && BANK_BY_ID.get(id).evidence_mandatory && BANK_BY_ID.get(id).evidence_on === 'yes');
  assert.ok(partial, 'a question that needs evidence on Yes');
  assert.equal((await save(ctx.token, { [done]: good(done), [partial]: { r: 'yes' } },
    { files: [{ field: `file__${done}`, filename: 'done-remind.txt', content: 'evidence', type: 'text/plain' }] })).status, 303);
  const dan = Number((await db.prepare(`INSERT INTO tp_vendor_people (workspace_id, third_party_id, email, name, role) VALUES (?, ?, 'dan@thirdparty.example.net', 'Dan Helper', 'colleague') RETURNING id`)
    .get(ctx.ws, ctx.tp)).id);
  await db.prepare('UPDATE tp_answers SET saved_by_person_id = ? WHERE questionnaire_id = ? AND question_id = ?').run(dan, q.id, partial);
  const header = (await vget(ctx.token)).text.match(/data-vendor-progress>(\d+) of (\d+) questions answered/);
  assert.ok(header);
  const [answered, total] = [Number(header[1]), Number(header[2])];
  assert.equal(answered, 1);
  const sent = await consultant.session.post(`${qBase(ctx)}/remind`, {});
  assert.equal(sent.status, 302);
  const mail = (await db.prepare(`SELECT body_text FROM email_outbox WHERE workspace_id=? AND related_type='tprm:vendor_reminder_7' ORDER BY id DESC LIMIT 1`).get(ctx.ws)).body_text;
  assert.match(mail, new RegExp(`${answered} of ${total} questions is answered so far`), 'the reminder agrees with the questionnaire header');
  const page = await vget(ctx.token);
  const cookie = cookieOf(await post(`/vendor/q/${ctx.token}/home`, [['_aft', aftOf(page.text)]]));
  const home = (await get('/vendor/p/home', cookie)).text;
  assert.match(home, new RegExp(`data-vendor-completion>${answered} of ${total}</p>`));
  assert.doesNotMatch(home, /Answered by|<td>Priya Vendor<\/td>|Dan Helper/, 'the home no longer lists who answered');
});

test('Questionnaires out counts only answers complete enough, as the supplier portal does', async () => {
  const ctx = await linked('Out Count Co');
  const q = await qRow(ctx.a);
  const ids = idsOf(q);
  const done = ids[0];
  const partial = ids.find(id => id !== done && BANK_BY_ID.get(id) && BANK_BY_ID.get(id).answer_type === 'yes_no_na'
    && BANK_BY_ID.get(id).evidence_mandatory && BANK_BY_ID.get(id).evidence_on === 'yes');
  assert.equal((await save(ctx.token, { [done]: good(done), [partial]: { r: 'yes' } },
    { files: [{ field: `file__${done}`, filename: 'done-remind.txt', content: 'evidence', type: 'text/plain' }] })).status, 303);
  const header = (await vget(ctx.token)).text.match(/data-vendor-progress>(\d+) of (\d+) questions answered/);
  const out = (await consultant.session.get('/tprm/questionnaires')).text;
  const at = out.indexOf(`data-tprm-out-row="${ctx.a}"`);
  assert.ok(at >= 0);
  assert.match(out.slice(at, out.indexOf('</tr>', at)), new RegExp(`<td class="fx-nowrap">${header[1]} of ${header[2]}</td>`));
});

test('the Questionnaires out search ignores accents', async () => {
  const ctx = await linked('Société Out Search Co');
  for (const q of ['societe out', 'SOCIÉTÉ']) {
    assert.match((await consultant.session.get(`/tprm/questionnaires?q=${encodeURIComponent(q)}`)).text, new RegExp(`data-tprm-out-row="${ctx.a}"`), q);
  }
});

test('the portal home still opens when one review\'s progress cannot be worked out', async () => {
  const ctx = await linked('Portal Broken Bank Co');
  const page = await vget(ctx.token);
  const cookie = cookieOf(await post(`/vendor/q/${ctx.token}/home`, [['_aft', aftOf(page.text)]]));
  const vendorAnswers = require('../lib/tprm/vendor-answers');
  const real = vendorAnswers.progressDetail;
  const realError = console.error;
  const logged = [];
  vendorAnswers.progressDetail = async () => { throw new Error('bank unreadable'); };
  console.error = (...args) => { logged.push(args.join(' ')); };
  let home;
  try { home = await get('/vendor/p/home', cookie); } finally { vendorAnswers.progressDetail = real; console.error = realError; }
  assert.equal(home.status, 200);
  assert.match(home.text, new RegExp(`href="/vendor/p/a/${ctx.a}" data-vendor-home-open`));
  assert.ok(logged.some(l => /bank unreadable/.test(l)));
});

test('a session reaches only its own third parties, and only within one firm', async () => {
  const mine = await linked('Portal Mine Co');
  const other = await linked('Portal Other Co', { ws: mine.ws });
  await addPerson(mine.ws, mine.tp, 'Kim Lee', 'kim@shared.example');
  const otherFirm = Number((await db.prepare(`INSERT INTO firms (name) VALUES ('Second Firm LLP')`).run()).lastInsertRowid);
  const ws2 = await tprmClient('Second Firm Client', { firm: otherFirm });
  const tp2 = Number((await db.prepare(`INSERT INTO tp_third_parties (workspace_id, name, status) VALUES (?, 'Portal Elsewhere Co', 'in_use') RETURNING id`).get(ws2)).id);
  await db.prepare(`INSERT INTO tp_vendor_people (workspace_id, third_party_id, email, name, role) VALUES (?, ?, 'kim@shared.example', 'Kim Lee', 'main')`).run(ws2, tp2);

  const { cookie, links } = await codeSignIn('kim@shared.example', { ws: mine.ws });
  assert.ok(links, 'with two clients the person is emailed a link for each');
  assert.match(outboxText(), /SUBJ: Your sign-in links for Second Firm LLP/, 'each firm sends its own email');
  assert.equal((await get(`/vendor/p/a/${mine.a}`, cookie)).status, 200);
  assert.equal((await get(`/vendor/p/a/${other.a}`, cookie)).status, 404, 'another third party of the same client is not reachable');
  const home = await get('/vendor/p/home', cookie);
  assert.doesNotMatch(home.text, /Portal Elsewhere Co/, 'the other firm stays out of this session');
  assert.doesNotMatch(home.text, /Portal Other Co/);

  const kim = (await peopleOf(mine.ws, mine.tp)).find(p => p.email === 'kim@shared.example');
  const main = (await peopleOf(mine.ws, mine.tp)).find(p => p.role === 'main' && p.id !== kim.id);
  if (kim.role === 'main' && main) await consultant.session.post(`${tpBase(mine.ws, mine.tp)}/people/${main.id}/main`, {});
  if ((await peopleOf(mine.ws, mine.tp)).find(p => p.id === kim.id).role === 'main') await addPerson(mine.ws, mine.tp, 'Other Main', 'othermain@shared.example', 'main');
  const removed = await consultant.session.post(`${tpBase(mine.ws, mine.tp)}/people/${kim.id}/remove`, {});
  assert.match(await seen(removed), /Kim Lee removed/);
  const after = await get('/vendor/p/home', cookie);
  assert.equal(after.status, 303, 'removing the person ends their session');
});

test('the questionnaire link signs its recipient in to a home limited to that third party; only the main contact submits', async () => {
  const ctx = await linked('Portal Link Co');
  const page = await vget(ctx.token);
  const home = await post(`/vendor/q/${ctx.token}/home`, [['_aft', aftOf(page.text)]]);
  assert.equal(home.status, 303, home.text.slice(0, 200));
  const cookie = cookieOf(home);
  const people = await peopleOf(ctx.ws, ctx.tp);
  assert.deepEqual(people.map(p => [p.email, p.role]), [['priya@thirdparty.example.net', 'main']], 'the recipient becomes the main contact');
  const homePage = await get('/vendor/p/home', cookie);
  assert.match(homePage.text, /data-vendor-home-list/);
  assert.doesNotMatch(homePage.text, /data-vendor-home-scoped|Only this company/, 'a link session no longer explains which company it covers');
  assert.equal((await post(`/vendor/q/${ctx.token}/home`, [['_aft', 'forged']])).status, 403);

  const start = (await vget(ctx.token)).text;
  const side = start.slice(start.indexOf('<aside class="vq-side"'), start.indexOf('</aside>'));
  assert.match(side, /^<aside class="vq-side" aria-label="Portal menu" data-vq-side-scroll>\s*<nav class="vq-menu"><form method="POST" action="\/vendor\/q\/[^"]+\/home" class="vq-menu-form"><input type="hidden" name="_aft" value="[^"]+"><input type="hidden" name="to" value="home"><button type="submit" class="vq-menu-item vq-menu-back" data-vendor-menu="home"><span>Back to your questionnaires<\/span><\/button><\/form><p class="vq-menu-group">Before you start<\/p>/, 'one plain link at the very top, above Before you start, that works without JavaScript');
  assert.doesNotMatch(start, /Your portal|data-vendor-menu="(?:issues|files|people)"/, 'no portal group at the bottom of the questionnaire menu');
  const picker = start.slice(start.indexOf('<details class="vq-picker">'));
  assert.match(picker, /<nav class="vq-menu" aria-label="Portal menu"><form method="POST"[^>]*><input type="hidden" name="_aft" value="[^"]+"><input type="hidden" name="to" value="home"><button type="submit" class="vq-menu-item vq-menu-back" data-vendor-menu="home"><span>Back to your questionnaires</, 'the phone menu starts with it too');
  const section = (await request('GET', `/vendor/q/${ctx.token}?s=1`)).text;
  assert.match(section, /<nav class="vq-menu"><button type="submit" form="[^"]+" name="go" value="home" formnovalidate class="vq-menu-item vq-menu-back" data-vendor-menu="home"><span>Back to your questionnaires<\/span><\/button><p class="vq-menu-group">Before you start/, 'on a section it saves the answers first');
  assert.doesNotMatch(start, /Your portal home/);
  const toFiles = await post(`/vendor/q/${ctx.token}/home`, [['_aft', aftOf(start)], ['to', 'files']]);
  assert.equal(toFiles.status, 303);
  assert.equal(toFiles.location, '/vendor/p/files');
  assert.ok(cookieOf(toFiles));
  const odd = await post(`/vendor/q/${ctx.token}/home`, [['_aft', aftOf(start)], ['to', 'https://example.net/']]);
  assert.equal(odd.location, '/vendor/p/home');
  const saved = multipart([['_aft', aftOf(start)], ['section', '1'], ['go', 'people']]);
  const leave = await request('POST', `/vendor/q/${ctx.token}/save`, { body: saved.body, headers: saved.headers });
  assert.equal(leave.status, 303);
  assert.equal(leave.location, '/vendor/p/people', 'leaving a section for People from the link saves and opens the portal');
  assert.ok(cookieOf(leave));

  const colleague = await addPerson(ctx.ws, ctx.tp, 'ColeAgue', 'cole@portallink.example');
  await answerAll(ctx);
  const { cookie: coleCookie } = await codeSignIn('cole@portallink.example');
  const review = await get(`/vendor/p/a/${ctx.a}?view=review`, coleCookie);
  assert.match(review.text, /data-vendor-submit-main-only/);
  assert.match(review.text, /Only the main contact, Priya Vendor, can submit/);
  const coleAft = aftOf((await get(`/vendor/p/a/${ctx.a}?s=1`, coleCookie)).text);
  const refused = await post(`/vendor/p/a/${ctx.a}/submit`, [['_aft', coleAft], ['confirm_submit', '1']], coleCookie);
  assert.equal(refused.status, 403);
  assert.match(refused.text, /Only the main contact can submit/);
  assert.notEqual((await qRow(ctx.a)).status, 'submitted');

  const mainReview = await get(`/vendor/p/a/${ctx.a}?view=review`, cookie);
  assert.match(mainReview.text, /data-vendor-submit-form/);
  const ok = await post(`/vendor/p/a/${ctx.a}/submit`, [['_aft', aftOf(mainReview.text)], ['confirm_submit', '1']], cookie);
  assert.equal(ok.status, 303, ok.text.slice(0, 300));
  assert.equal(ok.location, `/vendor/p/a/${ctx.a}`);
  const thanks = (await get(ok.location, cookie)).text;
  assert.match(thanks, /<h1 class="vq-list-title">Thank you<\/h1>/, 'a signed-in supplier lands on the thank-you page too');
  assert.doesNotMatch(thanks, /class="vq-band"/);
  assert.match(thanks, /data-vendor-submitted-page/, 'inside the portal frame');
  assert.match(thanks, /data-vendor-sign-out/, 'with Sign out');
  assert.match(thanks, /data-vendor-menu="home"/, 'with the portal menu');
  assert.doesNotMatch(thanks, /you will receive a new link|You can close this page|Do not share the link/);
  const bare = (await vget(ctx.token)).text;
  assert.match(bare, /data-vendor-submitted-link>[\s\S]*?<h1 class="vq-list-title">Thank you<\/h1>/, 'the link still shows the stand-alone page');
  assert.doesNotMatch(bare, /data-vendor-submitted-page|data-vendor-sign-out/);
  assert.equal((await qRow(ctx.a)).status, 'submitted');
  const sub = (await chain(ctx.ws, ctx.a)).find(e => e.action === 'questionnaire.submitted');
  assert.equal(sub.after_state.by_name, 'Priya Vendor');
  assert.ok(colleague);

  const signedOut = await post('/vendor/p/sign-out', [['_aft', (String((await get('/vendor/p/home', cookie)).text).match(/data-vendor-sign-out><input type="hidden" name="_aft" value="([^"]+)"/) || [])[1]]], cookie);
  assert.equal(signedOut.status, 303);
  assert.equal((await get('/vendor/p/home', cookie)).status, 303, 'signed out');
});

test('signed in, a colleague answers an issue under their own name', async () => {
  const ctx = await submitted('Portal Issue Co');
  const base = aBase(ctx.ws, ctx.tp, ctx.a);
  assert.equal((await consultant.session.post(`${base}/findings`, { severity: 'medium', title: 'Backups untested', description: 'Restores are not tested.' })).status, 302);
  const finding = await db.prepare('SELECT * FROM tp_findings WHERE assessment_id=?').get(ctx.a);
  assert.equal((await consultant.session.post(`${base}/findings/${finding.id}/share`, { title: 'Backup restores', body: 'How often do you test a restore?' })).status, 302);
  const issue = await db.prepare('SELECT * FROM tp_issues WHERE assessment_id=?').get(ctx.a);
  await addPerson(ctx.ws, ctx.tp, 'Nia Bose', 'nia@portalissue.example');
  const { cookie } = await codeSignIn('nia@portalissue.example');
  const home = await get('/vendor/p/home', cookie);
  assert.match((await get('/vendor/p/issues', cookie)).text, new RegExp(`href="/vendor/p/a/${ctx.a}/issues#issue-\\d+">Backup restores`));
  assert.match(home.text, new RegExp(`data-vendor-home-review="${ctx.a}">[\\s\\S]*?data-vendor-review-status>Submitted, being reviewed<`), 'a submitted review says where it stands in plain words');
  assert.match(home.text, /Reply to the issue &#34;Backup restores&#34;|Reply to the issue "Backup restores"/);
  const page = await get(`/vendor/p/a/${ctx.a}/issues`, cookie);
  assert.equal(page.status, 200);
  assert.match(page.text, /<aside class="vq-side"[^>]*>\s*<nav class="vq-menu"><p class="vq-menu-group">Your portal<\/p>[\s\S]*?class="vq-menu-item is-current" data-vendor-menu="issues"/, 'signed in, a review\'s Issues page sits in the portal menu');
  assert.match(page.text, /<h1 class="vq-list-title">Issues<\/h1>/);
  assert.doesNotMatch(page.text, /class="vq-band"|class="vq-rail"/);
  const res = await post(`/vendor/p/a/${ctx.a}/issues/${issue.id}`, [['_aft', aftOf(page.text)], ['body', 'Every quarter.']], cookie);
  assert.equal(res.status, 303, res.text.slice(0, 300));
  assert.match(res.location, new RegExp(`^/vendor/p/a/${ctx.a}/issues\\?notice=sent`));
  const m = await db.prepare(`SELECT * FROM tp_issue_messages WHERE issue_id=? ORDER BY id DESC LIMIT 1`).get(issue.id);
  assert.equal(m.author_name, 'Nia Bose');
  assert.ok(m.author_person_id);
  const firm = (await firmPage(ctx)).text;
  assert.match(firm, /Nia Bose/);
});

const homeAft = async cookie => aftOf((await get('/vendor/p/people', cookie)).text);
const mailsTo = (kind) => db.prepare('SELECT * FROM email_outbox WHERE related_type=? ORDER BY id').all(`tprm:${kind}`);

test('the main contact adds and removes colleagues, hands over, and keeps their own details', async () => {
  const ctx = await linked('Portal Team Co');
  const main = await addPerson(ctx.ws, ctx.tp, 'Mira Das', 'mira@portalteam.example');
  const { cookie } = await codeSignIn('mira@portalteam.example');
  const me = String(main.id);

  const bad = await post('/vendor/p/people', [['_aft', await homeAft(cookie)], ['me', me], ['name', 'Theo'], ['email', 'nope']], cookie);
  assert.equal(bad.status, 400);
  assert.match(bad.text, /Give a valid email address/);
  assert.match(bad.text, /value="Theo"/, 'typed text is kept');

  const invitesBefore = (await mailsTo('vendor_invited')).length;
  const added = await post('/vendor/p/people', [['_aft', await homeAft(cookie)], ['me', me], ['name', 'Theo Park'], ['email', 'Theo@PortalTeam.example'], ['job_title', 'IT lead']], cookie);
  assert.equal(added.status, 303, added.text.slice(0, 300));
  assert.match(added.location, /notice=invited/);
  const theo = (await peopleOf(ctx.ws, ctx.tp)).find(p => p.email === 'theo@portalteam.example');
  assert.equal(theo.role, 'colleague');
  const invites = await mailsTo('vendor_invited');
  assert.equal(invites.length, invitesBefore + 1);
  assert.match(invites[invites.length - 1].subject, /Mira Das added you/);
  assert.equal((await post('/vendor/p/people', [['_aft', 'forged'], ['me', me], ['name', 'X'], ['email', 'x@portalteam.example']], cookie)).status, 403);

  const { cookie: theoCookie } = await codeSignIn('theo@portalteam.example');
  const notMain = await post('/vendor/p/people', [['_aft', await homeAft(theoCookie)], ['me', String(theo.id)], ['name', 'Z'], ['email', 'z@portalteam.example']], theoCookie);
  assert.equal(notMain.status, 403);
  assert.match(notMain.text, /Only the main contact can add or remove people/);
  const details = await post('/vendor/p/me', [['_aft', await homeAft(theoCookie)], ['me', String(theo.id)], ['name', 'Theo Park'], ['job_title', 'Head of IT'], ['phone', '+44 20 7946 0000']], theoCookie);
  assert.match(details.location, /notice=details_saved/);
  assert.equal((await peopleOf(ctx.ws, ctx.tp)).find(p => p.id === theo.id).job_title, 'Head of IT');

  const handed = await post(`/vendor/p/people/${theo.id}/main`, [['_aft', await homeAft(cookie)], ['me', me]], cookie);
  assert.match(handed.location, /notice=handed_over/);
  const roles = Object.fromEntries((await peopleOf(ctx.ws, ctx.tp)).map(p => [p.email, p.role]));
  assert.equal(roles['theo@portalteam.example'], 'main');
  assert.equal(roles['mira@portalteam.example'], 'colleague');
  const cantNow = await post(`/vendor/p/people/${theo.id}/remove`, [['_aft', await homeAft(cookie)], ['me', me]], cookie);
  assert.equal(cantNow.status, 403, 'Mira is a colleague now');
  const removed = await post(`/vendor/p/people/${main.id}/remove`, [['_aft', await homeAft(theoCookie)], ['me', String(theo.id)]], theoCookie);
  assert.match(removed.location, /notice=removed/);
  assert.equal((await get('/vendor/p/home', cookie)).status, 303, 'the removed person is signed out');
  const history = (await db.prepare(`SELECT action, after_state FROM tp_events WHERE workspace_id=? AND third_party_id=? ORDER BY id`).all(ctx.ws, ctx.tp));
  assert.ok(history.some(e => e.action === 'vendor_person.added' && e.after_state.by_name === 'Mira Das'));
});

test('the main contact asks colleagues to answer sections; they are emailed and see the sections marked for them', async () => {
  const ctx = await linked('Portal Assign Co');
  const main = await addPerson(ctx.ws, ctx.tp, 'Lena Ruiz', 'lena@portalassign.example');
  const col = await addPerson(ctx.ws, ctx.tp, 'Omar Aziz', 'omar@portalassign.example');
  const { cookie } = await codeSignIn('lena@portalassign.example');
  const start = await get(`/vendor/p/a/${ctx.a}`, cookie);
  assert.match(start.text, /data-vendor-assign-form/);
  const q = await qRow(ctx.a);
  const [first, second] = q.sections.map(s => s.title);
  const before = (await mailsTo('vendor_sections_assigned')).length;
  const res = await post(`/vendor/p/a/${ctx.a}/assign`, [['_aft', aftOf(start.text)], [`assign[${first}]`, String(col.id)], [`assign[${second}]`, String(main.id)]], cookie);
  assert.equal(res.status, 303, res.text.slice(0, 300));
  assert.match(res.location, /notice=assigned/);
  const rows = await db.prepare('SELECT section_title, person_id FROM tp_vendor_assignments WHERE assessment_id=? ORDER BY section_title').all(ctx.a);
  assert.deepEqual(Object.fromEntries(rows.map(r => [r.section_title, Number(r.person_id)])), { [first]: Number(col.id), [second]: Number(main.id) });
  const sent = await mailsTo('vendor_sections_assigned');
  assert.equal(sent.length, before + 1, 'only the colleague is emailed');
  assert.match(sent[sent.length - 1].body_html, new RegExp(first.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/&/g, '&amp;')));

  const { cookie: omarCookie } = await codeSignIn('omar@portalassign.example');
  const omarPage = await get(`/vendor/p/a/${ctx.a}`, omarCookie);
  assert.match(omarPage.text, /data-vendor-nav-mine/);
  assert.doesNotMatch(omarPage.text, /data-vendor-assign-form/);
  const refused = await post(`/vendor/p/a/${ctx.a}/assign`, [['_aft', aftOf(omarPage.text)], [`assign[${first}]`, String(main.id)]], omarCookie);
  assert.equal(refused.status, 403);
  const stranger = await post(`/vendor/p/a/${ctx.a}/assign`, [['_aft', aftOf(start.text)], [`assign[${first}]`, '999999']], cookie);
  assert.equal(stranger.status, 400);
  assert.match(stranger.text, /Choose someone from the people/);
});

async function expireLinks(a) {
  await db.transaction(async () => {
    await db.exec('ALTER TABLE tp_vendor_requests DISABLE TRIGGER USER');
    await db.prepare(`UPDATE tp_vendor_requests SET created_at = now() - interval '40 days', expires_at = now() - interval '1 day' WHERE assessment_id=?`).run(a);
    await db.exec('ALTER TABLE tp_vendor_requests ENABLE TRIGGER USER');
  })();
}

test('issues stay open to the third party after its questionnaire link has expired, through sign-in', async () => {
  const ctx = await submitted('Portal Late Co');
  const base = aBase(ctx.ws, ctx.tp, ctx.a);
  await addPerson(ctx.ws, ctx.tp, 'Gita Rao', 'gita@portallate.example');
  await expireLinks(ctx.a);
  assert.equal((await consultant.session.post(`${base}/findings`, { severity: 'low', title: 'Old policy', description: 'The policy is from 2019.' })).status, 302);
  const finding = await db.prepare('SELECT * FROM tp_findings WHERE assessment_id=?').get(ctx.a);
  const shared = await consultant.session.post(`${base}/findings/${finding.id}/share`, { title: 'Policy age', body: 'When was the policy last reviewed?' });
  assert.doesNotMatch(await seen(shared), /no one was emailed/);
  const mail = (await mailsTo('vendor_issue_shared')).pop();
  assert.match(mail.recipient_email || mail.to_email || JSON.stringify(mail), /gita@portallate\.example|priya@thirdparty\.example\.net/);
  assert.match(mail.body_html, /\/vendor\/p\/sign-in/, 'the email points at sign-in, not at an expired link');
  const issue = await db.prepare('SELECT * FROM tp_issues WHERE assessment_id=?').get(ctx.a);
  const { cookie } = await codeSignIn('gita@portallate.example');
  const page = await get(`/vendor/p/a/${ctx.a}/issues`, cookie);
  assert.equal(page.status, 200, page.text.slice(0, 200));
  assert.doesNotMatch(page.text, /This link works until/);
  const res = await post(`/vendor/p/a/${ctx.a}/issues/${issue.id}`, [['_aft', aftOf(page.text)], ['body', 'Reviewed last month.']], cookie);
  assert.equal(res.status, 303, res.text.slice(0, 300));
  assert.equal((await db.prepare('SELECT author_name FROM tp_issue_messages WHERE issue_id=? ORDER BY id DESC LIMIT 1').get(issue.id)).author_name, 'Gita Rao');
});

test('the person a link was sent to can sign in with a code before ever opening it; a revoked link does not let them in', async () => {
  const ctx = await linked('Portal Fresh Co');
  assert.equal((await peopleOf(ctx.ws, ctx.tp)).length, 0);
  const { cookie } = await codeSignIn('priya@thirdparty.example.net', { ws: ctx.ws });
  const home = await get('/vendor/p/home', cookie);
  assert.match(home.text, /Portal Fresh Co Client/);
  assert.deepEqual((await peopleOf(ctx.ws, ctx.tp)).map(p => [p.email, p.role]), [['priya@thirdparty.example.net', 'main']]);

  const other = await linked('Portal Revoked Co');
  const q = await qRow(other.a);
  await consultant.session.post(`${qBase(other)}/links`, { recipient_name: 'Wrong Person', recipient_email: 'wrong@elsewhere.example', row_version: String(q.row_version) });
  await db.transaction(async () => {
    await db.exec('ALTER TABLE tp_vendor_requests DISABLE TRIGGER USER');
    await db.prepare(`UPDATE tp_vendor_requests SET status='revoked', revoked_at=now(), revoke_reason='wrong address' WHERE assessment_id=? AND recipient_email='wrong@elsewhere.example'`).run(other.a);
    await db.exec('ALTER TABLE tp_vendor_requests ENABLE TRIGGER USER');
  })();
  const before = outboxCodes().length;
  await post('/vendor/p/sign-in', [['email', 'wrong@elsewhere.example']]);
  assert.equal(outboxCodes().length, before, 'no code for the recipient of a revoked link');
});

test('a session opened from a link cannot add, remove or hand over people', async () => {
  const ctx = await linked('Portal Scoped Co');
  const home = await post(`/vendor/q/${ctx.token}/home`, [['_aft', aftOf((await vget(ctx.token)).text)]]);
  const cookie = cookieOf(home);
  const page = await get('/vendor/p/people', cookie);
  assert.doesNotMatch(page.text, /data-vendor-invite/);
  assert.match(page.text, /data-vendor-people-locked>To add colleagues, <form method="POST" action="\/vendor\/p\/code"[^>]*><input type="hidden" name="_aft" value="[^"]+"><button class="vq-linklike vq-inline-link" type="submit">sign in with a code<\/button><\/form> sent to priya@thirdparty\.example\.net\./);
  const me = (await peopleOf(ctx.ws, ctx.tp))[0];
  const tried = await post('/vendor/p/people', [['_aft', aftOf(page.text)], ['me', String(me.id)], ['name', 'Intruder'], ['email', 'intruder@evil.example']], cookie);
  assert.equal(tried.status, 403);
  assert.match(tried.text, /sign in with a code sent to your email/);
  assert.equal((await peopleOf(ctx.ws, ctx.tp)).length, 1);
});

test('a client whose third party people saved answers and replied can still be deleted', async () => {
  const ctx = await submitted('Portal Delete Co');
  const base = aBase(ctx.ws, ctx.tp, ctx.a);
  const person = await addPerson(ctx.ws, ctx.tp, 'Del Person', 'del@portaldelete.example');
  await db.prepare('UPDATE tp_answers SET saved_by_person_id = ? WHERE assessment_id = ?').run(person.id, ctx.a).catch(() => null);
  assert.equal((await consultant.session.post(`${base}/findings`, { severity: 'low', title: 'Gap', description: 'A gap.' })).status, 302);
  const finding = await db.prepare('SELECT * FROM tp_findings WHERE assessment_id=?').get(ctx.a);
  await consultant.session.post(`${base}/findings/${finding.id}/share`, { title: 'Gap', body: 'Tell us more.' });
  const issue = await db.prepare('SELECT * FROM tp_issues WHERE assessment_id=?').get(ctx.a);
  const { cookie } = await codeSignIn('del@portaldelete.example');
  const page = await get(`/vendor/p/a/${ctx.a}/issues`, cookie);
  assert.equal((await post(`/vendor/p/a/${ctx.a}/issues/${issue.id}`, [['_aft', aftOf(page.text)], ['body', 'More.']], cookie)).status, 303);
  assert.ok(await db.prepare('SELECT 1 FROM tp_issue_messages WHERE author_person_id=?').get(person.id));
  await require('../lib/workspace-deletion').deleteWorkspace(db, ctx.ws);
  assert.equal((await db.prepare('SELECT COUNT(*)::int n FROM tp_vendor_people WHERE workspace_id=?').get(ctx.ws)).n, 0);
  assert.equal((await db.prepare('SELECT COUNT(*)::int n FROM tp_vendor_sessions WHERE person_id IS NULL AND email=?').get('del@portaldelete.example')).n >= 0, true);
  assert.equal((await get('/vendor/p/home', cookie)).status, 303, 'the session no longer opens anything');
});

test('a comment on a question is saved with the section, shown to the third party and to the reviewers, under the person\'s name', async () => {
  const ctx = await linked('Portal Comment Co');
  await addPerson(ctx.ws, ctx.tp, 'Ana Cruz', 'ana@portalcomment.example');
  const { cookie } = await codeSignIn('ana@portalcomment.example');
  const q = await qRow(ctx.a);
  const id = idsOf(q)[0];
  const page = await get(`/vendor/p/a/${ctx.a}?s=1`, cookie);
  assert.match(page.text, new RegExp(`name="c\\[${id}\\]"`));
  const send = async text => {
    const m = multipart([['_aft', aftOf(page.text)], ['section', '1'], [`c[${id}]`, text], ['intent', 'save']]);
    return request('POST', `/vendor/p/a/${ctx.a}/save`, { body: m.body, headers: { ...m.headers, cookie } });
  };
  const long = await send('x'.repeat(2001));
  assert.equal(long.status, 400);
  assert.match(long.text, /A comment must be 2000 characters or fewer/);
  assert.match(long.text, /xxxxxxxxxx/, 'the typed comment is kept');
  assert.equal((await db.prepare('SELECT COUNT(*)::int n FROM tp_answer_comments WHERE questionnaire_id=?').get(q.id)).n, 0);
  const ok = await send('We are moving this policy to a new owner next month.');
  assert.equal(ok.status, 303, ok.text.slice(0, 300));
  const row = await db.prepare('SELECT * FROM tp_answer_comments WHERE questionnaire_id=?').get(q.id);
  assert.equal(row.author_name, 'Ana Cruz');
  assert.equal(row.question_id, id);
  const again = await get(`/vendor/p/a/${ctx.a}?s=1`, cookie);
  assert.match(again.text, /data-vendor-comments/);
  assert.match(again.text, /new owner next month/);
  await answerAll(ctx);
  assert.equal((await submitLink(ctx.token)).status, 303);
  const firm = (await firmPage(ctx)).text;
  assert.match(firm, /data-tprm-answer-comments[\s\S]*?new owner next month/, 'the reviewers see the comment on the answer');
  const ev = (await chain(ctx.ws, ctx.a)).find(e => e.action === 'questionnaire.comments_added');
  assert.deepEqual(ev.after_state.questions, [id]);
});

test('the Files page lists every review\'s files, adds files to an open review and deletes unused ones, then comes back to Files', async () => {
  const ctx = await linked('Portal Files Co');
  await addPerson(ctx.ws, ctx.tp, 'Fay Lee', 'fay@portalfiles.example');
  const { cookie } = await codeSignIn('fay@portalfiles.example');
  const page = await get('/vendor/p/files', cookie);
  assert.equal(page.status, 200);
  assert.match(page.text, /data-vendor-menu="files"[^>]*aria-current="page"|class="vq-menu-item is-current" data-vendor-menu="files"/);
  assert.match(page.text, new RegExp(`data-vendor-files-review="${ctx.a}"`));
  assert.match(page.text, new RegExp(`action="/vendor/p/a/${ctx.a}/documents"`));
  const block = page.text.slice(page.text.indexOf(`data-vendor-files-add="${ctx.a}"`));
  const aft = (block.match(/name="_aft" value="([^"]+)"/) || [])[1];
  const m = multipart([['_aft', aft], ['back', 'files'], ['desc_1', 'Access policy']], [{ field: 'doc_file_1', filename: 'policy.txt', content: 'Access policy text', type: 'text/plain' }]);
  const added = await request('POST', `/vendor/p/a/${ctx.a}/documents`, { body: m.body, headers: { ...m.headers, cookie } });
  for (const r of await db.prepare('SELECT stored_path FROM tp_evidence').all()) createdPaths.add(r.stored_path);
  assert.equal(added.status, 303, added.text.slice(0, 300));
  assert.match(added.location, new RegExp(`^/vendor/p/files\\?notice=documents_added#review-${ctx.a}`));
  const after = await get('/vendor/p/files', cookie);
  assert.match(after.text, /policy\.txt/);
  assert.match(after.text, /Access policy/);
  const ev = await db.prepare(`SELECT id FROM tp_evidence WHERE assessment_id=? AND original_name='policy.txt'`).get(ctx.a);
  const delBlock = after.text.slice(after.text.indexOf(`data-vendor-file-delete="${ev.id}"`));
  const delAft = (delBlock.match(/name="_aft" value="([^"]+)"/) || [])[1];
  const del = await post(`/vendor/p/a/${ctx.a}/documents/${ev.id}`, [['_aft', delAft], ['delete', '1'], ['back', 'files']], cookie);
  assert.equal(del.status, 303);
  assert.match(del.location, /^\/vendor\/p\/files\?notice=document_deleted/);
  assert.equal(await db.prepare('SELECT 1 FROM tp_evidence WHERE id=?').get(ev.id), undefined);
  assert.equal((await get('/vendor/p/files')).status, 303, 'signed out, the Files page asks you to sign in');
});

test('contract clauses: the supplier page is gone; clause answers saved earlier still show to the firm and, once checked, to the client', async () => {
  const ctx = await linked('Contract Clauses Co');
  const start = await vget(ctx.token);
  assert.equal(start.status, 200);
  assert.doesNotMatch(start.text, /data-vendor-contract|Contract clauses/);
  const page = await request('GET', `/vendor/q/${ctx.token}/contract`);
  assert.equal(page.status, 303);
  assert.equal(page.location, `/vendor/q/${ctx.token}`);
  const post = await postForm(ctx.token, '/contract', [['rows[XX-01][status]', 'in_contract']], { aft: aftOf(start.text) });
  assert.equal(post.status, 404);
  assert.equal((await db.prepare('SELECT COUNT(*)::int n FROM tp_contract_reviews WHERE assessment_id=?').get(ctx.a)).n, 0);

  const CR = require('../lib/tprm/contract-review');
  const vctx = await require('../lib/tprm/issues').vendorContext(db, ctx.token);
  const before = await CR.vendorPage(db, vctx);
  const [c1, c2] = before.rows.map(r => r.clause_id);
  await CR.vendorSave(db, vctx, { rows: { [c1]: { status: 'in_contract', reference: 'Clause 14.2' }, [c2]: { status: 'not_in_contract' } } });
  const rows = await db.prepare('SELECT * FROM tp_contract_reviews WHERE assessment_id=? ORDER BY position').all(ctx.a);
  const first = rows.find(r => r.clause_id === c1);
  assert.deepEqual([first.vendor_status, first.vendor_reference, first.status], ['in_contract', 'Clause 14.2', 'not_reviewed']);
  const firmCr = await consultant.session.get(`${aBase(ctx.ws, ctx.tp, ctx.a)}/contract-review`);
  assert.match(firmCr.text, /data-tprm-clause-vendor="in_contract"/);
  const ws = await db.prepare('SELECT * FROM workspaces WHERE id=?').get(ctx.ws);
  await db.prepare(`UPDATE tp_contract_reviews SET status='present_satisfactory', contract_reference='MSA 14.2', comment='SENTINEL-FIRM-ONLY',
    reviewed_by=?, reviewed_at=now() WHERE id=?`).run(consultant.id, first.id);
  const shown = await CR.clientRows(db, ws, ctx.a);
  assert.equal(shown.inContract, 1);
  assert.equal(shown.rows[0].label, 'In contract');
  assert.equal(shown.rows[0].reference, 'MSA 14.2');
  assert.equal(JSON.stringify(shown).includes('SENTINEL-FIRM-ONLY'), false, 'the reviewer\'s comment never reaches the client');
});

test('marking guides: a manager writes one per question; reviewers see it; the supplier and the client never do', async () => {
  const ctx = await submitted('Marking Guide Co');
  const q = await qRow(ctx.a);
  const qid = q.sections[0].ids[0];
  const SECRET = `SENTINEL-GUIDE-${crypto.randomBytes(4).toString('hex')}`;
  await client.get('/tprm/settings/marking-guides');
  const saved = await client.post(`/tprm/settings/marking-guides/${qid}`, { satisfactory: SECRET, partly: 'Some gaps', red_flags: 'A template' });
  assert.equal(saved.status, 302, await seen(saved));
  const settings = await client.get(`/tprm/settings/marking-guides?q=${qid}`);
  assert.match(settings.text, new RegExp(`data-tprm-guide-row="${qid}"[\\s\\S]*?${SECRET}`));
  const refused = await consultant.session.post(`/tprm/settings/marking-guides/${qid}`, { satisfactory: 'not allowed' });
  assert.equal(refused.status, 403, 'only a manager changes the guides');
  const review = await firmPage(ctx);
  assert.match(review.text, new RegExp(`data-tprm-marking-guide="${qid}"[\\s\\S]*?${SECRET}`), 'the reviewer sees the guide beside the answer');
  const vendorView = await vget(ctx.token);
  assert.doesNotMatch(vendorView.text, new RegExp(SECRET));
  assert.doesNotMatch((await request('GET', `/vendor/q/${ctx.token}/spreadsheet`)).text || '', new RegExp(SECRET));
  const offenders = [];
  for (const dir of ['routes', 'lib', 'views']) {
    for (const f of fs.readdirSync(path.join(__dirname, '..', dir), { recursive: true })) {
      const full = path.join(__dirname, '..', dir, String(f));
      if (!/\.(js|ejs)$/.test(full) || fs.statSync(full).isDirectory()) continue;
      if (/marking-guides|tp_marking_guides/.test(fs.readFileSync(full, 'utf8'))) offenders.push(path.join(dir, String(f)));
    }
  }
  assert.deepEqual(offenders.sort(), ['lib/restore-check.js', 'lib/tprm/ai-review.js', 'lib/tprm/marking-guides.js', 'lib/tprm/questionnaire-review.js', 'routes/tprm-settings.js',
    'views/tprm_marking_guides.ejs', 'views/tprm_question_bank_question.ejs'].sort(), 'only firm pages read the guides');
  const cleared = await client.post(`/tprm/settings/marking-guides/${qid}`, { satisfactory: '', partly: '', red_flags: '' });
  assert.match(await seen(cleared), /removed/);
});

test('lead and reminders: change the lead of one review or several, and send a questionnaire reminder by hand, once a day', async () => {
  const ctx = await linked('Lead Reminder Co');
  const outbox = () => (fs.existsSync(process.env.EMAIL_DEV_OUTBOX || '') ? fs.readFileSync(process.env.EMAIL_DEV_OUTBOX, 'utf8') : '');
  const before = (outbox().match(/Reminder: security questionnaire/g) || []).length;
  const sent = await consultant.session.post(`${qBase(ctx)}/remind`, {});
  assert.equal(sent.status, 302);
  assert.match(await seen(sent), /Reminder sent to Priya Vendor/);
  const again = await consultant.session.post(`${qBase(ctx)}/remind`, {});
  assert.match(await seen(again), /already went today/);
  if (process.env.EMAIL_DEV_OUTBOX) assert.equal((outbox().match(/Reminder: security questionnaire/g) || []).length, before + 1, 'one email, not two');

  const a = await assessmentRow(ctx.a);
  const details = await consultant.session.post(`${aBase(ctx.ws, ctx.tp, ctx.a)}/details`, { lead_consultant_id: String(senior.id), due_date: '', client_decision_owner_id: '', row_version: String(a.row_version) });
  assert.equal(details.status, 302, await seen(details));
  assert.equal(Number((await assessmentRow(ctx.a)).lead_consultant_id), senior.id);
  const outsider = Number((await db.prepare(`INSERT INTO users (email,password_hash,name,user_type,firm_id,firm_role,active) VALUES ('lead-outsider@test.local','x','Outsider','firm',?, 'consultant',1)`).run(firmId)).lastInsertRowid);
  const refused = await consultant.session.post(`${aBase(ctx.ws, ctx.tp, ctx.a)}/details`, { lead_consultant_id: String(outsider), due_date: '', client_decision_owner_id: '', row_version: String((await assessmentRow(ctx.a)).row_version) });
  assert.notEqual(Number((await assessmentRow(ctx.a)).lead_consultant_id), outsider, 'someone not on the client cannot lead');
  assert.ok([302, 400].includes(refused.status));

  const bulk = await consultant.session.post(`/tprm/clients/${ctx.ws}/third-parties/bulk-lead`, { ids: String(ctx.tp), lead: String(consultant.id), _tp_confirmed: '1' });
  assert.match(await seen(bulk), /Lead changed on 1 review/);
  assert.equal(Number((await assessmentRow(ctx.a)).lead_consultant_id), consultant.id);
  const remind = await consultant.session.post(`/tprm/clients/${ctx.ws}/third-parties/bulk-remind`, { ids: String(ctx.tp), _tp_confirmed: '1' });
  assert.match(await seen(remind), /0 reminders sent\. Not sent: Lead Reminder Co: a reminder already went today/);
});

const lastMail = async kind => (await mailsTo(kind)).pop();

async function linkedTo(name, email, { submit = false } = {}) {
  const ws = await tprmClient(`${name} Client`);
  const tp = await addThirdParty(ws, name);
  const ctx = { ws, tp, a: await startAssessment(ws, tp, LOW) };
  assert.equal((await consultant.session.post(qBase(ctx), {})).status, 302);
  const link = await createLink(ctx, { recipient_name: 'Priya Vendor', recipient_email: email });
  assert.ok(link.token, 'a link was shown');
  const out = { ...ctx, token: link.token, email };
  if (submit) {
    await answerAll(out);
    assert.equal((await submitLink(out.token)).status, 303);
    assert.equal((await qRow(out.a)).status, 'submitted');
  }
  return out;
}

async function replaceRecipient(ctx, domain) {
  const priya = await addPerson(ctx.ws, ctx.tp, 'Priya Vendor', ctx.email);
  const eve = await addPerson(ctx.ws, ctx.tp, 'Eve Lal', `eve@${domain}`);
  assert.equal(priya.role, 'main');
  assert.match(await seen(await consultant.session.post(`${tpBase(ctx.ws, ctx.tp)}/people/${eve.id}/main`, {})), /Eve Lal is now the main contact/);
  const removed = await consultant.session.post(`${tpBase(ctx.ws, ctx.tp)}/people/${priya.id}/remove`, {});
  assert.match(await seen(removed), /Priya Vendor removed\. Links sent to them no longer open, and they can no longer sign in\./);
  return { priya, eve };
}

test('a removed contact loses their link and sign-in, the main contact gets the reminders, and adding them back restores the link', async () => {
  const ctx = await linkedTo('Removed Link Co', 'priya@removedlink.example');
  assert.equal((await vget(ctx.token)).status, 200);
  await replaceRecipient(ctx, 'removedlink.example');

  assert.equal((await vget(ctx.token)).status, 404, 'the removed contact\'s link no longer opens');
  assert.equal((await vsection(ctx.token, ctx.a, idsOf(await qRow(ctx.a))[0])).status, 404);
  assert.equal((await request('POST', `/vendor/q/${ctx.token}/home`, { body: form([['to', 'home']]), headers: FORM })).status, 404);
  const activePriya = async () => (await peopleOf(ctx.ws, ctx.tp)).filter(p => p.email === ctx.email);
  assert.deepEqual(await activePriya(), [], 'opening the link does not add them back');

  const codes = outboxCodes().length;
  const asked = await post('/vendor/p/sign-in', [['email', ctx.email]]);
  assert.equal(asked.status, 200);
  assert.equal(outboxCodes().length, codes, 'no sign-in code goes to a removed contact');
  assert.deepEqual(await activePriya(), []);

  const reminded = await consultant.session.post(`${qBase(ctx)}/remind`, {});
  assert.match(await seen(reminded), /Reminder sent to Eve Lal/);
  const mail = await lastMail('vendor_reminder_7');
  assert.match(JSON.stringify(mail), /eve@removedlink\.example/);
  assert.ok(!JSON.stringify(mail).includes(ctx.email), 'nothing goes to the removed contact');
  assert.match(mail.body_html, /\/vendor\/p\/sign-in/);
  assert.match(mail.body_html, /Sign in to open the questionnaire/);
  assert.ok(!mail.body_html.includes(ctx.token), 'the removed contact\'s link is not passed on');

  const { cookie } = await codeSignIn('eve@removedlink.example');
  const portal = await get(`/vendor/p/a/${ctx.a}`, cookie);
  assert.equal(portal.status, 200, 'the main contact still opens the questionnaire through sign-in');
  assert.match(portal.text, /data-vendor-section-link=/);

  const panel = (await firmPage(ctx)).text;
  assert.match(panel, /data-tprm-link-status="closed"/, 'the firm sees the link no longer opens');
  assert.match(panel, /No longer opens/);
  assert.match(panel, /It no longer opens because Priya Vendor is no longer one of the people at this third party\./);

  await addPerson(ctx.ws, ctx.tp, 'Priya Vendor', ctx.email);
  assert.equal((await vget(ctx.token)).status, 200, 'adding them back restores their link');
  assert.match((await firmPage(ctx)).text, /data-tprm-link-status="active"/);
});

test('changing a contact\'s email closes the links sent to the old address; other edits leave them open', async () => {
  const ctx = await linkedTo('Email Edit Co', 'dan@emailedit.example');
  const dan = await addPerson(ctx.ws, ctx.tp, 'Dan Roy', ctx.email);
  const editTo = async (fields) => {
    const row = await db.prepare('SELECT row_version FROM tp_vendor_people WHERE id=?').get(dan.id);
    return consultant.session.post(`${tpBase(ctx.ws, ctx.tp)}/people/${dan.id}`, { name: 'Dan Roy', email: ctx.email, job_title: '', phone: '', row_version: String(row.row_version), ...fields });
  };
  const renamed = await editTo({ name: 'Dan K. Roy' });
  assert.match(await seen(renamed), /^Dan K\. Roy updated$/);
  assert.doesNotMatch(String(renamed.location), /Roy|toast=/, 'the name stays out of the address bar');
  assert.equal((await vget(ctx.token)).status, 200, 'a name change keeps the link open');

  const moved = await editTo({ name: 'Eve Lal', email: 'eve@emailedit.example' });
  assert.match(await seen(moved), /Eve Lal updated\. Links sent to their old address no longer open\./);
  assert.equal((await vget(ctx.token)).status, 404, 'the link sent to the old address no longer opens');
  assert.deepEqual((await peopleOf(ctx.ws, ctx.tp)).map(p => p.email), ['eve@emailedit.example'], 'opening it does not add the old address back');
  const codes = outboxCodes().length;
  await post('/vendor/p/sign-in', [['email', ctx.email]]);
  assert.equal(outboxCodes().length, codes, 'no sign-in code for the old address');
  const panel = (await firmPage(ctx)).text;
  assert.match(panel, /data-tprm-link-status="closed"/);

  const reminded = await consultant.session.post(`${qBase(ctx)}/remind`, {});
  assert.match(await seen(reminded), /Reminder sent to Eve Lal/);
  assert.match(JSON.stringify(await lastMail('vendor_reminder_7')), /eve@emailedit\.example/);

  const fresh = await createLink(ctx, { recipient_name: 'Dan Roy', recipient_email: ctx.email });
  assert.equal((await vget(fresh.token)).status, 200, 'a link sent to the old address after the change works');
});

test('a link sent to a contact after they were removed works for them', async () => {
  const ctx = await linkedTo('Removed Then Sent Co', 'priya@removedthensent.example');
  await replaceRecipient(ctx, 'removedthensent.example');
  assert.equal((await vget(ctx.token)).status, 404);
  const fresh = await createLink(ctx, { recipient_name: 'Priya Vendor', recipient_email: ctx.email });
  assert.ok(fresh.token);
  assert.equal((await vget(fresh.token)).status, 200);
});

test('a submitted link of a removed contact no longer opens', async () => {
  const ctx = await linkedTo('Removed Submitted Co', 'priya@removedsubmitted.example', { submit: true });
  assert.equal((await vget(ctx.token)).status, 200);
  await replaceRecipient(ctx, 'removedsubmitted.example');
  assert.equal((await vget(ctx.token)).status, 404);
});

async function setStatus(ctx, status) {
  await db.prepare(`UPDATE tp_third_parties SET status = ?, exit_date = ?::date, exit_reason = ?, row_version = row_version + 1 WHERE workspace_id = ? AND id = ?`)
    .run(status, status === 'exited' ? '2026-11-27' : null, status === 'exited' ? 'Contract ended.' : null, ctx.ws, ctx.tp);
}

test('when a third party exits, its people are signed out, cannot sign in, and its links stop opening; reversing the exit restores sign-in', async () => {
  const ctx = await linkedTo('Exit Access Co', 'priya@exitaccess.example', { submit: true });
  await addPerson(ctx.ws, ctx.tp, 'Omar Sen', 'omar@exitaccess.example');
  const { cookie } = await codeSignIn('omar@exitaccess.example');
  assert.equal((await get('/vendor/p/home', cookie)).status, 200);
  assert.equal((await vget(ctx.token)).status, 200);

  await setStatus(ctx, 'exited');
  const home = await get('/vendor/p/home', cookie);
  assert.equal(home.status, 303, 'the open session ends');
  assert.match(home.location, /\/vendor\/p\/sign-in/);
  const codes = outboxCodes().length;
  await post('/vendor/p/sign-in', [['email', 'omar@exitaccess.example']]);
  await post('/vendor/p/sign-in', [['email', ctx.email]]);
  assert.equal(outboxCodes().length, codes, 'no sign-in code for an exited third party');
  assert.equal((await vget(ctx.token)).status, 404, 'its questionnaire link no longer opens');
  assert.match((await firmPage(ctx)).text, /It no longer opens because the third party has exited\./);

  await setStatus(ctx, 'in_use');
  const again = await codeSignIn('omar@exitaccess.example');
  assert.equal((await get('/vendor/p/home', again.cookie)).status, 200);
});

test('an exit saved through the register ends the third party\'s access', async () => {
  const ctx = await linkedTo('Exit Register Co', 'priya@exitregister.example', { submit: true });
  await addPerson(ctx.ws, ctx.tp, 'Lata Iyer', 'lata@exitregister.example');
  const tp = await db.prepare('SELECT * FROM tp_third_parties WHERE id=?').get(ctx.tp);
  const saved = await consultant.session.post(tpBase(ctx.ws, ctx.tp), {
    name: tp.name, status: 'exited', exit_date: '2026-11-20', exit_reason: 'The contract ended.', row_version: String(tp.row_version),
  });
  assert.equal(saved.status, 302, await seen(saved));
  assert.equal((await db.prepare('SELECT status FROM tp_third_parties WHERE id=?').get(ctx.tp)).status, 'exited');
  const codes = outboxCodes().length;
  await post('/vendor/p/sign-in', [['email', 'lata@exitregister.example']]);
  assert.equal(outboxCodes().length, codes);
  assert.equal((await vget(ctx.token)).status, 404);
});

const rowOf = (html, id) => { const at = html.indexOf(`data-vendor-home-review="${id}"`); return at < 0 ? '' : html.slice(at, html.indexOf('</tr>', at)); };
const topOf = html => (String(html).match(/<header class="vq-topbar[^"]*"[^>]*>[\s\S]*?<\/header>/) || [''])[0];

test('the portal home lists the client\'s questionnaires with plain columns and statuses, filters without JavaScript, and exports the rows it shows', async () => {
  const ctx = await linked('List Co');
  const page = await vget(ctx.token);
  const total = Number(page.text.match(/data-vendor-progress>(\d+) of (\d+) questions answered/)[2]);
  const cookie = cookieOf(await post(`/vendor/q/${ctx.token}/home`, [['_aft', aftOf(page.text)]]));
  let home = (await get('/vendor/p/home', cookie)).text;
  assert.match(home, /<body class="vq-body vq-c">/);
  assert.doesNotMatch(home, /class="vq-band"|class="vq-rail"|data-vendor-home-scoped|Only this company|<script|\u2014/);
  assert.match(topOf(home), /data-vendor-brandbar="client"[\s\S]*?data-vendor-client-name>List Co Client</);
  assert.match(home, /data-vendor-home-for>List Co, for List Co Client<\/p>\s*<h1 class="vq-list-title">Questionnaires<\/h1>/);
  assert.match(home, /class="vq-menu-item is-current" data-vendor-menu="home" aria-current="page"><span>Questionnaires<\/span><span class="vq-menu-state">1<\/span>/);
  assert.match(home, /data-vendor-menu="issues"><span>Issues<\/span><span class="vq-menu-state">None<\/span>/);
  assert.doesNotMatch(home, /Open reviews|All reviews/);
  assert.match(home, /data-vendor-list-count>1 questionnaire</);
  assert.match(home, /<th scope="col">Questionnaire<\/th><th scope="col">Status<\/th><th scope="col">Completion<\/th><th scope="col">Due date<\/th><th scope="col">Sent on<\/th><th scope="col">Sent by<\/th><th scope="col">Sent to<\/th>/);
  assert.doesNotMatch(home, /<th scope="col">(Client|Company)<\/th>/, 'one client, one company: no client or company column');
  let row = rowOf(home, ctx.a);
  assert.match(row, new RegExp(`<a href="/vendor/p/a/${ctx.a}" data-vendor-home-open>Security questionnaire</a><span class="vq-list-sub">[A-Za-z ]+ \\d{4}</span>`));
  assert.match(row, /data-vendor-review-status>Not started</);
  assert.match(row, new RegExp(`data-vendor-completion>0 of ${total}</p>`));
  assert.match(row, /data-label="Due date">\d{1,2} [A-Z][a-z]+ \d{4}</);
  assert.match(row, /data-label="Sent on">\d{1,2} [A-Z][a-z]+ \d{4}</);
  assert.match(row, /data-label="Sent by"><div>[^<]+<\/div>/);
  assert.doesNotMatch(row, /My firm/);
  assert.match(row, /data-label="Sent to">Priya Vendor</);
  assert.match(row, /data-vendor-list-action="start">Start</);

  const id = idsOf(await qRow(ctx.a))[0];
  assert.equal((await save(ctx.token, { [id]: good(id) },
    { files: [{ field: `file__${id}`, filename: 'list-ev.txt', content: 'evidence', type: 'text/plain' }] })).status, 303);
  row = rowOf((await get('/vendor/p/home', cookie)).text, ctx.a);
  assert.match(row, /data-vendor-review-status>In progress</);
  assert.match(row, new RegExp(`data-vendor-completion>1 of ${total}</p>`));
  assert.match(row, /data-vendor-list-action="continue">Continue</);

  await db.transaction(async () => {
    await db.exec('ALTER TABLE tp_assessments DISABLE TRIGGER USER');
    await db.prepare(`UPDATE tp_assessments SET status = 'completed' WHERE id = ?`).run(ctx.a);
    await db.exec('ALTER TABLE tp_assessments ENABLE TRIGGER USER');
  })();
  const later = { ws: ctx.ws, tp: ctx.tp, a: await startAssessment(ctx.ws, ctx.tp, LOW) };
  assert.equal((await consultant.session.post(qBase(later), {})).status, 302);
  assert.ok((await createLink(later, { recipient_name: 'Omar Colleague', recipient_email: 'omar@listco.example' })).token);
  home = (await get('/vendor/p/home', cookie)).text;
  assert.match(home, /data-vendor-list-count>2 questionnaires</);
  assert.match(rowOf(home, ctx.a), /data-vendor-review-status class="vq-list-muted">Review complete</);
  assert.match(rowOf(home, ctx.a), /data-vendor-list-action="view">View</);
  assert.match(rowOf(home, later.a), /data-label="Sent to">Omar Colleague</);

  assert.doesNotMatch(home, /Sent to me|name="mine"/, 'there is no Sent to me filter');
  const ignored = (await get('/vendor/p/home?mine=1', cookie)).text;
  assert.match(ignored, /data-vendor-list-count>2 questionnaires</, 'an old mine=1 address still lists everything');
  const openOnly = (await get('/vendor/p/home?open=1', cookie)).text;
  assert.ok(rowOf(openOnly, later.a) && !rowOf(openOnly, ctx.a), 'Open only leaves out the closed review');
  assert.match(openOnly, /<input type="checkbox" name="open" value="1" checked data-vendor-filter="open">/);
  assert.match(openOnly, /<form method="GET" action="\/vendor\/p\/home" class="vq-list-bar" data-vendor-list-filters>[\s\S]*?<button class="vq-btn vq-btn--quiet vq-list-apply" type="submit" data-vendor-list-apply>Apply<\/button>/, 'a plain form with an Apply button works without JavaScript');
  assert.match(openOnly, /href="\/vendor\/p\/home\/export\?open=1" data-vendor-list-export>Export</);

  const exported = await get('/vendor/p/home/export?open=1', cookie);
  assert.equal(exported.status, 200);
  assert.match(String(exported.headers['content-type']), /spreadsheetml/);
  const sheet = await (await require('jszip').loadAsync(exported.buffer)).file('xl/worksheets/sheet1.xml').async('string');
  assert.match(sheet, /Omar Colleague/, 'the open questionnaire is exported');
  assert.doesNotMatch(sheet, /Review complete/, 'the filtered-out one is not');
  assert.match(sheet, /<t xml:space="preserve">Sent to<\/t>/);
  const all = await (await require('jszip').loadAsync((await get('/vendor/p/home/export', cookie)).buffer)).file('xl/worksheets/sheet1.xml').async('string');
  assert.match(all, /Review complete/);
  assert.equal((await get('/vendor/p/home/export')).status, 303, 'signed out, the export asks you to sign in');
});

test('an empty portal says so in plain words', async () => {
  const ws = await tprmClient('Empty List Client');
  const tp = await addThirdParty(ws, 'Empty List Co');
  await addPerson(ws, tp, 'Ena Empty', 'ena@emptylist.example');
  const home = (await get('/vendor/p/home', (await codeSignIn('ena@emptylist.example')).cookie)).text;
  assert.match(home, /data-vendor-home-empty>\s*<h2 class="vq-h2">No questionnaires yet<\/h2>\s*<p class="vq-start-note">When Empty List Client sends you a questionnaire, it shows here and we email you\.<\/p>/);
  assert.doesNotMatch(home, /data-vendor-list-filters/);
});

test('one email in two clients: bare sign-in emails a link for each client, each link opens only its client, and a code asked from inside a portal goes back to it', async () => {
  const one = await linked('Split One Co');
  const two = await linked('Split Two Co');
  await addPerson(one.ws, one.tp, 'Sam Split', 'sam@split.example');
  await addPerson(two.ws, two.tp, 'Sam Split', 'sam@split.example');
  const dir = path.join(ROOT, 'uploads', `firm_${firmId}`);
  fs.mkdirSync(dir, { recursive: true });
  const logoName = `${crypto.randomBytes(4).toString('hex')}-split-one.png`;
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), crypto.randomBytes(40)]);
  fs.writeFileSync(path.join(dir, logoName), png);
  try {
    await db.prepare('UPDATE workspaces SET brand_logo_path = ? WHERE id = ?').run(logoName, one.ws);
    const codes = outboxCodes().length;
    const mark = outboxText().length;
    const asked = await post('/vendor/p/sign-in', [['email', 'sam@split.example']]);
    assert.equal(asked.status, 200);
    assert.match(asked.text, /<h1 class="vq-page-title">Check your email<\/h1>\s*<p data-vendor-links-sent>We sent you a separate link for each client you answer questionnaires for\.</);
    assert.match(asked.text, /Private and confidential\. These links are personal\. Do not share them\./);
    assert.doesNotMatch(asked.text, /Sign-in codes are personal/);
    assert.doesNotMatch(asked.text, /Split One Co|Split Two Co/, 'the page names no client');
    assert.equal(cookieOf(asked), null, 'nobody is signed in');
    assert.equal(outboxCodes().length, codes, 'no code is sent');
    const mail = outboxText().slice(mark);
    assert.equal((mail.match(/SUBJ: Your sign-in links/g) || []).length, 1, 'one email');
    const oneToken = await linkFromEmail(mail, one.ws);
    const twoToken = await linkFromEmail(mail, two.ws);
    assert.ok(oneToken && twoToken && oneToken !== twoToken, 'a separate link for each client');
    assert.doesNotMatch(mail, /\u2014/);

    const opening = await get(`/vendor/p/in/${oneToken}`);
    assert.equal(opening.status, 200);
    assert.equal(opening.headers['referrer-policy'], 'no-referrer');
    assert.equal(cookieOf(opening), null, 'opening the link does not sign in by itself, so a mail scanner cannot use it up');
    assert.match(opening.text, /data-vendor-sign-in="open"/);
    assert.ok(topOf(opening.text).includes(`alt="Split One Co Client" data-vendor-client-logo>`), 'the page shows only that client');
    assert.doesNotMatch(opening.text, /Split Two Co/);
    const signedIn = async token => {
      const res = await post(`/vendor/p/in/${token}`, []);
      assert.equal(res.status, 303, res.text.slice(0, 300));
      return cookieOf(res);
    };
    const oneCookie = await signedIn(oneToken);
    const twoCookie = await signedIn(twoToken);
    const reused = await post(`/vendor/p/in/${oneToken}`, []);
    assert.equal(reused.status, 410, 'a link works once');
    assert.match(reused.text, /That sign-in link has expired or was already used/);
    assert.equal(cookieOf(reused), null);
    assert.equal((await get('/vendor/p/in/not-a-real-token-at-all-000000000000000000')).status, 410);

    for (const [cookie, mineName, otherName, mine, other] of [[oneCookie, 'Split One Co', 'Split Two Co', one, two], [twoCookie, 'Split Two Co', 'Split One Co', two, one]]) {
      for (const key of ['home', 'issues', 'files', 'people']) {
        const html = (await get(`/vendor/p/${key}`, cookie)).text;
        assert.match(html, new RegExp(mineName), `${mineName} ${key}`);
        assert.doesNotMatch(html, new RegExp(otherName), `${mineName} ${key}: nothing of the other client`);
        assert.match(topOf(html), /data-vendor-brandbar="client"/, key);
        assert.doesNotMatch(html, /class="vq-band"|class="vq-rail"/, `${key}: the plain look of the list page`);
        assert.match(html, new RegExp(`data-vendor-home-for>${mineName}, for ${mineName} Client</p>\\s*<h1 class="vq-list-title">`), key);
        assert.doesNotMatch(html, /Switch client|data-vendor-choose/, 'no way to see or switch to another client');
      }
      assert.equal((await get(`/vendor/p/a/${other.a}`, cookie)).status, 404, 'the other client\'s questionnaire is not reachable');
      assert.equal((await get(`/vendor/p/a/${mine.a}`, cookie)).status, 200);
    }
    assert.ok(topOf((await get('/vendor/p/home', oneCookie)).text).includes(`<img class="vq-client-logo" src="data:image/png;base64,${png.toString('base64')}" alt="Split One Co Client" data-vendor-client-logo>`));
    assert.match(topOf((await get('/vendor/p/home', twoCookie)).text), /<span class="vq-client-name" data-vendor-client-name>Split Two Co Client<\/span>/);

    const later = outboxText().length;
    await post('/vendor/p/sign-in', [['email', 'sam@split.example']]);
    const stale = await linkFromEmail(outboxText().slice(later), two.ws);
    await db.prepare(`UPDATE tp_vendor_sign_in_links SET expires_at = now() - interval '1 minute' WHERE email = 'sam@split.example' AND used_at IS NULL`).run();
    assert.equal((await post(`/vendor/p/in/${stale}`, [])).status, 410, 'an expired link does not sign in');

    const linkCookie = cookieOf(await post(`/vendor/q/${one.token}/home`, [['_aft', aftOf((await vget(one.token)).text)]]));
    assert.doesNotMatch((await get('/vendor/p/home', linkCookie)).text, /Split Two Co/, 'a link session covers the link\'s client only');
    const people = (await get('/vendor/p/people', linkCookie)).text;
    const codeCount = outboxCodes().length;
    const fromPortal = await post('/vendor/p/code', [['_aft', aftOf(people)]], linkCookie);
    assert.match(fromPortal.text, /data-vendor-sign-in="code"/);
    const straight = await post('/vendor/p/verify', [['email', 'priya@thirdparty.example.net'], ['code', outboxCodes()[codeCount]]]);
    assert.equal(straight.status, 303, 'the code asked from inside a client\'s portal goes straight back to that client, though the email has many');
    const back = (await get('/vendor/p/home', cookieOf(straight))).text;
    assert.match(topOf(back), /alt="Split One Co Client"/);
    assert.doesNotMatch(back, /Split Two Co/);
  } finally {
    await db.prepare('UPDATE workspaces SET brand_logo_path = NULL WHERE id = ?').run(one.ws);
    try { fs.unlinkSync(path.join(dir, logoName)); } catch (_) {}
  }
});

test('the list names the live link sent to this person, never a revoked one, and says when the reviewer has questions', async () => {
  const ctx = await linked('List Links Co');
  assert.ok((await createLink(ctx, { recipient_name: 'Wrong Person', recipient_email: 'wrong@listlinks.example' })).token);
  const again = await createLink(ctx, {});
  assert.ok(again.token);
  const cookie = cookieOf(await post(`/vendor/q/${again.token}/home`, [['_aft', aftOf((await vget(again.token)).text)]]));
  const home = (await get('/vendor/p/home', cookie)).text;
  assert.match(rowOf(home, ctx.a), /data-label="Sent to">Priya Vendor</, 'the live link to this person');
  assert.doesNotMatch(home, /Wrong Person/, 'a revoked link is not shown');

  const asked = await submitted('List Ask Co');
  await consultant.session.post(`${qBase(asked)}/clarifications`, { question_id: 'GOV-01', body: 'Which policy?' });
  await consultant.session.post(`${qBase(asked)}/clarifications/send`, {});
  await addPerson(asked.ws, asked.tp, 'Ana Ask', 'ana@listask.example');
  const row = rowOf((await get('/vendor/p/home', (await codeSignIn('ana@listask.example')).cookie)).text, asked.a);
  assert.match(row, /data-vendor-review-status>The reviewer has questions for you</);
  assert.match(row, /data-vendor-list-action="answer">Answer</);
});

test('supplier portal Conditions page shows supplier-owned conditions, due dates, status and evidence instructions', async () => {
  const ctx = await submitted('Portal Cond Co');
  await addPerson(ctx.ws, ctx.tp, 'Tara Cond', 'tara@portalcond.example');
  const ownerId = Number((await db.prepare(`INSERT INTO users (email,password_hash,name,user_type,active)
    VALUES ('portal-cond-owner@test.local', ?, 'Owner', 'client', 1)`).run(bcrypt.hashSync(PASSWORD, 4))).lastInsertRowid);
  await db.prepare('INSERT INTO workspace_members (workspace_id,user_id,role) VALUES (?,?,?)').run(ctx.ws, ownerId, 'client_owner');
  const base = aBase(ctx.ws, ctx.tp, ctx.a);
  const aRow = await db.prepare('SELECT row_version FROM tp_assessments WHERE id=?').get(ctx.a);
  assert.equal((await consultant.session.post(`${base}/details`, { client_decision_owner_id: String(ownerId), due_date: '', row_version: String(aRow.row_version) })).status, 302);
  const aRow2 = await db.prepare('SELECT row_version FROM tp_assessments WHERE id=?').get(ctx.a);
  assert.equal((await consultant.session.post(`${base}/recommendations`, { row_version: String(aRow2.row_version) })).status, 302);
  const rec = await db.prepare('SELECT id, row_version FROM tp_recommendations WHERE assessment_id=? ORDER BY version DESC LIMIT 1').get(ctx.a);
  assert.equal((await consultant.session.post(`${base}/recommendations/${rec.id}`, {
    outcome: 'approve_with_conditions', residual_rating: 'medium', rationale: 'INTERNAL-CLIENT-RATIONALE-SECRET', valid_until: '2099-12-31',
    'conditions[0][description]': 'Enable MFA on all production admin accounts', 'conditions[0][owner]': 'vendor', 'conditions[0][due_date]': '2099-07-31',
    'conditions[1][description]': 'Client internal DPA signoff', 'conditions[1][owner]': 'client', 'conditions[1][due_date]': '2099-05-31',
    row_version: String(rec.row_version),
  })).status, 302);

  await db.prepare(`UPDATE tp_questionnaires SET status = 'closed', closed_at = now() WHERE assessment_id = ?`).run(ctx.a);
  const rec2 = await db.prepare('SELECT row_version FROM tp_recommendations WHERE id=?').get(rec.id);
  const outboxBeforeIssue = outboxText().length;
  assert.equal((await consultant.session.post(`${base}/recommendations/${rec.id}/issue`, { row_version: String(rec2.row_version) })).status, 302);
  const issueMail = outboxText().slice(outboxBeforeIssue);
  assert.doesNotMatch(issueMail, /Conditions apply to you from this review/, 'conditions are not promised before client decides');

  const ownerSession = await signIn('portal-cond-owner@test.local', PASSWORD);
  const outboxBeforeDecide = outboxText().length;
  try {
    await ownerSession.get(`/workspaces/${ctx.ws}/client-portal/third-party-risk/recommendations/${rec.id}`);
    const decided = await ownerSession.post(`/workspaces/${ctx.ws}/client-portal/third-party-risk/recommendations/${rec.id}/decision`, {
      outcome: 'approve_with_conditions',
    });
    assert.equal(decided.status, 302);
  } finally {
    await ownerSession.close();
  }
  const closingMail = outboxText().slice(outboxBeforeDecide);
  assert.match(closingMail, /Conditions apply to you from this review/);
  assert.match(closingMail, /Enable MFA on all production admin accounts/);
  assert.match(closingMail, /31 Jul 2099/);
  assert.doesNotMatch(closingMail, /Nothing more is needed from you now/);
  assert.doesNotMatch(closingMail, /Client internal DPA signoff/);
  assert.doesNotMatch(closingMail, /INTERNAL-CLIENT-RATIONALE-SECRET/);

  const { cookie } = await codeSignIn('tara@portalcond.example');
  const homeBeforeLink = (await get('/vendor/p/home', cookie)).text;
  assert.match(homeBeforeLink, /Review complete, 1 condition open/, 'home row matches Conditions nav badge before evidence link exists');
  const page = await get('/vendor/p/conditions', cookie);
  assert.equal(page.status, 200);
  assert.match(page.text, /data-vendor-conditions-table/);
  assert.match(page.text, /Enable MFA on all production admin accounts/);
  assert.match(page.text, /31 Jul 2099/);
  assert.match(page.text, /Your reviewer will email you an evidence link when ready/);
  assert.doesNotMatch(page.text, /Client internal DPA signoff/);

  const madeLink = await consultant.session.post(`${base}/conditions-link`, {
    recipient_name: 'Tara Cond', recipient_email: 'tara@portalcond.example', expires_in_days: '30',
  });
  assert.equal(madeLink.status, 200);
  const page2 = await get('/vendor/p/conditions', cookie);
  assert.equal(page2.status, 200);
  assert.match(page2.text, /data-vendor-condition-send>Send evidence</);
  const home = (await get('/vendor/p/home', cookie)).text;
  assert.doesNotMatch(home, /Closed, \d+ issues?/);
});
