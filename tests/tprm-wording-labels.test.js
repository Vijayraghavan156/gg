'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('email filters name the review lead, not the lead consultant', () => {
  const rules = require('../lib/tprm/email-rules');
  assert.equal(rules.FIELD_LABELS.lead, 'Review lead');
  assert.equal(rules.G.leadNamed[0], 'Review lead');
});

test('due dates and their labels say criticality, not tier', () => {
  const labels = require('../lib/tprm/labels');
  const due = labels.due({ nextDueDate: null, lastAssessmentDate: '2026-01-10', today: '2026-12-04' });
  assert.equal(due.key, 'tier_needed', 'the key stays');
  assert.equal(due.label, 'No date until the criticality is set');
  assert.equal(labels.TIER_NEEDED, 'Criticality needed');
  assert.equal(labels.approval('exiting', '2027-03-31'), 'Exiting by 31 Mar 2027');
});

test('questions are numbered across sections and their follow-ups, as the recommendation warning numbers them', () => {
  const { questionOrder, clip } = require('../lib/tprm/question-labels');
  const order = questionOrder({ sections: [{ ids: ['GOV-01', 'GOV-02'], followups: [{ id: 'GOV-02a' }] }, { ids: ['PRV-01'] }] });
  assert.deepEqual([...order.entries()], [['GOV-01', 1], ['GOV-02', 2], ['GOV-02a', 3], ['PRV-01', 4]]);
  assert.equal(questionOrder(null).size, 0);
  assert.equal(clip('In relation to personal data, do you keep a record of processing?', 30), 'In relation to personal...');
  assert.equal(clip('Short question?', 30), 'Short question?');
});

test('condition evidence and shared files use the agreed words', () => {
  const conditions = require('../lib/tprm/conditions');
  const evidence = require('../lib/tprm/evidence');
  const history = require('../lib/tprm/history');
  assert.equal(conditions.STATUS_LABELS.proof_submitted, 'Evidence sent');
  assert.equal(conditions.EVENT_LABELS['condition.proof_submitted'], 'Evidence submitted for a condition');
  assert.equal(evidence.ACTION_LABELS['evidence.released'], 'File shared with the client');
  const line = history.entries([{ id: 1, action: 'evidence.released', after_state: { name: 'soc2.pdf' }, before_state: {}, created_at: '2026-12-01T10:00:00Z', actor_name: 'Kabir' }]).list[0].text;
  assert.equal(line, 'Kabir shared "soc2.pdf" with the client');
});

test('a follow-up is numbered right after the question it follows, as the supplier sees it; leftovers close their section', () => {
  const { questionOrder } = require('../lib/tprm/question-labels');
  const order = questionOrder({ sections: [
    { ids: ['GOV-01', 'GOV-02', 'GOV-03'], followups: [{ id: 'GOV-09', parent: 'GOV-01', when: 'no' }, { id: 'GOV-08' }] },
    { ids: ['PRV-01'], followups: [{ id: 'PRV-09', parent: 'GOV-03', when: 'yes' }] },
  ] });
  assert.deepEqual([...order.entries()], [['GOV-01', 1], ['GOV-09', 2], ['GOV-02', 3], ['GOV-03', 4], ['PRV-09', 5], ['GOV-08', 6], ['PRV-01', 7]]);
});

test('question codes in scoping notes become the question number and its text', () => {
  const { withNumbers } = require('../lib/tprm/question-labels');
  const known = { 'AIS-01': { number: 40, text: 'Will AI be used to provide the services in scope?' }, 'ASR-01': { number: 12, text: null } };
  const of = id => known[id] || { number: null, text: null };
  assert.equal(withNumbers('The third party answers Yes to AIS-01 (AI is used to provide the services).', of),
    'The third party answers Yes to question 40 ("Will AI be used to provide the services in scope?").');
  assert.equal(withNumbers('Answered Yes to AIS-01', of), 'Answered Yes to question 40 ("Will AI be used to provide the services in scope?")');
  assert.equal(withNumbers('See ASR-01 (the certificate)', of), 'See question 12 (the certificate)');
  assert.equal(withNumbers('ISO 27001 and XYZ-99 stay as they are', of), 'ISO 27001 and XYZ-99 stay as they are');
  assert.equal(withNumbers(null, of), null);
});

test('History keeps the question code for the firm but shows the question number with it', () => {
  const history = require('../lib/tprm/history');
  const ev = (id, action, after) => ({ id, action, after_state: after, before_state: {}, created_at: `2026-12-0${id}T10:00:00Z`, actor_name: 'Kabir', chain_type: 'assessment', chain_id: 7, assessment_id: 7 });
  const events = [ev(1, 'answer.reviewed', { question_id: 'TRD-12', conclusion: 'satisfactory' }), ev(2, 'clarification.closed', { question_id: 'BCP-09' })];
  const numbers = { 'TRD-12': 12, 'BCP-09': 31 };
  const questionRef = (qid, e) => (e.assessment_id === 7 && numbers[qid] ? `Question ${numbers[qid]} (${qid})` : null);
  const texts = history.entries(events, { conclusionLabels: { satisfactory: 'Satisfactory' }, questionRef }).list.map(x => x.text).sort();
  assert.deepEqual(texts, ['Kabir closed the clarification on Question 31 (BCP-09)', 'Kabir marked Question 12 (TRD-12) satisfactory']);
  const kept = history.entries([ev(3, 'questionnaire.module_kept', { module: 'AI Services' })], { questionRef: qid => (qid === 'AIS-01' ? 'Question 40 (AIS-01)' : null) }).list[0].text;
  assert.equal(kept, 'AI Services stayed in the questionnaire after Question 40 (AIS-01) changed to No');
  const bare = history.entries(events, { conclusionLabels: { satisfactory: 'Satisfactory' } }).list.map(x => x.text).sort();
  assert.deepEqual(bare, ['Kabir closed the clarification on BCP-09', 'Kabir marked TRD-12 satisfactory'], 'without numbers the code alone stays');
});

test('email field help and the follow-up and comment wording use question numbers', () => {
  const std = require('../lib/tprm/email-standard');
  assert.doesNotMatch(std.FIELDS['question summary'][0], /[A-Z]{3}-\d/);
  assert.match(std.FIELDS['question summary'][0], /^a question about question 4 \(/);
  assert.equal(std.FIELDS['comment summary'][0], 'a comment on question 4 (IAM-01), or 3 comments');
  assert.equal(std.FIELDS['question summary'][1]({ count: 1, questionId: 'GOV-01', questionLabel: 'question 1 ("Who approves it?")' }), 'a question about question 1 ("Who approves it?")');
  assert.equal(std.FIELDS['comment summary'][1]({ comments: [{ questionId: 'IAM-01', ref: 'Question 4 (IAM-01)', body: 'x' }] }), 'a comment on question 4 (IAM-01)');
  assert.equal(std.FIELDS['comment summary'][1]({ comments: [{ questionId: 'IAM-01', ref: null, body: 'x' }] }), 'a comment on IAM-01');
  const templates = require('../lib/tprm/email-templates');
  assert.match(templates.SAMPLE.questionLabel, /^question 1 \("/);
  assert.equal(templates.SAMPLE.questionRef, 'Question 1 (GOV-01)');
});

test('settings wording says criticality, and own emails name the review lead', () => {
  const q = require('../lib/tprm/q-templates');
  assert.equal(q.MODE_LABELS.automatic, 'The automatic questionnaire, by criticality and service');
  const own = require('../lib/tprm/own-emails');
  assert.equal(own.TO_LABELS.lead, 'The review lead');
  assert.equal(own.LINKS.firm_page.note, 'Only for the review lead');
  const rules = require('../lib/tprm/email-rules');
  assert.equal(rules.COPY_LABELS.lead, 'The review lead');
});
