'use strict';

const format = require('./format');
const placement = require('./placement');
const decisionsLib = require('./decisions');
const historyLib = require('./history');
const answerTable = require('./answer-table');
const { todayFor } = require('../dates');

const DAY = 24 * 3600 * 1000;
const TABS = Object.freeze([
  ['overview', 'Overview'], ['scoping', 'Scoping'], ['answers', 'Answers'], ['findings', 'Findings and conditions'],
  ['documents', 'Documents and contract'], ['recommendation', 'Recommendation'], ['history', 'History'],
]);
const TAB_KEYS = TABS.map(t => t[0]);
const TAB_OF_STEP = Object.freeze({
  scope: 'scoping', questionnaire: 'answers', review: 'answers', evidence: 'findings', contract: 'documents',
  recommendation: 'recommendation', decision: 'recommendation', details: 'overview', history: 'history',
});
const TAB_OF_OLD = Object.freeze({
  people: 'overview', assessments: 'history', issues: 'findings', conditions: 'findings', contracts: 'documents',
  services: 'scoping', 'exit-plans': 'documents', subprocessors: 'documents', 'data-location': 'documents', 'early-reassessment': 'overview',
  details: 'overview',
});
const PARTS = Object.freeze(['people', 'details', 'services', 'exit-plans', 'subprocessors', 'data-location', 'early-reassessment', 'assessments', 'conditions', 'contracts']);
const STEP_KEYS = Object.freeze(['scope', 'questionnaire', 'review', 'findings', 'contract', 'recommendation', 'decision']);
const STEP_LABELS = Object.freeze({
  scope: 'Scope and criticality', questionnaire: 'Questionnaire', review: 'Review of answers', findings: 'Findings',
  contract: 'Contract', recommendation: 'Recommendation', decision: 'Client decision',
});
const STEP_TAB = Object.freeze({
  scope: 'scoping', questionnaire: 'answers', review: 'answers', findings: 'findings', contract: 'documents', recommendation: 'recommendation', decision: 'recommendation',
});
const TIER_COLOURS = Object.freeze({ critical: '#c62828', high: '#ef6c00', medium: '#f2b200', low: '#2e9d4e', none: '#b8bec5' });
const CONCLUSION_COLOURS = Object.freeze({ satisfactory: '#2e9d4e', partially_satisfactory: '#f2b200', unsatisfactory: '#c62828', not_reviewed: '#c9ced3' });
const CONCLUSION_WORDS = Object.freeze({ satisfactory: 'Satisfactory', partially_satisfactory: 'Partly satisfactory', unsatisfactory: 'Unsatisfactory', not_reviewed: 'No conclusion yet' });
const SEVERITY_KEYS = Object.freeze(['critical', 'high', 'medium', 'low']);
const SEVERITY_LABELS = Object.freeze({ critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low' });
const CONDITION_WORDS = Object.freeze({
  open: 'Open', proof_submitted: 'Evidence sent', changes_requested: 'Changes asked for', verified: 'Met', waived: 'Waived', waiver_expired: 'Waiver expired',
});
const PAST_OUTCOMES = Object.freeze({
  onboarding: { approve: 'onboarded', approve_with_conditions: 'onboarded with conditions', reject: 'not onboarded' },
  reassessment: { approve: 'continued', approve_with_conditions: 'continued with conditions', reject: 'exit decided' },
});
const HISTORY_KINDS = Object.freeze([
  ['review', 'Scoping and the review'], ['questionnaire', 'Questionnaire and link'], ['answers', 'Answers and Brevis'],
  ['findings', 'Findings and files'], ['recommendation', 'Recommendation and decision'], ['conditions', 'Conditions'],
  ['emails', 'Emails'], ['record', 'The third party\'s record'],
]);
const HISTORY_LIMIT = 5000;
const HISTORY_SHOWN = 500;

const plural = (n, one, many) => `${n} ${n === 1 ? one : (many || `${one}s`)}`;
const needAttention = p => (p && p.attention ? `, ${p.attention} need${p.attention === 1 ? 's' : ''} attention` : '');
const tierLabel = k => (k ? placement.TIER_LABELS[k] || k : 'Not set');
const ymdOf = v => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v || '').slice(0, 10));
const lowerFirst = s => String(s || '').charAt(0).toLowerCase() + String(s || '').slice(1);
const clip = (text, max = 160) => { const t = String(text || '').replace(/\s+/g, ' ').trim(); return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t; };

function anchorTabs() {
  const out = {};
  const { STEP_OF_ANCHOR } = require('./assessments');
  for (const [anchor, step] of Object.entries(STEP_OF_ANCHOR)) if (TAB_OF_STEP[step]) out[anchor] = TAB_OF_STEP[step];
  Object.assign(out, { people: 'overview', team: 'overview', services: 'scoping', 'exit-plans': 'documents', subprocessors: 'documents', assessments: 'history' });
  return out;
}

function pickTab(query = {}) {
  const raw = typeof query.tab === 'string' ? query.tab : '';
  const step = typeof query.step === 'string' ? query.step : '';
  if (TAB_KEYS.includes(raw)) return { tab: raw, part: PARTS.includes(String(query.part || '')) ? String(query.part) : null };
  if (TAB_OF_OLD[raw]) return { tab: TAB_OF_OLD[raw], part: PARTS.includes(raw) ? raw : null };
  if (TAB_OF_STEP[step]) return { tab: TAB_OF_STEP[step], part: step === 'details' ? 'details' : null };
  return { tab: null, part: null };
}

async function pickAssessment(db, workspaceId, thirdPartyId) {
  const row = await db.prepare(`SELECT id FROM tp_assessments WHERE workspace_id = ? AND third_party_id = ? AND status <> 'cancelled'
    ORDER BY CASE WHEN status = 'completed' THEN 1 ELSE 0 END, created_at DESC, id DESC LIMIT 1`).get(Number(workspaceId), Number(thirdPartyId));
  return row ? Number(row.id) : null;
}

function fmtFor(ws, now) {
  const f = format.forZone(format.zoneOf(ws), { now });
  const year = ` ${f.today.slice(0, 4)}`;
  const short = v => { if (!v) return ''; const t = f.day(v); return t.endsWith(year) ? t.slice(0, -year.length) : t; };
  return { ...f, short };
}

function stageOf(a, qq, approval) {
  if (!a || ['completed', 'cancelled'].includes(a.status)) return approval && approval.decision ? 'decided' : 'not_started';
  if (a.status === 'scoping') return 'scoping';
  if (a.status === 'tier_confirmed' && qq && ['sent', 'in_progress'].includes(qq.status)) return 'supplier';
  if (a.status === 'recommendation_issued') return 'decision';
  return 'firm_review';
}

function conclusionCounts(rows) {
  const c = { satisfactory: 0, partially_satisfactory: 0, unsatisfactory: 0, not_reviewed: 0 };
  for (const r of rows) c[r.review_conclusion in c ? r.review_conclusion : 'not_reviewed'] += Number(r.n) || 0;
  return { ...c, total: Object.values(c).reduce((n, x) => n + x, 0) };
}

async function answerFacts(db, wsId, questionnaireId) {
  if (!questionnaireId) return { counts: conclusionCounts([]), evidence: new Map() };
  const rows = await db.prepare(`SELECT review_conclusion, COUNT(*)::int AS n FROM tp_answers
    WHERE workspace_id = ? AND questionnaire_id = ? AND response IS NOT NULL GROUP BY review_conclusion`).all(wsId, questionnaireId);
  return { counts: conclusionCounts(rows) };
}

async function evidenceQuestions(db, wsId, assessmentId) {
  const rows = await db.prepare(`SELECT l.evidence_id, MIN(x.question_id) AS question_id FROM tp_answer_evidence l
    JOIN tp_answers x ON x.workspace_id = l.workspace_id AND x.id = l.answer_id
    WHERE l.workspace_id = ? AND l.assessment_id = ? GROUP BY l.evidence_id`).all(wsId, assessmentId);
  return new Map(rows.map(r => [Number(r.evidence_id), r.question_id]));
}

async function answerQuestions(db, wsId, answerIds) {
  const ids = [...new Set(answerIds.map(Number).filter(Boolean))];
  if (!ids.length) return new Map();
  const rows = await db.prepare(`SELECT id, question_id FROM tp_answers WHERE workspace_id = ? AND id IN (${ids.map(() => '?').join(',')})`).all(wsId, ...ids);
  return new Map(rows.map(r => [Number(r.id), r.question_id]));
}

async function conditionFindings(db, wsId, conditionIds) {
  const ids = [...new Set(conditionIds.map(Number).filter(Boolean))];
  if (!ids.length) return new Map();
  const rows = await db.prepare(`SELECT c.id, f.title FROM tp_conditions c JOIN tp_findings f ON f.workspace_id = c.workspace_id AND f.id = c.finding_id
    WHERE c.workspace_id = ? AND c.id IN (${ids.map(() => '?').join(',')})`).all(wsId, ...ids);
  return new Map(rows.map(r => [Number(r.id), r.title]));
}

async function remindersOn(db, wsId) {
  const row = await db.prepare('SELECT vendor_reminders FROM tp_client_settings WHERE workspace_id = ?').get(wsId);
  return !row || row.vendor_reminders !== false;
}

async function eventsFor(db, wsId, thirdPartyId, assessmentIds, limit) {
  const ids = assessmentIds.map(Number).filter(Boolean);
  const aPart = ids.length ? `(e.chain_type = 'assessment' AND e.chain_id IN (${ids.map(() => '?').join(',')}))` : 'false';
  return await db.prepare(`SELECT e.id, e.chain_type, e.chain_id, e.chain_seq, e.action, e.before_state, e.after_state, e.created_at, u.name AS actor_name
    FROM tp_events e LEFT JOIN users u ON u.id = e.actor_user_id
    WHERE e.workspace_id = ? AND (${aPart} OR (e.chain_type = 'third_party' AND e.chain_id = ?))
    ORDER BY e.created_at DESC, e.id DESC LIMIT ?`).all(wsId, ...ids, Number(thirdPartyId), limit);
}

function questionTitle(qp, id) {
  if (!id) return null;
  const row = qp && qp.byId ? qp.byId.get(id) : null;
  const title = row ? (row.title || row.theme || '') : '';
  return title ? `${id} ${title}` : id;
}

function header({ t, a, typeLabel, stage, qp, rd, dp, ep, ap, crp, approval, services, lead, fmt, today, base, canManage, tierRule, conditionsInForce, link }) {
  const qq = qp ? qp.questionnaire : null;
  const rv = qp && qq ? qp.review : null;
  const tierKey = (a && a.status === 'scoping' && a.final_tier) ? a.final_tier : (t.current_tier || (a && a.final_tier) || null);
  const facts = [];
  const service = t.category || (services[0] && clip(services[0].description, 40)) || '';
  if (service) facts.push({ text: service });
  facts.push({ text: t.status === 'in_use' ? 'In use' : t.status === 'proposed' ? 'Not in use yet' : t.status === 'exiting' ? (t.exit_date ? `Exiting by ${fmt.day(t.exit_date)}` : 'Exiting') : 'Ended' });
  facts.push({ tier: tierKey || 'none', text: tierLabel(tierKey) + (a && a.status === 'scoping' && a.final_tier ? ', not confirmed' : '') });
  const open = a && !['completed', 'cancelled'].includes(a.status);
  if (open) facts.push({ text: a.due_date ? `${typeLabel} due ${fmt.day(a.due_date)}` : `${typeLabel}, no due date set` });
  else if (approval && approval.state === 'approved' && approval.until) facts.push({ text: `Approved until ${fmt.day(approval.until)}` });
  if (!open && t.status === 'in_use') {
    const d = require('./labels').due({ nextDueDate: t.next_due_date ? ymdOf(t.next_due_date) : null, lastAssessmentDate: t.last_assessment_date, today });
    const approvedUntil = approval && approval.state === 'approved' && approval.until;
    if (!(approvedUntil && d.key === 'due')) facts.push({ text: d.key === 'due' ? `Reassessment due ${fmt.day(t.next_due_date)}` : d.key === 'tier_needed' ? 'No review date until the criticality is set' : d.label, due: d.key });
  }
  if (!open && approval && approval.conditions && approval.conditions.state !== 'open' && approval.decision
      && require('./conditions').isTrackedDecision(approval.decision.outcome, approval.decision.type, t.status)) {
    facts.push({ text: approval.conditions.label, conditions: approval.conditions.state });
  }
  facts.push({ text: lead ? `Review lead: ${lead}` : 'No review lead' });

  const name = t.name;
  let now;
  const leadName = lead || 'no lead named';
  if (!a) {
    now = t.last_assessment_date ? { step: 'no review open', rest: `. Last assessed ${fmt.day(t.last_assessment_date)}.` } : { step: 'not assessed yet', rest: '. No review has started.' };
    if (t.status === 'exiting') now = { step: t.exit_date ? `exiting by ${fmt.day(t.exit_date)}` : 'exiting', rest: `${t.exit_reason ? `: ${String(t.exit_reason).replace(/[.\s]+$/, '')}.` : '.'}` };
    if (t.status === 'exited') now = { step: 'exited', rest: `${t.exit_date ? ` on ${fmt.day(t.exit_date)}` : ''}${t.exit_reason ? `: ${String(t.exit_reason).replace(/[.\s]+$/, '')}.` : '.'}` };
  } else if (t.status === 'exiting') {
    now = { step: t.exit_date ? `exiting by ${fmt.day(t.exit_date)}` : 'exiting', rest: `${t.exit_reason ? `: ${String(t.exit_reason).replace(/[.\s]+$/, '')}.` : '.'}` };
  } else if (t.status === 'exited') {
    now = { step: 'exited', rest: `${t.exit_date ? ` on ${fmt.day(t.exit_date)}` : ''}${t.exit_reason ? `: ${String(t.exit_reason).replace(/[.\s]+$/, '')}.` : '.'}` };
  } else if (a.status === 'cancelled') {
    now = { step: 'review cancelled', rest: `${a.cancelled_at ? ` on ${fmt.day(a.cancelled_at)}` : ''}${a.cancel_reason ? `: ${clip(a.cancel_reason, 120)}` : '.'}` };
  } else if (a.status === 'scoping') {
    now = { step: 'scoping', rest: `, with ${leadName}. ${a.final_tier ? `${tierLabel(a.final_tier)} saved, not confirmed.` : 'Criticality not set yet.'}` };
  } else if (a.status === 'tier_confirmed' && (!qq || qq.status === 'draft')) {
    now = { step: 'questionnaire to send', rest: `, with ${leadName}. ${qq ? 'Prepared, not sent yet.' : 'Not prepared yet.'}` };
  } else if (stage === 'supplier') {
    const who = link && link.recipient_name ? `${link.recipient_name} at ${name}` : name;
    const parts = [];
    if (link) parts.push(link.last_opened_at ? `Last opened ${fmt.short(link.last_opened_at)}` : 'Never opened');
    if (rv) parts.push(`${rv.answered} of ${rv.total} answered${needAttention(rv)}`);
    let ends = ' No link is open.';
    if (link && link.expires_at) {
      const days = Math.ceil((new Date(link.expires_at) - Date.parse(`${today}T12:00:00Z`)) / DAY);
      ends = ` The link stops working on ${fmt.short(link.expires_at)}${days >= 0 ? `, in ${plural(days, 'day')}` : ''}.`;
    }
    now = { step: `questionnaire with ${who}`, rest: `${qq.sent_at ? ` since ${fmt.short(qq.sent_at)}` : ''}.${parts.length ? ` ${parts.join(', ')}.` : ''}${ends}` };
  } else if (a.status === 'tier_confirmed' && qq && ['submitted', 'under_review'].includes(qq.status)) {
    const b = (rv && rv.blockers) || {};
    const waiting = rv && rv.openClarifications ? ` Waiting on ${name} for ${plural(rv.openClarifications, 'clarification')}.` : '';
    if (b.unreviewed) now = { step: 'review of answers', rest: `, with ${leadName}. ${plural(b.unreviewed, 'answer')} still need${b.unreviewed === 1 ? 's' : ''} a conclusion.${waiting}` };
    else if (waiting) now = { step: 'clarifications with the supplier', rest: `.${waiting}` };
    else now = { step: 'review to close', rest: `, with ${leadName}. Every answer has a conclusion.` };
  } else if (a.status === 'tier_confirmed') {
    now = { step: 'recommendation to write', rest: `, with ${leadName}. ${qq && qq.not_returned ? 'The questionnaire was not returned.' : 'The review of the answers is closed.'}` };
  } else if (a.status === 'recommendation_draft') {
    const o = rd && rd.open;
    now = { step: 'recommendation being written', rest: `, with ${(o && o.author_name) || leadName}.` };
  } else if (a.status === 'recommendation_issued') {
    const iss = rd && rd.issued;
    now = { step: 'client decision', rest: `, with ${a.client_decision_owner_name || 'no decision owner named yet'}. Recommendation issued${iss && iss.issued_at ? ` ${fmt.short(iss.issued_at)}` : ''}, no decision yet.` };
  } else if (a.status === 'information_requested') {
    const asked = dp && dp.informationRequest;
    now = { step: 'the client asked for more information', rest: `${asked && asked.decided_by_name ? `, ${asked.decided_by_name}` : ''}${asked && asked.decided_at ? ` on ${fmt.short(asked.decided_at)}` : ''}. With ${leadName} to answer.` };
  } else {
    const d = dp && dp.decisions ? dp.decisions.find(x => x.outcome !== 'request_more_information') : null;
    const past = d ? (PAST_OUTCOMES[a.type] || PAST_OUTCOMES.onboarding)[d.outcome] : null;
    const rest = [];
    const c = conditionsInForce;
    if (c && c.total) {
      const nextDue = c.rows.filter(x => !x.state.met && x.due_date).map(x => x.due_date).sort()[0];
      rest.push(`${c.met} of ${plural(c.total, 'condition')} met${nextDue ? `; the next is due ${fmt.short(nextDue)}` : ''}.`);
    }
    now = { step: past || 'completed', rest: `${d ? `, decided by ${d.decided_by_name || 'the client'} on ${fmt.short(d.decided_at)}.` : '.'}${rest.length ? ` ${rest.join(' ')}` : ''}` };
  }

  const steps = stepLine({ a, qq, rv, rd, dp, ep, crp, fmt });
  const action = mainAction({ t, a, stage, qq, qp, rd, dp, base, canManage, tierRule, conditionsInForce, steps });
  return { facts, now, steps, action, tierKey: tierKey || 'none' };
}

function stepLine({ a, qq, rv, rd, dp, ep, crp, fmt }) {
  const out = STEP_KEYS.map(key => ({ key, label: STEP_LABELS[key], state: 'todo', fact: '', tab: STEP_TAB[key] }));
  const set = (key, state, fact) => Object.assign(out.find(s => s.key === key), { state, fact: fact || '' });
  if (!a) return out.filter(s => s.key !== 'contract');
  const st = a.status;
  const confirmed = !!a.confirmed_at && st !== 'scoping';
  if (st === 'scoping') set('scope', 'current', a.final_tier ? `${tierLabel(a.final_tier)} saved, not confirmed` : 'In progress');
  else if (confirmed) set('scope', 'done', `${tierLabel(a.final_tier)}, confirmed ${fmt.short(a.confirmed_at)}`);
  const findings = ep ? ep.findings.length : 0;
  if (confirmed) {
    if (!qq) set('questionnaire', st === 'tier_confirmed' ? 'current' : 'todo', 'Not prepared');
    else if (qq.status === 'draft') set('questionnaire', 'current', 'Prepared, not sent');
    else if (['sent', 'in_progress'].includes(qq.status)) {
      set('questionnaire', 'current', rv ? `${rv.answered} of ${rv.total} answered${needAttention(rv)}` : 'With the supplier');
      set('review', 'todo', 'after they submit');
    } else if (qq.not_returned) { set('questionnaire', 'done', 'Not returned'); set('review', 'todo', 'No answers'); }
    else {
      set('questionnaire', 'done', `Submitted${qq.submitted_at ? ` ${fmt.short(qq.submitted_at)}` : ''}`);
      if (qq.status === 'closed') set('review', 'done', `Closed${qq.closed_at ? ` ${fmt.short(qq.closed_at)}` : ''}`);
      else {
        set('review', 'current', rv && rv.blockers ? plural(rv.blockers.unreviewed, 'answer') + ' without a conclusion' : 'In progress');
        if (rv && rv.blockers) out.find(s => s.key === 'review').note = true;
      }
    }
  }
  const frozen = ['recommendation_draft', 'recommendation_issued', 'information_requested', 'completed'].includes(st);
  const reviewDone = qq && (qq.status === 'closed' || qq.not_returned);
  const findingFact = findings ? (frozen ? plural(findings, 'finding') : `${findings} raised so far`) : (frozen ? 'None raised' : '');
  set('findings', frozen ? 'done' : (st === 'tier_confirmed' && reviewDone ? 'current' : 'todo'), findingFact);
  if (crp && crp.started) set('contract', crp.reviewed >= crp.total ? 'done' : 'current', crp.reviewed >= crp.total ? 'Checked' : `${crp.reviewed} of ${crp.total} clauses`);
  else out.splice(out.findIndex(s => s.key === 'contract'), 1);
  const open = rd && rd.open;
  const issued = rd && rd.issued;
  if (open) set('recommendation', 'current', `Version ${open.version} being written`);
  else if (issued) set('recommendation', 'done', `Issued ${fmt.short(issued.issued_at)}`);
  const d = dp && dp.decisions ? dp.decisions[0] : null;
  if (st === 'recommendation_issued') set('decision', 'current', 'Waiting on the client');
  else if (st === 'information_requested') set('decision', 'current', 'More information asked');
  else if (st === 'completed' && d) set('decision', 'done', `Decided ${fmt.short(d.decided_at)}`);
  else if (st === 'completed') set('decision', 'done', 'Completed');
  if (st === 'cancelled') for (const s of out) if (s.state === 'current') s.state = 'todo';
  return out;
}

function mainAction({ t, a, stage, qq, qp, rd, dp, base, canManage, conditionsInForce, steps }) {
  if (!canManage) return null;
  const tab = key => `${base}?tab=${key}`;
  const open = a && !['completed', 'cancelled'].includes(a.status);
  if (open) {
    if (stage === 'supplier') {
      if (qp && qp.remindTo && qp.canRevoke) return { kind: 'remind', label: 'Send a reminder', hook: 'remind' };
      return { label: 'Continue the review', href: tab('answers'), hook: 'continue' };
    }
    if (stage === 'decision') return null;
    const current = steps.find(s => s.state === 'current');
    const href = current && current.key === 'questionnaire'
      ? `${tab('answers')}&step=questionnaire#questionnaire`
      : tab(current ? current.tab : 'overview');
    return { label: 'Continue the review', href, hook: 'continue' };
  }
  const c = conditionsInForce;
  if (c && c.rows.some(x => x.status === 'proof_submitted' || !x.state.met)) return { label: 'Check conditions', href: `${tab('findings')}&part=conditions#conditions`, hook: 'conditions' };
  const startType = require('./assessments').TYPE_FOR_STATUS[t.status];
  if (startType) return { kind: 'start', label: 'Start the review', hook: 'start' };
  return null;
}

function todoList({ t, a, stage, qp, rd, dp, ep, ap, base, canManage, tierRule, conditionsInForce, party, fmt, today, counts }) {
  const out = [];
  const tab = (key, anchor) => `${base}?tab=${key}${key === 'findings' && anchor ? '&part=conditions' : ''}${anchor ? `#${anchor}` : ''}`;
  const qq = qp ? qp.questionnaire : null;
  const rv = qp && qq ? qp.review : null;
  const name = t.name;
  if (a && a.status === 'scoping') {
    if (a.final_tier && tierRule && !tierRule.allowed) out.push({ text: 'Confirm the criticality', sub: tierRule.message('tier'), href: tab('scoping') });
    else out.push({ text: a.final_tier ? 'Confirm the criticality' : 'Answer the scoping questions and set the criticality', sub: a.final_tier ? `${tierLabel(a.final_tier)} saved, not confirmed.` : 'The criticality decides which questions the supplier gets.', href: tab('scoping'), button: 'Open the scoping', primary: true });
  }
  if (a && a.status === 'tier_confirmed' && !qq) out.push({ text: 'Prepare the questionnaire', sub: `For ${tierLabel(a.final_tier)} criticality.`, href: tab('answers', 'questionnaire'), button: 'Prepare it', primary: true });
  if (a && qq && qq.status === 'draft') out.push({ text: 'Send the questionnaire', sub: 'Prepared, not sent yet.', href: tab('answers', 'questionnaire'), button: 'Send it', primary: true });
  if (stage === 'supplier' && rv) {
    out.push({ text: `Wait for ${name} to answer`, sub: `${rv.answered} of ${rv.total} answered so far${needAttention(rv)}.`, href: tab('answers'), button: 'See it' });
  }
  if (a && a.status === 'tier_confirmed' && qq && ['submitted', 'under_review'].includes(qq.status) && rv) {
    const b = rv.blockers || {};
    if (b.unreviewed) {
      const pend = ap && ap.groups ? ap.groups.flatMap(g => g.items).filter(s => s.status === 'pending') : [];
      const conc = pend.filter(s => s.kind === 'conclusion');
      const bySug = { satisfactory: 0, partially_satisfactory: 0, unsatisfactory: 0 };
      for (const s of conc) if (s.conclusion in bySug) bySug[s.conclusion] += 1;
      const finds = pend.filter(s => s.kind !== 'conclusion' && s.answer_id).length;
      const sub = conc.length ? `Brevis has a suggestion on ${conc.length === b.unreviewed ? 'each' : plural(conc.length, 'of them', 'of them')}: ${bySug.satisfactory} satisfactory, ${bySug.partially_satisfactory} partly, ${bySug.unsatisfactory} unsatisfactory${finds ? `, with ${plural(finds, 'finding')} to accept or drop` : ''}.` : 'Each needs your conclusion.';
      out.push({ text: `Conclude ${plural(b.unreviewed, 'answer')}`, sub, href: tab('answers', 'questionnaire-answers'), button: 'Review answers', primary: true });
    }
    if (rv.openClarifications) out.push({ text: `Wait for ${plural(rv.openClarifications, 'clarification')} from ${name}`, sub: 'They answer through their questionnaire link.', href: tab('answers', 'questionnaire-answers'), button: 'See it' });
    out.push({ text: 'Close the review, then check evidence and findings', sub: `${plural(counts.findings, 'finding')} raised so far.`, href: b.unreviewed ? null : tab('answers', 'questionnaire-answers'), button: b.unreviewed ? null : 'Close the review' });
  }
  if (a && a.status === 'tier_confirmed' && qq && (qq.status === 'closed' || qq.not_returned) && !(rd && rd.open)) {
    out.push({ text: 'Check the findings', sub: `${plural(counts.findings, 'finding')} raised.`, href: tab('findings'), button: 'See findings' });
    out.push({ text: 'Write the recommendation', sub: rd && rd.canCreate ? 'The answers are reviewed.' : 'The answers are reviewed. Someone with change rights starts it.', href: tab('recommendation', 'recommendation'), button: rd && rd.canCreate ? 'Write it' : null, primary: true });
  }
  if (a && a.status === 'recommendation_draft' && rd && rd.open) {
    const by = `Version ${rd.open.version}, written by ${rd.open.author_name || 'a team member'}.`;
    if (rd.canEdit && rd.canIssue) out.push({ text: 'Finish and issue the recommendation', sub: by, href: tab('recommendation', 'recommendation'), button: 'Open it', primary: true });
    else if (rd.canEdit) out.push({ text: 'Finish the recommendation', sub: rd.issueNote ? `${by} ${rd.issueNote}` : by, href: tab('recommendation', 'recommendation'), button: 'Open it', primary: true });
    else if (rd.canIssue) out.push({ text: 'Issue the recommendation', sub: by, href: tab('recommendation', 'recommendation'), button: 'Open it', primary: true });
    else out.push({ text: 'The recommendation is being written', sub: rd.issueNote || `By ${rd.open.author_name || 'a team member'}.`, href: tab('recommendation', 'recommendation'), button: 'See it' });
  }
  if (a && a.status === 'recommendation_issued') out.push({ text: `Wait for the client's decision`, sub: `${a.client_decision_owner_name || 'No decision owner named yet'} decides in the client's Supplier assurance portal.`, href: tab('recommendation'), button: 'See it' });
  if (a && a.status === 'information_requested') out.push({ text: 'Answer the client\'s question', sub: dp && dp.informationRequest && dp.informationRequest.rationale ? clip(dp.informationRequest.rationale, 140) : 'The client asked for more information.', href: tab('recommendation', 'client-decision'), button: 'Open it', primary: true });
  const c = conditionsInForce;
  if (c) {
    const byDue = [...c.rows].sort((x, y) => String(x.due_date || '9999').localeCompare(String(y.due_date || '9999')) || x.position - y.position);
    for (const x of byDue) {
      if (x.status === 'proof_submitted') out.push({ text: x.description ? `Check evidence: ${clip(x.description, 72)}` : `Check the evidence for condition ${x.position}`, sub: `${x.owner === 'client' ? 'Client' : 'Supplier'} condition.`, href: tab('findings', `condition-${x.id}`), button: 'Check it', primary: true });
      else if (!x.state.met) out.push({ text: x.description ? `${x.owner === 'client' ? 'Client' : 'Supplier'} condition: ${clip(x.description, 72)}` : `${x.owner === 'client' ? 'Client' : 'Supplier'} condition ${x.position}`, sub: x.due_date ? `Due ${fmt.day(x.due_date)}${x.due_date < today ? ', overdue' : ''}.` : 'No due date.', late: !!x.due_date && x.due_date < today, href: tab('findings', 'conditions'), button: 'See it' });
    }
  }
  for (const e of (party && party.expiring) || []) out.push({ text: `${e.label} expires`, sub: fmt.day(e.date), href: tab('documents'), button: 'See it' });
  if (!a || ['completed', 'cancelled'].includes(a.status)) {
    if (t.status === 'in_use' && t.next_due_date && t.next_due_date <= ymdOf(new Date(Date.parse(`${today}T00:00:00Z`) + 30 * DAY))) {
      out.unshift({ text: 'Reassessment due', sub: `Due ${fmt.day(t.next_due_date)}${t.next_due_date < today ? ', overdue' : ''}.`, late: t.next_due_date < today, start: canManage });
    } else if (!a && t.status !== 'exited') out.unshift({ text: t.last_assessment_date ? 'Start the next review' : 'Assess this third party', sub: t.last_assessment_date ? `Last assessed ${fmt.day(t.last_assessment_date)}.` : 'Not assessed yet.', start: canManage });
  }
  return out;
}

async function build(deps, actor, input) {
  const { db } = deps;
  const { thirdParty: t, assessment: a, typeLabel = null, qp = null, ql = null, rd = null, dp = null, ep = null, ap = null, crp = null,
    services = [], approval = null, party = null, assessmentList = [], events = [], base, tpHref, canManage = false, tierRule = null,
    query = {}, now = new Date(), people = [], issues = [], xp = null, xap = null } = input;
  const ws = actor.ws;
  const wsId = Number(ws.id);
  const fmt = fmtFor(ws, now);
  const today = todayFor(ws, null, now);
  const qq = qp ? qp.questionnaire : null;
  const rv = qp && qq ? qp.review : null;
  const stage = stageOf(a, qq, approval);
  const lead = a ? (a.lead_consultant_name || null) : ((assessmentList[0] || {}).lead_consultant_name || null);
  const link = qp ? (qp.activeLink || null) : null;
  const condPanel = dp && dp.conditions ? dp.conditions : null;
  const conditionsInForce = condPanel && condPanel.tracked
    ? { rows: condPanel.conditions, total: condPanel.conditions.length, met: condPanel.conditions.filter(x => x.state.met).length } : null;
  const head = header({ t, a, typeLabel, stage, qp, rd, dp, ep, ap, crp, approval, services, lead, fmt, today, base, canManage, tierRule, conditionsInForce, link });

  const facts = await answerFacts(db, wsId, qq && ['submitted', 'under_review', 'closed'].includes(qq.status) ? Number(qq.id) : null);
  const counts = { findings: ep ? ep.findings.length : 0, answers: facts.counts.total };
  const historyIds = a ? [Number(a.id)] : [];
  const tabs = TABS.map(([key, label]) => {
    let count = null;
    let shownLabel = label;
    let href = `${base}?tab=${key}`;
    if (key === 'answers' && a && a.confirmed_at && a.status !== 'scoping' && (!qq || qq.status === 'draft')) {
      shownLabel = 'Questionnaire';
      href = `${base}?tab=answers&step=questionnaire#questionnaire`;
    } else if (key === 'answers' && qq && ['sent', 'in_progress'].includes(qq.status) && rv) count = `${rv.answered} of ${rv.total}`;
    else if (key === 'answers' && qq && rv && rv.submitted) count = String(rv.allCount);
    if (key === 'findings' && counts.findings) count = String(counts.findings);
    return { key, label: shownLabel, count, href };
  });

  const pickedTab = pickTab(query);
  const supplierStage = stage === 'supplier';
  const tab = pickedTab.tab || 'overview';

  const pendingSug = ap && ap.groups ? ap.groups.flatMap(g => g.items).filter(s => s.status === 'pending') : [];
  const sugConclusions = { satisfactory: 0, partially_satisfactory: 0, unsatisfactory: 0 };
  const openRows = rv && Array.isArray(rv.all) ? rv.all.filter(r => r.review_conclusion === 'not_reviewed' && r.aiSuggestion) : null;
  if (openRows) for (const r of openRows) { if (r.aiSuggestion.conclusion in sugConclusions) sugConclusions[r.aiSuggestion.conclusion] += 1; }
  else for (const s of pendingSug) if (s.kind === 'conclusion' && s.conclusion in sugConclusions) sugConclusions[s.conclusion] += 1;
  const sugFindings = pendingSug.filter(s => s.kind !== 'conclusion' && s.answer_id);

  const model = {
    anchors: anchorTabs(), stage, tab, part: pickedTab.part, step: typeof query.step === 'string' ? query.step : null, base, tpHref, fmt, today,
    facts: head.facts, now: head.now, steps: head.steps, action: head.action, tabs,
    tierColours: TIER_COLOURS, conclusionColours: CONCLUSION_COLOURS, conclusionWords: CONCLUSION_WORDS,
    counts, lead,
    answers: {
      counts: facts.counts,
      submittedAt: qq && qq.submitted_at ? qq.submitted_at : null,
      ai: rv && rv.aiSummary ? rv.aiSummary : null,
      suggestions: { ...sugConclusions, total: sugConclusions.satisfactory + sugConclusions.partially_satisfactory + sugConclusions.unsatisfactory, findings: sugFindings.length },
      clarifications: rv ? Number(rv.openClarifications) || 0 : 0,
    },
  };

  model.todo = todoList({ t, a, stage, qp, rd, dp, ep, ap, base, canManage, tierRule, conditionsInForce, party, fmt, today, counts });

  model.about = {
    service: t.category || (services[0] ? clip(services[0].description, 60) : ''),
    status: t.status === 'in_use' ? 'In use' : t.status === 'proposed' ? 'Not in use yet' : t.status === 'exiting' ? (t.exit_date ? `Exiting by ${fmt.day(t.exit_date)}` : 'Exiting') : 'Ended',
    tier: head.tierKey,
    tierNote: a && a.final_tier && a.confirmed_at && a.status !== 'scoping' && t.current_tier === a.final_tier ? 'set by this review' : (a && a.status === 'scoping' && a.final_tier ? 'saved, not confirmed' : ''),
    why: a && a.tier_explanation ? a.tier_explanation : null,
    decision: approval && approval.decision ? `${decisionsLib.outcomeLabel(approval.decision.type, approval.decision.outcome)}, ${fmt.day(approval.decision.decided_at)}` : 'None recorded yet',
  };
  const contact = people.find(p => p.role === 'main') || null;
  const clientLeadRow = ws.lead_consultant_id ? await db.prepare('SELECT name FROM users WHERE id = ?').get(Number(ws.lead_consultant_id)) : null;
  model.people = {
    lead: lead || 'Not set (assigned per review)',
    clientLead: clientLeadRow ? clientLeadRow.name : 'Not set (reviews led individually)',
    owner: a ? (a.client_decision_owner_name || 'Not named yet') : null,
    supplier: link && link.recipient_name ? `${link.recipient_name}, questionnaire contact` : contact ? `${contact.name}, main contact` : (t.primary_contact_name || 'No one yet'),
  };
  model.dates = [];
  if (a) model.dates.push(['Started', fmt.day(a.created_at)]);
  if (a && a.due_date && !['completed', 'cancelled'].includes(a.status)) model.dates.push(['Review due', fmt.day(a.due_date)]);
  if (qq && qq.sent_at) model.dates.push(['Questionnaire sent', fmt.day(qq.sent_at)]);
  if (qq && qq.submitted_at) model.dates.push(['Answers in', fmt.day(qq.submitted_at)]);
  if (rd && rd.issued && rd.issued.issued_at) model.dates.push(['Recommendation issued', fmt.day(rd.issued.issued_at)]);
  if (!a || ['completed', 'cancelled'].includes(a.status)) {
    if (t.last_assessment_date) model.dates.push(['Last assessed', fmt.day(t.last_assessment_date)]);
    if (t.status === 'in_use' && t.next_due_date) model.dates.push(['Next review due', fmt.day(t.next_due_date)]);
  }

  if (a) {
    const sc = await require('./client-view').scopingFor(db, ws, a.id);
    model.scoping = sc ? {
      ...sc,
      proposed: sc.proposedBy ? `${sc.proposedBy}, ${fmt.short(sc.proposedAt)}` : null,
      confirmed: sc.confirmedBy ? `${sc.confirmedBy}, ${fmt.short(sc.confirmedAt)}` : null,
      sentence: `${sc.tier}${sc.criticality.some(r => r.deciding) ? ', because of one answer' : ''}.${sc.confirmedBy ? ` ${sc.proposedBy && sc.proposedBy !== sc.confirmedBy ? `Proposed by ${sc.proposedBy} and confirmed by ${sc.confirmedBy}` : `Set by ${sc.confirmedBy}`} on ${fmt.day(sc.confirmedAt)}.` : ''}`,
    } : null;
    const inScope = new Set((a.services_in_scope || []).map(s => Number(s.id)));
    model.servicesInScope = services.filter(s => !inScope.size || inScope.has(Number(s.id)));
  } else {
    model.scoping = null;
    model.servicesInScope = services;
  }

  const evQ = a ? await evidenceQuestions(db, wsId, a.id) : new Map();
  model.files = ep ? ep.evidence.map(e => ({ ...e, question: questionTitle(qp, evQ.get(Number(e.id))) })) : [];
  const srcQ = ep ? await answerQuestions(db, wsId, ep.findings.map(f => f.source_answer_id)) : new Map();
  model.findings = ep ? ep.findings.map(f => ({
    ...f, severityLabel: SEVERITY_LABELS[f.severity] || f.severity,
    from: f.source_answer_id ? questionTitle(qp, srcQ.get(Number(f.source_answer_id))) : (f.after_recommendation_id ? 'After the recommendation' : 'Raised by hand'),
    by: f.source === 'ai_accepted' ? 'Brevis, accepted' : (f.created_by_name || 'Someone no longer in the firm'),
    shared: issues.some(i => Number(i.finding_id) === Number(f.id) && i.status !== 'withdrawn'),
  })) : [];
  const bySeverity = SEVERITY_KEYS.map(k => ({ key: k, label: SEVERITY_LABELS[k], n: model.findings.filter(f => f.severity === k && f.status === 'open').length }));
  model.severity = { rows: bySeverity, max: Math.max(1, ...bySeverity.map(r => r.n)) };
  model.stillToDecide = { findings: sugFindings.length, unreviewed: rv && rv.blockers ? rv.blockers.unreviewed : 0 };
  model.findingsSummary = (() => {
    const open = model.findings.filter(f => f.status === 'open').length;
    const closed = model.findings.length - open;
    return `${open} open, ${closed ? `${closed} closed` : 'none closed'}${sugFindings.length ? ` · ${sugFindings.length} more suggested by Brevis on answers you have not concluded` : ''}`;
  })();

  const linkedFindings = condPanel ? await conditionFindings(db, wsId, condPanel.conditions.map(x => x.id)) : new Map();
  model.conditions = condPanel ? {
    tracked: condPanel.tracked, waiting: condPanel.waiting, version: condPanel.version,
    met: condPanel.conditions.filter(x => x.state.met).length, total: condPanel.conditions.length,
    rows: condPanel.conditions.map(x => ({
      id: x.id, position: x.position, description: x.description, who: x.owner === 'client' ? 'Client' : 'Supplier', due: x.due_date,
      late: !!x.state.overdue, status: CONDITION_WORDS[x.state.status] || x.state.label,
      evidence: x.pending ? `Evidence sent ${fmt.short(x.pending.submitted_at)}` : x.proofs.length ? `${plural(x.proofs.length, 'evidence submission')}` : 'No evidence sent yet',
      linked: linkedFindings.get(Number(x.id)) || null,
    })),
  } : null;

  model.contract = (() => {
    const withDates = services.filter(s => s.contract_start || s.contract_end || s.notice_period_days != null);
    const s = withDates[0] || null;
    const ends = s && s.contract_end ? ymdOf(s.contract_end) : null;
    const left = ends ? Math.round((Date.parse(`${ends}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY) : null;
    return {
      service: s, started: s && s.contract_start ? fmt.day(s.contract_start) : null,
      ends: ends ? `${fmt.day(ends)}${left != null && left >= 0 ? `, in ${plural(left, 'day')}` : left != null ? ', ended' : ''}` : null,
      notice: s && s.notice_period_days != null ? plural(Number(s.notice_period_days), 'day') : null,
      endsBeforeNext: !!(ends && t.next_due_date && ends < t.next_due_date),
      checklist: crp ? { started: crp.started, reviewed: crp.reviewed, total: crp.total, gaps: crp.gaps ? crp.gaps.length : 0, canStart: crp.canStart, canEdit: crp.canEdit } : null,
    };
  })();

  const decisionLabelOf = outcome => (outcome === 'request_more_information' ? 'Need more information' : ((dp && dp.labels) || {})[outcome] || outcome);
  const allDecisions = (dp && dp.decisions) || [];
  model.recommendation = rd ? {
    versions: rd.versions.map(r => {
      const dec = allDecisions.find(d => Number(d.recommendation_id) === Number(r.id)) || null;
      return {
        id: r.id, version: r.version, status: r.status, outcome: r.outcome ? (rd.labels[r.outcome] || r.outcome) : 'Not chosen yet',
        author: r.author_name || null, issued: r.issued_at ? fmt.day(r.issued_at) : null, issuedShort: r.issued_at ? fmt.short(r.issued_at) : null,
        validUntil: r.valid_until ? fmt.day(r.valid_until) : null, residual: r.residual_rating || null, rationale: r.rationale || '',
        decided: dec,
        decision: dec ? {
          id: Number(dec.id),
          label: decisionLabelOf(dec.outcome),
          by: dec.decided_by_name || 'The client',
          on: fmt.dayTime(dec.decided_at),
          onShort: fmt.short(dec.decided_at),
          reasons: dec.rationale ? dec.rationale : 'None given',
          diverges: !!dec.diverges,
          replacedBy: dec.replaced_by_version || null,
        } : null,
      };
    }),
    issued: rd.issued, open: rd.open,
  } : null;
  const currentRec = rd ? (rd.issued || rd.open || null) : null;
  const decision = currentRec ? allDecisions.find(d => Number(d.recommendation_id) === Number(currentRec.id)) || null : null;
  model.decision = decision ? {
    id: Number(decision.id),
    version: currentRec.version,
    label: decisionLabelOf(decision.outcome), by: decision.decided_by_name || 'The client',
    on: fmt.dayTime(decision.decided_at), reasons: decision.rationale ? decision.rationale : 'None given',
    diverges: !!decision.diverges,
  } : null;
  model.currentVersionNumber = currentRec ? currentRec.version : null;
  model.earlierDecisions = allDecisions
    .filter(d => !currentRec || Number(d.recommendation_id) !== Number(currentRec.id))
    .map(d => {
      const rec = rd ? rd.versions.find(v => Number(v.id) === Number(d.recommendation_id)) : null;
      return {
        version: rec ? rec.version : d.version || null,
        label: decisionLabelOf(d.outcome),
        by: d.decided_by_name || 'The client',
        on: fmt.dayTime(d.decided_at),
        reasons: d.rationale ? d.rationale : 'None given',
      };
    });

  model.answerTable = rv && rv.submitted ? answerTable.build(rv, { query, canDecide: !!(ap && ap.canDecide) }) : null;
  model.extraTable = xp && xp.review && xp.review.submitted ? answerTable.build(xp.review, { query, canDecide: !!(xap && xap.canDecide) }) : null;
  if (supplierStage || (qq && ['sent', 'in_progress'].includes(qq.status))) model.q1 = await q1Model(db, { t, a, qp, ql, fmt, today, wsId, tierKey: head.tierKey, link });
  model.asked = a ? await askedModel(db, ws, a, qp) : null;

  model.history = await historyModel(db, { t, a, wsId, assessmentList, events, query, fmt, earlier: query.scope === 'earlier' });
  const histTab = tabs.find(x => x.key === 'history');
  histTab.count = String(model.history.total);
  if (pickedTab.tab === null && (query.answers || query.q || query.open || query.raise || answerTable.KEYS.some(k => query[k]))) model.tab = 'answers';
  else if (pickedTab.tab === null && input.preferCurrent && a) {
    const current = head.steps.find(x => x.state === 'current');
    model.tab = current ? current.tab : a.status === 'completed' ? 'recommendation' : a.status === 'cancelled' ? 'history' : 'overview';
  }
  return model;
}

async function q1Model(db, { t, a, qp, ql, fmt, today, wsId, tierKey, link }) {
  const reminders = await remindersOn(db, wsId);
  const rows = (ql ? ql.items : []).map(it => {
    const l = it.activeLink || it.lastLink || null;
    const auto = [];
    if (reminders && it.activeLink && it.activeLink.expires_at) {
      const end = new Date(it.activeLink.expires_at).getTime();
      const life = end - new Date(it.activeLink.created_at).getTime();
      if (life >= 8 * DAY) auto.push(new Date(end - 7 * DAY));
      if (life >= 2 * DAY) auto.push(new Date(end - DAY));
    }
    const opened = l && l.last_opened_at ? `last opened ${fmt.short(l.last_opened_at)}` : 'never opened';
    return {
      ...it,
      kindLabel: it.extra ? 'Added' : 'Main',
      sentTo: l ? { name: l.recipient_name, email: l.recipient_email, at: fmt.short(l.created_at), by: l.created_by_name || null } : null,
      progressText: it.progress ? `${it.progress.answered} of ${it.progress.total} answered${needAttention(it.progress)} · ${opened}` : '-',
      pct: it.progress && it.progress.total ? Math.round(it.progress.answered / it.progress.total * 100) : 0,
      ends: it.activeLink ? fmt.short(it.activeLink.expires_at) : null,
      autoText: auto.length ? `Reminders go by themselves on ${auto.map(d => fmt.short(d)).join(' and ')}` : (reminders ? '' : 'Automatic reminders are off for this client'),
      waiting: ['sent', 'in_progress'].includes(it.status),
    };
  });
  const primary = rows.find(r => !r.extra) || null;
  const daysOut = link ? Math.max(0, Math.floor((Date.parse(`${today}T12:00:00Z`) - new Date(link.created_at).getTime()) / DAY)) : 0;
  const auto = [];
  if (reminders && link && link.expires_at) {
    const end = new Date(link.expires_at).getTime();
    const life = end - new Date(link.created_at).getTime();
    if (life >= 8 * DAY) auto.push(new Date(end - 7 * DAY));
    if (life >= 2 * DAY) auto.push(new Date(end - DAY));
  }
  return {
    rows, primary, linkId: link ? Number(link.id) : null,
    link: link ? {
      name: link.recipient_name, email: link.recipient_email, made: `${fmt.short(link.created_at)}${link.created_by_name ? ` by ${link.created_by_name}` : ''}`,
      until: fmt.day(link.expires_at), opened: link.last_opened_at ? fmt.dayTime(link.last_opened_at) : 'Never',
      reminders: !reminders ? 'Automatic reminders are off for this client; you can send one any time'
        : auto.length ? `Automatic on ${auto.map(d => fmt.short(d)).join(' and ')}; you can send one any time` : 'You can send one any time',
    } : null,
    advice: link && !link.last_opened_at
      ? `${t.name} is ${tierLabel(tierKey === 'none' ? null : tierKey)} and has not opened the link in ${plural(daysOut, 'day')}.`
      : link ? `${t.name} has the link and has answered ${qp && qp.review ? `${qp.review.answered} of ${qp.review.total}` : 'some'} questions.` : `${t.name} has no open link.`,
  };
}

async function askedModel(db, ws, a, qp) {
  const qq = qp ? qp.questionnaire : null;
  if (!qq) return null;
  const sections = (qp.sections || []).map(s => ({ title: s.title, kind: s.kind, count: (s.ids || []).length }));
  const modules = (qq.modules || []).filter(m => m.included !== false);
  const base = sections.filter(s => s.kind !== 'module' && s.kind !== 'rulebook');
  const baseCount = base.reduce((n, s) => n + s.count, 0);
  const rows = [];
  if (baseCount) rows.push({ title: 'Base questions', count: baseCount, why: base.map(s => s.title).join(', ') });
  for (const s of sections.filter(x => x.kind === 'module')) {
    const m = modules.find(x => x.module === s.title);
    rows.push({ title: s.title, count: s.count, why: m ? (m.source === 'auto' ? `Added because ${lowerFirst(m.because || 'of the scoping answers')}.` : m.source === 'third_party_answer' ? `Added by the supplier's answer: ${m.because}.` : `Added by hand${m.reason ? `: ${m.reason}` : ''}.`) : '' });
  }
  for (const s of sections.filter(x => x.kind === 'rulebook')) rows.push({ title: s.title, count: s.count, why: 'Asked because the client\'s rulebook needs it.' });
  const total = Number(qq.vendor_question_count) || rows.reduce((n, r) => n + r.count, 0);
  const groups = rows.filter(r => r.title !== 'Base questions').length;
  return {
    rows, total,
    sentence: `${plural(total, 'question')}${baseCount ? `: ${baseCount} base questions for every supplier` : ''}${groups ? `, and ${plural(groups, 'group')} added because of the scoping answers or rulebooks` : ''}`,
    rulebooks: (qp.rulebooks || []).map(r => r.name),
    checks: (qp.consultantChecks || []).length,
  };
}

function kindOf(action) {
  const p = String(action).split('.')[0];
  if (['assessment'].includes(p)) return 'review';
  if (['questionnaire', 'vendor_link', 'vendor_sections'].includes(p)) return 'questionnaire';
  if (['answer', 'clarification', 'assurance_report', 'evidence_waiver', 'ai_review', 'ai_suggestion'].includes(p)) return 'answers';
  if (['finding', 'evidence', 'issue', 'contract_review'].includes(p)) return 'findings';
  if (['recommendation', 'client_decision'].includes(p)) return 'recommendation';
  if (['condition', 'condition_link'].includes(p) || action === 'third_party.conditions_met') return 'conditions';
  if (p === 'message') return 'emails';
  return 'record';
}

async function historyModel(db, { t, a, wsId, assessmentList, events, query, fmt, earlier }) {
  const tierLabelOf = k => placement.TIER_LABELS[k] || k;
  const conclusionLabels = require('./questionnaire-review').CONCLUSION_LABELS;
  let list = events || [];
  if (earlier || !a) list = await eventsFor(db, wsId, t.id, assessmentList.map(x => Number(x.id)), HISTORY_LIMIT);
  else list = [...list, ...(await eventsFor(db, wsId, t.id, [], HISTORY_LIMIT)).filter(e => new Date(e.created_at) >= new Date(a.created_at))];
  const hasReviews = list.some(e => e.chain_type !== 'third_party');
  const sorted = [...list].filter(e => !(hasReviews && e.action === 'third_party.client_decision')).sort((x, y) => new Date(y.created_at) - new Date(x.created_at) || Number(y.id) - Number(x.id));
  const questionRef = await require('./question-labels').historyRefs(db, { id: wsId }, sorted);
  const entries = historyLib.entries(sorted, { tierLabel: tierLabelOf, conclusionLabels, limit: HISTORY_LIMIT, questionRef }).list
    .map(x => ({ ...x, kind: kindOf(x.action) }));
  entries.sort((x, y) => new Date(y.at) - new Date(x.at) || y.id - x.id);
  const people = [...new Set(entries.map(x => x.subject).filter(Boolean))].sort();
  const q = String(query.q || '').replace(/\s+/g, ' ').trim().slice(0, 100);
  const who = people.includes(String(query.who || '')) ? String(query.who) : '';
  const kind = HISTORY_KINDS.some(k => k[0] === query.kind) ? String(query.kind) : '';
  const words = q.toLowerCase().split(' ').filter(Boolean);
  const shown = entries.filter(x => (!who || x.subject === who) && (!kind || x.kind === kind)
    && words.every(w => `${x.text} ${Object.values(x.extra).join(' ')}`.toLowerCase().includes(w)));
  const days = [];
  const exportRows = [];
  for (const [i, x] of shown.entries()) {
    const row = { ...x, time: fmt.time(x.at, { zone: false }), day: fmt.day(x.at) };
    exportRows.push(row);
    if (i >= HISTORY_SHOWN) continue;
    const key = fmt.ymd(x.at);
    let d = days[days.length - 1];
    if (!d || d.key !== key) { d = { key, label: fmt.day(x.at), rows: [] }; days.push(d); }
    d.rows.push(row);
  }
  return {
    days, shown: shown.length, total: entries.length, people, kinds: HISTORY_KINDS, filters: { q, who, kind, earlier: !!earlier || !a },
    searched: !!(q || who || kind), rows: shown, exportRows, zone: fmt.zone || '', capped: shown.length > HISTORY_SHOWN ? HISTORY_SHOWN : null,
  };
}

function historyCsv(model) {
  const cell = v => { const s = String(v == null ? '' : v); const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s; return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe; };
  const zone = model.zone || '';
  const lines = [['Date', 'Time', 'Time zone', 'Who', 'What'].join(',')];
  const rows = model.exportRows || model.days.flatMap(d => d.rows.map(r => ({ ...r, day: d.label })));
  for (const r of rows) lines.push([r.day, r.time, r.zone || zone, r.subject || '', r.text].map(cell).join(','));
  return `${lines.join('\n')}\n`;
}

module.exports = {
  TABS, TAB_KEYS, TAB_OF_STEP, TAB_OF_OLD, PARTS, STEP_KEYS, STEP_LABELS, TIER_COLOURS, CONCLUSION_COLOURS, CONDITION_WORDS, HISTORY_KINDS,
  pickTab, pickAssessment, stageOf, build, historyCsv, kindOf,
};
