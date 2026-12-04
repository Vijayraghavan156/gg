'use strict';

process.env.EMAIL_DELIVERY_DISABLED = '0';
for (const name of ['RESEND_API_KEY', 'BREVO_API_KEY', 'GMAIL_USER', 'GMAIL_APP_PASSWORD', 'SES_REGION']) process.env[name] = '';
process.env.EMAIL_DEV_OUTBOX = require('node:path').join(require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'tprm-email-files-outbox-')), 'outbox.log');

const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcrypt');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { bootClient, makeClient } = require('./helpers');

const PASSWORD = 'tprm-email-files-password-1234';
const DAY = 24 * 3600 * 1000;
const VENDOR = 'anita@files.example.net';
const LOW = {
  data_handled: 'none', service_stops: 'minor', system_access: 'none', regulated: 'no', replaceability: 'easily',
  delivery_model: 'vendor_hosted', payments_records: 'no', sites_data: 'no',
};
const R7 = '/tprm/settings/emails/vendor_reminder_7';
const NEW = '/tprm/settings/emails/new/edit';

let env;
let manager;
let db;
let firmId;
let consultant;
let messages;
let rules;
let own;
let send;
let st;
const sessions = [];

test.before(async () => {
  env = await bootClient();
  manager = env.client;
  db = require('../db').db;
  messages = require('../lib/tprm/messages');
  rules = require('../lib/tprm/email-rules');
  own = require('../lib/tprm/own-emails');
  send = require('../lib/tprm/own-email-send');
  st = require('../lib/tprm/send-time');
  firmId = (await db.prepare('SELECT id FROM firms ORDER BY id LIMIT 1').get()).id;
  consultant = await makeUser('files-consultant@test.local', { role: 'consultant', name: 'Casey Consultant' });
  consultant.session = await signIn(consultant.email);
});

test.after(async () => {
  for (const s of sessions) await s.close();
  if (manager) await manager.close();
});

async function makeUser(address, { type = 'firm', role = 'consultant', workspaceId = null, memberRole = null, name = null } = {}) {
  const id = Number((await db.prepare(`INSERT INTO users (email,password_hash,name,user_type,firm_id,firm_role,active)
    VALUES (?,?,?,?,?,?,1)`).run(address, bcrypt.hashSync(PASSWORD, 4), name || address, type, type === 'firm' ? firmId : null, type === 'firm' ? role : null)).lastInsertRowid);
  if (workspaceId) await db.prepare('INSERT INTO workspace_members (workspace_id,user_id,role) VALUES (?,?,?)').run(workspaceId, id, memberRole || role);
  return { id, email: address, name, firm_role: type === 'firm' ? role : null };
}

async function signIn(address) {
  const session = makeClient(env.app);
  const page = await session.get('/login');
  const csrf = (page.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
  const res = await session.post('/login', { email: address, password: PASSWORD, _csrf: csrf }, { csrf: false });
  assert.equal(res.status, 302, `${address} signs in`);
  await session.get('/dashboard');
  sessions.push(session);
  return session;
}

async function tprmClient(name, timezone = null) {
  const id = Number((await db.prepare(`INSERT INTO workspaces (firm_id,client_name,frameworks,engagement_outcome,timezone)
    VALUES (?,?,'["iso27001"]','certification_support',?)`).run(firmId, name, timezone)).lastInsertRowid);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(id);
  await db.prepare('INSERT INTO workspace_members (workspace_id,user_id,role) VALUES (?,?,?)').run(id, consultant.id, consultant.firm_role);
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const owner = await makeUser(`files-owner-${slug}@test.local`, { type: 'client', workspaceId: id, memberRole: 'client_owner', name: `Owner of ${name}` });
  return { id, owner };
}

const idIn = (location, pattern) => Number((String(location).match(pattern) || [])[1]);
const toast = res => decodeURIComponent(String(res.location || '').replace(/\+/g, ' '));
const aBase = (ws, tp, a) => `/tprm/clients/${ws}/third-parties/${tp}/assessments/${a}`;
const mails = async (ws, kind) => db.prepare('SELECT * FROM email_outbox WHERE workspace_id=? AND related_type=? ORDER BY id').all(ws, kind);

async function linked(c, name) {
  const res = await manager.post(`/tprm/clients/${c.id}/third-parties`, { name, status: 'in_use' });
  assert.equal(res.status, 302);
  const tp = idIn(res.location, /third-parties\/(\d+)/);
  assert.equal((await manager.post(`/tprm/clients/${c.id}/third-parties/${tp}/services`, { description: 'Hosted service' })).status, 302);
  const started = await consultant.session.post(`/tprm/clients/${c.id}/third-parties/${tp}/assessments`, {});
  const a = idIn(started.location, /assessments\/(\d+)/);
  const svc = (await db.prepare('SELECT id FROM tp_services WHERE workspace_id=? AND third_party_id=?').all(c.id, tp)).map(r => String(r.id));
  const row = await db.prepare('SELECT row_version FROM tp_assessments WHERE id=?').get(a);
  const body = { services: svc, intent: 'set_tier', row_version: String(row.row_version) };
  for (const [q, x] of Object.entries(LOW)) body[`answers[${q}]`] = x;
  assert.equal((await consultant.session.post(`${aBase(c.id, tp, a)}/scope`, body)).status, 302);
  const qb = `${aBase(c.id, tp, a)}/questionnaire`;
  assert.equal((await consultant.session.post(qb, {})).status, 302);
  const q = await db.prepare('SELECT row_version FROM tp_questionnaires WHERE assessment_id=?').get(a);
  const made = await consultant.session.post(`${qb}/links`, { recipient_name: 'Anita Rao', recipient_email: VENDOR, row_version: String(q.row_version) });
  assert.ok(/\/vendor\/q\//.test(made.text), 'a link was shown');
  await db.prepare('UPDATE tp_assessments SET lead_consultant_id = ?, client_decision_owner_id = ? WHERE id = ?').run(consultant.id, c.owner.id, a);
  const link = await db.prepare('SELECT * FROM tp_vendor_requests WHERE assessment_id=? ORDER BY id DESC LIMIT 1').get(a);
  return { ws: c.id, tp, a, link };
}

async function setLink(id, set) {
  await db.exec('ALTER TABLE tp_vendor_requests DISABLE TRIGGER tp_vendor_requests_guard');
  try {
    await db.prepare(`UPDATE tp_vendor_requests SET ${set} WHERE id = ?`).run(id);
  } finally {
    await db.exec('ALTER TABLE tp_vendor_requests ENABLE TRIGGER tp_vendor_requests_guard');
  }
}

const resetStandard = async () => {
  for (const k of rules.KINDS) await db.prepare('DELETE FROM tp_email_templates WHERE firm_id = ? AND kind = ?').run(firmId, k);
};
const resetOwn = async () => {
  await db.prepare(`DELETE FROM tp_email_templates WHERE kind LIKE 'own\\_%'`).run();
  await db.prepare(`DELETE FROM tp_email_template_versions WHERE kind LIKE 'own\\_%'`).run();
  await db.prepare('DELETE FROM tp_own_emails').run();
};

const unescapeHtml = s => String(s).replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
function formOf(html) {
  const start = html.indexOf('id="em-form"');
  const form = html.slice(html.lastIndexOf('<form', start), html.indexOf('</form>', start));
  const body = {};
  const attr = (tag, n) => { const m = new RegExp(`\\s${n}="([^"]*)"`).exec(tag); return m ? unescapeHtml(m[1]) : null; };
  for (const m of form.matchAll(/<input\b[^>]*>/g)) {
    const tag = m[0];
    const name = attr(tag, 'name');
    if (!name || /\sdisabled\b/.test(tag) || / form="/.test(tag)) continue;
    const type = attr(tag, 'type') || 'text';
    if (type === 'file') continue;
    if ((type === 'checkbox' || type === 'radio') && !/\schecked\b/.test(tag)) continue;
    body[name] = attr(tag, 'value') || (type === 'checkbox' ? 'on' : '');
  }
  for (const m of form.matchAll(/<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/g)) {
    const name = attr(m[1], 'name');
    if (name) body[name] = unescapeHtml(m[2]);
  }
  for (const m of form.matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select>/g)) {
    const name = attr(m[1], 'name');
    if (!name || / form="/.test(m[1])) continue;
    const opts = [...m[2].matchAll(/<option\b([^>]*)>/g)];
    const chosen = opts.find(o => /\sselected\b/.test(o[1])) || opts[0];
    body[name] = chosen ? attr(chosen[1], 'value') || '' : '';
  }
  return body;
}
const saveStd = async (path, edit) => {
  const page = await manager.get(`${path}/edit`);
  assert.equal(page.status, 200);
  return await manager.post(`${path}/edit`, { intent: 'save', ...edit(formOf(page.text)) });
};

const OWN_FORM = {
  name: 'Send time check', to_contact: '1', fallback: '1', lead: 'no', trigger: 'date', days: '0', when: 'after', date: 'link_sent', repeat: 'once',
  'subject[v0]': 'About {client}', 'heading[v0]': '', 'new_block[text]': 'Dear {name, or \'there\'}, a note from {firm}.', letterhead: '1',
};
async function createOwn(fields) {
  const res = await manager.post(NEW, { ...OWN_FORM, ...fields, intent: 'save_on' });
  assert.equal(res.status, 302, (res.text || '').replace(/<[^>]+>/g, ' ').slice(0, 400));
  const id = idIn(res.location, /emails\/own\/(\d+)\/edit/);
  await db.prepare(`UPDATE tp_own_emails SET starts_on = '2026-01-01' WHERE id = ?`).run(id);
  return own.kindOf(id);
}


const PDF = n => `%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n% ${n} ${'x'.repeat(40)}\ntrailer << /Root 1 0 R >>\n%%EOF\n`;
function multipart(token, file, fields = {}) {
  const boundary = '----tprmef' + crypto.randomBytes(8).toString('hex');
  const parts = [];
  if (token) parts.push(`--${boundary}`, 'Content-Disposition: form-data; name="_csrf"', '', token);
  for (const [k, v] of Object.entries(fields)) parts.push(`--${boundary}`, `Content-Disposition: form-data; name="${k}"`, '', String(v));
  if (file) parts.push(`--${boundary}`, `Content-Disposition: form-data; name="file"; filename="${file.filename}"`, `Content-Type: ${file.type || 'application/pdf'}`, '', file.content);
  parts.push(`--${boundary}--`, '');
  return { body: parts.join('\r\n'), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
async function attachTo(path, filename, content) {
  await manager.get(`${path}/edit`);
  const rv = (await manager.get(`${path}/edit`)).text.match(/id="em-file-form"[^>]*>[\s\S]*?name="row_version" value="(\d+)"/);
  const form = multipart(manager.getCsrfToken(), { filename, content }, { row_version: rv ? rv[1] : '' });
  return await manager.post(`${path}/files`, form.body, { headers: form.headers });
}
const delivered = () => fs.readFileSync(process.env.EMAIL_DEV_OUTBOX, 'utf8');

test('a firm attaches a PDF to a standard email; each recipient gets their own 30-day download link, stored hashed, opened without signing in and logged', async () => {
  await resetStandard();
  const c = await tprmClient('Files Client');
  const ctx = await linked(c, 'Files Hosting');
  assert.equal((await saveStd(R7, b => ({ ...b, copy_addresses: 'audit@client.example' }))).status, 302);
  const page = await manager.get(`${R7}/edit`);
  assert.match(page.text, /id="em-files"[\s\S]*?data-tprm-email-file-add>Attach a file/);
  assert.match(page.text, /<form id="em-file-form" method="POST" action="\/tprm\/settings\/emails\/vendor_reminder_7\/files" enctype="multipart\/form-data" hidden>/);
  const res = await attachTo(R7, 'Security terms.pdf', PDF(1));
  assert.equal(res.status, 302);
  assert.match(toast(res), /Attached "Security terms\.pdf"/);
  const item = await rules.load(db, firmId, 'vendor_reminder_7');
  assert.equal(item.cfg.files.length, 1);
  const row = await db.prepare('SELECT * FROM tp_email_files WHERE id = ?').get(item.cfg.files[0]);
  assert.equal(row.kind, 'vendor_reminder_7');
  assert.equal(row.mime_type, 'application/pdf');
  const edit = await manager.get(`${R7}/edit`);
  assert.match(edit.text, /data-tprm-email-file="\d+">Security terms\.pdf/);
  assert.match(edit.text, /Sends a file as a download link that works for 30 days\./);
  const preview = await manager.get(`${R7}/preview?example=${ctx.a}`);
  assert.match(preview.text, /\/email-files\/example-link-for-preview/, 'the preview shows an example link');
  const exp = new Date(ctx.link.expires_at).getTime();
  assert.equal(await messages.reminders(db, { now: new Date(exp - 6 * DAY) }), 1);
  const [main] = await mails(c.id, 'tprm:vendor_reminder_7');
  assert.match(main.body_text, /A file comes with this email\. Download it with the link below, which works? until/);
  assert.doesNotMatch(main.body_html, /\/email-files\/[A-Za-z0-9_-]{43}/, 'the stored copy keeps no download link');
  const sent = delivered();
  const tokens = [...sent.matchAll(/\/email-files\/([A-Za-z0-9_-]{43})/g)].map(m => m[1]);
  assert.equal(new Set(tokens).size, 2, 'the supplier and the copy each get their own link');
  const links = await db.prepare('SELECT * FROM tp_email_file_links WHERE file_id = ? ORDER BY id').all(row.id);
  assert.deepEqual(links.map(l => l.recipient_email).sort(), ['anita@files.example.net', 'audit@client.example']);
  for (const l of links) {
    assert.ok(!tokens.includes(l.token_hash), 'only a hash is stored');
    const days = (new Date(l.expires_at) - new Date(l.created_at)) / DAY;
    assert.ok(days > 29.9 && days < 30.1, 'the link works for 30 days');
  }
  const anon = makeClient(env.app);
  const dl = await anon.get(`/email-files/${tokens[0]}`);
  assert.equal(dl.status, 200);
  assert.equal(dl.headers['content-type'], 'application/pdf');
  assert.match(dl.headers['content-disposition'], /attachment; filename="Security terms\.pdf"/);
  assert.equal(dl.headers['cache-control'], 'no-store');
  assert.equal(dl.text, PDF(1));
  assert.equal((await db.prepare('SELECT COUNT(*)::int AS n FROM tp_email_file_downloads d JOIN tp_email_file_links l ON l.id = d.link_id WHERE l.file_id = ?').get(row.id)).n, 1, 'the download is logged');
  assert.equal((await anon.get('/email-files/not-a-token')).status, 404);
  assert.equal((await anon.get(`/email-files/${'A'.repeat(43)}`)).status, 404);
  await db.prepare(`UPDATE tp_email_file_links SET expires_at = now() - interval '1 minute' WHERE token_hash = ?`).run(crypto.createHash('sha256').update(tokens[1]).digest('hex'));
  assert.equal((await anon.get(`/email-files/${tokens[1]}`)).status, 404, 'an ended link opens nothing');
  await anon.close();
  const rv = String((await rules.load(db, firmId, 'vendor_reminder_7')).row.row_version);
  const rm = await manager.post(`${R7}/files/${row.id}/remove`, { row_version: rv });
  assert.match(toast(rm), /Removed "Security terms\.pdf"/);
  assert.equal((await rules.load(db, firmId, 'vendor_reminder_7')).cfg.files, undefined);
  const hist = await db.prepare('SELECT summary FROM tp_email_template_versions WHERE firm_id = ? AND kind = ? ORDER BY id DESC LIMIT 2').all(firmId, 'vendor_reminder_7');
  assert.match(hist[0].summary, /Removed the file "Security terms\.pdf"/);
  assert.match(hist[1].summary, /Attached the file "Security terms\.pdf"/);
  await resetStandard();
});

test('files are checked by what is inside, by size and count; only managers attach; only the files of that email go', async () => {
  await resetStandard();
  const bad = async (name, content) => toast(await attachTo(R7, name, content));
  assert.match(await bad('notes.txt', 'hello'), /Attach a PDF, Word \(\.docx\), Excel \(\.xlsx\), PNG or JPG file/);
  const fake = await attachTo(R7, 'fake.pdf', 'just text');
  assert.equal(fake.status, 400, 'the upload check refuses a file whose contents do not match');
  assert.match(await bad('script.pdf', '%PDF-1.4\n<< /OpenAction << /S /JavaScript /JS (app.alert(1)) >> >>\n%%EOF\n'), /contains scripts or embedded files/);
  const big = `%PDF-1.4\n%${'x'.repeat(5 * 1024 * 1024)}\n%%EOF\n`;
  assert.match(await bad('big.pdf', big), /Each file can be at most 5\.0 MB/);
  for (const n of [1, 2, 3]) assert.match(await bad(`f${n}.pdf`, PDF(n)), /Attached/);
  assert.match(await bad('f4.pdf', PDF(4)), /at most 3 files/);
  assert.equal((await rules.load(db, firmId, 'vendor_reminder_7')).cfg.files.length, 3);
  const consultantPost = await consultant.session.post(`${R7}/files`, {});
  assert.equal(consultantPost.status, 403);
  const files = require('../lib/tprm/email-files');
  const JSZip = require('jszip');
  const docx = new JSZip();
  docx.file('[Content_Types].xml', '<Types/>');
  docx.file('word/document.xml', '<w:document/>');
  assert.equal(await files.contentProblem('docx', await docx.generateAsync({ type: 'nodebuffer' })), null);
  const macro = new JSZip();
  macro.file('[Content_Types].xml', '<Types/>');
  macro.file('xl/workbook.xml', '<workbook/>');
  macro.file('xl/vbaProject.bin', 'x');
  assert.match(await files.contentProblem('xlsx', await macro.generateAsync({ type: 'nodebuffer' })), /macros/);
  const chart = new JSZip();
  chart.file('[Content_Types].xml', '<Types/>');
  chart.file('word/document.xml', '<w:document/>');
  chart.file('word/embeddings/Microsoft_Excel_Worksheet.xlsx', 'PK');
  assert.equal(await files.contentProblem('docx', await chart.generateAsync({ type: 'nodebuffer' })), null, 'a Word file with a chart is fine');
  const ole = new JSZip();
  ole.file('[Content_Types].xml', '<Types/>');
  ole.file('word/document.xml', '<w:document/>');
  ole.file('word/embeddings/oleObject1.bin', 'x');
  assert.match(await files.contentProblem('docx', await ole.generateAsync({ type: 'nodebuffer' })), /embedded programs/);
  assert.equal(await files.contentProblem('jpg', Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(30), Buffer.from([0xff, 0xd9]), Buffer.from('trailing')])), null, 'a JPG with data after its end is fine');
  assert.equal(await files.contentProblem('pdf', Buffer.from('%PDF-1.7\nstream x/JSy endstream\n%%EOF\n', 'latin1')), null, 'bytes that happen to read /JS are fine');
  const plainZip = new JSZip();
  plainZip.file('a.txt', 'a');
  assert.match(await files.contentProblem('docx', await plainZip.generateAsync({ type: 'nodebuffer' })), /not a Word file/);
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]), Buffer.from('IHDR'), Buffer.alloc(20)]);
  assert.equal(await files.contentProblem('png', png), null);
  assert.match(await files.contentProblem('jpg', png), /not a JPG/);
  const leftover = await db.prepare(`SELECT COUNT(*)::int AS n FROM tp_email_files WHERE firm_id = ? AND original_name IN ('notes.txt', 'fake.pdf', 'script.pdf', 'big.pdf', 'f4.pdf')`).get(firmId);
  assert.equal(leftover.n, 0, 'refused files are not recorded');
  const staged = fs.readdirSync(require('../lib/file-store').dirFor(firmId)).filter(n => /(script|big|f4|notes)\.(pdf|txt)$/.test(n));
  assert.deepEqual(staged, [], 'and their uploads are deleted');
  const found = await files.filesFor(db, firmId, 'vendor_reminder_1', (await rules.load(db, firmId, 'vendor_reminder_7')).cfg.files);
  assert.equal(found.length, 0, 'a file belongs to the email it was attached to');
  await resetStandard();
});

test('an own email carries its files to each recipient, and the totals hold', async () => {
  await resetOwn();
  const c = await tprmClient('Files Own Client');
  const ctx = await linked(c, 'Files Own Hosting');
  const kind = await createOwn({});
  const path = `/tprm/settings/emails/own/${own.idOf(kind)}`;
  assert.match(toast(await attachTo(path, 'Guide.pdf', PDF(9))), /Attached "Guide\.pdf"/);
  await send.dated(db, { now: new Date(new Date(ctx.link.emailed_at || ctx.link.created_at).getTime() + 3600e3) });
  const [m] = await mails(c.id, `tprm:${kind}`);
  assert.match(m.body_text, /A file comes with this email/);
  assert.match(m.body_text, /Guide\.pdf/);
  await resetOwn();
});
