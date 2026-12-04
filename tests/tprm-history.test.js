'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const history = require('../lib/tprm/history');

const MODULES = ['questionnaires', 'vendor-answers', 'assurance-reports', 'evidence', 'findings', 'recommendations', 'decisions', 'conditions',
  'ai-review', 'contract-review', 'exit-plans', 'party-documents'];
const CLIENT_REQUEST_ACTIONS = ['client_request.accepted', 'client_request.reassessment_requested'];
const ASSESSMENT_ACTIONS = ['assessment.started', 'assessment.scope_saved', 'assessment.tier_proposed', 'assessment.tier_returned',
  'assessment.tier_confirmed', 'assessment.tier_set', 'assessment.tier_returned_to_lead', 'assessment.cancelled', 'assessment.details_updated',
  'recommendation.report_generated'];

function allActions() {
  const actions = new Set([...ASSESSMENT_ACTIONS, ...CLIENT_REQUEST_ACTIONS]);
  for (const m of MODULES) {
    const mod = require(`../lib/tprm/${m}`);
    for (const key of ['EVENT_LABELS', 'ACTION_LABELS']) for (const a of Object.keys(mod[key] || {})) actions.add(a);
  }
  return [...actions];
}

const at = (n) => new Date(Date.UTC(2026, 10, 22, 10, 0, 60 - n)).toISOString();
const ev = (action, after = {}, extra = {}) => ({ id: Math.floor(Math.random() * 1e9), action, after_state: after, before_state: {}, created_at: at(1), actor_name: 'Kabir', ...extra });

test('every action a TPRM module records on an assessment has a sentence', () => {
  const missing = allActions().filter(a => !history.SENTENCES[a]);
  assert.deepEqual(missing, []);
});

test('each sentence is plain: no undefined, no null, no raw keys, no dashes, starts with a capital', () => {
  const typical = { version: 2, question_id: 'GOV-02', conclusion: 'partially_satisfactory', title: 'No pen test', severity: 'high', name: 'policy.pdf',
    module: 'AI Services', recipient_name: 'Dana', reason: 'Superseded', kind: 'soc2_type2', count: 3, final_tier: 'high', outcome: 'approve', outcome_label: 'Approved',
    scope: 'all sections', accepted_with: 3, condition_number: 2, vendor_question_count: 66, by: undefined };
  for (const action of allActions()) {
    for (const after of [{}, typical]) {
      const list = history.entries([ev(action, after)], { tierLabel: t => ({ high: 'High' })[t], conclusionLabels: { partially_satisfactory: 'Partially satisfactory' } }).list;
      const text = list[0].text;
      assert.doesNotMatch(text, /undefined|null|NaN|\[object|[–—]|\s{2}|\s$|""/, `${action}: ${text}`);
      assert.doesNotMatch(text, new RegExp(action.replace('.', '\\.')), `${action}: no raw key`);
      assert.match(text, /^[A-Z0-9"]/, `${action}: ${text}`);
    }
  }
});

test('runs fold into one line; a bulk accept is one sentence; search covers everything', () => {
  const events = [];
  for (let i = 0; i < 34; i++) events.push({ ...ev('answer.accepted_in_bulk', { question_id: `Q-${i}`, conclusion: 'satisfactory', accepted_with: 34, scope: 'all sections' }), created_at: at(i) });
  events.push(ev('answer.reviewed', { question_id: 'GOV-02', conclusion: 'unsatisfactory', comment: 'No owner named' }));
  for (let i = 0; i < 6; i++) events.push({ ...ev('questionnaire.answers_saved', { by: 'third_party', count: 4 }), actor_name: null, created_at: at(40 + i) });
  const out = history.entries(events, { conclusionLabels: { unsatisfactory: 'Unsatisfactory' } });
  assert.equal(out.total, 3);
  assert.deepEqual(out.list.map(e => e.text), [
    'Kabir accepted 34 plain answers as Satisfactory (all sections)',
    'Kabir marked GOV-02 unsatisfactory: No owner named',
    'The third party saved answers (6 times)',
  ]);
  assert.equal(out.list[2].thirdParty, true);
  const found = history.entries(events, { q: 'gov-02' });
  assert.deepEqual([found.matched, found.list[0].action], [1, 'answer.reviewed']);
  assert.equal(history.entries(events, { q: 'nothing like this' }).matched, 0);
  const many = [];
  for (let i = 0; i < 260; i++) many.push({ ...ev('clarification.asked', { question_id: `Q-${i}` }), created_at: at(i) });
  const page = history.entries(many);
  assert.deepEqual([page.total, page.shown, page.list.length], [260, 200, 200]);
  assert.equal(history.entries(many, { q: 'q-259' }).list[0].text, 'Kabir asked a clarification on Q-259');
});

test('self-approval, self-issue and the client decision keep their own words', () => {
  const out = history.entries([
    ev('assessment.tier_confirmed', { final_tier: 'high', self_approved: true, self_approval_reason: 'Small engagement' }),
    ev('recommendation.issued', { version: 1, self_issued: true, self_issue_reason: 'Only consultant' }),
    ev('client_decision.recorded', { outcome: 'approve', outcome_label: 'Approved', version: 1 }, { actor_name: 'Anita Rao' }),
  ], { tierLabel: t => ({ high: 'High' })[t] });
  assert.deepEqual(out.list.map(e => [e.text, e.extra]), [
    ['Kabir confirmed the criticality: High', { selfApproved: 'Self-approved by Kabir: Small engagement' }],
    ['Kabir issued recommendation version 1', { selfIssued: 'Self-issued by Kabir: Only consultant' }],
    ['Anita Rao recorded the client\'s decision: Approved (version 1)', { decision: 'Approved (version 1)' }],
  ]);
});

test('second-person steps recorded before still read, and so does the move of waiting work back to its lead', () => {
  const out = history.entries([
    ev('assessment.tier_proposed', { final_tier: 'high' }),
    ev('assessment.tier_returned', { comment: 'Check the data handled' }, { actor_name: 'Priya' }),
    ev('assessment.tier_confirmed', { final_tier: 'high' }, { actor_name: 'Priya' }),
    ev('assessment.tier_returned_to_lead', { final_tier: 'high', status: 'scoping' }, { actor_name: null }),
    ev('assessment.tier_set', { final_tier: 'high' }),
    ev('recommendation.submitted', { version: 1 }),
    ev('recommendation.changes_requested', { version: 1, comment: 'Name the clause' }, { actor_name: 'Priya' }),
    ev('recommendation.recalled', { version: 1 }),
    ev('recommendation.returned_to_draft', { version: 1, status: 'draft' }, { actor_name: null }),
  ], { tierLabel: t => ({ high: 'High' })[t] });
  assert.deepEqual(out.list.map(e => e.text), [
    'Kabir proposed the criticality: High',
    'Priya sent the scope back: Check the data handled',
    'Priya confirmed the criticality: High',
    'The proposed criticality High went back to the lead to confirm',
    'Kabir confirmed the criticality: High',
    'Kabir sent recommendation version 1 for review',
    'Priya asked for changes to recommendation version 1: Name the clause',
    'Kabir recalled recommendation version 1 to draft',
    'Recommendation version 1 went back to draft with its author',
  ]);
});

test('client requests and supplier documents read as plain sentences, and the supplier page has a label for each', () => {
  const say = (action, after, before = {}) => history.entries([ev(action, after, { before_state: before, actor_name: 'Priya' })]).list[0].text;
  assert.equal(say('client_request.accepted', { name: 'Hosting Co', kind: 'reassessment', assessment_id: 4 }), 'Priya started the reassessment the client asked for');
  assert.equal(say('client_request.accepted', { name: 'Hosting Co' }), 'Priya added "Hosting Co" from the client\'s request');
  assert.equal(say('client_request.reassessment_requested', { request_id: 3, preferred_date: '2026-12-15' }), 'Priya asked for a reassessment from the client portal, ideally by 15 Dec 2026');
  assert.equal(say('client_request.reassessment_requested', { request_id: 3, preferred_date: null }), 'Priya asked for a reassessment from the client portal');
  assert.equal(say('party_document.added', { title: 'ISO certificate' }), 'Priya filed the document "ISO certificate"');
  assert.equal(say('party_document.shared', { title: 'ISO certificate' }), 'Priya shared the document "ISO certificate" with the client');
  assert.equal(say('party_document.unshared', { title: 'ISO certificate' }), 'Priya stopped sharing the document "ISO certificate" with the client');
  assert.equal(say('party_document.deleted', null, { title: 'Old policy' }), 'Priya deleted the document "Old policy"');
  for (const action of [...CLIENT_REQUEST_ACTIONS, ...Object.keys(require('../lib/tprm/party-documents').ACTION_LABELS)]) {
    assert.ok(history.SENTENCES[action], `${action} has a sentence on the supplier page`);
  }
});

test('every event action written anywhere in third-party risk has a plain sentence', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const families = 'third_party|service|subprocessor|vendor_person|vendor_sections|party_document|client_request|exit_plan|condition|issue|finding|recommendation'
    + '|assessment|questionnaire|answer|evidence|clarification|ai_review|ai_suggestion|contract_review|message|vendor_link|condition_link|assurance_report|evidence_waiver|client_decision';
  const re = new RegExp(`'((?:${families})\\.[a-z_]+)'`, 'g');
  const found = new Set();
  const scan = dir => {
    for (const f of fs.readdirSync(dir)) {
      if (!/\.(js|sql)$/.test(f) || f === 'history.js') continue;
      for (const m of fs.readFileSync(path.join(dir, f), 'utf8').matchAll(re)) found.add(m[1]);
    }
  };
  scan(path.join(__dirname, '..', 'lib', 'tprm'));
  scan(path.join(__dirname, '..', 'migrations'));
  assert.ok(found.has('service.removed') && found.has('third_party.due_date_corrected'));
  assert.deepEqual([...found].filter(a => !history.SENTENCES[a]).sort(), []);
  for (const action of found) {
    for (const after of [{}, { name: 'Northgate', description: 'Printing', current_tier: 'high', next_due_date: '2027-01-04', reason: 'breach', status: 'in_use', website: 'x' }]) {
      const text = history.entries([ev(action, after)], { tierLabel: t => ({ high: 'High' })[t] }).list[0].text;
      assert.doesNotMatch(text, /undefined|null|NaN|\[object|[\u2013\u2014]|\s{2}|\s$|_/, `${action}: ${text}`);
      assert.doesNotMatch(text, /\b[a-z]+ ?[a-z]*\.[a-z_]+\b/, `${action}: ${text}`);
    }
  }
});

test('an event the firm recorded for the third party names the person at the firm', () => {
  const text = history.entries([ev('vendor_person.added', { name: 'Dana', email: 'dana@x.test', role: 'colleague', by: 'firm' }, { actor_name: 'Arjun Nair' })]).list[0].text;
  assert.equal(text, 'Arjun Nair (for the third party) added Dana (dana@x.test) as a colleague');
});

const PARTY_CHAIN = /^(third_party|service|subprocessor|vendor_person|party_document|client_request|exit_plan)\./;
function partyChainActions() {
  const fs = require('node:fs');
  const path = require('node:path');
  const found = new Set();
  for (const dir of [path.join(__dirname, '..', 'lib', 'tprm'), path.join(__dirname, '..', 'migrations')]) {
    for (const f of fs.readdirSync(dir)) {
      if (!/\.(js|sql)$/.test(f) || f === 'history.js') continue;
      for (const m of fs.readFileSync(path.join(dir, f), 'utf8').matchAll(/'([a-z_]+\.[a-z_]+)'/g)) if (PARTY_CHAIN.test(m[1])) found.add(m[1]);
    }
  }
  return [...found].sort();
}

test('the supplier page has a plain label for every event recorded on a third party', () => {
  const actions = partyChainActions();
  assert.ok(actions.includes('vendor_person.added') && actions.includes('third_party.client_details_changed') && actions.includes('third_party.due_date_corrected'));
  assert.deepEqual(actions.filter(a => !history.SENTENCES[a]), []);
  for (const a of actions) {
    const text = history.entries([ev(a, {})]).list[0].text;
    assert.doesNotMatch(text, /[a-z]_[a-z]|\.[a-z]/, `${a}: ${text}`);
  }
});

