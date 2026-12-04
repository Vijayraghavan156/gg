'use strict';

process.env.EMAIL_DELIVERY_DISABLED = '0';
for (const name of ['RESEND_API_KEY', 'BREVO_API_KEY', 'GMAIL_USER', 'GMAIL_APP_PASSWORD', 'SES_REGION']) process.env[name] = '';
process.env.EMAIL_DEV_OUTBOX = require('node:path').join(require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'tprm-rules-outbox-')), 'outbox.log');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const bcrypt = require('bcrypt');
const { bootClient, makeClient } = require('./helpers');

const PASSWORD = 'tprm-email-rules-password-1234';
const DAY = 24 * 3600 * 1000;
const VENDOR = 'anita@vault.example.net';
const LOW = {
  data_handled: 'none', service_stops: 'minor', system_access: 'none', regulated: 'no', replaceability: 'easily',
  delivery_model: 'vendor_hosted', payments_records: 'no', sites_data: 'no',
};
const R7 = '/tprm/settings/emails/vendor_reminder_7';

let env;
let manager;
let db;
let firmId;
let consultant;
let messages;
let rules;
const sessions = [];

test.before(async () => {
  env = await bootClient();
  manager = env.client;
  db = require('../db').db;
  messages = require('../lib/tprm/messages');
  rules = require('../lib/tprm/email-rules');
  firmId = (await db.prepare('SELECT id FROM firms ORDER BY id LIMIT 1').get()).id;
  consultant = await makeUser('rules-consultant@test.local', { role: 'consultant', name: 'Casey Consultant' });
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

async function tprmClient(name) {
  const id = Number((await db.prepare(`INSERT INTO workspaces (firm_id,client_name,frameworks,engagement_outcome)
    VALUES (?,?,'["iso27001"]','certification_support')`).run(firmId, name)).lastInsertRowid);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(id);
  await db.prepare('INSERT INTO workspace_members (workspace_id,user_id,role) VALUES (?,?,?)').run(id, consultant.id, consultant.firm_role);
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const owner = await makeUser(`rules-owner-${slug}@test.local`, { type: 'client', workspaceId: id, memberRole: 'client_owner', name: `Owner of ${name}` });
  return { id, owner };
}

const idIn = (location, pattern) => Number((String(location).match(pattern) || [])[1]);
const toast = res => decodeURIComponent(String(res.location || '').replace(/\+/g, ' '));
const aBase = (ws, tp, a) => `/tprm/clients/${ws}/third-parties/${tp}/assessments/${a}`;
const vlinks = async a => db.prepare('SELECT * FROM tp_vendor_requests WHERE assessment_id=? ORDER BY id').all(a);
const mails = async (ws, kind) => db.prepare('SELECT * FROM email_outbox WHERE workspace_id=? AND related_type=? ORDER BY id').all(ws, kind);
const keys = async (ws, a) => (await db.prepare(`SELECT after_state FROM tp_events WHERE workspace_id=? AND chain_type='assessment' AND chain_id=?
  AND action='message.sent' ORDER BY chain_seq`).all(ws, a)).map(e => e.after_state.key);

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
  const url = (made.text.match(/value="([^"]*\/vendor\/q\/[A-Za-z0-9_-]+)"/) || [])[1];
  assert.ok(url, 'a link was shown');
  await db.prepare('UPDATE tp_assessments SET lead_consultant_id = ?, client_decision_owner_id = ? WHERE id = ?').run(consultant.id, c.owner.id, a);
  return { ws: c.id, tp, a, token: url.split('/vendor/q/')[1] };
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
const page = async (session, path) => { const res = await session.get(path); assert.equal(res.status, 200, path); return res; };
const save = async (session, path, edit = b => b) => {
  const body = edit(formOf((await page(session, `${path}/edit`)).text));
  return await session.post(`${path}/edit`, { intent: 'save', ...body });
};
const reset = async () => {
  for (const k of rules.KINDS) await db.prepare('DELETE FROM tp_email_templates WHERE firm_id = ? AND kind = ?').run(firmId, k);
};

test('the Emails list groups every email by who gets it, with when, who, standard or changed, and on or off', async () => {
  await reset();
  const res = await page(manager, '/tprm/settings/emails');
  const group = key => (res.text.match(new RegExp(`data-tprm-email-group="${key}"[\\s\\S]*?</tbody>`)) || [''])[0];
  assert.match(group('supplier'), /data-tprm-email-row="conditions_link"/, 'the evidence link goes to the supplier, so it is listed there');
  assert.doesNotMatch(group('client'), /conditions_link/);
  assert.match(group('team'), /data-tprm-email-row="consultant_submitted"/);
  assert.match(group('supplier'), /Reminder, 7 days before the link ends<\/a><\/td>\s*<td[^>]*>7 days before the link ends, once<\/td>\s*<td[^>]*>The questionnaire contact<\/td>\s*<td class="em-status">Standard<\/td>\s*<td class="em-onoff">On<\/td>/);
  assert.doesNotMatch(res.text, /vendor_sign_in_code|vendor_sign_in_links/);
  assert.match(res.text, /data-tprm-email-new>New email/, 'a manager can add an email of their own');
  const team = await page(manager, '/tprm/settings/emails?to=team&q=decided');
  assert.match(team.text, /data-tprm-email-row="consultant_client_decided"/);
  assert.doesNotMatch(team.text, /data-tprm-email-row="vendor_reminder_7"/);
});

test('a standard email opens filled in with what it does today', async () => {
  await reset();
  const res = await page(manager, `${R7}/edit`);
  const t = res.text;
  assert.match(t, /<h1 class="fh-title">Reminder, 7 days before the link ends<\/h1>/);
  assert.match(t, /The questionnaire contact<span class="fh-s">the person the link was sent to/);
  assert.match(t, /name="fallback" value="1" checked/);
  assert.match(t, /name="days" value="7"/);
  assert.match(t, /name="min_open_on" value="1" checked[\s\S]*?name="min_open" value="8"/);
  assert.match(t, /<option value="submitted" selected>they submit the answers<\/option>/);
  for (const g of ['Questionnaire is Sent or in progress', 'Questionnaire link is Open', 'Review is not Complete or cancelled', 'Client setting is Supplier reminders on', 'Third party is not Exited']) {
    assert.ok(t.includes(g), `guard shown: ${g}`);
  }
  assert.match(t, /Show only if[\s\S]*?Sign in with the button below to open it\. What was saved is still there\./);
  assert.match(t, /Otherwise[\s\S]*?Open it with the same link\. What you saved is still there/);
  assert.match(t, /data-tprm-email-locked><p>It is personal to you and stops working on <b>\{link end date\}<\/b>\. Please don&#39;t forward it: anyone who has it can answer on your behalf\.<\/p><span class="fh-s">Always included: protects the personal link<\/span>/);
  assert.match(t, /No changes\. If you change something, it is listed here/);
  assert.match(t, /1 day before the link ends<\/a> and <a[^>]*>the link has ended<\/a>/);
});

test('saving the page as plain form fields works without scripts: timing, a copy and wording; compared with the standard and history show it', async () => {
  await reset();
  const res = await save(manager, R7, b => ({ ...b, days: '5', copy_lead: '1', copy_addresses: 'audit@client.example', 'subject[v0]': 'Please finish: {client}, by {link end date}', 'new_block[text]': 'Thank you, {name, or \'there\'}.' }));
  assert.equal(res.status, 302, toast(res));
  assert.match(toast(res), /Email saved/);
  const item = await rules.load(db, firmId, 'vendor_reminder_7');
  assert.equal(item.cfg.timing.days, 5);
  assert.equal(item.cfg.timing.minOpen, 8);
  assert.deepEqual([item.cfg.copies.lead, item.cfg.copies.addresses], [true, ['audit@client.example']]);
  assert.equal(item.cfg.wording.subject[0].text, 'Please finish: {client}, by {link end date}');
  const t = (await page(manager, `${R7}/edit`)).text;
  assert.match(t, /<h1 class="fh-title">Reminder, 5 days before the link ends<\/h1>/);
  assert.match(t, /data-tprm-email-differences>[\s\S]*?A copy goes to the review lead\.[\s\S]*?A copy goes to audit@client\.example\.[\s\S]*?Sent 5 days before the questionnaire link ends \(standard: 7\)\.[\s\S]*?The subject is reworded\.[\s\S]*?Added or changed: &#34;Thank you/);
  const hist = await db.prepare('SELECT summary FROM tp_email_template_versions WHERE firm_id = ? AND kind = ? ORDER BY id DESC LIMIT 1').get(firmId, 'vendor_reminder_7');
  assert.match(hist.summary, /A copy goes to the review lead\..*Sent 5 days before/);
  const list = await page(manager, '/tprm/settings/emails?status=changed');
  assert.match(list.text, /data-tprm-email-row="vendor_reminder_7"[\s\S]*?5 days before the link ends, once[\s\S]*?The questionnaire contact, copy to the lead, 1 other address[\s\S]*?Changed by the firm/);
  const again = await save(manager, R7, b => ({ ...b, days: '7', copy_lead: undefined, copy_addresses: '' }));
  assert.equal(again.status, 302);
  const hist2 = await db.prepare('SELECT summary FROM tp_email_template_versions WHERE firm_id = ? AND kind = ? ORDER BY id DESC LIMIT 1').get(firmId, 'vendor_reminder_7');
  assert.match(hist2.summary, /No longer: a copy goes to the review lead\./);
  const back = await manager.post(`${R7}/edit`, { intent: 'reset', row_version: String((await rules.load(db, firmId, 'vendor_reminder_7')).row.row_version) });
  assert.match(toast(back), /Back to the standard email/);
  assert.equal((await rules.load(db, firmId, 'vendor_reminder_7')).row, null, 'people, timing, conditions and wording all back');
  const versions = await db.prepare('SELECT id, is_standard FROM tp_email_template_versions WHERE firm_id = ? AND kind = ? ORDER BY id').all(firmId, 'vendor_reminder_7');
  assert.equal(versions[versions.length - 1].is_standard, true);
  const put = await manager.post(`${R7}/versions/${versions[0].id}/restore`, {});
  assert.match(toast(put), /put back/);
  assert.equal((await rules.load(db, firmId, 'vendor_reminder_7')).cfg.timing.days, 5, 'an earlier version brings back its timing too');
  await reset();
});

test('the reminders job follows changed timing, and each repeat has its own record so it never sends twice', async () => {
  await reset();
  const c = await tprmClient('Rules Timing Client');
  const ctx = await linked(c, 'Timing Hosting');
  const [link] = await vlinks(ctx.a);
  const exp = new Date(link.expires_at).getTime();
  const saved = await save(manager, R7, b => ({ ...b, days: '5', repeat: 'every', repeat_every: '1', repeat_times: '3' }));
  assert.equal(saved.status, 302, toast(saved));
  assert.equal(await messages.reminders(db, { now: new Date(exp - 6 * DAY) }), 0, 'not at 6 days any more');
  assert.equal(await messages.reminders(db, { now: new Date(exp - 5 * DAY + 3600e3) }), 1);
  assert.equal(await messages.reminders(db, { now: new Date(exp - 5 * DAY + 2 * 3600e3) }), 0, 'the hourly run does not send it twice');
  assert.equal(await messages.reminders(db, { now: new Date(exp - 4 * DAY + 3600e3) }), 1);
  assert.equal(await messages.reminders(db, { now: new Date(exp - 3 * DAY + 3600e3) }), 1);
  assert.equal(await messages.reminders(db, { now: new Date(exp - 2 * DAY + 3600e3) }), 0, 'at most three times');
  assert.deepEqual((await keys(c.id, ctx.a)).filter(k => k.startsWith('vendor_reminder_7')), [`vendor_reminder_7:${link.id}`, `vendor_reminder_7:${link.id}:2`, `vendor_reminder_7:${link.id}:3`]);
  assert.equal((await mails(c.id, 'tprm:vendor_reminder_7')).length, 3);
  const bad = await save(manager, '/tprm/settings/emails/vendor_reminder_1', b => ({ ...b, days: '6' }));
  assert.equal(bad.status, 400);
  assert.match(bad.text, /must come after the other one, which goes 5 days before the link ends/);
  await reset();
});

test('copies go as separate emails without the personal link or its note; the main email keeps both', async () => {
  await reset();
  const c = await tprmClient('Rules Copy Client');
  const ctx = await linked(c, 'Copy Hosting');
  assert.equal((await save(manager, R7, b => ({ ...b, copy_lead: '1', copy_owner: '1', copy_addresses: 'audit@client.example' }))).status, 302);
  const [link] = await vlinks(ctx.a);
  const exp = new Date(link.expires_at).getTime();
  assert.equal(await messages.reminders(db, { now: new Date(exp - 6 * DAY) }), 1);
  const [main] = await mails(c.id, 'tprm:vendor_reminder_7');
  assert.equal(main.to_email, VENDOR);
  assert.match(main.body_text, /\[link removed\]/, 'the personal link is in the main email (the stored copy hides it)');
  assert.match(main.body_text, /It is personal to you and stops working on/);
  const copies = await mails(c.id, 'tprm:vendor_reminder_7:copy');
  assert.deepEqual(copies.map(m => m.to_email).sort(), ['audit@client.example', consultant.email, c.owner.email].sort());
  for (const m of copies) {
    assert.doesNotMatch(`${m.body_html}${m.body_text}`, /\/vendor\/q\/|\[link removed\]/, 'no personal link was ever in a copy');
    assert.doesNotMatch(m.body_text, /It is personal to you/);
    assert.match(m.body_text, /This is a copy of the email sent to Anita Rao \(anita@vault\.example\.net\)\. Any personal link in it is left out\./);
  }
  const delivered = fs.readFileSync(process.env.EMAIL_DEV_OUTBOX, 'utf8').split('=====').filter(x => /TO:\s+(audit@client|rules-consultant|rules-owner)/.test(x) && x.includes('SUBJ: Reminder'));
  assert.equal(delivered.length, 3);
  for (const x of delivered) assert.ok(!x.includes(ctx.token), 'the delivered copy has no token');
  assert.equal(await messages.reminders(db, { now: new Date(exp - 6 * DAY + 3600e3) }), 0);
  assert.equal((await mails(c.id, 'tprm:vendor_reminder_7:copy')).length, 3, 'copies are not sent twice either');
  const preview = await manager.get(`${R7}/preview?example=${ctx.a}&as=copy`);
  assert.match(preview.text, /This is a copy of the email sent to Anita Rao/);
  assert.doesNotMatch(preview.text, /\/vendor\/q\/|It is personal to you/);
  await reset();
});

test('the personal-link note cannot be removed or reworded, even by a changed record', async () => {
  await reset();
  const res = await save(manager, R7, b => {
    const out = { ...b, 'small[v1]': 'Keep it safe.' };
    for (const k of Object.keys(out)) if (/^block\[b\d+\]\[remove\]$/.test(k)) delete out[k];
    return out;
  });
  assert.equal(res.status, 302, toast(res));
  const item = await rules.load(db, firmId, 'vendor_reminder_7');
  const d = { toName: 'Anita', firmName: 'Firm', clientName: 'Bank', thirdPartyName: 'Vault', url: 'https://app.example/vendor/q/TOKEN', sentDay: '1 Dec 2026', until: '28 Dec 2026' };
  assert.match(rules.renderWith(item, d).text, /Keep it safe\. It is personal to you and stops working on 28 Dec 2026\. Please don't forward it: anyone who has it can answer on your behalf\./);
  const tampered = JSON.parse(JSON.stringify(item.cfg.wording));
  tampered.smallPrint = [{ text: 'Nothing here.', when: null, otherwise: false }];
  const m = rules.renderWith({ ...item, cfg: { ...item.cfg, wording: tampered } }, d);
  assert.match(m.text, /Nothing here\. It is personal to you and stops working on 28 Dec 2026\. Please don't forward it/);
  const cl = await rules.load(db, firmId, 'conditions_link');
  const w = rules.wordingIn('conditions_link', cl.cfg, null);
  w.smallPrint = [];
  const cm = rules.renderWith({ ...cl, cfg: { ...cl.cfg, wording: w } }, { ...d, conditions: [{ text: 'Encrypt', due: '' }] });
  assert.match(cm.text, /This link is personal to you and stops working on 28 Dec 2026\. Please don't forward it\./, 'the conditions link keeps its own shorter note');
  const page7 = (await page(manager, `${R7}/edit`)).text;
  assert.doesNotMatch(page7, /name="small\[v1\]"[^>]*>[^<]*It is personal/, 'the note is not an editable field');
  await reset();
});

test('wording is cleaned: code is shown as text, field values are escaped, and links must be web or email addresses', async () => {
  await reset();
  const bad = await save(manager, R7, b => ({ ...b, 'new_block[text]': 'Read [this](javascript:alert(1)) and {nonsense}' }));
  assert.equal(bad.status, 400);
  assert.match(bad.text, /must start with https:\/\/ or http:\/\/, or be mailto:/);
  assert.match(bad.text, /\{nonsense\} is not something this email can fill in/);
  assert.match(bad.text, /Read \[this\]\(javascript:alert\(1\)\) and \{nonsense\}<\/textarea>/, 'the typed text stays on the page');
  const ok = await save(manager, R7, b => ({ ...b, 'new_block[text]': '<script>alert(1)</script> See [our page](http://firm.example/help) and [the questionnaire]({link}).' }));
  assert.equal(ok.status, 302, toast(ok));
  const item = await rules.load(db, firmId, 'vendor_reminder_7');
  const m = rules.renderWith(item, { toName: '<b>Anita</b>', firmName: 'Firm', clientName: 'Bank & Co', thirdPartyName: 'Vault', url: 'https://app.example/vendor/q/T', sentDay: '1 Dec', until: '2 Dec' });
  assert.match(m.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt; See <a href="http:\/\/firm\.example\/help" style="color:#1f3a5f;">our page<\/a> and <a href="https:\/\/app\.example\/vendor\/q\/T"/);
  assert.match(m.html, /Dear &lt;b&gt;Anita&lt;\/b&gt;,/);
  assert.doesNotMatch(m.html, /<script>/);
  const copy = rules.renderWith(item, rules.copyData(item, { toName: 'Anita', clientName: 'Bank', url: 'https://app.example/vendor/q/T', until: '2 Dec' }), { copy: true, copyNote: 'Copy.' });
  assert.match(copy.html, /and the questionnaire\./, 'in a copy the link to their questionnaire is plain words');
  assert.doesNotMatch(copy.html, /vendor\/q\/T/);
  const addr = await save(manager, R7, b => ({ ...b, copy_addresses: 'not an address', reply_to: 'address', reply_address: 'x@y' }));
  assert.equal(addr.status, 400);
  assert.match(addr.text, /&#34;not&#34; is not an email address/);
  await reset();
});

test('turned off or outside the conditions, the job sends nothing; the guards and a reminder by hand still work', async () => {
  await reset();
  const c = await tprmClient('Rules Guard Client');
  const ctx = await linked(c, 'Guard Hosting');
  const [link] = await vlinks(ctx.a);
  const exp = new Date(link.expires_at).getTime();
  const off = await save(manager, R7, b => ({ ...b, intent: 'off' }));
  assert.match(toast(off), /Turned off/);
  assert.equal(await messages.reminders(db, { now: new Date(exp - 6 * DAY) }), 0);
  const list = await page(manager, '/tprm/settings/emails?state=off');
  assert.match(list.text, /data-tprm-email-row="vendor_reminder_7"[^>]*data-tprm-email-on="off"/);
  const byHand = await messages.manualReminder(db, { workspaceId: c.id, assessmentId: ctx.a, now: new Date(exp - 6 * DAY) });
  assert.equal(byHand.sent, true, 'a reminder sent by hand still goes');
  await reset();
  const cond = await save(manager, R7, b => ({ ...b, 'cond[c0][field]': 'criticality', 'cond[c0][op]': 'is', 'cond[c0][value]': 'criticality:critical', guards: 'none', 'guard[0]': 'remove' }));
  assert.equal(cond.status, 302, toast(cond));
  assert.equal((await rules.load(db, firmId, 'vendor_reminder_7')).cfg.conditions.length, 1);
  assert.equal(await messages.reminders(db, { now: new Date(exp - 6 * DAY + 3600e3) }), 0, 'a low-criticality supplier is left out');
  const who = await manager.get(`${R7}/edit?example=${ctx.a}&who=1`);
  assert.match(who.text, /Nobody gets it for this third party: it does not meet &#34;Criticality is Critical&#34;/);
  await reset();
  await db.prepare("UPDATE tp_third_parties SET status = 'exited' WHERE id = ?").run(ctx.tp);
  assert.equal(await messages.reminders(db, { now: new Date(exp - 6 * DAY + 2 * 3600e3) }), 0, 'an exited third party gets nothing');
  const b = await messages.base(db, c.id, ctx.a);
  const r = await messages.deliver(db, b, { kind: 'vendor_reminder_7', key: 'x', role: 'third_party', to: { name: 'A', email: VENDOR }, data: {}, manual: true });
  assert.equal(r.skipped, 'exited', 'the exited guard holds even for an email sent by hand');
  await db.prepare("UPDATE tp_third_parties SET status = 'in_use' WHERE id = ?").run(ctx.tp);
});

test('a firm\'s wording saved in the earlier editor still sends as before and opens in the new editor', async () => {
  await reset();
  await db.prepare(`INSERT INTO tp_email_templates (firm_id, kind, headline, format) VALUES (?, 'vendor_invitation', 'qweqwqewqwe', 'plain')`).run(firmId);
  const item = await rules.load(db, firmId, 'vendor_invitation');
  assert.equal(item.cfg.wording, null);
  assert.deepEqual(item.override.headline, 'qweqwqewqwe');
  const t = (await page(manager, '/tprm/settings/emails/vendor_invitation/edit')).text;
  assert.match(t, /name="heading\[v1\]" value="qweqwqewqwe"/);
  assert.match(t, /words your firm saved before this editor/);
  const saved = await save(manager, '/tprm/settings/emails/vendor_invitation', b => ({ ...b, copy_lead: '1' }));
  assert.equal(saved.status, 302, toast(saved));
  const row = await db.prepare(`SELECT headline, config FROM tp_email_templates WHERE firm_id = ? AND kind = 'vendor_invitation'`).get(firmId);
  assert.equal(row.headline, 'qweqwqewqwe', 'unchanged wording stays as it was saved');
  assert.equal(row.config.wording, undefined);
  assert.equal(row.config.copies.lead, true);
  await reset();
});

test('only a manager changes emails; consultants see them read-only and client users cannot reach them', async () => {
  await reset();
  const ro = await page(consultant.session, `${R7}/edit`);
  assert.doesNotMatch(ro.text, /data-tprm-email-save/);
  assert.match(ro.text, /name="days" value="7" disabled/);
  assert.equal((await consultant.session.post(`${R7}/edit`, { intent: 'save', days: '3' })).status, 403);
  assert.equal((await consultant.session.post(`${R7}/edit`, { intent: 'off' })).status, 403);
  const c = await tprmClient('Rules Client Users');
  const cs = makeClient(env.app);
  sessions.push(cs);
  const login = await cs.get('/login');
  const csrf = (login.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
  await cs.post('/login', { email: c.owner.email, password: PASSWORD, _csrf: csrf }, { csrf: false });
  for (const path of ['/tprm/settings/emails', `${R7}/edit`, `${R7}/preview`]) assert.ok([302, 403].includes((await cs.get(path)).status), `${path} is closed to client users`);
  assert.ok([302, 403].includes((await cs.post(`${R7}/edit`, { intent: 'save' })).status));
  assert.equal(await rules.load(db, firmId, 'vendor_reminder_7').then(i => i.row), null);
});

test('team emails can be changed too, and a copy follows', async () => {
  await reset();
  const kind = '/tprm/settings/emails/consultant_submitted';
  const res = await save(manager, kind, b => ({ ...b, copy_addresses: 'ops@firm.example', 'block[b1][text]': 'Hi {name, or \'team\'},' }));
  assert.equal(res.status, 302, toast(res));
  const item = await rules.load(db, firmId, 'consultant_submitted');
  const m = rules.renderWith(item, { toName: '', clientName: 'Bank', thirdPartyName: 'Vault', submittedDay: '1 Dec', total: 3, url: 'https://app.example/x' });
  assert.match(m.text, /Hi team,/);
  assert.equal(item.cfg.copies.addresses[0], 'ops@firm.example');
  await reset();
});

test('copies respect a person\'s email opt-out, and replies can go to the lead', async () => {
  await reset();
  const c = await tprmClient('Rules Opt Out Client');
  const ctx = await linked(c, 'Opt Out Hosting');
  assert.equal((await save(manager, R7, b => ({ ...b, copy_lead: '1', copy_owner: '1', reply_to: 'lead' }))).status, 302);
  const was = (await db.prepare('SELECT tprm_email_notify FROM users WHERE id = ?').get(consultant.id)).tprm_email_notify;
  await db.prepare("UPDATE users SET tprm_email_notify = 'off' WHERE id = ?").run(consultant.id);
  try {
    const [link] = await vlinks(ctx.a);
    assert.ok(await messages.reminders(db, { now: new Date(new Date(link.expires_at).getTime() - 6 * DAY) }) >= 1);
    assert.deepEqual((await mails(c.id, 'tprm:vendor_reminder_7:copy')).map(m => m.to_email), [c.owner.email], 'the lead turned emails off, so only the owner gets a copy');
    const b = await messages.base(db, c.id, ctx.a);
    assert.equal(await rules.replyToFor(db, b, (await rules.load(db, firmId, 'vendor_reminder_7')).cfg), consultant.email);
  } finally {
    await db.prepare('UPDATE users SET tprm_email_notify = ? WHERE id = ?').run(was, consultant.id);
    await reset();
  }
});

test('stop when they open the questionnaire: an opened link gets no more reminders', async () => {
  await reset();
  const c = await tprmClient('Rules Opened Client');
  const ctx = await linked(c, 'Opened Hosting');
  assert.equal((await save(manager, R7, b => ({ ...b, stop: 'opened' }))).status, 302);
  const [link] = await vlinks(ctx.a);
  await db.prepare('UPDATE tp_vendor_requests SET last_opened_at = now() WHERE id = ?').run(link.id);
  await messages.reminders(db, { now: new Date(new Date(link.expires_at).getTime() - 6 * DAY) });
  assert.equal((await mails(c.id, 'tprm:vendor_reminder_7')).length, 0);
  await reset();
});

test('self-filling lists: a supplier sees only findings shared with it, and the questions still to answer', async () => {
  await reset();
  const c = await tprmClient('Rules Lists Client');
  const ctx = await linked(c, 'Lists Hosting');
  const add = async (title, severity) => Number((await db.prepare(`INSERT INTO tp_findings (workspace_id, assessment_id, severity, title) VALUES (?, ?, ?, ?)`).run(c.id, ctx.a, severity, title)).lastInsertRowid);
  const shared = await add('Backups are not encrypted', 'high');
  await add('Internal note only', 'low');
  await db.prepare(`INSERT INTO tp_issues (workspace_id, assessment_id, finding_id, title, body, shared_by) VALUES (?, ?, ?, ?, ?, ?)`).run(c.id, ctx.a, shared, 'Backups', 'Please encrypt.', consultant.id);
  const b = await messages.base(db, c.id, ctx.a);
  const item = await rules.load(db, firmId, 'vendor_reminder_7');
  const w = rules.wordingIn('vendor_reminder_7', item.cfg, null);
  w.blocks.push({ type: 'auto', auto: 'open findings', when: null, otherwise: false }, { type: 'auto', auto: 'unanswered questions', when: null, otherwise: false });
  const withList = { ...item, cfg: { ...item.cfg, wording: w } };
  const [link] = await vlinks(ctx.a);
  const d = await messages.withLists(db, b, withList, { questionnaireId: link.questionnaire_id });
  assert.deepEqual(d.openFindings.map(f => f.title), ['Backups are not encrypted']);
  assert.ok(d.unansweredQuestions.length > 0 && d.unansweredQuestions[0].id && d.unansweredQuestions[0].text, 'unanswered questions come with their wording');
  const team = await rules.load(db, firmId, 'consultant_submitted');
  const tw = rules.wordingIn('consultant_submitted', team.cfg, null);
  tw.blocks.push({ type: 'auto', auto: 'open findings', when: null, otherwise: false });
  const td = await messages.withLists(db, b, { ...team, cfg: { ...team.cfg, wording: tw } }, {});
  assert.equal(td.openFindings.length, 2, 'your team sees every open finding');
  const m = rules.renderWith(withList, { ...d, toName: 'Anita', clientName: 'Bank', firmName: 'Firm', url: null, until: '1 Jan', sentDay: '1 Dec' });
  assert.match(m.text, /- Backups are not encrypted \(High\)/);
  assert.doesNotMatch(m.text, /Internal note only/);
});

test('the questionnaire invitation follows the firm\'s changes, and its copy carries no link', async () => {
  await reset();
  const inv = '/tprm/settings/emails/vendor_invitation';
  assert.equal((await save(manager, inv, b => ({ ...b, copy_addresses: 'procurement@client.example', 'subject[v3]': 'Questions from {firm} for {client}', 'subject[v2]': 'Questions from {firm} for {client}' }))).status, 302);
  const c = await tprmClient('Rules Invite Client');
  const res = await manager.post(`/tprm/clients/${c.id}/third-parties`, { name: 'Invite Hosting', status: 'in_use' });
  const tp = idIn(res.location, /third-parties\/(\d+)/);
  await manager.post(`/tprm/clients/${c.id}/third-parties/${tp}/services`, { description: 'Hosted service' });
  const started = await consultant.session.post(`/tprm/clients/${c.id}/third-parties/${tp}/assessments`, {});
  const a = idIn(started.location, /assessments\/(\d+)/);
  const svc = (await db.prepare('SELECT id FROM tp_services WHERE workspace_id=? AND third_party_id=?').all(c.id, tp)).map(r => String(r.id));
  const body = { services: svc, intent: 'set_tier', row_version: String((await db.prepare('SELECT row_version FROM tp_assessments WHERE id=?').get(a)).row_version) };
  for (const [q, x] of Object.entries(LOW)) body[`answers[${q}]`] = x;
  await consultant.session.post(`${aBase(c.id, tp, a)}/scope`, body);
  const qb = `${aBase(c.id, tp, a)}/questionnaire`;
  await consultant.session.post(qb, {});
  const q = await db.prepare('SELECT row_version FROM tp_questionnaires WHERE assessment_id=?').get(a);
  const made = await consultant.session.post(`${qb}/links`, { recipient_name: 'Anita Rao', recipient_email: VENDOR, row_version: String(q.row_version), send_email: '1' });
  const url = (made.text.match(/value="([^"]*\/vendor\/q\/[A-Za-z0-9_-]+)"/) || [])[1];
  const token = url ? url.split('/vendor/q/')[1] : null;
  const [main] = await db.prepare(`SELECT * FROM email_outbox WHERE workspace_id=? AND related_type='tp_vendor_request'`).all(c.id);
  assert.ok(main, 'the invitation was sent');
  assert.match(main.subject, /^Questions from .* for Rules Invite Client$/);
  const copies = await mails(c.id, 'tprm:vendor_invitation:copy');
  assert.deepEqual(copies.map(m => m.to_email), ['procurement@client.example']);
  assert.doesNotMatch(`${copies[0].body_html}${copies[0].body_text}`, /\/vendor\/q\/|\[link removed\]|personal to you/);
  if (token) {
    const delivered = fs.readFileSync(process.env.EMAIL_DEV_OUTBOX, 'utf8').split('=====').filter(x => x.includes('TO:   procurement@client.example'));
    assert.ok(delivered.length && delivered.every(x => !x.includes(token)), 'the delivered copy has no token');
  }
  await reset();
});

test('a consultant sees sample details only, not other clients\' third parties, in the email pages', async () => {
  await reset();
  const c = await tprmClient('Rules Hidden Client');
  const ctx = await linked(c, 'Hidden Example Hosting');
  const own = await page(consultant.session, `${R7}/edit?example=${ctx.a}`);
  assert.doesNotMatch(own.text, /Example: Hidden Example Hosting/);
  const prev = await consultant.session.get(`${R7}/preview?example=${ctx.a}`);
  assert.doesNotMatch(prev.text, /Hidden Example Hosting/);
  const mgr = await page(manager, `${R7}/edit?example=${ctx.a}`);
  assert.match(mgr.text, /Example: Hidden Example Hosting at Rules Hidden Client/);
});

const editorShape = (body, sequence, extra = {}) => {
  const out = {};
  for (const [k, v] of Object.entries(body)) if (!/^block\[b(\d+|__i__)\]/.test(k) || sequence.some(s => k.startsWith(`block[b${s.i}]`))) out[k] = v;
  sequence.forEach((s, n) => {
    for (const [k, v] of Object.entries(s.set || {})) out[`block[b${s.i}][${k}]`] = v;
    out[`block[b${s.i}][order]`] = String(n + 1);
  });
  return { ...out, ...extra, 'new_block[text]': '', 'new_block[when]': '', 'new_block[auto]': '', 'new_block[after]': '' };
};

test('the one-box editor and the plain form save the same email for the same edits', async () => {
  await reset();
  const shown = formOf((await page(manager, `${R7}/edit`)).text);
  const edited = 'If you need more time, write to {contact}. We can move the date.';
  const form = {
    ...shown, 'block[b2][order]': '1', 'block[b0][order]': '2', 'block[b1][order]': '3', 'block[b3][order]': '4', 'block[b3][when]': 'name',
    'block[b6][text]': edited, 'block[b7][remove]': '1', 'new_block[text]': 'Split part.', 'new_block[when]': 'name', 'new_block[after]': '1',
  };
  const editor = editorShape(shown, [
    { i: 2 }, { i: 8, set: { type: 'para', text: 'Split part.', when: 'name' } }, { i: 0 }, { i: 1 }, { i: 3, set: { when: 'name' } }, { i: 4 }, { i: 5 }, { i: 6, set: { text: edited } },
  ]);
  assert.ok(!Object.keys(editor).some(k => /\[remove\]|b__i__|block\[b7\]/.test(k)), 'the editor posts no remove ticks, template fields or removed paragraphs');
  const viaEditor = await manager.post(`${R7}/edit`, { intent: 'save', ...editor });
  assert.equal(viaEditor.status, 302, toast(viaEditor));
  const fromEditor = await rules.load(db, firmId, 'vendor_reminder_7');
  await reset();
  const saved = await manager.post(`${R7}/edit`, { intent: 'save', ...form });
  assert.equal(saved.status, 302, toast(saved));
  assert.match(toast(saved), /Email saved/);
  const after = await rules.load(db, firmId, 'vendor_reminder_7');
  assert.deepEqual(rules.stored('vendor_reminder_7', fromEditor.cfg), rules.stored('vendor_reminder_7', after.cfg));
  assert.deepEqual(after.cfg.wording.blocks.map(b => [b.text.slice(0, 12), b.when, b.otherwise]), [
    ['This is a re', null, false], ['Split part.', 'name', false], ['Dear {name},', 'name', false], ['Hello,', null, true],
    ['Sign in with', 'name', false], ['Open it with', 'link', true], ['Open it with', null, true], ['If you need ', 'contact and link', false],
  ]);
  const t = (await page(manager, `${R7}/edit`)).text;
  assert.match(t, /data-tprm-email-differences>[\s\S]*?Left out: &#34;If you cannot find the link/);
  await reset();
});

test('the editor moving an Otherwise paragraph to the top saves it as a plain paragraph, as the form does', async () => {
  await reset();
  const shown = formOf((await page(manager, `${R7}/edit`)).text);
  const order = [1, 0, 2, 3, 4, 5, 6, 7].map(i => ({ i }));
  const editor = editorShape(shown, order);
  delete editor['block[b1][otherwise]'];
  assert.equal((await manager.post(`${R7}/edit`, { intent: 'save', ...editor })).status, 302);
  const a = await rules.load(db, firmId, 'vendor_reminder_7');
  await reset();
  assert.equal((await manager.post(`${R7}/edit`, { intent: 'save', ...shown, 'block[b1][order]': '0' })).status, 302);
  const b = await rules.load(db, firmId, 'vendor_reminder_7');
  assert.deepEqual(a.cfg.wording.blocks, b.cfg.wording.blocks);
  assert.deepEqual(a.cfg.wording.blocks.slice(0, 2).map(x => [x.text, x.otherwise]), [['Hello,', false], ['Dear {name},', false]]);
  await reset();
});

test('the personal-link note in the small print cannot be removed or reworded from the page', async () => {
  await reset();
  const shown = formOf((await page(manager, `${R7}/edit`)).text);
  const res = await manager.post(`${R7}/edit`, { intent: 'save', ...shown, 'small[v1]': '', 'small[v1][note]': '', 'small[v1][locked]': '', copy_lead: '1' });
  assert.equal(res.status, 302, toast(res));
  const item = await rules.load(db, firmId, 'vendor_reminder_7');
  assert.equal(item.cfg.wording.smallPrint[1].note, 'linkFoot');
  const t = (await page(manager, `${R7}/edit`)).text;
  assert.match(t, /data-tprm-email-locked><p>It is personal to you and stops working on <b>\{link end date\}<\/b>/);
  assert.doesNotMatch(t, /name="small\[v1\]"[^>]*>[^<]*It is personal/);
  const prev = await manager.get(`${R7}/preview`);
  assert.match(prev.text, /It is personal to you and stops working on/);
  await reset();
});

test('the email editor renders real buttons and keyboard menus, with the plain fields kept for when scripts are off', async () => {
  await reset();
  const t = (await page(manager, `${R7}/edit`)).text;
  const tools = (t.match(/<div class="em-tools"[\s\S]*?<div class="em-blocks"/) || [''])[0];
  for (const label of ['aria-label="Bold"', 'aria-label="Italic"', '>List<', '>Insert link<', '>Insert field<', '>Add a button<', '>Show only if<']) assert.ok(tools.includes(label), `toolbar has ${label}`);
  assert.doesNotMatch(tools, /<select|<a /, 'every toolbar control is a button');
  assert.equal((tools.match(/aria-haspopup="true" aria-expanded="false" aria-controls="em-pop-(link|field|if)"/g) || []).length, 3);
  assert.match(tools, /id="em-pop-if" role="menu"[\s\S]*?role="menuitem" data-tprm-email-wrap="name">the person has a name on record</);
  assert.match(tools, /role="menuitem" data-tprm-email-field="contact">/);
  assert.match(t, /data-tprm-email-rich role="textbox" aria-multiline="true" aria-label="Paragraph 1"/);
  assert.match(t, /<template data-tprm-email-tpl="para">[\s\S]*?name="block\[b__i__\]\[text\]"/);
  assert.match(t, /name="block\[b0\]\[when\]"[\s\S]*?name="block\[b0\]\[otherwise\]"[\s\S]*?name="block\[b0\]\[order\]" value="1"[\s\S]*?name="block\[b0\]\[remove\]"/);
  assert.match(t, /name="new_block\[text\]"/);
  assert.doesNotMatch(t, /\u2014/);
  const ro = (await page(consultant.session, `${R7}/edit`)).text;
  assert.doesNotMatch(ro, /data-tprm-email-tools|data-tprm-email-tpl|name="new_block/);
  assert.match(ro, /data-tprm-email-cap>Show only if the person has a name on record</);
});
