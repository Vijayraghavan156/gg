'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcrypt');
const { bootClient, makeClient, completeAnswer, answerFormFields } = require('./helpers');

const BANK = require('../data/tprm-question-bank.json');
const BANK_BY_ID = new Map(BANK.questions.map(q => [q.id, q]));

let env;
let db;
let firmId;

test.before(async () => {
  env = await bootClient();
  db = env.db;
  firmId = (await db.prepare('SELECT id FROM firms ORDER BY id LIMIT 1').get()).id;
  await db.prepare("UPDATE firms SET name = 'Test Advisory Partners' WHERE id = ?").run(firmId);
});

test.after(async () => {
  if (env && env.client) await env.client.close();
});

test('Accept plain states optional named-only split honestly and requires confirmation explaining client report impact', async () => {
  const pw = 'PlainConf!2026#9';
  const user = await db.prepare(`INSERT INTO users (email, name, password_hash, firm_role, firm_id, user_type, active)
    VALUES ('plain-cons@test.local', 'Riya Consultant', ?, 'consultant', ?, 'firm', 1) RETURNING *`).get(await bcrypt.hash(pw, 4), firmId);
  const ws = await db.prepare(`INSERT INTO workspaces (client_name, firm_id, frameworks, timezone) VALUES ('Plain Bank', ?, '[]', 'UTC') RETURNING *`).get(firmId);
  await db.prepare('INSERT INTO tp_client_settings (workspace_id, enabled) VALUES (?, true)').run(ws.id);
  await db.prepare(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'consultant')`).run(ws.id, user.id);

  const register = require('../lib/tprm/register');
  const assessments = require('../lib/tprm/assessments');
  const questionnaires = require('../lib/tprm/questionnaires');
  const actor = { user, ws, perms: new Set(['tp.view', 'tp.manage', 'tp.review']) };
  const created = await register.createThirdParty(db, actor, { name: 'Plain Vendor', status: 'proposed' }, { firstService: { description: 'SaaS' } });
  const tpId = Number(created.thirdParty.id);
  const a = await assessments.start(db, actor, tpId);
  await db.prepare(`UPDATE tp_assessments SET status = 'tier_confirmed', final_tier = 'medium', scored_tier = 'medium',
    proposed_by = ?, proposed_at = now(), confirmed_by = ?, confirmed_at = now() WHERE id = ?`).run(user.id, user.id, a.id);
  const prep = await questionnaires.prepare(db, actor, tpId, a.id, { delivery_model: 'vendor_hosted' });
  const link = await questionnaires.createLink(db, actor, tpId, a.id, {
    row_version: prep.row_version, recipient_name: 'Vendor Rep', recipient_email: 'rep@plain.example', expires_in_days: '14',
  });
  const token = String(link.url).split('/').pop();

  const c = makeClient(env.app);
  try {
    const baseUrl = await c.baseUrl();
    const getStart = await c.get(`/vendor/q/${token}?view=documents`);
    const aft = (getStart.text.replace(/<form[^>]*data-vendor-sign-out[\s\S]*?<\/form>/g, '').match(/name="_aft" value="([^"]+)"/) || [])[1];
    const boundary = '----plainconf123';
    const mp = (fields, files = []) => {
      const parts = [];
      for (const [k, v] of fields) parts.push(`--${boundary}`, `Content-Disposition: form-data; name="${k}"`, '', String(v));
      for (const f of files) parts.push(`--${boundary}`, `Content-Disposition: form-data; name="${f.field}"; filename="${f.filename}"`, 'Content-Type: text/plain', '', f.content);
      parts.push(`--${boundary}--`, '');
      return { body: parts.join('\r\n'), headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, origin: baseUrl } };
    };
    const docReq = mp([['_aft', aft], ['desc_1', '']], [{ field: 'doc_file_1', filename: 'ev.txt', content: 'evidence' }]);
    assert.equal((await fetch(`${baseUrl}/vendor/q/${token}/documents`, { method: 'POST', body: docReq.body, headers: docReq.headers, redirect: 'manual' })).status, 303);
    const docId = Number((await db.prepare('SELECT id FROM tp_evidence WHERE assessment_id = ? LIMIT 1').get(a.id)).id);

    const qRow = await db.prepare('SELECT sections FROM tp_questionnaires WHERE id = ?').get(prep.id);
    const allIds = (qRow.sections || []).flatMap(s => s.ids);
    const plainCandidateIds = allIds.filter(id => {
      const row = BANK_BY_ID.get(id) || {};
      return id !== 'AIS-01' && completeAnswer(row, id).r === 'yes' && row.fields_on !== 'yes' && !row.details_on_yes;
    });
    const namedOnlyId = plainCandidateIds.find(id => !(BANK_BY_ID.get(id) || {}).evidence_mandatory);
    const cleanPlainIds = plainCandidateIds.filter(id => id !== namedOnlyId);
    assert.ok(namedOnlyId && cleanPlainIds.length >= 1, 'have at least one optional named-only candidate and one clean plain candidate');
    const answers = {};
    for (const id of allIds) {
      const row = BANK_BY_ID.get(id) || {};
      if (id === namedOnlyId) answers[id] = completeAnswer(row, id, { ref: 'Named policy without file' });
      else answers[id] = completeAnswer(row, id, row.evidence_mandatory ? { ref: `Policy for ${id}`, pick: [docId] } : { ref: '' });
    }
    answers['AIS-01'] = { r: 'no', d: 'No AI.' };
    const saveReq = mp([['_aft', aft], ['intent', 'save'], ...answerFormFields(answers, BANK_BY_ID)]);
    assert.equal((await fetch(`${baseUrl}/vendor/q/${token}/save`, { method: 'POST', body: saveReq.body, headers: saveReq.headers, redirect: 'manual' })).status, 303);
    const sub = await fetch(`${baseUrl}/vendor/q/${token}/submit`, {
      method: 'POST',
      body: new URLSearchParams([['_aft', aft], ['confirm_submit', '1']]).toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: baseUrl },
      redirect: 'manual',
    });
    assert.equal(sub.status, 303);

    const lp = await c.get('/login');
    const csrf = (lp.text.match(/name="_csrf"\s+value="([a-f0-9]+)"/) || [])[1];
    assert.equal((await c.post('/login', { email: user.email, password: pw, _csrf: csrf }, { csrf: false })).status, 302);

    const page = await c.get(`/tprm/clients/${ws.id}/third-parties/${tpId}?tab=answers`);
    assert.equal(page.status, 200);
    assert.match(page.text, new RegExp(`data-tprm-answer-row="${namedOnlyId}"[\\s\\S]*?data-tprm-answer-reasons>Needs judgement: evidence named, no file\\.`));
    assert.match(page.text, new RegExp(`data-tprm-plain-line>${cleanPlainIds.length} plain answers?, a Yes with its evidence in order and nothing flagged,`));
    assert.match(page.text, new RegExp(`name="_tp_confirm_body" value="This concludes ${cleanPlainIds.length} answers? as Satisfactory under your name, and these conclusions go into the client&#39;s recommendation report\\.`));

    const idsMatch = page.text.match(/data-tprm-accept-plain-form="all"[\s\S]*?name="ids" value="([\d,]+)"/);
    assert.ok(idsMatch);
    const namedOnlyAns = await db.prepare('SELECT id FROM tp_answers WHERE questionnaire_id = ? AND question_id = ?').get(prep.id, namedOnlyId);
    assert.ok(!idsMatch[1].split(',').includes(String(namedOnlyAns.id)), 'named-only answer id is never in plain ids');
    assert.equal(idsMatch[1].split(',').length, cleanPlainIds.length, 'plain ids match only clean plain answers');
    const titleMatch = page.text.match(/data-tprm-accept-plain-form="all"[\s\S]*?name="_tp_confirm_title" value="([^"]+)"/);
    const bodyMatch = page.text.match(/data-tprm-accept-plain-form="all"[\s\S]*?name="_tp_confirm_body" value="([^"]+)"/);

    const confirmScreen = await c.post(`/tprm/clients/${ws.id}/third-parties/${tpId}/assessments/${a.id}/questionnaire/accept-plain`, {
      ids: idsMatch[1],
      _tp_confirm_title: titleMatch[1],
      _tp_confirm_body: bodyMatch[1].replace(/&#39;/g, "'"),
      _tp_confirm_action: 'Accept',
    });
    assert.equal(confirmScreen.status, 200, 'without _tp_confirmed=1, shows confirmation page instead of acting in one click');
    assert.match(confirmScreen.text, /client&#39;s recommendation report/);
    const idList = idsMatch[1].split(',').map(Number);
    const stillUnreviewed = await db.prepare(`SELECT COUNT(*)::int AS c FROM tp_answers WHERE id IN (${idList.map(() => '?').join(',')}) AND review_conclusion = 'not_reviewed'`)
      .get(...idList);
    assert.equal(stillUnreviewed.c, idList.length, 'nothing concluded before confirming');
  } finally {
    await c.close();
  }
});
