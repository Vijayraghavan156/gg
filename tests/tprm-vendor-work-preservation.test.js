'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const bcrypt = require('bcrypt');
const { bootClient, makeClient, completeAnswer, answerFormFields } = require('./helpers');

let env;
let db;
let firmId;
let consultant;
let ws;
const BANK = require('../data/tprm-question-bank.json');
const BANK_BY_ID = new Map(BANK.questions.map(q => [q.id, q]));

test.before(async () => {
  env = await bootClient();
  db = env.db;
  firmId = (await db.prepare('SELECT id FROM firms ORDER BY id LIMIT 1').get()).id;
  consultant = await db.prepare(`INSERT INTO users (email, name, password_hash, firm_role, firm_id, user_type)
    VALUES ('vw-consultant@test.local', 'Riya Consultant', ?, 'consultant', ?, 'firm') RETURNING id, email, name, firm_role, firm_id, user_type`)
    .get(await bcrypt.hash('VwPass!2026#9', 4), firmId);
  ws = await db.prepare(`INSERT INTO workspaces (client_name, firm_id, timezone) VALUES ('SafeWork Bank', ?, 'UTC') RETURNING *`).get(firmId);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(ws.id);
  await db.prepare(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'consultant')`).run(ws.id, consultant.id);
});

test.after(async () => {
  if (env && env.client) await env.client.close();
});

function multipart(fields, files = []) {
  const boundary = '----tprmvw' + crypto.randomBytes(8).toString('hex');
  const parts = [];
  for (const [k, v] of fields) parts.push(`--${boundary}`, `Content-Disposition: form-data; name="${k}"`, '', String(v));
  for (const f of files) {
    parts.push(`--${boundary}`, `Content-Disposition: form-data; name="${f.field}"; filename="${f.filename}"`,
      `Content-Type: ${f.type || 'application/octet-stream'}`, '', f.content);
  }
  parts.push(`--${boundary}--`, '');
  return { body: parts.join('\r\n'), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

async function setupLinked(name) {
  const register = require('../lib/tprm/register');
  const assessments = require('../lib/tprm/assessments');
  const questionnaires = require('../lib/tprm/questionnaires');
  const actor = { user: consultant, ws, perms: new Set(['tp.view', 'tp.manage', 'tp.review', 'tp.settings']) };
  const created = await register.createThirdParty(db, actor, { name, status: 'proposed' }, { firstService: { description: 'SaaS tool' } });
  const tpId = Number(created.thirdParty.id);
  const a = await assessments.start(db, actor, tpId);
  await db.prepare(`UPDATE tp_assessments SET status = 'tier_confirmed', final_tier = 'medium', scored_tier = 'medium',
    proposed_by = ?, proposed_at = now(), confirmed_by = ?, confirmed_at = now() WHERE id = ?`).run(consultant.id, consultant.id, a.id);
  const prepared = await questionnaires.prepare(db, actor, tpId, a.id, { delivery_model: 'vendor_hosted' });
  const link = await questionnaires.createLink(db, actor, tpId, a.id, {
    row_version: prepared.row_version,
    recipient_name: 'Sam Vendor',
    recipient_email: 'sam@vendor.test',
    expires_in_days: '14',
  });
  const token = String(link.url).split('/').pop();
  return { tpId, a: a.id, qid: prepared.id, token, actor };
}

const aftOf = text => (String(text).replace(/<form[^>]*data-vendor-sign-out[\s\S]*?<\/form>/g, '').match(/name="_aft" value="([^"]+)"/) || [])[1];

test('autosave keeps typed work, rejected upload preserves typed answers, named-only evidence does not count as provided, and clarification reply preserves other unsent replies', async () => {
  const ctx = await setupLinked('Preserved Work Vendor');
  const c = makeClient(env.app);
  try {
    const start = await c.get(`/vendor/q/${ctx.token}?s=1`);
    assert.equal(start.status, 200);
    const aft = aftOf(start.text);
    assert.ok(aft);

    const baseUrl = await c.baseUrl();
    const rawPost = async (pathStr, body, headers) => {
      const res = await fetch(`${baseUrl}${pathStr}`, { method: 'POST', body, redirect: 'manual', headers: { origin: baseUrl, ...headers } });
      return { status: res.status, location: res.headers.get('location'), text: await res.text() };
    };
    const autosaveBody = new URLSearchParams([
      ['_aft', aft],
      ['section', '1'],
      ...answerFormFields({ 'GOV-02': { r: 'no', d: 'We will hire a CISO next quarter.' } }, BANK_BY_ID),
    ]).toString();
    const savedJson = await rawPost(`/vendor/q/${ctx.token}/save.json`, autosaveBody, {
      'content-type': 'application/x-www-form-urlencoded',
    });
    assert.equal(savedJson.status, 200);
    assert.equal(JSON.parse(savedJson.text).ok, true);
    const rowAfterAuto = await db.prepare(`SELECT response, detail FROM tp_answers WHERE questionnaire_id = ? AND question_id = 'GOV-02'`).get(ctx.qid);
    assert.equal(rowAfterAuto.detail, 'We will hire a CISO next quarter.');

    const badUpload = multipart([
      ['_aft', aft],
      ['section', '1'],
      ['intent', 'save'],
      ...answerFormFields({ 'GOV-01': { t: 'Reviewed annually by the board.', ref: 'No document - we do not have one' } }, BANK_BY_ID),
    ], [{ field: 'file__GOV-01', filename: 'malware.exe', content: 'MZ', type: 'application/octet-stream' }]);
    const rej = await rawPost(`/vendor/q/${ctx.token}/save`, badUpload.body, badUpload.headers);
    assert.equal(rej.status, 400);
    assert.match(rej.text, /data-vendor-errors>\s*<p class="vq-errors-title">Your typed answers were saved\.<\/p>\s*<ul>\s*<li>malware\.exe was not attached: /);
    assert.doesNotMatch(rej.text, /saved, but/, 'the title says it once');
    assert.doesNotMatch(rej.text, /Nothing was saved/i, 'never contradicts saved typed answers');

    const tooMany = multipart([
      ['_aft', aft],
      ['section', '1'],
      ['intent', 'save'],
      ...answerFormFields({ 'GOV-02': { r: 'no', d: 'Keeping typed work on 6-file error.' } }, BANK_BY_ID),
    ], Array.from({ length: 6 }, (_, i) => ({ field: 'file__GOV-01', filename: `f${i}.txt`, content: `file ${i}`, type: 'text/plain' })));
    const rejMany = await rawPost(`/vendor/q/${ctx.token}/save`, tooMany.body, tooMany.headers);
    assert.equal(rejMany.status, 400);
    assert.match(rejMany.text, /vq-errors-title">Your typed answers were saved\.<\/p>\s*<ul>\s*<li>The 6 files were not attached\. Attach at most 5 files each time you save: choose fewer files and save again\./);
    assert.doesNotMatch(rejMany.text, /Nothing was saved|\.:/);

    const gov1 = await db.prepare(`SELECT response, detail, evidence_ref FROM tp_answers WHERE questionnaire_id = ? AND question_id = 'GOV-01'`).get(ctx.qid);
    assert.equal(gov1.response, 'text');
    assert.equal(gov1.evidence_ref, 'No document - we do not have one', 'typed answer survived rejected file upload');

    const secAfter = await c.get(`/vendor/q/${ctx.token}?s=1`);
    assert.match(secAfter.text, /Named, no file: No document - we do not have one/, 'named-only evidence labelled clearly');
    const prog = await require('../lib/tprm/vendor-answers').progressDetail(db, { workspaceId: ws.id, questionnaireId: ctx.qid });
    assert.ok(!prog.complete.includes('GOV-01'), 'named-only evidence does not count as answered where evidence is required');
    assert.ok(prog.pending.some(p => p.id === 'GOV-01'), 'GOV-01 remains pending until a file is attached');

    const q = await db.prepare('SELECT sections, dynamic_modules FROM tp_questionnaires WHERE id = ?').get(ctx.qid);
    const allIds = (q.sections || []).flatMap(s => s.ids);
    const docForm = multipart([['_aft', aft], ['desc_1', '']], [{ field: 'doc_file_1', filename: 'evidence-pack.txt', content: 'Valid evidence content', type: 'text/plain' }]);
    const docRes = await rawPost(`/vendor/q/${ctx.token}/documents`, docForm.body, docForm.headers);
    assert.equal(docRes.status, 303);
    const docId = Number((await db.prepare(`SELECT id FROM tp_evidence WHERE assessment_id = ? AND original_name = 'evidence-pack.txt'`).get(ctx.a)).id);

    const allAnswers = {};
    for (const id of allIds) {
      const row = BANK_BY_ID.get(id) || {};
      allAnswers[id] = completeAnswer(row, id, row.evidence_mandatory ? { pick: [docId] } : {});
    }
    allAnswers['AIS-01'] = { r: 'no', d: 'No AI used.' };
    const saveAll = multipart([['_aft', aft], ['intent', 'save'], ...answerFormFields(allAnswers, BANK_BY_ID)], []);
    assert.equal((await rawPost(`/vendor/q/${ctx.token}/save`, saveAll.body, saveAll.headers)).status, 303);
    const subBody = new URLSearchParams([['_aft', aft], ['confirm_submit', '1']]).toString();
    assert.equal((await rawPost(`/vendor/q/${ctx.token}/submit`, subBody, { 'content-type': 'application/x-www-form-urlencoded' })).status, 303);

    const c1 = await db.prepare(`INSERT INTO tp_clarifications (workspace_id, assessment_id, questionnaire_id, question_id, body, asked_by)
      VALUES (?, ?, ?, 'GOV-01', 'First clarification question?', ?) RETURNING id`).get(ws.id, ctx.a, ctx.qid, consultant.id);
    const c2 = await db.prepare(`INSERT INTO tp_clarifications (workspace_id, assessment_id, questionnaire_id, question_id, body, asked_by)
      VALUES (?, ?, ?, 'GOV-02', 'Second clarification question?', ?) RETURNING id`).get(ws.id, ctx.a, ctx.qid, consultant.id);

    const qRowNow = await db.prepare('SELECT row_version FROM tp_questionnaires WHERE id = ?').get(ctx.qid);
    const clarLink = await require('../lib/tprm/questionnaires').createLink(db, ctx.actor, ctx.tpId, ctx.a, {
      row_version: qRowNow.row_version,
      recipient_name: 'Sam Vendor',
      recipient_email: 'sam@vendor.test',
      expires_in_days: '14',
    });
    const clarToken = String(clarLink.url).split('/').pop();

    const clarPage = await c.get(`/vendor/q/${clarToken}`);
    assert.equal(clarPage.status, 200);
    const clarAft = aftOf(clarPage.text);

    const reply1 = multipart([
      ['_aft', clarAft],
      [`responses[${c1.id}]`, 'Here is our reply to clarification one.'],
      [`responses[${c2.id}]`, 'Unsent draft for clarification two that must stay.'],
    ], []);
    const sent1 = await rawPost(`/vendor/q/${clarToken}/clarifications/${c1.id}`, reply1.body, reply1.headers);
    assert.equal(sent1.status, 303);

    const afterReply1 = await c.get(`/vendor/q/${clarToken}`);
    assert.equal(afterReply1.status, 200);
    assert.match(afterReply1.text, /Here is our reply to clarification one\./);
    assert.match(afterReply1.text, /Unsent draft for clarification two that must stay\./, 'unsent clarification reply box kept its text');
  } finally {
    await c.close();
  }
});
