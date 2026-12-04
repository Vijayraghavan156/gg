'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const cv = require('../lib/tprm/client-view');
const cp = require('../lib/tprm/client-portal');
const charts = require('../lib/tprm/client-charts');

const TODAY = '2026-12-02';
const plus = days => new Date(Date.parse(`${TODAY}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
const day = d => d;

function row(id, over = {}) {
  const r = {
    id, name: `Supplier ${id}`, status: 'in_use', current_tier: null, next_due_date: null, last_assessment_date: null,
    approval: { pending: null, openAssessment: null, decision: null, state: 'not_yet_assessed', label: 'Not assessed yet' },
    assessmentStatus: null, questionnaireStatus: null, recommendation: null, client_owner_user_id: null, ...over,
  };
  r.board = cv.boardStage(r);
  return r;
}

function model(rows, extra = {}) {
  return { today: TODAY, tz: 'UTC', firmName: 'Firm', rows, current: rows.filter(r => r.status !== 'exited'),
    decisionsNeeded: rows.filter(r => r.approval.pending === 'decision_needed' && r.recommendation),
    ownConditions: [], services: [], questionnaires: [], conditionRows: [], requests: [], findings: [], ...extra };
}

const open = status => ({ pending: 'in_progress', openAssessment: { id: 1, status }, decision: null, state: 'not_yet_assessed' });

test('every third party not ended falls in exactly one of the six fixed stages', () => {
  assert.equal(cv.boardStage(row(1, { status: 'proposed' })), 'not_started');
  assert.equal(cv.boardStage(row(2, { status: 'in_use' })), 'not_started', 'in use with no review and no decision has not started');
  assert.equal(cv.boardStage(row(3, { approval: open('scoping'), assessmentStatus: 'scoping' })), 'scoping');
  assert.equal(cv.boardStage(row(4, { approval: open('recommendation_draft'), assessmentStatus: 'recommendation_draft', questionnaireStatus: 'closed' })), 'firm_review',
    'the lead drafting the recommendation is with the firm; nothing waits for a second person');
  assert.equal(cv.boardStage(row(5, { approval: open('tier_confirmed'), assessmentStatus: 'tier_confirmed', questionnaireStatus: 'sent' })), 'supplier');
  assert.equal(cv.boardStage(row(6, { approval: open('tier_confirmed'), assessmentStatus: 'tier_confirmed', questionnaireStatus: 'under_review' })), 'firm_review');
  assert.equal(cv.boardStage(row(7, { approval: { pending: 'information_requested', openAssessment: { id: 1 } } })), 'firm_review');
  assert.equal(cv.boardStage(row(8, { approval: { pending: 'decision_needed', openAssessment: { id: 1 } } })), 'decision');
  assert.equal(cv.boardStage(row(9, { approval: { pending: null, openAssessment: null, decision: { outcome: 'approve' } } })), 'decided');
  assert.equal(cv.boardStage(row(10, { status: 'exited' })), null);
  assert.deepEqual(cv.BOARD, ['not_started', 'scoping', 'supplier', 'firm_review', 'decision', 'decided']);
  assert.equal(cv.boardLabels('Acme Advisory').firm_review, 'Acme Advisory reviewing');
});

test('the list filters accept the new stages, criticality not set, in use or proposed, ended, and risk that remains', () => {
  const f = cv.parseQuery({ stage: 'supplier', tier: 'none', use: 'proposed', risk: 'none' });
  assert.deepEqual([f.stage, f.tier, f.use, f.risk], ['supplier', 'none', 'proposed', 'none']);
  assert.equal(cv.parseQuery({ use: 'ended' }).tab, 'ended');
  assert.equal(cv.parseQuery({ tab: 'ended' }).use, 'ended');
  assert.deepEqual([cv.parseQuery({ stage: 'x', tier: 'y', risk: 'z' }).stage, cv.parseQuery({ tier: 'y' }).tier, cv.parseQuery({ risk: 'z' }).risk], ['', '', '']);
});

test('criticality table counts by fixed categories, in use and proposed', () => {
  const t = cp.criticalityTable([row(1, { current_tier: 'high' }), row(2, { current_tier: 'high', status: 'proposed' }), row(3)]);
  assert.deepEqual(t.rows.map(r => r.key), ['critical', 'high', 'medium', 'low', 'none']);
  const high = t.rows.find(r => r.key === 'high');
  assert.deepEqual([high.total, high.inUse, high.proposed], [2, 1, 1]);
  assert.equal(t.rows.find(r => r.key === 'none').total, 1);
  assert.deepEqual([t.total, t.inUse, t.proposed], [3, 2, 1]);
  assert.deepEqual(cp.criticalityTable([]).rows.map(r => r.total), [0, 0, 0, 0, 0]);
});

test('assessed means a recommendation was issued or an earlier assessment is recorded; an open review is being assessed', () => {
  const waiting = row(1, { current_tier: 'high', approval: { pending: 'decision_needed' }, recommendation: { recommendation_id: 1, residual_rating: 'medium' } });
  const decided = row(2, { current_tier: 'high', approval: { decision: { outcome: 'approve' } } });
  const answering = row(3, { current_tier: 'high', approval: { pending: 'in_progress', openAssessment: { id: 3 } }, assessmentStatus: 'tier_confirmed', questionnaireStatus: 'sent' });
  const before = row(4, { current_tier: 'medium', last_assessment_date: '2025-06-01' });
  const never = row(5, { current_tier: 'medium' });
  const proposed = row(6, { status: 'proposed' });
  assert.deepEqual([waiting, decided, answering, before, never, proposed].map(cp.assessmentOf),
    ['assessed', 'assessed', 'assessing', 'assessed', 'not_assessed', 'not_assessed']);
  const t = cp.criticalityTable([waiting, decided, answering, before, never, proposed]);
  const high = t.rows.find(r => r.key === 'high');
  assert.deepEqual([high.assessed, high.assessing, high.notAssessed], [2, 1, 0]);
  assert.deepEqual([t.assessed, t.assessing, t.notAssessed], [3, 1, 2]);
  assert.equal(t.assessed + t.assessing + t.notAssessed, t.total, 'every third party is in exactly one column');
});

test('the donut copes with no data and with one category at 100%', () => {
  const empty = charts.donut([{ label: 'High', count: 0, colour: '#ef6c00' }], { centre: '0' });
  assert.match(empty, /<svg/);
  assert.doesNotMatch(empty, /stroke-dasharray/, 'nothing but the empty ring');
  assert.doesNotMatch(empty, /NaN|Infinity/);
  const full = charts.donut([{ label: 'High', count: 4, colour: '#ef6c00' }, { label: 'Low', count: 0, colour: '#2e9d4e' }], { centre: '4' });
  assert.equal((full.match(/stroke-dasharray/g) || []).length, 1);
  assert.doesNotMatch(full, /NaN|Infinity/);
  assert.match(full, /<title>High: 4<\/title>/);
});

test('bars, segments, month bars and the timeline never print NaN, even when empty', () => {
  for (const svg of [
    charts.hbars([{ label: 'Critical', count: 0, colour: '#c62828' }]),
    charts.segments([{ label: 'Met', count: 0, colour: '#2e9d4e' }]),
    charts.monthBars([{ key: '2026-12', label: 'Dec', parts: {}, total: 0 }], cp.TYPES),
    charts.timeline([], { today: TODAY }).svg,
    charts.riskScale(null, null),
    charts.riskMap({}),
  ]) assert.doesNotMatch(svg, /NaN|Infinity|undefined/);
});

test('risk map: zones combine criticality and risk that remains, the Act zone is named, and those without a result are counted', () => {
  assert.equal(charts.zoneOf('critical', 'high'), 'act');
  assert.equal(charts.zoneOf('high', 'high'), 'act');
  assert.equal(charts.zoneOf('critical', 'medium'), 'act');
  assert.equal(charts.zoneOf('high', 'medium'), 'watch');
  assert.equal(charts.zoneOf('low', 'critical'), 'watch');
  assert.equal(charts.zoneOf('low', 'high'), 'acceptable');
  const rated = (id, tier, remains) => row(id, { current_tier: tier, recommendation: { residual_rating: remains, recommendation_id: id } });
  const m = model([rated(1, 'low', 'high'), rated(2, 'critical', 'medium'), rated(3, 'high', 'critical'), rated(4, 'high', 'critical'), row(5, { current_tier: 'high' })]);
  const map = cp.riskMapOf(m);
  assert.equal(map.placed, 4);
  assert.equal(map.waiting, 1);
  assert.deepEqual(map.act.map(r => r.id).sort(), [2, 3, 4], 'a Low supplier with High risk that remains is not in the Act zone');
  assert.equal(map.cells['high:critical'].count, 2);
  const svg = charts.riskMap(map.cells, { href: (t, r) => `?tier=${t}&risk=${r}` });
  const rect = (r, c) => (svg.match(/<rect x="([\d.]+)" y="([\d.]+)" width="113" height="81" rx="4" fill="(#[0-9a-f]+)"/g) || [])[r * 4 + c];
  const want = [
    ['#fde9c4', '#f7d4d1', '#f7d4d1', '#f7d4d1'],
    ['#e3efdc', '#fde9c4', '#f7d4d1', '#f7d4d1'],
    ['#e3efdc', '#e3efdc', '#fde9c4', '#f7d4d1'],
    ['#e3efdc', '#e3efdc', '#e3efdc', '#fde9c4'],
  ];
  for (let r = 0; r < 4; r += 1) for (let c = 0; c < 4; c += 1) assert.match(rect(r, c), new RegExp(want[r][c]), `row ${r} column ${c}`);
  assert.match(svg, /href="\?tier=high&amp;risk=critical"/);
  assert.match(svg, /Supplier 3, Supplier 4/);
});

test('needs attention: only the three rules from real data, each with its threshold', () => {
  const reviewing = (id, tier) => row(id, { current_tier: tier, approval: open('tier_confirmed'), assessmentStatus: 'tier_confirmed', questionnaireStatus: 'sent' });
  const waiting = row(9, { current_tier: 'high', approval: { pending: 'decision_needed', openAssessment: { id: 9 } },
    recommendation: { recommendation_id: 90, issued_at: `${plus(-(cp.DECISION_WAIT_DAYS + 3))}T10:00:00Z`, residual_rating: 'medium' } });
  const fresh = row(10, { current_tier: 'low', approval: { pending: 'decision_needed', openAssessment: { id: 10 } },
    recommendation: { recommendation_id: 100, issued_at: `${plus(-1)}T10:00:00Z`, residual_rating: 'low' } });
  const quiet = row(11, { current_tier: 'medium' });
  const rows = [reviewing(1, 'critical'), reviewing(2, 'medium'), waiting, fresh, quiet];
  const m = model(rows, { services: [
    { third_party_id: 1, contract_end: plus(29) },
    { third_party_id: 2, contract_end: plus(cp.CONTRACT_WARN_DAYS + 5) },
    { third_party_id: 11, contract_end: plus(10) },
  ] });
  const items = cp.datedItems(m);
  const progress = new Map([[1, { status: 'sent', percent: 0, dueAt: `${plus(20)}T12:00:00Z` }], [2, { status: 'sent', percent: 0, dueAt: `${plus(5)}T12:00:00Z` }]]);
  const out = cp.needsAttention(m, items, progress, day);
  assert.deepEqual(out.map(a => a.key), ['contracts', 'questionnaire', 'decision']);
  assert.equal(out[0].title, 'A contract ends before its review is finished');
  assert.match(out[0].text, /Supplier 1 ends on/, 'a contract after the window, or with no open review, is not flagged');
  assert.doesNotMatch(out[0].text, /Supplier 11/);
  assert.match(out[1].title, /Critical supplier has not started its questionnaire/);
  assert.match(out[1].text, /20 days left and 0% answered/);
  assert.doesNotMatch(out[1].text, /Supplier 2/, 'a Medium supplier is not flagged');
  assert.match(out[2].title, new RegExp(`waiting ${cp.DECISION_WAIT_DAYS + 3} days`));
  assert.doesNotMatch(JSON.stringify(out), /reminder/i, 'no reminder claims without recorded reminders');
  assert.deepEqual(cp.needsAttention(model([quiet]), [], new Map(), day), []);
});

test('dated items use the four fixed types; approvals ending count as reviews; conditions waiting on a decision are marked', () => {
  const r = row(1, { current_tier: 'high', next_due_date: plus(40), last_assessment_date: plus(-300),
    approval: { pending: null, openAssessment: null, decision: { outcome: 'approve' }, state: 'approved', until: plus(50) } });
  const w = row(2, { status: 'proposed', approval: { pending: 'decision_needed', openAssessment: { id: 2 } }, recommendation: { recommendation_id: 5, issued_at: TODAY } });
  const m = model([r, w], {
    questionnaires: [{ id: 3, kind: 'extra', title: 'Continuity checks', third_party_id: 1, expires_at: `${plus(7)}T08:00:00Z` }],
    conditionRows: [{ id: 8, owner: 'client', status: 'open', due_date: plus(60), recommendation_id: 5, third_party_id: 2, decision_outcome: null, assessment_status: 'recommendation_issued' }],
  });
  const items = cp.datedItems(m);
  assert.deepEqual(items.map(i => i.type), ['questionnaire', 'review', 'review', 'condition']);
  assert.equal(items[0].what, 'Continuity checks due');
  assert.deepEqual(items.filter(i => i.type === 'review').map(i => i.what), ['Review due', 'Approval ends']);
  assert.equal(items[3].conditional, true);
  assert.equal(items[3].note, 'only if you decide with conditions');
  for (const i of items) assert.ok(cp.TYPES.some(t => t.key === i.type));
  const counts = cp.menuCounts({ ...m, ownConditions: [{ id: 1 }] }, items);
  assert.deepEqual(counts, { needs: 2, parties: 2, comingUp: 4, requests: 0 });
});

test('the board caps each stage at three names and says how many more', () => {
  const rows = [1, 2, 3, 4, 5].map(id => row(id, { status: 'proposed', current_tier: id === 5 ? 'critical' : null }));
  const board = cp.boardOf(model(rows));
  const col = board.find(c => c.key === 'not_started');
  assert.equal(col.count, 5);
  assert.equal(col.items.length, cp.BOARD_NAMES);
  assert.equal(col.more, 2);
  assert.equal(col.items[0].id, 5, 'the most critical first');
  assert.deepEqual(board.map(c => c.key), cv.BOARD);
});

test('conditions summary: met, evidence sent, changes asked for, open; overdue; filters by owner and status', () => {
  const list = [
    { id: 1, position: 1, owner: 'client', status: 'verified', due_date: plus(-5) },
    { id: 2, position: 2, owner: 'vendor', status: 'proof_submitted', due_date: plus(10) },
    { id: 3, position: 3, owner: 'client', status: 'changes_requested', due_date: plus(-1) },
    { id: 4, position: 4, owner: 'vendor', status: 'open', due_date: plus(3) },
  ];
  const s = cp.conditionsSummary(list, TODAY);
  assert.deepEqual(s.parts.map(p => [p.key, p.count]), [['met', 1], ['evidence', 1], ['changes', 1], ['open', 1]]);
  assert.deepEqual([s.met, s.total, s.overdue, s.yours], [1, 4, 1, 2]);
  assert.deepEqual(s.rows.map(c => c.id), [1, 3, 4, 2], 'sorted by due date');
  assert.deepEqual(cp.conditionsSummary(list, TODAY, { owner: 'vendor' }).rows.map(c => c.id), [4, 2]);
  assert.deepEqual(cp.conditionsSummary(list, TODAY, { status: 'changes' }).rows.map(c => c.id), [3]);
});

test('likely criticality comes from the scoring model, and says so when answers are missing', () => {
  const model = { questions: require('../lib/tprm/criticality').STARTER_QUESTIONS };
  const scored = model.questions.filter(q => q.kind === 'criticality');
  const answers = Object.fromEntries(scored.map(q => [q.id, q.answers[0].id]));
  const lk = cp.likelyCriticality(model, answers);
  assert.ok(['critical', 'high', 'medium', 'low'].includes(lk.tier));
  assert.match(lk.explanation, / because you answered "[^"]+" to "[^"]+"/);
  const missing = cp.likelyCriticality(model, {});
  assert.equal(missing.tier, null);
  assert.match(missing.message, /Answer every question/);
});

test('review steps follow the assessment and mark where it is now', () => {
  const steps = cp.reviewSteps({ type: 'onboarding', status: 'recommendation_issued', created_at: '2026-11-15', confirmed_at: '2026-11-15' },
    { submittedAt: '2026-11-22', issuedAt: '2026-11-22' });
  assert.deepEqual(steps.map(s => s.state), ['done', 'done', 'done', 'done', 'current', 'todo']);
  assert.equal(steps[5].label, 'In use');
  assert.equal(cp.reviewSteps(null), null);
});

test('names are listed plainly with "and N more"', () => {
  assert.equal(cp.listNames(['A']), 'A');
  assert.equal(cp.listNames(['A', 'B']), 'A and B');
  assert.equal(cp.listNames(['A', 'B', 'C', 'D', 'E']), 'A, B, C and 2 more');
});
