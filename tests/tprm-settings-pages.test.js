'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcrypt');
const { bootClient, makeClient } = require('./helpers');

const PASSWORD = 'tprm-settings-pages-tests-password-1234';
const GUIDES = '/tprm/settings/marking-guides';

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
  manager = await makeUser('st-manager@test.local', 'manager', 'Stella Manager');
  consultant = await makeUser('st-consultant@test.local', 'consultant', 'Sam Consultant');
});

test.after(async () => {
  for (const s of sessions) await s.close();
  if (env && env.client) await env.client.close();
});

async function makeUser(email, role, name) {
  const id = Number((await db.prepare(`INSERT INTO users (email,password_hash,name,user_type,firm_id,firm_role,active)
    VALUES (?,?,?,'firm',?,?,1)`).run(email, bcrypt.hashSync(PASSWORD, 4), name, firmId, role)).lastInsertRowid);
  return { id, email, firm_role: role, user_type: 'firm', firm_id: firmId, name };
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

async function bank() {
  const questionnaires = require('../lib/tprm/questionnaires');
  const latest = await questionnaires.latestBankVersion(db);
  return { latest, questions: ((await questionnaires.bankContent(db, latest.id)).questions || []).filter(x => x.status !== 'Retired') };
}

async function startHere() {
  const saved = await require('../lib/tprm/marking-guides').forFirm(db, firmId);
  const rank = { Critical: 0, High: 1 };
  return (await bank()).questions.filter(x => x.answer_type === 'free_text' && x.min_tier in rank && !saved.has(x.id))
    .sort((a, b) => rank[a.min_tier] - rank[b.min_tier] || a.id.localeCompare(b.id, 'en', { numeric: true }));
}

function rows(html) {
  const out = [];
  const re = /<tr( data-tprm-settings-locked)?>\s*<th scope="row" class="st-name">([\s\S]*?)<\/th>\s*<td class="st-about">([\s\S]*?)<\/td>\s*<td class="st-note">([\s\S]*?)<\/td>/g;
  let m;
  while ((m = re.exec(html))) {
    const link = m[2].match(/<a href="([^"]+)" (data-tprm-[a-z-]+-link)>([^<]+)<\/a>/);
    out.push({ locked: !!m[1], href: link ? link[1] : null, hook: link ? link[2] : null, label: link ? link[3] : m[2].trim(), about: m[3], note: m[4].trim() });
  }
  return out;
}

const LOCKED = Object.freeze({
  Rulebooks: '/tprm/settings/rulebooks',
  'Who sees what': '/tprm/settings/access',
  'Who confirms and issues': '/tprm/settings/confirm-and-issue',
  Brevis: '/tprm/settings/ai-review',
  Letterhead: '/tprm/settings/letterhead',
  'Concentration across clients': '/tprm/concentration',
});

test('a manager sees every settings row linked, with live facts and no access notes', async () => {
  const m = await sessionFor(manager);
  const page = await m.get('/tprm/settings');
  assert.equal(page.status, 200);
  const list = rows(page.text);
  assert.deepEqual(list.map(r => r.label), ['Criticality model', 'Questionnaires', 'Question bank', 'Marking rules', 'Rulebooks',
    'Who sees what', 'Who confirms and issues', 'Brevis', 'Emails', 'Letterhead', 'Concentration across clients']);
  assert.ok(list.every(r => r.href && !r.locked && r.note === ''), 'a manager opens every row and sees no note');
  for (const hook of ['criticality', 'questionnaires', 'question-bank', 'marking-guides', 'rulebooks', 'access', 'deciders', 'ai-settings', 'emails', 'letterhead', 'firm-concentration']) {
    assert.match(page.text, new RegExp(`data-tprm-${hook}-link`), hook);
  }
  assert.match(page.text, /<h2 class="fh-h2 st-box-h"[^>]*>How reviews are done<\/h2>[\s\S]*?<h2[^>]*>Who does what<\/h2>[\s\S]*?<h2[^>]*>What clients and suppliers see<\/h2>[\s\S]*?<h2[^>]*>Across clients<\/h2>/);
  assert.doesNotMatch(page.text, /Only a manager can change them|data-tprm-settings-locked|Welcome message|has moved to Reports/);
  assert.match(page.text, /<a href="\/tprm\/concentration" data-tprm-firm-concentration-link>Concentration across clients<\/a><\/th>\s*<td class="st-about">Third parties that many of your clients rely on<\/td>/);
  assert.equal((await m.get('/tprm/concentration')).status, 200, 'the linked page opens for a manager');
  const { latest, questions } = await bank();
  const byLabel = Object.fromEntries(list.map(r => [r.label, r]));
  assert.match(byLabel['Question bank'].about, new RegExp(`^${questions.length} questions, version ${latest.version}, published \\d{1,2} [A-Z][a-z]{2} \\d{4}$`));
  assert.match(byLabel['Marking rules'].about, new RegExp(`\\. 0 of ${questions.length} written so far$`));
  const active = await require('../lib/tprm/criticality').getActiveModel(db, firmId);
  const scoping = active ? active.questions.filter(q => q.kind === 'criticality').length : 0;
  assert.match(byLabel['Criticality model'].about, scoping ? new RegExp(`^The ${scoping} scoping question`) : /^The scoping questions/);
  const emails = await require('../lib/tprm/email-page').listModel(db, firmId, {});
  assert.match(byLabel.Emails.about, new RegExp(`^${emails.total} emails: `));
});

test('the settings pages say criticality, never tier, in what they show', async () => {
  const m = await sessionFor(manager);
  const list = rows((await m.get('/tprm/settings')).text);
  const shown = html => html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/&#39;/g, '\'');
  for (const label of ['Criticality model', 'Questionnaires', 'Marking rules', 'Who sees what', 'Who confirms and issues', 'Brevis']) {
    const r = list.find(x => x.label === label);
    const page = await m.get(r.href);
    assert.equal(page.status, 200, label);
    const words = shown(page.text);
    assert.doesNotMatch(words, /\btiers?\b/i, `${label} says criticality: ${(words.match(/.{0,80}\btiers?\b.{0,40}/i) || [''])[0]}`);
    for (const aria of page.text.matchAll(/aria-label="([^"]*)"/g)) assert.doesNotMatch(aria[1], /\btiers?\b/i, label);
  }
  const criticality = shown((await m.get('/tprm/settings/criticality')).text);
  assert.match(criticality, /decide a third party's criticality, and how often each criticality level is reassessed/);
  const bankPage = shown((await m.get('/tprm/settings/question-bank')).text);
  assert.match(bankPage, /Lowest criticality/);
  assert.doesNotMatch(bankPage, /All tiers|Lowest tier/, 'the bank\'s labels say criticality; its published version notes are left as written');
});

test('a consultant sees every row; the ones only managers can open are plain text and their pages refuse', async () => {
  const c = await sessionFor(consultant);
  const page = await c.get('/tprm/settings');
  assert.equal(page.status, 200);
  assert.match(page.text, /These apply to every third-party risk client\. Only a manager can change them\./);
  const list = rows(page.text);
  assert.equal(list.length, 11);
  for (const r of list) {
    if (LOCKED[r.label]) {
      assert.ok(r.locked && !r.href, `${r.label} is not a link`);
      assert.equal(r.note, 'Managers only', r.label);
      assert.equal((await c.get(LOCKED[r.label])).status, 403, `${r.label} is closed to a consultant`);
    } else {
      assert.ok(r.href && !r.locked, `${r.label} is a link`);
      assert.equal(r.note, 'You can read', r.label);
      assert.equal((await c.get(r.href)).status, 200, `${r.label} opens for a consultant`);
    }
  }
  for (const hook of ['rulebooks', 'access', 'deciders', 'ai-settings', 'letterhead', 'firm-concentration']) {
    assert.doesNotMatch(page.text, new RegExp(`data-tprm-${hook}-link`), `${hook} has no link for a consultant`);
  }
});

test('marking rules: start here lists written answers asked at High and Critical, eight at a time, with Write rules links', async () => {
  const m = await sessionFor(manager);
  const want = await startHere();
  assert.ok(want.length > 8, 'the bank has more than eight to start with');
  const page = await m.get(GUIDES);
  assert.equal(page.status, 200);
  const { questions } = await bank();
  const benchmarked = questions.filter(x => String(x.benchmark || '').trim()).length;
  assert.match(page.text, new RegExp(`data-tprm-guides-summary>0 of ${questions.length} questions have the firm's own marking rules\\. ${benchmarked} already have a benchmark to start from\\.`));
  assert.match(page.text, /<h2 class="fh-h2" id="st-start-h">Start here: written answers asked at High and Critical<\/h2>/);
  assert.match(page.text, new RegExp(`${want.length} questions\\. Written answers are the hardest to judge`));
  const shown = [...page.text.matchAll(/data-tprm-guide-start="([^"]+)"/g)].map(x => x[1]);
  assert.deepEqual(shown, want.slice(0, 8).map(x => x.id), 'Critical first, then High, then by number');
  for (const id of shown) {
    assert.match(page.text, new RegExp(`<a class="fh-btn" href="/tprm/settings/question-bank/questions/${id}#reviewers" data-tprm-guide-start-edit="${id}">Write rules</a>`));
  }
  assert.match(page.text, new RegExp(`Showing 8 of ${want.length} · <a href="${GUIDES}\\?all=1#start" data-tprm-guides-start-all>Show all ${want.length}</a>`));
  assert.match(page.text, /data-tprm-guides-then[\s\S]*?Written answers asked at every criticality[\s\S]*?Yes or no answers \(rules matter less; evidence does the work\)[\s\S]*?href="\/tprm\/settings\/question-bank">Browse the question bank/);
  assert.match(page.text, /What a marking rule is<\/h2>\s*<p class="st-p">A short note on what a satisfactory/);
  assert.match(page.text, /<h2 class="fh-h2" id="st-find-h">Find any question<\/h2>/);

  const all = await m.get(`${GUIDES}?all=1`);
  assert.deepEqual([...all.text.matchAll(/data-tprm-guide-start="([^"]+)"/g)].map(x => x[1]), want.map(x => x.id), 'Show all works without scripts');
  assert.doesNotMatch(all.text, /data-tprm-guides-start-all/);

  const c = await sessionFor(consultant);
  const read = await c.get(GUIDES);
  assert.equal(read.status, 200);
  assert.doesNotMatch(read.text, />Write rules</);
  assert.match(read.text, new RegExp(`<a href="/tprm/settings/question-bank/questions/${want[0].id}#reviewers" data-tprm-guide-start-edit="${want[0].id}">Open the question</a>`));
});

test('marking rules: saving rules moves a question off the start list, the finder still shows rules, and a refused save re-renders', async () => {
  const m = await sessionFor(manager);
  const first = (await startHere())[0];
  const saved = await m.post(`${GUIDES}/${first.id}`, { satisfactory: 'Keys held by the client only.', partly: 'Shared custody.', red_flags: 'Vendor holds the keys.' });
  assert.equal(saved.status, 302);
  const page = await m.get(GUIDES);
  assert.doesNotMatch(page.text, new RegExp(`data-tprm-guide-start="${first.id}"`));
  assert.match(page.text, /data-tprm-guides-summary>1 of \d+ questions have/);

  const found = await m.get(`${GUIDES}?q=${first.id}`);
  assert.match(found.text, new RegExp(`data-tprm-guide-row="${first.id}"[\\s\\S]*?Satisfactory when:</b> Keys held by the client only\\.[\\s\\S]*?data-tprm-guide-edit="${first.id}"`));
  assert.match(found.text, /data-tprm-guides-start[\s\S]*?Find any question[\s\S]*?data-tprm-guide-row/, 'the finder sits below the start list');

  const refused = await m.post(`${GUIDES}/${first.id}`, { satisfactory: 'x'.repeat(1501) });
  assert.equal(refused.status, 400);
  assert.match(refused.text, /data-tprm-form-errors[\s\S]*?Satisfactory when must be 1500 characters or fewer\./);
  assert.match(refused.text, new RegExp(`data-tprm-guide-row="${first.id}"`), 'the refused question is shown');
  assert.match(refused.text, /data-tprm-guides-start/);

  const guides = require('../lib/tprm/marking-guides');
  const rest = await startHere();
  await guides.saveMany(db, { ...manager }, rest.map(x => ({ id: x.id, rules: { satisfactory: 'Written.' } })));
  const done = await m.get(GUIDES);
  assert.match(done.text, /data-tprm-guides-start-done>Every written answer asked at High and Critical has the firm's own marking rules\./);
  assert.doesNotMatch(done.text, /data-tprm-guide-start=/);
  const index = await m.get('/tprm/settings');
  assert.match(index.text, new RegExp(`What a good answer looks like, per question\\. ${rest.length + 1} of \\d+ written so far`));
});
