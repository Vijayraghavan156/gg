'use strict';

process.env.EMAIL_DELIVERY_DISABLED = '0';
for (const name of ['RESEND_API_KEY', 'BREVO_API_KEY', 'GMAIL_USER', 'GMAIL_APP_PASSWORD', 'SES_REGION']) process.env[name] = '';
process.env.EMAIL_DEV_OUTBOX = require('node:path').join(require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'tprm-editor-outbox-')), 'outbox.log');

const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcrypt');
const { bootClient, makeClient } = require('./helpers');
const markup = require('../lib/tprm/email-markup');
const email = require('../lib/email');

const PASSWORD = 'tprm-email-editor-password-1234';
const KIND = 'vendor_reminder_7';
const BASE = `/tprm/settings/emails/${KIND}`;

let env;
let db;
let firmId;
let manager;
let consultant;
const sessions = [];

test.before(async () => {
  env = await bootClient();
  db = require('../db').db;
  firmId = (await db.prepare('SELECT id FROM firms ORDER BY id LIMIT 1').get()).id;
  manager = await makeUser('editor-manager@test.local', 'manager', 'Mina Manager');
  consultant = await makeUser('editor-consultant@test.local', 'consultant', 'Cyrus Consultant');
});

test.after(async () => {
  for (const s of sessions) await s.close();
  if (env && env.client) await env.client.close();
});

async function makeUser(address, role, name) {
  const id = Number((await db.prepare(`INSERT INTO users (email,password_hash,name,user_type,firm_id,firm_role,active)
    VALUES (?,?,?,'firm',?,?,1)`).run(address, bcrypt.hashSync(PASSWORD, 4), name, firmId, role)).lastInsertRowid);
  return { id, email: address, firm_role: role, name };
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

const toastOf = res => decodeURIComponent((String(res.location || '').match(/[?&]toast=([^&#]*)/) || [])[1] || '').replace(/\+/g, ' ');

test('markup: bold, italic, lists, links and details render safely; text keeps link addresses and list marks', () => {
  const src = 'Hello **{name}**, see *the guide* at [our page](https://firm.example/guide).\nSecond line <script>x</script>\n\n- First\n- Ask {contact}';
  const d = { toName: 'Priya', contact: { name: 'Kabir', email: 'kabir@firm.example' } };
  const html = markup.toHtmlBlocks(src, d).join('');
  assert.match(html, /<strong>Priya<\/strong>/);
  assert.match(html, /<em>the guide<\/em>/);
  assert.match(html, /<a href="https:\/\/firm\.example\/guide" style="[^"]*">our page<\/a>/);
  assert.match(html, /<br>Second line &lt;script&gt;x&lt;\/script&gt;/);
  assert.match(html, /<ul[^>]*><li[^>]*>First<\/li><li[^>]*>Ask Kabir at <a href="mailto:kabir@firm\.example"/);
  assert.doesNotMatch(html, /<script>/);
  const text = markup.toText(src, d);
  assert.match(text, /our page \(https:\/\/firm\.example\/guide\)/);
  assert.match(text, /^- First$/m);
  assert.match(text, /^- Ask Kabir at kabir@firm\.example$/m);
  assert.match(markup.toHtmlBlocks('*a **b** c*', {}).join(''), /<em>a <strong>b<\/strong> c<\/em>/);
});

test('markup: unsafe links and details the email cannot fill are refused with a plain reason', () => {
  const allowed = ['name', 'client'];
  const errs = markup.problems('[click](javascript:alert(1)) and [mail](mailto:nobody) and {due} and {client}', allowed, 'Opening words');
  assert.equal(errs.length, 3);
  assert.match(errs.join(' '), /"javascript:alert\(1" must start with https:\/\/ or be mailto:/);
  assert.match(errs.join(' '), /"mailto:nobody" must start with https:\/\//);
  assert.match(errs.join(' '), /Opening words: \{due\} is not something this email can fill in\. Use \{name\}, \{client\}\./);
  assert.deepEqual(markup.problems('[ok](https://a.example) {name}', allowed, 'x'), []);
  const html = markup.toHtmlBlocks('[click](javascript:alert(1))', {}).join('');
  assert.doesNotMatch(html, /href/);
});

test('markup: plain wording saved before the editor keeps its asterisks and dashes as written', () => {
  const plain = 'Use *.pdf files [max 5].\n- not a list';
  const src = markup.fromPlain(plain);
  assert.equal(markup.toText(src, {}), plain);
  assert.doesNotMatch(markup.toHtmlBlocks(src, {}).join(''), /<em>|<ul/);
  assert.match(markup.editorHtml(src), /Use \*\.pdf files \[max 5\]\./);
});

test('wording saved in the simple form renders exactly as before', () => {
  const d = { toName: 'Priya', firmName: 'Firm', clientName: 'Bank', thirdPartyName: 'Lumen', until: '22 Dec 2026', sentDay: '1 Dec 2026', url: 'https://app.example/x' };
  const plain = email.renderTprmEmail(KIND, d, { subject: 'Hi {client}', opening: 'Keep **this** literal.\n\nSecond.' });
  assert.match(plain.html, /Keep \*\*this\*\* literal\./);
  assert.match(plain.text, /Keep \*\*this\*\* literal\.\n\nSecond\./);
  assert.equal((plain.text.match(/Your security questionnaire for Bank/g) || []).length, 1, 'the heading appears once in the plain text');
  assert.equal(plain.subject, 'Hi Bank');
  const rich = email.renderTprmEmail(KIND, d, { subject: 'Hi {client}', opening: 'Keep **this** bold.', format: 'rich' });
  assert.match(rich.html, /Keep <strong>this<\/strong> bold\./);
  assert.match(rich.text, /Keep this bold\./);
  assert.match(rich.text, /https:\/\/app\.example\/x/);
});

test('the live preview shows unsaved changes as the email, as plain text, or as a copy; anyone who can see emails can preview', async () => {
  const m = await sessionFor(manager);
  const html = await m.post(`${BASE}/preview`, { 'subject[v0]': 'Draft for {client}', 'new_block[text]': 'Write to {contact}.\n\n- Item A', days: '7', min_open_on: '1', min_open: '8', letterhead: '1', button_on: '1' });
  assert.equal(html.status, 200);
  assert.match(String(html.headers['content-security-policy']), /sandbox/);
  assert.match(html.text, /Write to Kabir Mehta at <a href="mailto:kabir@firm\.example"/);
  const text = await m.post(`${BASE}/preview`, { 'subject[v0]': 'Draft for {client}', 'new_block[text]': 'See [the guide](https://firm.example/g).', days: '7', min_open_on: '1', min_open: '8', letterhead: '1', button_on: '1', as: 'text' });
  assert.match(text.text, /Subject: Draft for Konkan Coastal Bank/);
  assert.match(text.text, /See the guide \(https:\/\/firm\.example\/g\)\./);
  const bad = await m.post(`${BASE}/preview`, { 'new_block[text]': '[x](javascript:alert(1))', days: '7' });
  assert.equal(bad.status, 200);
  assert.match(bad.text, /Fix these before the preview can show/);
  assert.doesNotMatch(bad.text, /href="javascript/);
  const c = await sessionFor(consultant);
  assert.equal((await c.post(`${BASE}/preview`, { days: '7' })).status, 200, 'anyone who can see the emails can preview');
});

test('send me a test email: goes only to the manager, with the example details, and keeps the unsaved changes', async () => {
  const m = await sessionFor(manager);
  const before = (await db.prepare('SELECT COUNT(*)::int AS n FROM tp_events').get()).n;
  const res = await m.post(`${BASE}/edit`, { intent: 'test', 'subject[v0]': 'Test me {client}', 'new_block[text]': 'Unsaved **words** with [a link](https://firm.example/t).', days: '7', min_open_on: '1', min_open: '8', letterhead: '1', button_on: '1' });
  assert.equal(res.status, 200);
  assert.match(res.text, /data-tprm-email-notice[^>]*>Test email sent to editor-manager@test\.local/);
  assert.match(res.text, /name="subject\[v0\]" value="Test me \{client\}"/);
  const sent = await db.prepare(`SELECT to_email, subject, body_html, body_text FROM email_outbox WHERE related_type = ? ORDER BY id DESC LIMIT 1`).get(`tprm_test:${KIND}`);
  assert.equal(sent.to_email, manager.email);
  assert.match(sent.subject, /^Test: Test me /);
  assert.match(sent.body_html, /Unsaved <strong>words<\/strong>/);
  assert.match(sent.body_text, /a link \(https:\/\/firm\.example\/t\)/);
  assert.equal((await db.prepare('SELECT COUNT(*)::int AS n FROM tp_events').get()).n, before, 'no assessment history is written');
  const saved = await db.prepare('SELECT config FROM tp_email_templates WHERE firm_id = ? AND kind = ?').get(firmId, KIND);
  assert.ok(!saved, 'a test does not save');
});

test('the invitation uses the formatted wording, with {due} and {contact}', async () => {
  const tpl = require('../lib/tprm/email-templates');
  assert.deepEqual(await tpl.fieldsFor('vendor_invitation'), ['name', 'client', 'supplier', 'firm', 'due', 'contact']);
  const m = await tpl.preview('vendor_invitation', { format: 'rich', opening: 'Please reply by **{due}** to {contact}.', closing: '- Bring your SOC 2 report' }, 'Acme Advisory');
  assert.match(m.html, /Please reply by <strong>22 Dec 2026<\/strong> to Kabir Mehta at <a href="mailto:kabir@firm\.example"/);
  assert.match(m.html, /<li[^>]*>Bring your SOC 2 report<\/li>/);
  assert.match(m.text, /^- Bring your SOC 2 report$/m);
});

test('{contact} falls back to the firm name when no reviewer can be named', () => {
  const d = { toName: 'Priya', firmName: 'Firm LLP', clientName: 'Bank', thirdPartyName: 'Lumen', until: '22 Dec 2026', sentDay: '1 Dec 2026', url: 'https://app.example/x', contact: null };
  const m = email.renderTprmEmail(KIND, d, { format: 'rich', opening: 'Questions? Write to {contact}.' });
  assert.match(m.html, /Questions\? Write to Firm LLP\./);
  assert.match(m.text, /Questions\? Write to Firm LLP\./);
  assert.match(markup.toText('Write to {contact}.', {}), /Write to us\./);
});

test('wording saved before the editor existed becomes the first version, so it can be put back', async () => {
  const kind = 'vendor_receipt';
  await db.prepare(`INSERT INTO tp_email_templates (firm_id, kind, subject, opening, updated_by) VALUES (?, ?, ?, ?, ?)`).run(firmId, kind, 'Old subject', 'Old *plain* words', manager.id);
  const m = await sessionFor(manager);
  const page = await m.get(`/tprm/settings/emails/${kind}/edit`);
  assert.match(page.text, /<textarea[^>]*>Old \\\*plain\\\* words<\/textarea>/, 'old asterisks stay literal in the editor');
  assert.match(page.text, /name="subject\[v0\]" value="Old subject"/);
  const rv = (await db.prepare('SELECT row_version FROM tp_email_templates WHERE firm_id = ? AND kind = ?').get(firmId, kind)).row_version;
  const body = { intent: 'save', row_version: String(rv), 'subject[v0]': 'New subject', letterhead: '1' };
  for (const [i, x] of require('../lib/tprm/email-standard').standardWording(kind).blocks.entries()) {
    body[`block[b${i}][type]`] = x.type;
    if (x.text) body[`block[b${i}][text]`] = x.text;
    if (x.when) body[`block[b${i}][when]`] = x.when;
    if (x.otherwise) body[`block[b${i}][otherwise]`] = '1';
  }
  body['small[v0]'] = 'You do not need to do anything else.';
  const res = await m.post(`/tprm/settings/emails/${kind}/edit`, body);
  assert.equal(res.status, 302, toastOf(res));
  const versions = await db.prepare('SELECT id, subject, format, config FROM tp_email_template_versions WHERE firm_id = ? AND kind = ? ORDER BY id').all(firmId, kind);
  assert.deepEqual(versions.map(v => v.subject), ['Old subject', null]);
  assert.equal(versions[1].config.wording.subject[0].text, 'New subject');
  const back = await m.post(`/tprm/settings/emails/${kind}/versions/${versions[0].id}/restore`, {});
  assert.match(toastOf(back), /put back/);
  const row = await db.prepare('SELECT subject, opening, format, config FROM tp_email_templates WHERE firm_id = ? AND kind = ?').get(firmId, kind);
  assert.deepEqual([row.subject, row.opening, row.format, row.config], ['Old subject', 'Old *plain* words', 'plain', null]);
  assert.match((await m.get(`/tprm/settings/emails/${kind}/preview`)).text, /Old \*plain\* words/);
  await db.prepare('DELETE FROM tp_email_templates WHERE firm_id = ? AND kind = ?').run(firmId, kind);
});

test('the migration copies wording saved earlier into the versions list', async () => {
  const kind = 'vendor_overdue';
  await db.prepare(`INSERT INTO tp_email_templates (firm_id, kind, subject, updated_by) VALUES (?, ?, ?, ?)`).run(firmId, kind, 'Before the editor', manager.id);
  await db.prepare(`INSERT INTO tp_email_templates (firm_id, kind, subject, updated_by) VALUES (?, ?, ?, ?)`).run(firmId, 'consultant_submitted', 'Team only', manager.id);
  const sql = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'migrations', '146_tprm_email_editor.sql'), 'utf8');
  await db.exec(sql.slice(sql.indexOf('INSERT INTO tp_email_template_versions')));
  await db.exec(sql.slice(sql.indexOf('INSERT INTO tp_email_template_versions')));
  const rows = await db.prepare('SELECT kind, subject FROM tp_email_template_versions WHERE firm_id = ? AND kind IN (?, ?)').all(firmId, kind, 'consultant_submitted');
  assert.deepEqual(rows.map(r => [r.kind, r.subject]), [[kind, 'Before the editor']], 'once, and not for team emails');
});

test('migration 189 gives team emails saved earlier a first version too, once', async () => {
  await db.prepare(`DELETE FROM tp_email_template_versions WHERE firm_id = ? AND kind = 'consultant_client_decided'`).run(firmId);
  await db.prepare(`INSERT INTO tp_email_templates (firm_id, kind, subject, updated_by) VALUES (?, 'consultant_client_decided', 'Team words', ?)`).run(firmId, manager.id);
  const sql = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'migrations', '189_tprm_email_rules.sql'), 'utf8');
  await db.exec(sql);
  await db.exec(sql);
  const rows = await db.prepare(`SELECT subject FROM tp_email_template_versions WHERE firm_id = ? AND kind = 'consultant_client_decided'`).all(firmId);
  assert.deepEqual(rows.map(r => r.subject), ['Team words']);
  await db.prepare(`DELETE FROM tp_email_templates WHERE firm_id = ? AND kind = 'consultant_client_decided'`).run(firmId);
});
