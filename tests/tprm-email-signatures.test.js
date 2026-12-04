'use strict';

process.env.EMAIL_DELIVERY_DISABLED = '0';
for (const name of ['RESEND_API_KEY', 'BREVO_API_KEY', 'GMAIL_USER', 'GMAIL_APP_PASSWORD', 'SES_REGION']) process.env[name] = '';
process.env.EMAIL_DEV_OUTBOX = require('node:path').join(require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'tprm-sig-outbox-')), 'outbox.log');

const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcrypt');
const { bootClient, makeClient } = require('./helpers');

const PASSWORD = 'tprm-email-signatures-password-1234';
const DAY = 24 * 3600 * 1000;
const VENDOR = 'anita@vault.example.net';
const LOW = {
  data_handled: 'none', service_stops: 'minor', system_access: 'none', regulated: 'no', replaceability: 'easily',
  delivery_model: 'vendor_hosted', payments_records: 'no', sites_data: 'no',
};
const R7 = '/tprm/settings/emails/vendor_reminder_7';
const SIG_STYLE = 'margin:22px 0 14px';

let env;
let manager;
let db;
let firmId;
let lead;
let sender;
let plain;
let messages;
let rules;
let signatures;
const sessions = [];

test.before(async () => {
  env = await bootClient();
  manager = env.client;
  db = require('../db').db;
  messages = require('../lib/tprm/messages');
  rules = require('../lib/tprm/email-rules');
  signatures = require('../lib/tprm/signatures');
  firmId = (await db.prepare('SELECT id FROM firms ORDER BY id LIMIT 1').get()).id;
  lead = await makeUser('sig-lead@test.local', { role: 'consultant', name: 'Casey Lead' });
  sender = await makeUser('sig-sender@test.local', { role: 'senior_consultant', name: 'Sam Sender' });
  plain = await makeUser('sig-plain@test.local', { role: 'senior_consultant', name: 'Pat Plain' });
  for (const u of [lead, sender, plain]) u.session = await signIn(u.email);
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

async function tprmClient(name) {
  const id = Number((await db.prepare(`INSERT INTO workspaces (firm_id,client_name,frameworks,engagement_outcome)
    VALUES (?,?,'["iso27001"]','certification_support')`).run(firmId, name)).lastInsertRowid);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(id);
  for (const u of [lead, sender, plain]) await db.prepare('INSERT INTO workspace_members (workspace_id,user_id,role) VALUES (?,?,?)').run(id, u.id, u.firm_role);
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const owner = await makeUser(`sig-owner-${slug}@test.local`, { type: 'client', workspaceId: id, memberRole: 'client_owner', name: `Owner of ${name}` });
  return { id, owner };
}

const idIn = (location, pattern) => Number((String(location).match(pattern) || [])[1]);
const toast = res => decodeURIComponent(String(res.location || '').replace(/\+/g, ' '));
const aBase = (ws, tp, a) => `/tprm/clients/${ws}/third-parties/${tp}/assessments/${a}`;
const rBase = (ws, tp, a) => `${aBase(ws, tp, a)}/recommendations`;
const recPage = (ws, rid) => `/workspaces/${ws}/client-portal/third-party-risk/recommendations/${rid}`;
const vlinks = async a => db.prepare('SELECT * FROM tp_vendor_requests WHERE assessment_id=? ORDER BY id').all(a);
const mails = async (ws, kind) => db.prepare('SELECT * FROM email_outbox WHERE workspace_id=? AND related_type=? ORDER BY id').all(ws, kind);
const assessmentRow = async id => db.prepare('SELECT * FROM tp_assessments WHERE id=?').get(id);
const recRow = async id => db.prepare('SELECT * FROM tp_recommendations WHERE id=?').get(id);
const sign = async (user, body) => user.session.post('/tprm/profile', body);

async function scoped(c, name, by = lead) {
  const res = await manager.post(`/tprm/clients/${c.id}/third-parties`, { name, status: 'in_use' });
  assert.equal(res.status, 302);
  const tp = idIn(res.location, /third-parties\/(\d+)/);
  assert.equal((await manager.post(`/tprm/clients/${c.id}/third-parties/${tp}/services`, { description: 'Hosted service' })).status, 302);
  const started = await by.session.post(`/tprm/clients/${c.id}/third-parties/${tp}/assessments`, {});
  const a = idIn(started.location, /assessments\/(\d+)/);
  const svc = (await db.prepare('SELECT id FROM tp_services WHERE workspace_id=? AND third_party_id=?').all(c.id, tp)).map(r => String(r.id));
  const body = { services: svc, intent: 'set_tier', row_version: String((await assessmentRow(a)).row_version) };
  for (const [q, x] of Object.entries(LOW)) body[`answers[${q}]`] = x;
  assert.equal((await by.session.post(`${aBase(c.id, tp, a)}/scope`, body)).status, 302);
  await db.prepare('UPDATE tp_assessments SET lead_consultant_id = ?, client_decision_owner_id = ? WHERE id = ?').run(lead.id, c.owner.id, a);
  return { ws: c.id, tp, a };
}

async function linked(c, name, { by = lead, send = false } = {}) {
  const ctx = await scoped(c, name, by);
  const qb = `${aBase(ctx.ws, ctx.tp, ctx.a)}/questionnaire`;
  assert.equal((await by.session.post(qb, {})).status, 302);
  const q = await db.prepare('SELECT row_version FROM tp_questionnaires WHERE assessment_id=?').get(ctx.a);
  const made = await by.session.post(`${qb}/links`, { recipient_name: 'Anita Rao', recipient_email: VENDOR, row_version: String(q.row_version), ...(send ? { send_email: '1' } : {}) });
  assert.ok(/\/vendor\/q\//.test(made.text) || made.status === 302, 'a link was made');
  return ctx;
}

async function inForce(c, name) {
  const ctx = await scoped(c, name);
  const { ws, tp, a } = ctx;
  assert.equal((await lead.session.post(`${aBase(ws, tp, a)}/details`, {
    client_decision_owner_id: String(c.owner.id), due_date: '', row_version: String((await assessmentRow(a)).row_version) })).status, 302);
  assert.equal((await lead.session.post(rBase(ws, tp, a), { row_version: String((await assessmentRow(a)).row_version) })).status, 302);
  const rid = Number((await db.prepare('SELECT id FROM tp_recommendations WHERE assessment_id=? ORDER BY version DESC').get(a)).id);
  assert.equal((await lead.session.post(`${rBase(ws, tp, a)}/${rid}`, {
    outcome: 'approve_with_conditions', residual_rating: 'medium', rationale: 'Adequate with a fix.', valid_until: '2099-12-31',
    'conditions[0][description]': 'Enforce MFA for all admin accounts', 'conditions[0][owner]': 'vendor', 'conditions[0][due_date]': '2099-06-30',
    row_version: String((await recRow(rid)).row_version) })).status, 302);
  assert.equal((await lead.session.post(`${rBase(ws, tp, a)}/${rid}/issue`, { row_version: String((await recRow(rid)).row_version) })).status, 302);
  if (!c.owner.session) c.owner.session = await signIn(c.owner.email);
  await c.owner.session.get(recPage(ws, rid));
  assert.equal((await c.owner.session.post(`${recPage(ws, rid)}/decision`, { outcome: 'approve_with_conditions' })).status, 302);
  await db.prepare('UPDATE tp_assessments SET lead_consultant_id = ? WHERE id = ?').run(lead.id, a);
  return { ...ctx, rid };
}

const unescapeHtml = s => String(s).replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
function formOf(html) {
  const start = html.indexOf('id="em-form"');
  const form = html.slice(html.lastIndexOf('<form', start), html.indexOf('</form>', start));
  const body = {};
  const attr = (tag, n) => { const m = new RegExp(`\\s${n}="([^"]*)"`).exec(tag); return m ? unescapeHtml(m[1]) : null; };
  for (const m of form.matchAll(/<input\b[^>]*>/g)) {
    const tag = m[0];
    const name = attr(tag, 'name');
    if (!name || /\sdisabled\b/.test(tag)) continue;
    const type = attr(tag, 'type') || 'text';
    if (type === 'checkbox' && !/\schecked\b/.test(tag)) continue;
    body[name] = attr(tag, 'value') || (type === 'checkbox' ? 'on' : '');
  }
  for (const m of form.matchAll(/<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/g)) {
    const name = attr(m[1], 'name');
    if (name) body[name] = unescapeHtml(m[2]);
  }
  for (const m of form.matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select>/g)) {
    const name = attr(m[1], 'name');
    if (!name) continue;
    const opts = [...m[2].matchAll(/<option\b([^>]*)>/g)];
    const chosen = opts.find(o => /\sselected\b/.test(o[1])) || opts[0];
    body[name] = chosen ? attr(chosen[1], 'value') || '' : '';
  }
  return body;
}
const editPage = async path => { const res = await manager.get(`${path}/edit`); assert.equal(res.status, 200, path); return res; };
const save = async (path, edit = b => b) => manager.post(`${path}/edit`, { intent: 'save', ...edit(formOf((await editPage(path)).text)) });

test('a firm user sets a signature on their profile with a plain form: checked, kept when wrong, escaped, and shown as it will look', async () => {
  const blank = await lead.session.get('/tprm/profile');
  assert.equal(blank.status, 200);
  assert.match(blank.text, /<form method="POST" action="\/tprm\/profile"[^>]*data-tprm-profile-form>/);
  assert.match(blank.text, /No signature: emails end after their last paragraph\./);
  assert.match(blank.text, /Automatic emails end with the review lead&#39;s signature\.|Automatic emails end with the review lead's signature\./);
  assert.doesNotMatch(blank.text, /lead consultant/i);
  assert.match(blank.text, /Nothing is saved yet\./);

  const wrong = await sign(lead, { name: 'Casey Lead', title: 'Lead, www.acme.example', phone: 'call me maybe' });
  assert.equal(wrong.status, 400);
  assert.match(wrong.text, /Your signature was not saved/);
  assert.match(wrong.text, /Job title cannot hold a web or email address/);
  assert.match(wrong.text, /Phone can hold digits, spaces, brackets, dashes and a \+ at the start/);
  assert.match(wrong.text, /value="Lead, www\.acme\.example"/, 'what was typed is kept');
  assert.match(wrong.text, /Not saved yet\./);
  assert.equal(await signatures.row(db, lead.id), null, 'nothing saved');

  const long = await sign(lead, { name: 'x'.repeat(81), title: '', phone: '' });
  assert.equal(long.status, 400);
  assert.match(long.text, /Name must be 80 characters or fewer\./);
  const mail = await sign(lead, { name: 'casey@firm.example', title: '', phone: '' });
  assert.match(mail.text, /Name cannot hold a web or email address/);

  const ok = await sign(lead, { name: '  Casey <b>"Lead"</b> & Co ', title: 'Lead consultant', phone: '+91 22 4000 1234' });
  assert.equal(ok.status, 302);
  assert.match(toast(ok), /Signature saved/);
  const row = await signatures.row(db, lead.id);
  assert.equal(row.display_name, 'Casey <b>"Lead"</b> & Co');
  assert.equal(row.job_title, 'Lead consultant');
  const shown = await lead.session.get('/tprm/profile');
  assert.match(shown.text, /data-tprm-profile-line="name">Casey &lt;b&gt;&#34;Lead&#34;&lt;\/b&gt; &amp; Co</);
  assert.doesNotMatch(shown.text, /<b>"Lead"<\/b>/);
  assert.match(shown.text, /data-tprm-profile-line="phone">\+91 22 4000 1234</);
  assert.match(shown.text, /Saved: this is what clients and suppliers see\./);
  const audit = await db.prepare(`SELECT 1 FROM audit_log WHERE action = 'tprm_signature_saved' AND user_id = ? LIMIT 1`).get(lead.id);
  assert.ok(audit, 'the audit log has it');

  assert.match(toast(await sign(lead, { name: 'Casey <b>"Lead"</b> & Co', title: 'Lead consultant', phone: '+91 22 4000 1234' })), /No changes to save/);
  assert.match(toast(await sign(lead, { name: '', title: '', phone: '' })), /Signature removed/);
  assert.equal(await signatures.row(db, lead.id), null);

  const titleOnly = await sign(lead, { name: '', title: 'Lead consultant', phone: '' });
  assert.equal(titleOnly.status, 302);
  assert.deepEqual(await signatures.forUser(db, lead.id), { name: 'Casey Lead', title: 'Lead consultant', phone: '' }, 'the account name stands in for an empty name');

  const c = await tprmClient('Sig Profile Client');
  c.owner.session = await signIn(c.owner.email);
  assert.equal((await c.owner.session.get('/tprm/profile')).status, 403);
  assert.equal((await c.owner.session.post('/tprm/profile', { name: 'Owner' })).status, 403);
  const index = await lead.session.get('/tprm/settings');
  assert.match(index.text, /are on <a href="\/tprm\/profile" data-tprm-profile-link>your profile<\/a>\./);
});

test('automatic emails sign off with the lead consultant\'s signature; emails to your own team and portal emails carry none', async () => {
  assert.equal((await sign(lead, { name: 'Casey Lead', title: 'Lead consultant', phone: '+91 22 4000 1234' })).status, 302);
  const c = await tprmClient('Sig Lead Client');
  const ctx = await linked(c, 'Lead Hosting');
  const [link] = await vlinks(ctx.a);
  const exp = new Date(link.expires_at).getTime();
  await messages.reminders(db, { now: new Date(exp - 7 * DAY + 3600e3) });
  const [m] = await mails(c.id, 'tprm:vendor_reminder_7');
  assert.match(m.body_text, /\n\nCasey Lead\nLead consultant\n\+91 22 4000 1234\n\n/);
  assert.match(m.body_html, /<p style="margin:22px 0 14px;[^"]*">Casey Lead<br><span style="color:#5b5f66;">Lead consultant<\/span><br><span style="color:#5b5f66;">\+91 22 4000 1234<\/span><\/p>/);
  assert.ok(m.body_html.indexOf('Casey Lead<br>') < m.body_html.indexOf('Open the questionnaire'), 'it signs off before the button');

  const b = await messages.base(db, c.id, ctx.a);
  for (const kind of ['consultant_submitted', 'consultant_condition_overdue', 'vendor_invited', 'vendor_sections_assigned', 'consultant_client_request']) {
    assert.equal(await signatures.forEmail(db, b, kind), null, `${kind} has no personal signature`);
  }
  assert.equal(signatures.signer('client_decision_needed'), 'lead');
  assert.equal(signatures.signer('vendor_invitation'), 'sender');
  assert.equal(signatures.signer('conditions_link'), 'sender');
  assert.deepEqual(await signatures.forEmail(db, b, 'client_decision_needed'), { name: 'Casey Lead', title: 'Lead consultant', phone: '+91 22 4000 1234' });
});

test('emails sent by hand sign off as the person who sent them, never as the lead: Remind, the questionnaire, and the evidence link', async () => {
  assert.equal((await sign(lead, { name: 'Casey Lead', title: 'Lead consultant', phone: '' })).status, 302);
  assert.equal((await sign(sender, { name: 'Sam Sender', title: 'Senior consultant', phone: '+44 20 7946 0000' })).status, 302);
  const c = await tprmClient('Sig Sender Client');
  const ctx = await linked(c, 'Sender Hosting');
  const reminded = await sender.session.post(`${aBase(ctx.ws, ctx.tp, ctx.a)}/questionnaire/remind`, {});
  assert.equal(reminded.status, 302);
  const [r] = await mails(c.id, 'tprm:vendor_reminder_7');
  assert.ok(r, 'the reminder went');
  assert.match(r.body_text, /\n\nSam Sender\nSenior consultant\n\+44 20 7946 0000\n\n/);
  assert.doesNotMatch(r.body_text, /Lead consultant/);

  const c2 = await tprmClient('Sig Invite Client');
  await linked(c2, 'Invite Hosting', { by: sender, send: true });
  const [inv] = await db.prepare(`SELECT * FROM email_outbox WHERE workspace_id=? AND related_type='tp_vendor_request'`).all(c2.id);
  assert.ok(inv, 'the questionnaire was sent');
  assert.match(inv.body_text, /\n\nSam Sender\nSenior consultant\n\+44 20 7946 0000\n\n/);
  assert.doesNotMatch(inv.body_text, /Casey Lead/);

  const c3 = await tprmClient('Sig Evidence Client');
  const ctx3 = await inForce(c3, 'Evidence Hosting');
  const sent = await sender.session.post(`${aBase(ctx3.ws, ctx3.tp, ctx3.a)}/conditions-link`, { recipient_name: 'Meera Vendor', recipient_email: VENDOR, expires_in_days: '30', send_email: '1' });
  assert.equal(sent.status, 200);
  const [ev] = await mails(c3.id, 'tprm:conditions_link');
  assert.ok(ev, 'the evidence link was emailed');
  assert.match(ev.body_text, /\n\nSam Sender\nSenior consultant\n\+44 20 7946 0000\n\n/);

  const c4 = await tprmClient('Sig Plain Client');
  const ctx4 = await linked(c4, 'Plain Hosting');
  assert.equal((await plain.session.post(`${aBase(ctx4.ws, ctx4.tp, ctx4.a)}/questionnaire/remind`, {})).status, 302);
  const [p] = await mails(c4.id, 'tprm:vendor_reminder_7');
  assert.ok(p, 'the reminder went');
  assert.ok(!p.body_html.includes(SIG_STYLE), 'a sender without a signature sends none, and the lead\'s is not borrowed');
  assert.doesNotMatch(p.body_text, /Lead consultant/);
});

test('with no signature set, the email is exactly the standard one', async () => {
  const nobody = await makeUser('sig-nobody@test.local', { role: 'consultant', name: 'Nora Nobody' });
  const c = await tprmClient('Sig None Client');
  const ctx = await linked(c, 'None Hosting');
  await db.prepare('UPDATE tp_assessments SET lead_consultant_id = ? WHERE id = ?').run(nobody.id, ctx.a);
  const [link] = await vlinks(ctx.a);
  const exp = new Date(link.expires_at).getTime();
  await messages.reminders(db, { now: new Date(exp - 7 * DAY + 3600e3) });
  const [m] = await mails(c.id, 'tprm:vendor_reminder_7');
  assert.ok(!m.body_html.includes(SIG_STYLE));
  const b = await messages.base(db, c.id, ctx.a);
  assert.equal(await signatures.forEmail(db, b, 'vendor_reminder_7'), null);
  const item = await rules.load(db, firmId, 'vendor_reminder_7');
  const d = { toName: 'Anita Rao', firmName: 'Nopal', clientName: 'Acme', thirdPartyName: 'Vault', url: 'https://app.example/vendor/q/T', until: '28 Dec 2026', sentDay: '28 Nov 2026' };
  const without = rules.renderWith(item, d);
  assert.equal(rules.renderWith(item, { ...d, signature: null }).html, without.html);
  assert.equal(require('../lib/email').renderTprmEmail('vendor_reminder_7', d).html, without.html);
});

test('the signature switch: off through the plain editor form, the next email and the preview have none; on again is the standard', async () => {
  for (const k of rules.KINDS) await db.prepare('DELETE FROM tp_email_templates WHERE firm_id = ? AND kind = ?').run(firmId, k);
  assert.equal((await sign(lead, { name: 'Casey Lead', title: 'Lead consultant', phone: '+91 22 4000 1234' })).status, 302);
  const c = await tprmClient('Sig Switch Client');
  const ctx = await linked(c, 'Switch Hosting');

  const on = await manager.get(`${R7}/edit?example=${ctx.a}`);
  assert.match(on.text, /<input type="checkbox" name="signature" value="1" checked\s/);
  assert.match(on.text, /The review lead&#39;s name, job title and phone, from their profile\. When someone sends it with Remind, it signs off as them\./);
  assert.doesNotMatch(on.text, /lead consultant/i, 'the recipient, copy and signature lines say review lead');
  assert.match(on.text, /The preview shows Casey Lead&#39;s signature\./);
  const preview = await manager.get(`${R7}/preview?example=${ctx.a}&as=text`);
  assert.match(preview.text, /Casey Lead\nLead consultant\n\+91 22 4000 1234/);

  const off = await save(R7, b => { const x = { ...b }; delete x.signature; return x; });
  assert.equal(off.status, 302, toast(off));
  const stored = (await db.prepare(`SELECT config FROM tp_email_templates WHERE firm_id = ? AND kind = 'vendor_reminder_7'`).get(firmId)).config;
  assert.deepEqual(stored, { signature: false }, 'only the switch is stored; the wording stays the standard');
  const reopened = await manager.get(`${R7}/edit?example=${ctx.a}`);
  assert.match(reopened.text, /<input type="checkbox" name="signature" value="1"\s+data-tprm-email-signature-on>/);
  assert.match(reopened.text, /Sent without a personal signature\./);
  const previewOff = await manager.get(`${R7}/preview?example=${ctx.a}&as=text`);
  assert.doesNotMatch(previewOff.text, /Lead consultant/);

  const [link] = await vlinks(ctx.a);
  const exp = new Date(link.expires_at).getTime();
  await messages.reminders(db, { now: new Date(exp - 7 * DAY + 3600e3) });
  const [m] = await mails(c.id, 'tprm:vendor_reminder_7');
  assert.ok(!m.body_html.includes(SIG_STYLE), 'switched off: no signature');
  assert.doesNotMatch(m.body_text, /Lead consultant/);

  const back = await save(R7, b => ({ ...b, signature: '1' }));
  assert.equal(back.status, 302);
  assert.equal(await db.prepare(`SELECT 1 FROM tp_email_templates WHERE firm_id = ? AND kind = 'vendor_reminder_7'`).get(firmId), undefined, 'on again is the standard email');

  const readOnly = await lead.session.get(`${R7}/edit`);
  assert.match(readOnly.text, /<input type="hidden" name="signature_shown" value="1" disabled>/, 'a read-only preview keeps the saved switch');
  assert.match(readOnly.text, /The preview shows your signature, standing in for the review lead&#39;s\./);
  const team = await manager.get('/tprm/settings/emails/consultant_submitted/edit');
  assert.doesNotMatch(team.text, /data-tprm-email-signature/, 'emails to your own team have no switch');
  const before = formOf(team.text);
  assert.equal(before.signature_shown, undefined);
  for (const k of rules.KINDS) await db.prepare('DELETE FROM tp_email_templates WHERE firm_id = ? AND kind = ?').run(firmId, k);
});
