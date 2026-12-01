'use strict';

for (const name of ['RESEND_API_KEY', 'BREVO_API_KEY', 'GMAIL_USER', 'GMAIL_APP_PASSWORD', 'SES_REGION']) process.env[name] = '';
process.env.EMAIL_DEV_OUTBOX = require('node:path').join(require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'tprm-qa-outbox-')), 'outbox.log');

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const bcrypt = require('bcrypt');
const { bootClient, makeClient } = require('./helpers');

const PASSWORD = 'tprm-qa-fixes-password-1234';
const LOW = {
  data_handled: 'none', service_stops: 'minor', system_access: 'none', regulated: 'no', replaceability: 'easily',
  delivery_model: 'vendor_hosted', payments_records: 'no', sites_data: 'no',
};
const FIRM_PAGE = '/tprm/settings/letterhead';

let env;
let client;
let db;
let firmId;
let consultant;
let senior;
let welcome;
const sessions = [];

async function makeUser(email, { role = 'consultant', name = null } = {}) {
  const id = Number((await db.prepare(`INSERT INTO users (email,password_hash,name,user_type,firm_id,firm_role,active)
    VALUES (?,?,?,'firm',?,?,1)`).run(email, bcrypt.hashSync(PASSWORD, 4), name || email, firmId, role)).lastInsertRowid);
  return { id, email, role };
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

async function tprmClient(name, display = null) {
  const id = Number((await db.prepare(`INSERT INTO workspaces (firm_id,client_name,brand_display_name,frameworks,engagement_outcome)
    VALUES (?,?,?,'["iso27001"]','certification_support')`).run(firmId, name, display)).lastInsertRowid);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(id);
  for (const u of [consultant, senior]) await db.prepare('INSERT INTO workspace_members (workspace_id,user_id,role) VALUES (?,?,?)').run(id, u.id, u.role);
  return id;
}

const idIn = (location, pattern) => Number((String(location).match(pattern) || [])[1]);
const aBase = (ws, tp, a) => `/tprm/clients/${ws}/third-parties/${tp}/assessments/${a}`;
const assessmentRow = async id => db.prepare('SELECT * FROM tp_assessments WHERE id=?').get(id);

async function linked(ws, name) {
  const created = await client.post(`/tprm/clients/${ws}/third-parties`, { name, status: 'in_use' });
  const tp = idIn(created.location, /third-parties\/(\d+)/);
  assert.equal((await client.post(`/tprm/clients/${ws}/third-parties/${tp}/services`, { description: 'Hosted service' })).status, 302);
  const started = await consultant.session.post(`/tprm/clients/${ws}/third-parties/${tp}/assessments`, {});
  const a = idIn(started.location, /assessments\/(\d+)/);
  const svc = (await db.prepare('SELECT id FROM tp_services WHERE workspace_id=? AND third_party_id=?').all(ws, tp)).map(r => String(r.id));
  const body = { services: svc, intent: 'propose', row_version: String((await assessmentRow(a)).row_version) };
  for (const [q, x] of Object.entries(LOW)) body[`answers[${q}]`] = x;
  assert.equal((await consultant.session.post(`${aBase(ws, tp, a)}/scope`, body)).status, 302);
  assert.equal((await senior.session.post(`${aBase(ws, tp, a)}/confirm`, { row_version: String((await assessmentRow(a)).row_version) })).status, 302);
  const qb = `${aBase(ws, tp, a)}/questionnaire`;
  assert.equal((await consultant.session.post(qb, {})).status, 302);
  const q = await db.prepare('SELECT row_version FROM tp_questionnaires WHERE assessment_id=?').get(a);
  const res = await consultant.session.post(`${qb}/links`, { recipient_name: 'Priya Vendor', recipient_email: 'priya@supplier.example.net', row_version: String(q.row_version) });
  const url = (res.text.match(/value="([^"]*\/vendor\/q\/[A-Za-z0-9_-]+)"/) || [])[1];
  assert.ok(url, 'a link was made');
  return url.split('/vendor/q/')[1];
}

function vget(token, suffix = '') {
  return new Promise((resolve, reject) => {
    const server = env.app.listen(0, '127.0.0.1', () => {
      http.get({ hostname: '127.0.0.1', port: server.address().port, path: `/vendor/q/${token}${suffix}` }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => { server.close(); resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }); });
      }).on('error', err => { server.close(); reject(err); });
    });
  });
}

const blockOf = text => (text.match(/<div class="vq-welcome" data-vendor-welcome>([\s\S]*?)<\/div>/) || [])[1] || null;
const firmVersion = async () => String((await welcome.firmDefault(db, firmId)).version);
const clientVersion = async ws => String((await welcome.clientOwn(db, ws)).version);
const saveFirm = async (text, session = client) => session.post(`${FIRM_PAGE}/welcome`, { supplier_welcome: text, welcome_version: await firmVersion() });
const saveClient = async (ws, mode, text = '', session = client) => session.post(`/tprm/clients/${ws}/settings/welcome`,
  { welcome_mode: mode, supplier_welcome: text, welcome_version: await clientVersion(ws) });

test.before(async () => {
  env = await bootClient();
  client = env.client;
  db = require('../db').db;
  welcome = require('../lib/tprm/welcome');
  firmId = (await db.prepare('SELECT id FROM firms ORDER BY id LIMIT 1').get()).id;
  consultant = await makeUser('qafix-consultant@test.local', { name: 'Casey Consultant' });
  senior = await makeUser('qafix-senior@test.local', { role: 'senior_consultant', name: 'Sam Senior' });
  consultant.session = await signIn(consultant);
  senior.session = await signIn(senior);
});

test.after(async () => {
  for (const s of sessions) await s.close();
  if (client) await client.close();
});


function vreq(method, urlPath, { body = null, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const server = env.app.listen(0, '127.0.0.1', () => {
      const h = { ...headers };
      if (body != null && h['content-length'] == null) h['content-length'] = Buffer.byteLength(body);
      const req = http.request({ hostname: '127.0.0.1', port: server.address().port, method, path: urlPath, headers: h }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => { server.close(); resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8'), location: res.headers.location || null }); });
      });
      req.on('error', err => { server.close(); reject(err); });
      if (body != null) req.write(body);
      req.end();
    });
  });
}
const aftOf = text => (String(text).replace(/<form[^>]*data-vendor-sign-out[\s\S]*?<\/form>/g, '').match(/name="_aft" value="([^"]+)"/) || [])[1];
function multipart(fields, files = []) {
  const boundary = '----qafix' + crypto.randomBytes(8).toString('hex');
  const parts = [];
  for (const [k, v] of fields) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const f of files) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${f.field}"; filename="${f.filename}"\r\nContent-Type: ${f.type || 'text/plain'}\r\n\r\n`), Buffer.from(f.content), Buffer.from('\r\n'));
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
async function vpost(token, suffix, fields, files = [], from = '') {
  const aft = aftOf((await vreq('GET', `/vendor/q/${token}${from}`)).text);
  const form = multipart([['_aft', aft], ...fields], files);
  return await vreq('POST', `/vendor/q/${token}${suffix}`, { body: form.body, headers: form.headers });
}
const evidenceCount = async ws => Number((await db.prepare('SELECT count(*)::int AS n FROM tp_evidence WHERE workspace_id=?').get(ws)).n);
const css = () => fs.readFileSync(path.join(__dirname, '..', 'public', 'tprm-questionnaire.css'), 'utf8');

test('an empty file is refused on Your documents, on a question and in the spreadsheet upload, naming the file, and nothing is saved', async () => {
  const ws = await tprmClient('Empty File Client');
  const token = await linked(ws, 'Empty File Supplier');
  const shelf = await vpost(token, '/documents', [], [{ field: 'doc_file_1', filename: 'empty-qa.txt', content: '' }], '?view=documents');
  assert.equal(shelf.status, 400);
  assert.match(shelf.text, /Nothing was saved\. Correct the following:[\s\S]*empty-qa\.txt is empty\. Choose the file again\./);
  assert.doesNotMatch(shelf.text, /Your documents are added/);
  assert.equal(await evidenceCount(ws), 0);

  const two = await vpost(token, '/documents', [], [{ field: 'doc_file_1', filename: 'policy.txt', content: 'Our policy' }, { field: 'doc_file_2', filename: 'blank.txt', content: '' }], '?view=documents');
  assert.equal(two.status, 400, 'a valid file in the same submit follows the existing rule: nothing is saved');
  assert.match(two.text, /blank\.txt is empty/);
  assert.equal(await evidenceCount(ws), 0);

  const page = (await vreq('GET', `/vendor/q/${token}?s=1`)).text;
  const qid = (page.match(/data-vendor-next-unanswered="([A-Z]+-\d+)"/) || [])[1];
  assert.ok(qid);
  const onQuestion = await vpost(token, '/save', [['section', '1'], ['intent', 'save']], [{ field: `file__${qid}`, filename: 'nothing.pdf', content: '', type: 'application/pdf' }], '?s=1');
  assert.equal(onQuestion.status, 400);
  assert.match(onQuestion.text, /nothing\.pdf is empty\. Choose the file again/);
  assert.equal(await evidenceCount(ws), 0);

  const sheet = await vpost(token, '/spreadsheet', [], [{ field: 'sheet', filename: 'answers.xlsx', content: '', type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }]);
  assert.equal(sheet.status, 400);
  assert.match(sheet.text, /answers\.xlsx is empty\. Choose the file again\./);

  const ok = await vpost(token, '/documents', [], [{ field: 'doc_file_1', filename: 'policy.txt', content: 'Our policy' }], '?view=documents');
  assert.equal(ok.status, 303, 'a file with content is still added');
  assert.equal(await evidenceCount(ws), 1);
});

test('on a phone the header keeps Submit and the saved time, Excel stays at the foot, Next unanswered shows, and long titles wrap on a computer', async () => {
  const ws = await tprmClient('Phone Header Client');
  const token = await linked(ws, 'Phone Header Supplier');
  const page = (await vreq('GET', `/vendor/q/${token}?s=1`)).text;
  const toolbar = (page.match(/<div class="vq-band-actions" data-vendor-toolbar>[\s\S]*?<\/div>/) || [])[0];
  assert.match(toolbar, /^<div class="vq-band-actions" data-vendor-toolbar><span class="vq-band-saved" data-vendor-phone-saved><span data-vendor-last-saved-phone>Nothing saved yet<\/span><\/span>/);
  assert.match(toolbar, /data-vendor-toolbar-excel/);
  assert.match(toolbar, /data-vendor-toolbar-submit="not-ready">Submit<\/button>/);
  assert.match(page, /<p class="vq-phone-excel"><a href="\/vendor\/q\/[^"]+\/spreadsheet">Download as Excel<\/a><\/p>/);
  assert.match(page, /class="vq-btn vq-btn--sm vq-next-open"/);
  const sheet = css();
  const phone = sheet.slice(sheet.indexOf('@media (max-width: 900px)'));
  assert.match(phone, /\.vq-band-actions \{ display: flex; align-items: center; gap: 10px; \}/);
  assert.match(phone, /\.vq-c \.vq-band-actions \[data-vendor-toolbar-excel\] \{ display: none; \}/);
  assert.match(phone, /\.vq-c \.vq-band-saved \{ display: block;/);
  assert.match(phone, /\.vq-phone-excel \{ display: block;/);
  assert.match(phone, /\.vq-c \.vq-section \.vq-next-open \{ margin-left: auto; flex: none; \}/);
  assert.doesNotMatch(phone, /\.vq-next-open \{ display: none; \}/);
  assert.match(sheet, /^\.vq-band-saved \{ display: none; \}$/m, 'the copy in the band is for phones only');
  assert.match(sheet, /\.vq-c \.vq-menu-item > span:first-of-type \{ min-width: 0; overflow: hidden; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2;/);
  assert.match(sheet, /\.vq-c \.vq-menu-item, \.vq-c \.vq-menu-sub \.vq-menu-item \{[^}]*align-items: flex-start;[^}]*white-space: normal;/);
  assert.doesNotMatch(page, /data-vendor-section-link="[^"]*"[^>]*>\s*<span>\d+\./, 'no section numbers are added');
});

test('the spreadsheet and files wording, and no contract clauses for the supplier', async () => {
  const ws = await tprmClient('Wording Client');
  const token = await linked(ws, 'Wording Supplier');
  const start = (await vreq('GET', `/vendor/q/${token}`)).text;
  assert.match(start, /Leave an answer blank in the spreadsheet to keep the answer you already saved\./);
  assert.doesNotMatch(start, /Empty rows keep what is saved/);
  const files = fs.readFileSync(path.join(__dirname, '..', 'views', 'tprm_vendor_files.ejs'), 'utf8');
  assert.match(files, /You can delete a file until it is used on an answer\./);
  assert.doesNotMatch(files, /not used anywhere yet/);
  assert.doesNotMatch(start, /data-vendor-contract|[Cc]ontract clauses/);
  const review = (await vreq('GET', `/vendor/q/${token}?view=review`)).text;
  assert.doesNotMatch(review, /data-vendor-contract|[Cc]ontract clause/);
});
