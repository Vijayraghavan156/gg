'use strict';

for (const name of ['RESEND_API_KEY', 'BREVO_API_KEY', 'GMAIL_USER', 'GMAIL_APP_PASSWORD', 'SES_REGION']) process.env[name] = '';
process.env.EMAIL_DEV_OUTBOX = require('node:path').join(require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'tprm-welcome-outbox-')), 'outbox.log');

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const bcrypt = require('bcrypt');
const { bootClient, makeClient } = require('./helpers');

const PASSWORD = 'tprm-welcome-tests-password-1234';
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
  consultant = await makeUser('welcome-consultant@test.local', { name: 'Casey Consultant' });
  senior = await makeUser('welcome-senior@test.local', { role: 'senior_consultant', name: 'Sam Senior' });
  consultant.session = await signIn(consultant);
  senior.session = await signIn(senior);
});

test.after(async () => {
  for (const s of sessions) await s.close();
  if (client) await client.close();
});

test('the message is split into paragraphs and lists, names are filled in, and a long one folds after about four lines', () => {
  const parts = { lead: welcome.blocks('Dear supplier of {client},\n\n{firm} runs this review.\n- your ISO certificate\n- your pen test\n\n\nThanks.\nThe team', { client: 'Acme <Bank>', firm: 'Rao & Co' }) };
  assert.deepEqual(parts.lead, [
    { list: false, lines: ['Dear supplier of Acme <Bank>,'] },
    { list: false, lines: ['Rao & Co runs this review.'] },
    { list: true, lines: ['your ISO certificate', 'your pen test'] },
    { list: false, lines: ['Thanks.', 'The team'] },
  ]);
  assert.deepEqual(welcome.render('Hello {client}.\n- one\n- two', { client: 'Acme' }), { lead: [{ list: false, lines: ['Hello Acme.'] }, { list: true, lines: ['one', 'two'] }], more: [] }, 'short enough to show whole');
  const seven = welcome.render('a\nb\nc\nd\ne\nf\ng', {});
  assert.deepEqual([seven.lead[0].lines, seven.more[0].lines], [['a', 'b', 'c', 'd'], ['e', 'f', 'g']], 'four lines, then Show more');
  assert.equal(welcome.render('', {}), null);
  assert.equal(welcome.render('  \n\n ', {}), null);
  const long = welcome.render(`${'First sentence of a long welcome. '.repeat(6)}\n\n${'Second paragraph line. '.repeat(10)}\n- one\n- two`, { client: 'X', firm: 'Y' });
  assert.ok(long.lead.length >= 1 && long.more.length >= 1, 'folded');
  const leadChars = long.lead.reduce((n, b) => n + b.lines.join('').length, 0);
  assert.ok(leadChars <= 4 * 80, 'about four lines show before Show more');
  assert.deepEqual(welcome.validate('x'.repeat(2001)).errors, ['The welcome message must be 2,000 characters or fewer. It has 2,001.']);
  assert.deepEqual(welcome.validate('Hello {supplier}').errors, ['The welcome message can only use {client} and {firm} in curly brackets.']);
  assert.equal(welcome.validate('  Hi\r\n\r\n\r\n\r\nthere \u0007 ').text, 'Hi\n\nthere');
});

test('no message shows on the Overview until one is written', async () => {
  const ws = await tprmClient('Quiet Client');
  const token = await linked(ws, 'Quiet Supplier');
  const page = await vget(token);
  assert.equal(page.status, 200);
  assert.match(page.text, /data-vendor-start-page/);
  assert.doesNotMatch(page.text, /data-vendor-welcome/);
});

test('the firm default shows on the Overview, escaped, with the client and firm names, folded without JavaScript', async () => {
  const ws = await tprmClient('Willow Holdings', 'Willow');
  const token = await linked(ws, 'Firm Default Supplier');
  const firmName = (await require('../lib/tprm/vendor-portal').firmBrand(db, firmId)).name;
  const text = 'Dear supplier of {client},\n\n{firm} runs this review for us. Please have ready:\n- your <b>ISO</b> certificate\n- the "latest" pen test & fixes\n\n'
    + 'We read every answer. '.repeat(20);
  const saved = await saveFirm(text);
  assert.equal(saved.status, 302);
  assert.match(String(saved.location), /letterhead\?toast=Welcome%20message%20saved#welcome/);
  const page = await vget(token);
  const block = blockOf(page.text) || (page.text.match(/<div class="vq-welcome" data-vendor-welcome>[\s\S]*?<\/details><\/div>/) || [])[0];
  assert.ok(block, 'the message shows');
  assert.match(page.text, /data-vendor-welcome><p>Dear supplier of Willow,<\/p>/);
  assert.match(page.text, new RegExp(`<p>${firmName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} runs this review for us\\. Please have ready:</p>`));
  assert.match(page.text, /<ul><li>your &lt;b&gt;ISO&lt;\/b&gt; certificate<\/li><li>the &quot;latest&quot; pen test &amp; fixes<\/li><\/ul>/);
  assert.match(page.text, /<details class="vq-welcome-more" data-welcome-more><summary class="vq-welcome-toggle"><span class="vq-welcome-show">Show more<\/span><span class="vq-welcome-hide">Show less<\/span><\/summary><p>We read every answer\./);
  assert.ok(page.text.indexOf('data-vendor-welcome') < page.text.indexOf('data-vendor-start-count'), 'before the overview content');
  assert.ok(page.text.indexOf('id="start-title"') < page.text.indexOf('data-vendor-welcome'), 'under the Overview heading');
  assert.doesNotMatch((await vget(token, '?s=1')).text, /data-vendor-welcome/, 'only on the Overview');

  const settings = await client.get(FIRM_PAGE);
  assert.equal(settings.status, 200);
  assert.match(settings.text, /<h2>Supplier welcome message<\/h2>/);
  assert.match(settings.text, /<textarea class="input tprm-welcome-text" id="welcome-text" name="supplier_welcome" rows="7" maxlength="2000"/);
  assert.match(settings.text, /\{client\} is the client's name and \{firm\} is /);
  assert.match(settings.text, /data-tprm-welcome-preview><p>Dear supplier of Example Client Ltd,<\/p>/, 'a saved preview without JavaScript');
  assert.match(settings.text, /data-tprm-welcome-changed>Last saved/);
  const logged = await db.prepare(`SELECT details FROM audit_log WHERE action='tprm_supplier_welcome_changed' ORDER BY id DESC LIMIT 1`).get();
  assert.ok(logged, 'the change is in the audit log');
});

test('a client message wins over the firm default, and clearing it or choosing the default falls back', async () => {
  const ws = await tprmClient('Birch Partners');
  const token = await linked(ws, 'Override Supplier');
  assert.equal((await saveFirm('Firm says hello to {client}.')).status, 302);
  assert.match((await vget(token)).text, /data-vendor-welcome><p>Firm says hello to Birch Partners\.<\/p><\/div>/);

  let settings = await client.get(`/tprm/clients/${ws}/settings`);
  assert.equal(settings.status, 200);
  assert.match(settings.text, /data-tprm-welcome-client="firm"/);
  assert.match(settings.text, /value="default" checked data-tprm-welcome-mode="default"> Use the firm's default message/);
  assert.match(settings.text, /data-tprm-welcome-firm-text><p>Firm says hello to Birch Partners\.<\/p>/, 'the default is shown');
  assert.match(settings.text, /> Write a message for this client<\/label>/);

  assert.equal((await saveClient(ws, 'own', 'Birch asks {firm} suppliers to answer by Friday.')).status, 302);
  assert.match((await vget(token)).text, /data-vendor-welcome><p>Birch asks .+ suppliers to answer by Friday\.<\/p><\/div>/);
  settings = await client.get(`/tprm/clients/${ws}/settings`);
  assert.match(settings.text, /data-tprm-welcome-client="client"/);
  assert.match(settings.text, /value="own" checked data-tprm-welcome-mode="own"/);
  assert.match(settings.text, /data-tprm-welcome-preview="client"><p>Birch asks/);
  assert.ok(await db.prepare(`SELECT 1 FROM audit_log WHERE action='tprm_client_welcome_changed' AND workspace_id=?`).get(ws));

  const other = await tprmClient('Cedar Group');
  const otherToken = await linked(other, 'Other Supplier');
  assert.match((await vget(otherToken)).text, /<p>Firm says hello to Cedar Group\.<\/p>/, 'other clients keep the firm default');

  assert.equal((await saveClient(ws, 'own', '   ')).status, 302);
  assert.match((await vget(token)).text, /<p>Firm says hello to Birch Partners\.<\/p>/, 'an empty message falls back to the firm default');
  assert.equal((await saveClient(ws, 'own', 'Back again')).status, 302);
  assert.equal((await saveClient(ws, 'default', 'Back again')).status, 302);
  assert.match((await vget(token)).text, /<p>Firm says hello to Birch Partners\.<\/p>/, 'choosing the default drops the client message');
  assert.equal((await welcome.clientOwn(db, ws)).text, null);

  assert.equal((await saveFirm('')).status, 302);
  assert.doesNotMatch((await vget(token)).text, /data-vendor-welcome/, 'no message at all when neither is written');
});

test('limits, placeholders, permissions and stale forms are checked, and nothing is saved', async () => {
  const ws = await tprmClient('Limits Client');
  const before = await welcome.firmDefault(db, firmId);
  const long = await saveFirm('x'.repeat(2001));
  assert.equal(long.status, 400);
  assert.match(long.text, /The welcome message must be 2,000 characters or fewer\. It has 2,001\./);
  assert.match(long.text, /name="supplier_welcome"[^>]*aria-invalid="true"/);
  const odd = await saveClient(ws, 'own', 'Hello {supplier}');
  assert.equal(odd.status, 400);
  assert.match(odd.text, /can only use \{client\} and \{firm\}/);
  assert.match(odd.text, /Hello \{supplier\}<\/textarea>/, 'the typed text is kept');
  assert.equal((await welcome.firmDefault(db, firmId)).text, before.text);
  assert.equal((await welcome.clientOwn(db, ws)).text, null);

  const exact = await saveClient(ws, 'own', 'y'.repeat(2000));
  assert.equal(exact.status, 302, '2,000 characters is allowed');

  const stale = await client.post(`/tprm/clients/${ws}/settings/welcome`, { welcome_mode: 'own', supplier_welcome: 'Late edit', welcome_version: '1' });
  assert.equal(stale.status, 409);
  assert.match(stale.text, /Someone else changed this welcome message/);
  const staleFirm = await client.post(`${FIRM_PAGE}/welcome`, { supplier_welcome: 'Late edit', welcome_version: '999' });
  assert.equal(staleFirm.status, 409);

  const denied = await consultant.session.post(`${FIRM_PAGE}/welcome`, { supplier_welcome: 'Not mine', welcome_version: await firmVersion() });
  assert.equal(denied.status, 403);
  const deniedClient = await consultant.session.post(`/tprm/clients/${ws}/settings/welcome`, { welcome_mode: 'own', supplier_welcome: 'Not mine', welcome_version: await clientVersion(ws) });
  assert.ok([403, 404].includes(deniedClient.status), `got ${deniedClient.status}`);
  assert.equal((await welcome.clientOwn(db, ws)).text, 'y'.repeat(2000));
  assert.notEqual((await welcome.firmDefault(db, firmId)).text, 'Not mine');
});

test('the settings forms and the supplier fold work without JavaScript', async () => {
  const ws = await tprmClient('No Script Client');
  const page = await client.get(`/tprm/clients/${ws}/settings`);
  const form = (page.text.match(/<form method="POST" action="\/tprm\/clients\/\d+\/settings\/welcome"[\s\S]*?<\/form>/) || [])[0];
  assert.ok(form, 'a plain POST form');
  assert.match(form, /type="radio" name="welcome_mode" value="default"/);
  assert.match(form, /type="radio" name="welcome_mode" value="own"/);
  assert.match(form, /<button class="btn btn-primary btn-sm" type="submit" data-tprm-welcome-save>/);
  assert.match(form, /<div data-tprm-welcome-live hidden><\/div>/, 'the live preview only appears with JavaScript');
  const firm = await client.get(FIRM_PAGE);
  assert.match(firm.text, /<form method="POST" action="\/tprm\/settings\/letterhead\/welcome" class="panel-pad tpu-form" data-tprm-welcome-form>/);
});

test('the supplier section list stays in view on a computer and scrolls to the current section', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const ws = await tprmClient('Sticky List Client');
  const token = await linked(ws, 'Sticky List Supplier');
  const page = (await vget(token, '?s=2')).text;
  assert.match(page, /<aside class="vq-side" aria-label="Portal menu" data-vq-side-scroll>/);
  const side = (page.match(/<aside class="vq-side"[\s\S]*?<\/aside>/) || [])[0];
  assert.match(side, /class="vq-menu-item is-current"[^>]*aria-current="page"/, 'the current section is marked');
  assert.ok(side.indexOf('Back to your questionnaires') === -1 || side.indexOf('Back to your questionnaires') < side.indexOf('is-current'), 'the back link stays first');
  assert.match(page, /<script src="\/tprm-vendor\.js" defer><\/script>/);
  assert.match(page, /<details class="vq-picker">/, 'the phone picker is unchanged');
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'tprm-questionnaire.css'), 'utf8');
  assert.match(css, /\.vq-c \.vq-side \{ position: sticky; top: 16px;[^}]*max-height: calc\(100vh - 32px - 69px\); overflow-x: hidden; overflow-y: auto;/);
  assert.match(css, /\.vq-c:not\(:has\(\.vq-footbar\)\) \.vq-side \{ max-height: calc\(100vh - 32px\); \}/);
  assert.match(css, /@media \(max-width: 900px\) \{[\s\S]*?\.vq-c \.vq-side \{ display: none; \}/, 'phones keep the top picker');
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'tprm-vendor.js'), 'utf8');
  assert.match(js, /querySelector\('\[data-vq-side-scroll\]'\)/);
  assert.match(js, /side\.scrollTop = /, 'the list scrolls, not the page');
  const reveal = js.slice(js.indexOf('function revealCurrent'), js.indexOf('revealCurrent();'));
  assert.doesNotMatch(reveal, /window\.scroll|scrollIntoView|scrollTo\(/, 'the page scroll is left alone');
});
