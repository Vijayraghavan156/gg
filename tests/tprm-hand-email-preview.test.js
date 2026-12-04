'use strict';

process.env.EMAIL_DELIVERY_DISABLED = '0';
for (const name of ['RESEND_API_KEY', 'BREVO_API_KEY', 'GMAIL_USER', 'GMAIL_APP_PASSWORD', 'SES_REGION']) process.env[name] = '';
process.env.EMAIL_DEV_OUTBOX = require('node:path').join(require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'tprm-hand-preview-')), 'outbox.log');

const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcrypt');
const { bootClient, makeClient } = require('./helpers');

const PASSWORD = 'tprm-hand-preview-password-1234';
const LOW = {
  data_handled: 'none', service_stops: 'minor', system_access: 'none', regulated: 'no', replaceability: 'easily',
  delivery_model: 'vendor_hosted', payments_records: 'no', sites_data: 'no',
};

let env;
let manager;
let db;
let firmId;
let consultant;
const sessions = [];

test.before(async () => {
  env = await bootClient();
  manager = env.client;
  db = require('../db').db;
  firmId = (await db.prepare('SELECT id FROM firms ORDER BY id LIMIT 1').get()).id;
  consultant = await makeUser('hand-preview-consultant@test.local', { role: 'consultant', name: 'Casey Preview' });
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
  await db.prepare('INSERT INTO workspace_members (workspace_id,user_id,role) VALUES (?,?,?)').run(id, consultant.id, 'consultant');
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const owner = await makeUser(`hand-owner-${slug}@test.local`, { type: 'client', workspaceId: id, memberRole: 'client_owner', name: `Owner of ${name}` });
  return { id, owner };
}

const idIn = (location, pattern) => Number((String(location).match(pattern) || [])[1]);
const toast = res => decodeURIComponent(String(res.location || '').replace(/\+/g, ' '));
const tpBase = (ws, tp) => `/tprm/clients/${ws}/third-parties/${tp}`;
const aBase = (ws, tp, a) => `${tpBase(ws, tp)}/assessments/${a}`;
const rBase = (ws, tp, a) => `${aBase(ws, tp, a)}/recommendations`;
const recPage = (ws, rid) => `/workspaces/${ws}/client-portal/third-party-risk/recommendations/${rid}`;
const assessmentRow = async id => db.prepare('SELECT * FROM tp_assessments WHERE id=?').get(id);
const recRow = async id => db.prepare('SELECT * FROM tp_recommendations WHERE id=?').get(id);
const sent = async (ws, type) => db.prepare('SELECT * FROM email_outbox WHERE workspace_id=? AND related_type=? ORDER BY id').all(ws, type);
const outboxCount = async ws => (await db.prepare('SELECT COUNT(*)::int AS n FROM email_outbox WHERE workspace_id=?').get(ws)).n;
const decode = t => String(t).replace(/&#34;|&quot;/g, '"').replace(/&#39;/g, '\'').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const previewBody = html => decode((String(html).match(/<pre class="tpa-pre"[^>]*>([\s\S]*?)<\/pre>/) || [])[1] || '');
const previewSubject = html => decode((String(html).match(/data-tprm-preview-subject><strong>([\s\S]*?)<\/strong>/) || [])[1] || '');
const sendForm = html => {
  const m = String(html).match(/<form method="POST" action="([^"]+)"[^>]*data-tprm-preview-send-form>([\s\S]*?)<\/form>/);
  assert.ok(m, 'the preview has a send form');
  const fields = {};
  for (const [, k, v] of m[2].matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) {
    if (k === '_csrf') continue;
    const val = decode(v);
    if (fields[k] === undefined) fields[k] = val;
    else fields[k] = [].concat(fields[k], val);
  }
  return { action: decode(m[1]), fields };
};
const sameWords = t => String(t).replace(/https?:\/\/[^\s)]+/g, 'LINK').replace(/\[link removed\]/g, 'LINK').trim();

async function addThirdParty(ws, name) {
  const res = await manager.post(`/tprm/clients/${ws}/third-parties`, { name, status: 'proposed' });
  assert.equal(res.status, 302);
  const tp = idIn(res.location, /third-parties\/(\d+)/);
  assert.equal((await manager.post(`/tprm/clients/${ws}/third-parties/${tp}/services`, { description: 'Hosted service' })).status, 302);
  return tp;
}

async function withQuestionnaire(c, name) {
  const tp = await addThirdParty(c.id, name);
  const started = await consultant.session.post(`/tprm/clients/${c.id}/third-parties/${tp}/assessments`, {});
  const a = idIn(started.location, /assessments\/(\d+)/);
  await db.prepare(`UPDATE tp_assessments SET status = 'tier_confirmed', final_tier = 'high', scored_tier = 'high', proposed_by = ?, proposed_at = now(),
    confirmed_by = ?, confirmed_at = now(), lead_consultant_id = ? WHERE id = ?`).run(consultant.id, consultant.id, consultant.id, a);
  const ws = await db.prepare('SELECT * FROM workspaces WHERE id = ?').get(c.id);
  const actor = { user: consultant, ws, perms: new Set(['tp.view', 'tp.manage', 'tp.review']) };
  const q = await require('../lib/tprm/questionnaires').prepare(db, actor, tp, a, { delivery_model: 'vendor_hosted' });
  return { ws: c.id, tp, a, q, actor };
}

async function inForce(c, name) {
  const tp = await addThirdParty(c.id, name);
  const started = await consultant.session.post(`/tprm/clients/${c.id}/third-parties/${tp}/assessments`, {});
  const a = idIn(started.location, /assessments\/(\d+)/);
  const svc = (await db.prepare('SELECT id FROM tp_services WHERE workspace_id=? AND third_party_id=?').all(c.id, tp)).map(r => String(r.id));
  const body = { services: svc, intent: 'set_tier', row_version: String((await assessmentRow(a)).row_version) };
  for (const [q, x] of Object.entries(LOW)) body[`answers[${q}]`] = x;
  assert.equal((await consultant.session.post(`${aBase(c.id, tp, a)}/scope`, body)).status, 302);
  assert.equal((await consultant.session.post(`${aBase(c.id, tp, a)}/details`, {
    client_decision_owner_id: String(c.owner.id), due_date: '', row_version: String((await assessmentRow(a)).row_version) })).status, 302);
  assert.equal((await consultant.session.post(rBase(c.id, tp, a), { row_version: String((await assessmentRow(a)).row_version) })).status, 302);
  const rid = Number((await db.prepare('SELECT id FROM tp_recommendations WHERE assessment_id=? ORDER BY version DESC').get(a)).id);
  assert.equal((await consultant.session.post(`${rBase(c.id, tp, a)}/${rid}`, {
    outcome: 'approve_with_conditions', residual_rating: 'medium', rationale: 'Adequate with three fixes.', valid_until: '2099-12-31',
    'conditions[0][description]': 'Enforce MFA for all admin accounts', 'conditions[0][owner]': 'vendor', 'conditions[0][due_date]': '2099-06-30',
    'conditions[1][description]': 'Rotate the backup encryption keys', 'conditions[1][owner]': 'vendor', 'conditions[1][due_date]': '2099-07-31',
    'conditions[2][description]': 'Send the latest penetration test summary', 'conditions[2][owner]': 'vendor', 'conditions[2][due_date]': '2099-08-31',
    row_version: String((await recRow(rid)).row_version) })).status, 302);
  const issued = await consultant.session.post(`${rBase(c.id, tp, a)}/${rid}/issue`, { row_version: String((await recRow(rid)).row_version) });
  assert.equal(issued.status, 302);
  assert.equal((await recRow(rid)).status, 'issued', toast(issued));
  if (!c.owner.session) c.owner.session = await signIn(c.owner.email);
  await c.owner.session.get(recPage(c.id, rid));
  assert.equal((await c.owner.session.post(`${recPage(c.id, rid)}/decision`, { outcome: 'approve_with_conditions' })).status, 302);
  await db.prepare('UPDATE tp_assessments SET lead_consultant_id = ? WHERE id = ?').run(consultant.id, a);
  return { ws: c.id, tp, a, rid };
}

test('the invitation preview is word for word the email that is sent, document list included, and the reminder preview matches its send', async () => {
  const c = await tprmClient('Hand Preview Invite');
  const ctx = await withQuestionnaire(c, 'Ledger Print Ltd');
  const facts = await require('../lib/tprm/vendor-answers').invitationFacts(db, { workspaceId: ctx.ws, assessmentId: ctx.a, questionnaireId: Number(ctx.q.id), firmId, clientName: 'Hand Preview Invite' });
  assert.ok(facts.documentGroups.length > 0, 'the questionnaire asks for named documents');

  const before = await outboxCount(ctx.ws);
  const shown = await consultant.session.post(`${aBase(ctx.ws, ctx.tp, ctx.a)}/questionnaire/email-preview`, {
    preview_kind: 'vendor_invitation', row_version: String(ctx.q.row_version), recipient_name: 'Priya Vendor', recipient_email: 'priya@ledger.example.net',
    expires_in_days: '21', send_email: '1',
  });
  assert.equal(shown.status, 200);
  assert.equal(await outboxCount(ctx.ws), before, 'the preview sends nothing');
  assert.equal((await db.prepare('SELECT COUNT(*)::int AS n FROM tp_vendor_requests WHERE workspace_id = ?').get(ctx.ws)).n, 0, 'and makes no link');
  const body = previewBody(shown.text);
  assert.match(body, /It will help to have these documents to hand:/);
  assert.match(body, new RegExp(`${facts.documentGroups[0].group.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(${facts.documentGroups[0].count}\\)`));

  const form = sendForm(shown.text);
  assert.match(form.action, /\/questionnaire\/links$/);
  const made = await consultant.session.post(form.action, form.fields);
  assert.equal(made.status, 200);
  const [mail] = await sent(ctx.ws, 'tp_vendor_request');
  assert.ok(mail, 'the invitation was sent');
  assert.equal(previewSubject(shown.text), mail.subject);
  assert.equal(sameWords(body), sameWords(mail.body_text), 'the preview body is the sent body, word for word');

  const rem = await consultant.session.post(`${aBase(ctx.ws, ctx.tp, ctx.a)}/questionnaire/email-preview`, { preview_kind: 'vendor_reminder_7' });
  assert.equal(rem.status, 200);
  const remForm = sendForm(rem.text);
  assert.match(remForm.action, /\/questionnaire\/remind$/);
  const reminded = await consultant.session.post(remForm.action, remForm.fields);
  assert.equal(reminded.status, 302);
  const [r] = await sent(ctx.ws, 'tprm:vendor_reminder_7');
  assert.equal(previewSubject(rem.text), r.subject);
  assert.equal(sameWords(previewBody(rem.text)), sameWords(r.body_text), 'the reminder preview is the sent reminder, word for word');

  const again = await consultant.session.post(`${aBase(ctx.ws, ctx.tp, ctx.a)}/questionnaire/email-preview`, { preview_kind: 'vendor_reminder_7' });
  assert.equal(again.status, 302, 'a second reminder the same day is refused before the preview');
  assert.match(decode((await consultant.session.get(again.location)).text), /No reminder sent: a reminder already went today/);
});

test('the conditions link preview lists the supplier\'s real conditions, word for word as sent', async () => {
  const c = await tprmClient('Hand Preview Conditions');
  const ctx = await inForce(c, 'Vault Print Ltd');
  const shown = await consultant.session.post(`${aBase(ctx.ws, ctx.tp, ctx.a)}/questionnaire/email-preview`, {
    preview_kind: 'conditions_link', recipient_name: 'Meera Vendor', recipient_email: 'meera@vault.example.net', expires_in_days: '30', send_email: '1',
  });
  assert.equal(shown.status, 200);
  const body = previewBody(shown.text);
  assert.match(body, /these conditions are met:/);
  assert.match(body, /Enforce MFA for all admin accounts[\s\S]*Rotate the backup encryption keys[\s\S]*Send the latest penetration test summary/);
  assert.doesNotMatch(body, /Encrypt the print servers|this condition is met/);
  assert.equal((await db.prepare('SELECT COUNT(*)::int AS n FROM tp_condition_links WHERE workspace_id = ?').get(ctx.ws)).n, 0, 'the preview makes no link');

  const form = sendForm(shown.text);
  assert.match(form.action, /\/conditions-link$/);
  const made = await consultant.session.post(form.action, form.fields);
  assert.equal(made.status, 200);
  const [mail] = await sent(ctx.ws, 'tprm:conditions_link');
  assert.ok(mail, 'the conditions link email was sent');
  assert.equal(previewSubject(shown.text), mail.subject);
  assert.equal(sameWords(body), sameWords(mail.body_text), 'the preview body is the sent body, word for word');
});

test('every hand-sent reminder and reopen goes through the preview first, with JavaScript off', async () => {
  const c = await tprmClient('Hand Preview Routes');
  const ctx = await withQuestionnaire(c, 'Route Print Ltd');
  const linked = await consultant.session.post(`${aBase(ctx.ws, ctx.tp, ctx.a)}/questionnaire/links`, {
    row_version: String(ctx.q.row_version), recipient_name: 'Ravi Vendor', recipient_email: 'ravi@route.example.net', expires_in_days: '21' });
  assert.equal(linked.status, 200);

  const answers = (await consultant.session.get(`${tpBase(ctx.ws, ctx.tp)}?tab=answers`)).text;
  assert.match(answers, /<form method="POST" action="[^"]*\/questionnaire\/email-preview" class="fh-inline" data-tprm-q1-remind="\d+">\s*<input type="hidden" name="_csrf" value="[^"]*">\s*<input type="hidden" name="preview_kind" value="vendor_reminder_7">/);
  assert.match(answers, /<form method="POST" action="[^"]*\/questionnaire\/email-preview" class="tpu-inline" data-tprm-questionnaire-remind="\d+">[\s\S]*?name="preview_kind" value="vendor_reminder_7"/);
  assert.doesNotMatch(answers, /action="[^"]*\/remind"[^>]*data-tprm-(q1|questionnaire)-remind/);

  const list = (await consultant.session.get('/tprm/questionnaires')).text;
  assert.match(list, new RegExp(`action="/tprm/clients/${ctx.ws}/questionnaires-out/${ctx.a}/remind-preview" class="tpu-inline-form" data-tprm-out-remind`));
  const before = await outboxCount(ctx.ws);
  const shown = await consultant.session.post(`/tprm/clients/${ctx.ws}/questionnaires-out/${ctx.a}/remind-preview`, {});
  assert.equal(shown.status, 200);
  assert.match(shown.text, /data-tprm-preview-to>Ravi Vendor &lt;ravi@route\.example\.net&gt;</);
  assert.equal(await outboxCount(ctx.ws), before, 'the preview sends nothing');
  const form = sendForm(shown.text);
  assert.equal(form.action, `/tprm/clients/${ctx.ws}/questionnaires-out/${ctx.a}/remind`);
  const reminded = await consultant.session.post(form.action, form.fields);
  assert.match(reminded.location, /^\/tprm\/questionnaires/);
  assert.equal(await outboxCount(ctx.ws), before + 1, 'the reminder went from the preview\'s send button');

  const link = await db.prepare(`SELECT id, row_version FROM tp_vendor_requests WHERE workspace_id = ? AND assessment_id = ? AND status = 'active'`).get(ctx.ws, ctx.a);
  const q = await db.prepare('SELECT row_version FROM tp_questionnaires WHERE id = ?').get(ctx.q.id);
  assert.equal((await consultant.session.post(`${aBase(ctx.ws, ctx.tp, ctx.a)}/questionnaire/links/${link.id}/revoke`, { row_version: String(link.row_version) })).status, 302);
  const reopenPage = (await consultant.session.get(`${tpBase(ctx.ws, ctx.tp)}?tab=answers`)).text;
  const reopen = reopenPage.match(/<form method="POST" action="([^"]+)" class="tpu-inline" data-tprm-questionnaire-reopen="\d+">([\s\S]*?)<\/form>/);
  assert.ok(reopen, 'Reopen is offered');
  assert.match(reopen[1], /\/questionnaire\/email-preview$/);
  assert.match(reopen[2], /name="preview_kind" value="vendor_invitation"/);
  const fields = {};
  for (const [, k, v] of reopen[2].matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) if (k !== '_csrf') fields[k] = decode(v);
  assert.ok(Number(fields.row_version) >= Number(q.row_version));
  const reopenShown = await consultant.session.post(reopen[1], fields);
  assert.equal(reopenShown.status, 200, 'Reopen shows the email first');
  assert.equal(await outboxCount(ctx.ws), before + 1, 'only the reminder went so far');
  assert.match(sendForm(reopenShown.text).action, /\/questionnaire\/links$/);

  const home = (await consultant.session.get(`/tprm/clients/${ctx.ws}`)).text;
  assert.match(home, new RegExp(`formaction="/tprm/clients/${ctx.ws}/third-parties/bulk-remind-preview" data-tprm-bulk-remind>Send a reminder<`));
});

test('the bulk reminder previews one email with every recipient, and its send posts each ticked third party', async () => {
  const c = await tprmClient('Hand Preview Bulk');
  const one = await withQuestionnaire(c, 'Bulk One Ltd');
  const two = await withQuestionnaire(c, 'Bulk Two Ltd');
  const none = await addThirdParty(c.id, 'Bulk None Ltd');
  for (const [x, who] of [[one, 'Asha One'], [two, 'Bala Two']]) {
    assert.equal((await consultant.session.post(`${aBase(x.ws, x.tp, x.a)}/questionnaire/links`, {
      row_version: String(x.q.row_version), recipient_name: who, recipient_email: `${who.split(' ')[0].toLowerCase()}@bulk.example.net`, expires_in_days: '21' })).status, 200);
  }
  const before = await outboxCount(c.id);
  const shown = await consultant.session.post(`/tprm/clients/${c.id}/third-parties/bulk-remind-preview`, {
    ids: [String(one.tp), String(two.tp), String(none)], back: `/tprm/clients/${c.id}`,
    _tp_confirm_title: 'Apply this to each ticked third party?', _tp_confirm_action: 'Go ahead' });
  assert.equal(shown.status, 200, 'the preview is the only step before sending');
  assert.match(shown.text, /data-tprm-hand-email-preview/);
  assert.match(shown.text, /data-tprm-preview-to>Asha One &lt;asha@bulk\.example\.net&gt;</);
  assert.match(shown.text, /data-tprm-preview-recipients>[\s\S]*?Bulk Two Ltd: Bala Two &lt;bala@bulk\.example\.net&gt;/);
  assert.match(shown.text, /data-tprm-preview-not-sent>[\s\S]*?Bulk None Ltd: no review open/);
  assert.equal(await outboxCount(c.id), before, 'the preview sends nothing');
  const form = sendForm(shown.text);
  assert.equal(form.action, `/tprm/clients/${c.id}/third-parties/bulk-remind`);
  assert.deepEqual(form.fields.ids, [String(one.tp), String(two.tp)], 'one hidden field per third party');
  const done = await consultant.session.post(form.action, form.fields);
  assert.equal(done.status, 302);
  assert.equal((await sent(c.id, 'tprm:vendor_reminder_7')).length, 2);
});

test('the supplier home says the questionnaire was closed after a not-returned close, and the closing email does not mention their answers', async () => {
  const c = await tprmClient('Hand Preview Closed');
  const ctx = await withQuestionnaire(c, 'Closed Print Ltd');
  const made = await consultant.session.post(`${aBase(ctx.ws, ctx.tp, ctx.a)}/questionnaire/links`, {
    row_version: String(ctx.q.row_version), recipient_name: 'Nina Vendor', recipient_email: 'nina@closed.example.net', expires_in_days: '21' });
  assert.equal(made.status, 200);
  await db.prepare(`INSERT INTO tp_vendor_people (workspace_id, third_party_id, name, email, role, status) VALUES (?, ?, 'Nina Vendor', 'nina@closed.example.net', 'main', 'active')
    ON CONFLICT DO NOTHING`).run(ctx.ws, ctx.tp);
  const q = await db.prepare('SELECT row_version FROM tp_questionnaires WHERE id = ?').get(ctx.q.id);
  const closed = await consultant.session.post(`${aBase(ctx.ws, ctx.tp, ctx.a)}/questionnaire/not-returned`, { reason: 'No reply after three reminders', row_version: String(q.row_version) });
  assert.match(toast(closed), /Questionnaire closed as not returned/);

  const person = await db.prepare(`SELECT p.*, w.client_name, t.name AS third_party_name FROM tp_vendor_people p JOIN workspaces w ON w.id = p.workspace_id
    JOIN tp_third_parties t ON t.workspace_id = p.workspace_id AND t.id = p.third_party_id WHERE p.workspace_id = ? AND p.third_party_id = ? AND p.role = 'main'`).get(ctx.ws, ctx.tp);
  const home = await require('../lib/tprm/vendor-portal').homeData(db, { people: [person], firmId, email: person.email });
  const row = home.list.find(x => x.id === ctx.a && !x.extra);
  assert.equal(row.status, 'Closed without your answers');
  assert.notEqual(row.status, 'Waiting for a new link');
  assert.equal(row.open, false);
  assert.equal(row.action, null);
  assert.equal(row.due, null);

  await db.prepare(`UPDATE tp_assessments SET status = 'recommendation_issued' WHERE id = ?`).run(ctx.a);
  await require('../lib/tprm/messages').reviewComplete(db, { workspaceId: ctx.ws, assessmentId: ctx.a });
  const [mail] = await sent(ctx.ws, 'tprm:vendor_review_complete');
  assert.ok(mail, 'the closing email went');
  assert.equal(mail.subject, 'Your security review for Hand Preview Closed is complete');
  assert.match(mail.body_text, /The questionnaire was closed before you sent your answers, so the review went ahead without them/);
  assert.doesNotMatch(mail.body_text, /review of your answers|see your answers/);
});

async function setLinks(where, set, ...args) {
  await db.exec('ALTER TABLE tp_vendor_requests DISABLE TRIGGER tp_vendor_requests_guard');
  try {
    await db.prepare(`UPDATE tp_vendor_requests SET ${set} WHERE ${where}`).run(...args);
  } finally {
    await db.exec('ALTER TABLE tp_vendor_requests ENABLE TRIGGER tp_vendor_requests_guard');
  }
}

async function submitAll(ctx) {
  const q = await db.prepare('SELECT sections FROM tp_questionnaires WHERE id = ?').get(ctx.q.id);
  const secs = typeof q.sections === 'string' ? JSON.parse(q.sections) : (q.sections || []);
  const ids = [...new Set([...secs.flatMap(s => s.ids || []), 'AIS-01'])];
  for (const qid of ids) {
    await db.prepare(`INSERT INTO tp_answers (workspace_id, assessment_id, questionnaire_id, question_id, response, detail) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, questionnaire_id, question_id) DO UPDATE SET response = EXCLUDED.response, detail = EXCLUDED.detail`)
      .run(ctx.ws, ctx.a, ctx.q.id, qid, qid === 'AIS-01' ? 'no' : 'na', qid === 'AIS-01' ? 'No AI.' : 'Not applicable');
  }
  await db.prepare('UPDATE tp_answers SET submitted_at = now() WHERE workspace_id = ? AND questionnaire_id = ?').run(ctx.ws, ctx.q.id);
  await db.prepare(`UPDATE tp_questionnaires SET status = 'submitted', submitted_at = now() WHERE id = ?`).run(ctx.q.id);
  await setLinks('workspace_id = ? AND questionnaire_id = ?', "status = 'submitted'", ctx.ws, ctx.q.id);
  return ids.filter(x => x !== 'AIS-01');
}

const linkFor = async (ws, a) => db.prepare(`SELECT id, row_version, expires_at FROM tp_vendor_requests WHERE workspace_id = ? AND assessment_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1`).get(ws, a);
const formOf = (html, hook) => {
  const m = String(html).match(new RegExp(`<form method="POST" action="([^"]+)"[^>]*${hook}[^>]*>([\\s\\S]*?)</form>`));
  return m ? { action: decode(m[1]), inner: m[2] } : null;
};

test('Reopen on the questionnaires list shows the new-link email first, and its send matches it word for word', async () => {
  const c = await tprmClient('Hand Preview Reopen');
  const ctx = await withQuestionnaire(c, 'Reopen Print Ltd');
  assert.equal((await consultant.session.post(`${aBase(ctx.ws, ctx.tp, ctx.a)}/questionnaire/links`, {
    row_version: String(ctx.q.row_version), recipient_name: 'Arvind Vendor', recipient_email: 'arvind@reopen.example.net', expires_in_days: '21' })).status, 200);
  await setLinks('workspace_id = ? AND assessment_id = ?', "created_at = now() - interval '30 days', expires_at = now() - interval '1 day'", ctx.ws, ctx.a);

  const list = (await consultant.session.get('/tprm/questionnaires?show=overdue&q=Reopen+Print')).text;
  const form = formOf(list, 'data-tprm-out-reopen');
  assert.ok(form, 'Reopen is offered');
  assert.equal(form.action, `/tprm/clients/${ctx.ws}/questionnaires-out/${ctx.a}/reopen-preview`);
  assert.doesNotMatch(form.inner, /_tp_confirm_title/, 'no generic confirm: the preview is the check');

  const before = await outboxCount(ctx.ws);
  const links = (await db.prepare('SELECT COUNT(*)::int AS n FROM tp_vendor_requests WHERE workspace_id = ?').get(ctx.ws)).n;
  const shown = await consultant.session.post(form.action, { show: 'overdue', q: 'Reopen Print' });
  assert.equal(shown.status, 200);
  assert.match(shown.text, /data-tprm-preview-to>Arvind Vendor &lt;arvind@reopen\.example\.net&gt;</);
  assert.match(shown.text, /data-tprm-preview-note>Sending makes a new link for Arvind Vendor that works for 30 days\. Their answers so far are kept\.</);
  assert.equal(await outboxCount(ctx.ws), before, 'the preview sends nothing');
  assert.equal((await db.prepare('SELECT COUNT(*)::int AS n FROM tp_vendor_requests WHERE workspace_id = ?').get(ctx.ws)).n, links, 'and makes no link');

  const send = sendForm(shown.text);
  assert.equal(send.action, `/tprm/clients/${ctx.ws}/questionnaires-out/${ctx.a}/reopen`);
  assert.equal(send.fields.show, 'overdue');
  const done = await consultant.session.post(send.action, send.fields);
  assert.equal(done.status, 302);
  assert.match(done.location, /^\/tprm\/questionnaires\?show=overdue/);
  const [mail] = await sent(ctx.ws, 'tp_vendor_request');
  assert.ok(mail, 'the new link was emailed');
  assert.equal(previewSubject(shown.text), mail.subject);
  assert.equal(sameWords(previewBody(shown.text)), sameWords(mail.body_text), 'the preview body is the sent body, word for word');
});

test('Send follow-ups shows the one email first, with a new link when the old one stopped working, and with the same link after', async () => {
  const c = await tprmClient('Hand Preview Followups');
  const ctx = await withQuestionnaire(c, 'Follow Print Ltd');
  assert.equal((await consultant.session.post(`${aBase(ctx.ws, ctx.tp, ctx.a)}/questionnaire/links`, {
    row_version: String(ctx.q.row_version), recipient_name: 'Fatima Vendor', recipient_email: 'fatima@follow.example.net', expires_in_days: '21' })).status, 200);
  const ids = await submitAll(ctx);
  const draft = (qid, body) => db.prepare(`INSERT INTO tp_clarification_drafts (workspace_id, assessment_id, questionnaire_id, question_id, body, created_by)
    VALUES (?, ?, ?, ?, ?, ?)`).run(ctx.ws, ctx.a, ctx.q.id, qid, body, consultant.id);
  await draft(ids[0], 'Please send the approval minutes.');
  await draft(ids[1], 'Who reviews it?');

  const page = (await consultant.session.get(`${tpBase(ctx.ws, ctx.tp)}?tab=answers`)).text;
  const form = formOf(page, 'data-tprm-followups-send-form');
  assert.ok(form, 'Send follow-ups is offered');
  assert.match(form.action, /\/questionnaire\/clarifications\/send-preview$/);
  assert.doesNotMatch(form.inner, /_tp_confirm_title/);
  assert.match(form.inner, /data-tprm-followups-send>Send 2 follow-ups</);

  const before = await outboxCount(ctx.ws);
  const shown = await consultant.session.post(form.action, { table: '' });
  assert.equal(shown.status, 200);
  assert.match(shown.text, /data-tprm-preview-to>Fatima Vendor &lt;fatima@follow\.example\.net&gt;</);
  assert.match(shown.text, /data-tprm-preview-note>The 2 follow-ups go in one email\. The supplier&#39;s link has stopped working, so a new one is made and sent with them\.</);
  assert.match(previewBody(shown.text), /Please send the approval minutes\.[\s\S]*Who reviews it\?/);
  assert.equal(await outboxCount(ctx.ws), before, 'the preview sends nothing');
  assert.equal((await db.prepare('SELECT COUNT(*)::int AS n FROM tp_clarification_drafts WHERE questionnaire_id = ?').get(ctx.q.id)).n, 2, 'and sends no follow-up');
  assert.equal(await linkFor(ctx.ws, ctx.a), undefined, 'and makes no link');

  const send = sendForm(shown.text);
  assert.match(send.action, /\/questionnaire\/clarifications\/send$/);
  assert.match(shown.text, /data-tprm-preview-confirm-send>Send 2 follow-ups</);
  const done = await consultant.session.post(send.action, send.fields);
  assert.equal(done.status, 302);
  const [mail] = await sent(ctx.ws, 'tp_vendor_request');
  assert.ok(mail, 'the follow-ups went with a new link');
  assert.equal(previewSubject(shown.text), mail.subject);
  assert.equal(sameWords(previewBody(shown.text)), sameWords(mail.body_text), 'the preview body is the sent body, word for word');

  await draft(ids[2], 'Is the register reviewed monthly?');
  const again = await consultant.session.post(form.action, {});
  assert.equal(again.status, 200);
  assert.match(again.text, /data-tprm-preview-note>The follow-up goes in one email\.</);
  assert.doesNotMatch(again.text, /a new one is made/);
  const sendAgain = sendForm(again.text);
  assert.equal((await consultant.session.post(sendAgain.action, sendAgain.fields)).status, 302);
  const [second] = await sent(ctx.ws, 'tprm:vendor_clarification');
  assert.ok(second, 'the follow-up went on the same link');
  assert.equal(previewSubject(again.text), second.subject);
  assert.equal(sameWords(previewBody(again.text)), sameWords(second.body_text), 'the preview body is the sent body, word for word');

  await draft(ids[3], 'Who signs it off?');
  await db.prepare(`INSERT INTO tp_email_templates (firm_id, kind, config) VALUES (?, 'vendor_clarification', ?::jsonb)`).run(firmId, JSON.stringify({ enabled: false }));
  try {
    const off = await consultant.session.post(form.action, {});
    assert.equal(off.status, 200);
    assert.match(off.text, /data-tprm-preview-no-email>No email goes out: your firm has turned this email off\.</);
    assert.match(off.text, /data-tprm-preview-note>The follow-up is recorded, and the supplier sees it on its link\.</);
    assert.doesNotMatch(off.text, /data-tprm-preview-body/);
    assert.match(off.text, /data-tprm-preview-confirm-send>Send 1 follow-up</);
  } finally {
    await db.prepare(`DELETE FROM tp_email_templates WHERE firm_id = ? AND kind = 'vendor_clarification'`).run(firmId);
  }
});

test('Extend link shows that the link is extended and the email first; the firm home reminders and extends go through the same preview', async () => {
  const c = await tprmClient('Hand Preview Extend');
  const one = await withQuestionnaire(c, 'Extend One Ltd');
  const two = await withQuestionnaire(c, 'Extend Two Ltd');
  for (const [x, who] of [[one, 'Esha One'], [two, 'Eli Two']]) {
    assert.equal((await consultant.session.post(`${aBase(x.ws, x.tp, x.a)}/questionnaire/links`, {
      row_version: String(x.q.row_version), recipient_name: who, recipient_email: `${who.split(' ')[0].toLowerCase()}@extend.example.net`, expires_in_days: '21' })).status, 200);
  }
  const l1 = await linkFor(c.id, one.a);
  const l2 = await linkFor(c.id, two.a);

  const answers = (await consultant.session.get(`${tpBase(c.id, one.tp)}?tab=answers`)).text;
  const ext = formOf(answers, `data-tprm-q1-extend="${l1.id}"`);
  assert.ok(ext, 'Extend link is offered');
  assert.equal(ext.action, '/tprm/links-preview');
  const fields = {};
  for (const [, k, v] of ext.inner.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) if (k !== '_csrf') fields[k] = decode(v);

  const before = await outboxCount(c.id);
  const shown = await consultant.session.post(ext.action, fields);
  assert.equal(shown.status, 200);
  assert.match(shown.text, /data-tprm-preview-note>Going ahead extends the link for Extend One Ltd by 14 days, to \d{1,2} [A-Z][a-z]{2} \d{4}\.</);
  assert.match(shown.text, /data-tprm-preview-to>Esha One &lt;esha@extend\.example\.net&gt;</);
  assert.match(previewSubject(shown.text), /^More time for your /);
  assert.match(shown.text, /data-tprm-preview-confirm-send>Extend link and send email</);
  assert.equal(await outboxCount(c.id), before, 'the preview sends nothing');
  assert.equal(String((await linkFor(c.id, one.a)).expires_at), String(l1.expires_at), 'and extends nothing');

  const send = sendForm(shown.text);
  assert.equal(send.action, '/tprm/links');
  assert.equal(send.fields.intent, 'extend');
  assert.equal(send.fields.links, `${c.id}:${l1.id}`);
  const done = await consultant.session.post(send.action, send.fields);
  assert.equal(done.status, 302);
  assert.equal(done.location, `${tpBase(c.id, one.tp)}?tab=answers`);
  const [mail] = await sent(c.id, 'tprm:vendor_link_extended');
  assert.ok(mail, 'the extension email went');
  assert.equal(previewSubject(shown.text), mail.subject);
  assert.equal(sameWords(previewBody(shown.text)), sameWords(mail.body_text), 'the preview body is the sent body, word for word');
  assert.ok(new Date((await linkFor(c.id, one.a)).expires_at) > new Date(l1.expires_at), 'the link was extended');

  const home = (await consultant.session.get(`/tprm?client=${c.id}`)).text;
  assert.match(home, /<form method="POST" action="\/tprm\/links-preview" id="fh-links"[^>]*data-tprm-links-form>/);
  assert.doesNotMatch(home, /action="\/tprm\/links"/);

  const remind = await consultant.session.post('/tprm/links-preview', { intent: 'remind', links: [`${c.id}:${l2.id}`, `${c.id}:999999`], client: String(c.id) });
  assert.equal(remind.status, 200);
  assert.match(remind.text, /data-tprm-preview-to>Eli Two &lt;eli@extend\.example\.net&gt;</);
  assert.match(remind.text, /data-tprm-preview-not-sent>[\s\S]*?one that was not found/);
  assert.match(remind.text, /data-tprm-preview-confirm-send>Send reminder now</);
  const remindForm = sendForm(remind.text);
  assert.deepEqual([remindForm.action, remindForm.fields.intent, remindForm.fields.links, remindForm.fields.client], ['/tprm/links', 'remind', `${c.id}:${l2.id}`, String(c.id)]);
  const beforeRemind = await outboxCount(c.id);
  assert.equal((await consultant.session.post(remindForm.action, remindForm.fields)).status, 302);
  assert.equal(await outboxCount(c.id), beforeRemind + 1);
  const [r] = await sent(c.id, 'tprm:vendor_reminder_7');
  assert.equal(previewSubject(remind.text), r.subject);
  assert.equal(sameWords(previewBody(remind.text)), sameWords(r.body_text), 'the reminder preview is the sent reminder, word for word');

  const bulk = await consultant.session.post('/tprm/links-preview', { intent: 'extend', links: [`${c.id}:${l1.id}`, `${c.id}:${l2.id}`], client: String(c.id) });
  assert.equal(bulk.status, 200);
  assert.match(bulk.text, /data-tprm-preview-note>Going ahead extends 2 links by 14 days: Extend One Ltd to [^;]+; Extend Two Ltd to /);
  assert.match(bulk.text, /data-tprm-preview-recipients>[\s\S]*?Extend Two Ltd: Eli Two &lt;eli@extend\.example\.net&gt;/);
  assert.match(bulk.text, /data-tprm-preview-confirm-send>Extend 2 links and send emails</);
  assert.deepEqual(sendForm(bulk.text).fields.links, [`${c.id}:${l1.id}`, `${c.id}:${l2.id}`]);

  await db.prepare(`INSERT INTO tp_email_templates (firm_id, kind, config) VALUES (?, 'vendor_link_extended', ?::jsonb)`).run(firmId, JSON.stringify({ enabled: false }));
  try {
    const quiet = await consultant.session.post('/tprm/links-preview', { intent: 'extend', one: `${c.id}:${l2.id}` });
    assert.equal(quiet.status, 200);
    assert.match(quiet.text, /data-tprm-preview-note>Going ahead extends the link for Extend Two Ltd by 14 days/);
    assert.match(quiet.text, /data-tprm-preview-no-email>No email goes out: your firm has turned this email off\.</);
    assert.match(quiet.text, /data-tprm-preview-confirm-send>Extend link</);
    const quietForm = sendForm(quiet.text);
    const beforeQuiet = await outboxCount(c.id);
    assert.equal((await consultant.session.post(quietForm.action, quietForm.fields)).status, 302);
    assert.equal(await outboxCount(c.id), beforeQuiet, 'extended without an email');
    assert.ok(new Date((await linkFor(c.id, two.a)).expires_at) > new Date(l2.expires_at));
  } finally {
    await db.prepare(`DELETE FROM tp_email_templates WHERE firm_id = ? AND kind = 'vendor_link_extended'`).run(firmId);
  }

  const none = await consultant.session.post('/tprm/links-preview', { intent: 'extend', links: `${c.id}:999999` });
  assert.equal(none.status, 302, 'nothing to preview goes straight back with the reason');
});

test('Send the evidence link on the conditions list shows the email first; unticked, it makes the link with no preview and no email', async () => {
  const c = await tprmClient('Hand Preview Cond List');
  const ctx = await inForce(c, 'List Print Ltd');
  const cid = Number((await db.prepare(`SELECT c.id FROM tp_conditions c JOIN tp_recommendations r ON r.id = c.recommendation_id
    WHERE r.assessment_id = ? AND c.owner = 'vendor' ORDER BY c.position LIMIT 1`).get(ctx.a)).id);
  const base = `/tprm/conditions?client=${c.id}`;
  const panel = (await consultant.session.get(`${base}&act=${cid}`)).text;
  const form = formOf(panel, 'data-tprm-condition-link-create');
  assert.ok(form, 'the evidence link form is offered');
  assert.equal(form.action, `${aBase(ctx.ws, ctx.tp, ctx.a)}/conditions-link-preview`);

  const fields = { recipient_name: 'Lena Vendor', recipient_email: 'lena@list.example.net', expires_in_days: '30', send_email: '1', back: base, row: String(cid) };
  const before = await outboxCount(ctx.ws);
  const shown = await consultant.session.post(form.action, fields);
  assert.equal(shown.status, 200);
  assert.match(shown.text, /data-tprm-preview-to>Lena Vendor &lt;lena@list\.example\.net&gt;</);
  assert.equal(await outboxCount(ctx.ws), before, 'the preview sends nothing');
  assert.equal((await db.prepare('SELECT COUNT(*)::int AS n FROM tp_condition_links WHERE workspace_id = ?').get(ctx.ws)).n, 0, 'and makes no link');
  const send = sendForm(shown.text);
  assert.equal(send.action, `${aBase(ctx.ws, ctx.tp, ctx.a)}/conditions-link`);
  assert.equal(send.fields.back, base);
  const made = await consultant.session.post(send.action, send.fields);
  assert.equal(made.status, 200);
  assert.match(made.text, /data-tprm-condition-link-created/);
  const [mail] = await sent(ctx.ws, 'tprm:conditions_link');
  assert.ok(mail, 'the evidence link email went');
  assert.equal(previewSubject(shown.text), mail.subject);
  assert.equal(sameWords(previewBody(shown.text)), sameWords(mail.body_text), 'the preview body is the sent body, word for word');

  const afterSend = await outboxCount(ctx.ws);
  const { send_email: _ticked, ...unticked } = fields;
  const quiet = await consultant.session.post(form.action, { ...unticked, recipient_name: 'Omar Vendor', recipient_email: 'omar@list.example.net' });
  assert.equal(quiet.status, 200);
  assert.match(quiet.text, /data-tprm-condition-link-created/);
  assert.doesNotMatch(quiet.text, /data-tprm-hand-email-preview/);
  assert.equal(await outboxCount(ctx.ws), afterSend, 'unticked: no email');
});
