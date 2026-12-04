'use strict';

const access = require('./access');
const scope = require('./scope');
const format = require('./format');
const { fold } = require('./text-fold');
const { todayFor, workspaceTimeZone } = require('../dates');

const DAY = 24 * 3600 * 1000;
const WEEK_DAYS = 7;
const REQUEST_LATE_DAYS = 14;
const SHOWN_CLIENTS = 7;

const TIER_LABELS = Object.freeze({ critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low' });
const TIER_COLOURS = Object.freeze({ critical: '#c62828', high: '#ef6c00', medium: '#f2b200', low: '#2e9d4e', none: '#b8bec5' });
const COVERAGE_COLOURS = Object.freeze({ assessed: '#2e9d4e', assessing: '#2a78d6', not_assessed: '#c9ced3' });
const STAGE_LABELS = Object.freeze({
  not_started: 'Not started', scoping: 'Scoping', supplier: 'With the supplier', firm_review: 'With your team', decision: 'Client decision', decided: 'Decided',
});
const KINDS = Object.freeze([
  ['scope', 'Scoping and criticality'], ['questionnaire', 'Questionnaires to send'], ['answers', 'Answers to review'],
  ['recommendation', 'Recommendations'], ['question', 'Client questions'], ['evidence', 'Evidence to check'], ['request', 'Client requests'],
]);
const KIND_KEYS = KINDS.map(k => k[0]);
const GROUPS = Object.freeze([['late', 'Late'], ['week', 'Waiting more than a week'], ['new', 'New this week']]);
const WAIT_GROUPS = Object.freeze([['client', 'Client'], ['team', 'Your team'], ['supplier', 'Supplier']]);
const LATE_RULE = `Late means past the review's due date; for evidence, past the condition's due date; for a client request, unanswered for more than ${REQUEST_LATE_DAYS} days.`;

const plural = (n, one, many) => `${n} ${n === 1 ? one : (many || `${one}s`)}`;
const clipText = (text, max = 72) => {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 3);
  const space = cut.lastIndexOf(' ');
  return `${(space > Math.floor((max - 3) * 0.5) ? cut.slice(0, space) : cut).trimEnd()}...`;
};
const ymdOf = d => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d || '').slice(0, 10));
const daysSince = (value, now) => (value ? Math.max(0, Math.floor((now - new Date(value)) / DAY)) : 0);
const tierLabel = t => TIER_LABELS[t] || 'Not set';
const firstName = name => String(name || '').split(/\s+/)[0] || '';
const tpHref = (ws, tp) => `/tprm/clients/${ws}/third-parties/${tp}`;
const aHref = (ws, tp, aid, step) => `${tpHref(ws, tp)}/assessments/${aid}${step ? `?step=${step}` : ''}`;

function parseQuery(q = {}) {
  return {
    clientId: /^\d{1,12}$/.test(String(q.client || '')) ? Number(q.client) : null,
    allClients: String(q.clients) === 'all',
    kind: KIND_KEYS.includes(String(q.kind)) ? String(q.kind) : '',
    q: String(q.q || '').trim().slice(0, 100),
  };
}

function homeUrl(filters, over = {}) {
  const p = { client: filters.clientId || '', clients: filters.allClients ? 'all' : '', kind: filters.kind, q: filters.q, ...over };
  const s = Object.entries(p).filter(([, v]) => v !== '' && v != null && v !== false).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
  return `/tprm${s ? `?${s}` : ''}`;
}

function groupOf(item) {
  if (item.late) return 'late';
  return item.waiting > WEEK_DAYS ? 'week' : 'new';
}

function stepWork(r, fmt) {
  const tier = r.tier ? tierLabel(r.tier) : null;
  switch (r.status) {
    case 'scoping':
      if (r.tier) return { kind: 'scope', what: 'Confirm the criticality', step: 'scope', detail: `Criticality saved as ${tier}, not confirmed yet.`, team: `${tier} saved, not confirmed` };
      return { kind: 'scope', what: 'Scope and set the criticality', step: 'scope', detail: `${r.typeLabel || 'Assessment'} started ${fmt.day(r.createdAt)}.`, team: 'Being scoped' };
    case 'tier_confirmed':
      if (!r.qStatus || r.qStatus === 'draft') return { kind: 'questionnaire', what: 'Send the questionnaire', step: 'questionnaire', detail: `Criticality confirmed as ${tier || 'set'}.`, team: 'Questionnaire not sent yet' };
      if (r.stepKey === 'review') {
        if (r.unreviewed > 0) {
          const sent = r.qSubmittedAt ? ` submitted ${fmt.day(r.qSubmittedAt)}` : ' submitted';
          return { kind: 'answers', what: 'Review the answers', step: 'review', detail: `Answers${sent}, ${plural(r.unreviewed, 'answer')} not reviewed yet.`, team: `Answers${sent}, ${plural(r.unreviewed, 'answer')} to review` };
        }
        return { kind: 'answers', what: 'Close the review of the answers', step: 'review', detail: 'Every answer is reviewed.', team: 'Every answer reviewed, review not closed' };
      }
      return { kind: 'recommendation', what: 'Write the recommendation', step: 'recommendation', detail: 'The answers are reviewed.', team: 'Recommendation not started' };
    case 'recommendation_draft':
      return { kind: 'recommendation', what: 'Finish the recommendation', step: 'recommendation', detail: 'The recommendation is a draft.', team: 'Recommendation being written' };
    case 'information_requested':
      return { kind: 'question', what: 'Answer the client\'s question', step: 'decision', detail: `${r.ownerName || 'The client'} asked for more information.`, team: 'Answering the client\'s question' };
    default:
      return { kind: 'recommendation', what: 'Open the review', step: '', detail: '', team: 'Under review' };
  }
}

function whyMine(r, me) {
  return r.leadId === me ? 'You lead it. (Review lead for this assessment.)' : 'You are writing the recommendation.';
}

function supplierWhere(t, fmt) {
  if (!t) return { what: 'Answer the questionnaire', where: 'With the supplier.', tickable: false };
  const ends = t.expiresAt ? fmt.day(t.expiresAt) : '';
  if (t.state === 'overdue') return { what: 'Answer the questionnaire', where: `The link ended${ends ? ` ${ends}` : ''}. Send a new one from the review.`, tickable: false };
  if (t.state === 'link_closed') return { what: 'Answer the questionnaire', where: `${t.closedNote || 'The link no longer opens.'} Link ends ${ends}.`, tickable: !!t.canRemind };
  if (t.total > 0 && t.answered >= t.total) return { what: 'Submit the questionnaire', where: `All ${t.total} answered, not submitted. Link ends ${ends}.`, tickable: true };
  if (!t.lastOpenedAt && !t.answered) return { what: 'Answer the questionnaire', where: `Never opened. Link ends ${ends}.`, tickable: true };
  return { what: 'Answer the questionnaire', where: `${t.answered} of ${t.total} answered. Link ends ${ends}.`, tickable: true };
}

function partyDetail(p, { fmt, pipe, track, inForceBy }) {
  switch (p.board) {
    case 'not_started': return p.last_assessment_date ? `Last assessed ${fmt.day(p.last_assessment_date)}` : 'Never assessed';
    case 'scoping': return pipe && pipe.tier ? `${tierLabel(pipe.tier)} saved, not confirmed` : 'Criticality not set yet';
    case 'supplier': {
      if (!track) return 'Questionnaire with the supplier';
      if (track.state === 'overdue') return `The link ended ${fmt.day(track.expiresAt)}`;
      if (track.total > 0 && track.answered >= track.total) return 'All answered, not submitted';
      if (!track.lastOpenedAt && !track.answered) return `Never opened, link ends ${fmt.day(track.expiresAt)}`;
      return `${track.answered} of ${track.total} answered`;
    }
    case 'firm_review': {
      if (!pipe) return 'Review under way';
      if (pipe.waiting === 'third_party') return 'Clarifications with the supplier';
      if (pipe.status === 'tier_confirmed' && pipe.stepKey === 'review' && pipe.unreviewed > 0 && pipe.leadName) return `${firstName(pipe.leadName)} reviewing answers`;
      return stepWork(pipe, fmt).team;
    }
    case 'decision': return p.recommendation && p.recommendation.issued_at ? `Issued ${fmt.day(p.recommendation.issued_at)}, no decision yet` : 'No decision yet';
    case 'decided': {
      const d = p.approval && p.approval.decision;
      const label = d ? require('./decisions').outcomeLabel(d.type, d.outcome) : 'Decided';
      const open = inForceBy.get(p.id) || 0;
      return d && d.outcome === 'approve_with_conditions' ? `${label}, ${open ? `${open} open` : 'all met'}` : label;
    }
    default: return '';
  }
}

function biggestIssue(c, fmt) {
  const late = c.pipe.filter(r => r.late).sort((a, b) => String(a.due).localeCompare(String(b.due)));
  if (late.length) return late.length === 1 ? `${late[0].thirdPartyName} review was due ${fmt.day(late[0].due)}` : `${plural(late.length, 'review')} past the due date, the oldest due ${fmt.day(late[0].due)}`;
  const overdue = c.conditions.filter(x => x.state.overdue);
  if (overdue.length) return overdue.length === 1 ? `${overdue[0].third_party_name}: condition ${overdue[0].position} was due ${fmt.day(overdue[0].due_date)}` : `${plural(overdue.length, 'condition')} past the due date`;
  const unopened = c.supplier.filter(s => s.track && !s.track.lastOpenedAt && !s.track.answered && s.track.state !== 'overdue' && ['critical', 'high'].includes(s.tier) && s.waiting >= WEEK_DAYS)
    .sort((a, b) => b.waiting - a.waiting);
  if (unopened.length) return `${unopened[0].thirdPartyName} (${tierLabel(unopened[0].tier)}) has not opened its questionnaire in ${plural(unopened[0].waiting, 'day')}`;
  const decision = c.pipe.filter(r => r.waiting === 'client').sort((a, b) => b.days - a.days)[0];
  if (decision && decision.days > WEEK_DAYS) return `${decision.thirdPartyName} decision waiting ${plural(decision.days, 'day')} on ${decision.ownerName || 'the client'}`;
  const never = c.parties.filter(p => p.board === 'not_started' && !p.last_assessment_date).length;
  if (never) return `${never} of ${plural(c.parties.length, 'third party', 'third parties')} never assessed`;
  if (c.pipe.length) return `${plural(c.pipe.length, 'open review')}, none late`;
  return 'Nothing open';
}

async function latestLeads(db, workspaceId) {
  const rows = await db.prepare(`SELECT DISTINCT ON (a.third_party_id) a.third_party_id, u.name AS lead_name
    FROM tp_assessments a LEFT JOIN users u ON u.id = a.lead_consultant_id
    WHERE a.workspace_id = ? AND a.status <> 'cancelled'
    ORDER BY a.third_party_id, a.created_at DESC, a.id DESC`).all(Number(workspaceId));
  return new Map(rows.map(r => [Number(r.third_party_id), r.lead_name || null]));
}

async function assessmentOwners(db, list) {
  if (!list.length) return new Map();
  const rows = await db.prepare(`SELECT a.workspace_id, a.id, a.lead_consultant_id, lu.name AS lead_name, t.team_owner_id
    FROM tp_assessments a JOIN tp_third_parties t ON t.workspace_id = a.workspace_id AND t.id = a.third_party_id
    LEFT JOIN users lu ON lu.id = a.lead_consultant_id
    WHERE (a.workspace_id, a.id) IN (${list.map(() => '(?::bigint, ?::bigint)').join(',')})`).all(...list.flatMap(x => [Number(x.ws), Number(x.id)]));
  return new Map(rows.map(r => [`${r.workspace_id}:${r.id}`, r]));
}

async function linkTarget(db, workspaceId, linkId) {
  return await db.prepare(`SELECT v.id, v.workspace_id, v.assessment_id, v.questionnaire_id, a.third_party_id, t.name AS third_party_name, q.kind AS q_kind
    FROM tp_vendor_requests v
    JOIN tp_questionnaires q ON q.workspace_id = v.workspace_id AND q.id = v.questionnaire_id
    JOIN tp_assessments a ON a.workspace_id = v.workspace_id AND a.id = v.assessment_id
    JOIN tp_third_parties t ON t.workspace_id = a.workspace_id AND t.id = a.third_party_id
    WHERE v.workspace_id = ? AND v.id = ?`).get(Number(workspaceId), Number(linkId)) || null;
}

async function reachableClients(deps, user) {
  const { enabled } = await access.listFirmClients(deps, user);
  const out = [];
  for (const c of enabled) {
    const loaded = await access.loadFirmWorkspace(deps, user, c.id);
    if (loaded) out.push({ id: Number(c.id), name: c.name, ws: loaded.ws, canManage: access.can(user, loaded.perms, 'tp.manage') });
  }
  return out;
}

async function build(deps, user, query = {}, { now = new Date() } = {}) {
  const { db } = deps;
  const filters = parseQuery(query);
  const me = Number(user.id);
  const reachable = await reachableClients(deps, user);
  const firm = user.firm_id ? await db.prepare('SELECT timezone FROM firms WHERE id = ?').get(Number(user.firm_id)) : null;
  const zoned = format.forZone(workspaceTimeZone({}, firm || {}), { now });
  const year = ` ${zoned.today.slice(0, 4)}`;
  const fmt = { ...zoned, day: v => { const t = zoned.day(v); return t.endsWith(year) ? t.slice(0, -year.length) : t; } };
  const picked = filters.clientId ? reachable.find(c => c.id === filters.clientId) || null : null;
  if (!picked) filters.clientId = null;
  const allIds = reachable.map(c => c.id);
  const byId = new Map(reachable.map(c => [c.id, c]));
  const todayOf = id => todayFor(byId.get(Number(id)).ws, firm || {}, now);
  const visible = await scope.visibleIds(db, user, allIds);

  const pipeView = await require('./pipeline').pipeline(deps, user);
  const pipeRows = (pipeView.allRows || []).filter(r => byId.has(r.workspaceId));
  const tracker = await require('./questionnaire-tracker').list(deps, user, { now });
  const trackBy = new Map(tracker.rows.filter(t => !t.extra).map(t => [t.assessmentId, t]));

  const clientView = require('./client-view');
  const firmName = reachable.length ? await clientView.firmNameFor(db, reachable[0].ws) : '';
  const partiesBy = new Map();
  for (const c of reachable) {
    partiesBy.set(c.id, (await clientView.baseRows(db, c.ws, todayOf(c.id), firmName)).filter(r => r.status !== 'exited' && (!visible || visible.has(Number(r.id)))));
  }

  const conditionsLib = require('./conditions');
  const inForce = await scope.keep(db, user, await conditionsLib.inForce(db, allIds, todayOf));
  const manageIds = reachable.filter(c => c.canManage).map(c => c.id);
  const proofs = manageIds.length ? await conditionsLib.proofQueue(deps, user) : [];
  const proofOwners = await assessmentOwners(db, proofs.map(p => ({ ws: p.workspace_id, id: p.assessment_id })));
  const requests = manageIds.length ? await require('./client-requests').visibleTo(db, user, await db.prepare(`SELECT r.id, r.workspace_id, r.kind, r.third_party_id, r.name, r.requested_at, u.name AS requested_by_name
    FROM tp_client_requests r LEFT JOIN users u ON u.id = r.requested_by
    WHERE r.status = 'submitted' AND r.workspace_id IN (${manageIds.map(() => '?').join(',')}) ORDER BY r.requested_at`).all(...manageIds)) : [];

  const work = [];
  for (const r of pipeRows.filter(x => x.forMe)) {
    const w = stepWork(r, fmt);
    const c = byId.get(r.workspaceId);
    const href = aHref(r.workspaceId, r.thirdPartyId, r.id, w.step);
    const confirm = r.status === 'scoping' && !!r.tier && r.leadId === me && c.canManage;
    work.push({
      kind: w.kind, what: w.what, workspaceId: r.workspaceId, clientName: c.name, thirdPartyId: r.thirdPartyId, thirdPartyName: r.thirdPartyName,
      tier: r.tier || null, why: `${w.detail} ${whyMine(r, me)}`.trim(), waiting: r.days, due: r.due, late: r.late, href, assessmentId: r.id,
      action: confirm ? { type: 'confirm', label: `Confirm ${tierLabel(r.tier)}`, action: `${aHref(r.workspaceId, r.thirdPartyId, r.id)}/confirm-tier`, tier: r.tier, rowVersion: r.rowVersion }
        : { type: 'link', label: r.status === 'scoping' ? 'Scope it' : 'Open', href },
    });
  }
  const proofsMine = [];
  const proofsTeam = [];
  for (const p of proofs) {
    const o = proofOwners.get(`${p.workspace_id}:${p.assessment_id}`) || {};
    const lead = o.lead_consultant_id ? Number(o.lead_consultant_id) : null;
    const owner = o.team_owner_id ? Number(o.team_owner_id) : null;
    const mine = lead ? lead === me : owner ? owner === me : true;
    (mine ? proofsMine : proofsTeam).push({ ...p, lead_name: o.lead_name || null, lead_id: lead });
  }
  for (const p of proofsMine) {
    const href = `${aHref(p.workspace_id, p.third_party_id, p.assessment_id, 'decision')}#conditions`;
    const due = p.due_date || null;
    work.push({
      kind: 'evidence', what: p.description ? `Check evidence: ${clipText(p.description, 72)}` : `Check the evidence for condition ${p.position}`, workspaceId: Number(p.workspace_id), clientName: byId.get(Number(p.workspace_id)).name,
      thirdPartyId: Number(p.third_party_id), thirdPartyName: p.third_party_name, tier: null,
      why: `${p.pending_by_name || 'The supplier'} sent evidence${p.pending_since ? ` on ${fmt.day(p.pending_since)}` : ''}. ${p.lead_id ? 'You lead the review.' : 'No one leads the review.'}`,
      waiting: daysSince(p.pending_since, now), due, late: !!due && due < todayOf(p.workspace_id), href, action: { type: 'link', label: 'Open', href },
    });
  }
  for (const q of requests) {
    const c = byId.get(Number(q.workspace_id));
    const lead = c.ws.lead_consultant_id ? Number(c.ws.lead_consultant_id) : null;
    if (lead && lead !== me) continue;
    const reassess = q.kind === 'reassessment';
    const waiting = daysSince(q.requested_at, now);
    const href = `/tprm/clients/${q.workspace_id}/requests/${q.id}`;
    work.push({
      kind: 'request', what: reassess ? 'Start the reassessment the client asked for' : 'Add the third party the client asked for', workspaceId: c.id, clientName: c.name,
      thirdPartyId: q.third_party_id ? Number(q.third_party_id) : null, thirdPartyName: q.name, tier: null,
      why: `${q.requested_by_name || 'The client'} asked on ${fmt.day(q.requested_at)}. ${lead ? 'You lead this client.' : 'No one leads this client.'}`,
      waiting, due: null, late: waiting > REQUEST_LATE_DAYS, href, action: { type: 'link', label: 'Open', href },
    });
  }
  for (const w of work) w.group = groupOf(w);

  const waitingRows = [];
  for (const r of pipeRows.filter(x => !x.forMe)) {
    const c = byId.get(r.workspaceId);
    const base = { workspaceId: r.workspaceId, clientName: c.name, thirdPartyId: r.thirdPartyId, thirdPartyName: r.thirdPartyName, tier: r.tier || null,
      waiting: r.days, due: r.due, late: r.late, assessmentId: r.id, link: null };
    if (r.waiting === 'client') {
      const p = (partiesBy.get(r.workspaceId) || []).find(x => x.id === r.thirdPartyId);
      const issued = p && p.recommendation && p.recommendation.issued_at;
      waitingRows.push({ ...base, group: 'client', what: 'Decide on the recommendation', person: r.ownerName || 'No decision owner named',
        where: issued ? `Issued ${fmt.day(issued)}, no decision yet` : 'Issued, no decision yet', waiting: issued ? daysSince(issued, now) : r.days,
        href: aHref(r.workspaceId, r.thirdPartyId, r.id, 'decision') });
    } else if (r.waiting === 'third_party') {
      const t = trackBy.get(r.id);
      if (!t || !['sent', 'in_progress'].includes(r.qStatus)) {
        waitingRows.push({ ...base, group: 'supplier', what: 'Answer the clarifications', person: r.waitingName || 'The supplier',
          where: r.openClarifications ? `${plural(r.openClarifications, 'clarification')} open.` : 'With the supplier.', href: aHref(r.workspaceId, r.thirdPartyId, r.id, 'review') });
        continue;
      }
      const s = supplierWhere(t, fmt);
      const tick = !!t.linkId && s.tickable && c.canManage;
      waitingRows.push({ ...base, group: 'supplier', what: s.what, person: (t.state === 'link_closed' && t.remindTo ? `${t.remindTo.name} (main contact, by sign-in)` : t.recipientName) || r.waitingName || 'The supplier',
        where: s.where, waiting: daysSince(t.sentAt, now), due: t.expiresAt ? fmt.ymd(t.expiresAt) : null, late: false,
        link: tick ? `${r.workspaceId}:${t.linkId}` : null, linkEnds: t.expiresAt ? fmt.day(t.expiresAt) : '', track: t,
        href: aHref(r.workspaceId, r.thirdPartyId, r.id, 'questionnaire') });
    } else {
      const w = stepWork(r, fmt);
      const person = r.status === 'recommendation_draft' && r.authorName ? r.authorName : r.leadName || r.authorName || 'No lead';
      waitingRows.push({ ...base, group: 'team', what: w.what, person, where: w.team, href: aHref(r.workspaceId, r.thirdPartyId, r.id, w.step) });
    }
  }
  for (const p of proofsTeam) {
    waitingRows.push({ workspaceId: Number(p.workspace_id), clientName: byId.get(Number(p.workspace_id)).name, thirdPartyId: Number(p.third_party_id), thirdPartyName: p.third_party_name,
      tier: null, group: 'team', what: p.description ? `Check evidence: ${clipText(p.description, 72)}` : `Check the evidence for condition ${p.position}`, person: p.lead_name || 'No lead', where: `Evidence sent${p.pending_since ? ` ${fmt.day(p.pending_since)}` : ''}`,
      waiting: daysSince(p.pending_since, now), due: p.due_date || null, late: !!p.due_date && p.due_date < todayOf(p.workspace_id), link: null,
      href: `${aHref(p.workspace_id, p.third_party_id, p.assessment_id, 'decision')}#conditions` });
  }

  const partyOf = x => (x.thirdPartyId ? (partiesBy.get(x.workspaceId) || []).find(t => t.id === x.thirdPartyId) || null : null);
  for (const x of [...work, ...waitingRows]) {
    const party = partyOf(x);
    x.tierShown = party ? (x.tier || party.current_tier || 'none') : null;
  }

  const inPicked = x => !picked || Number(x.workspaceId) === picked.id;
  const pipeShown = pipeRows.filter(inPicked);
  const workAll = work.filter(inPicked);
  const words = fold(filters.q).split(/\s+/).filter(Boolean);
  const workShown = workAll.filter(w => (!filters.kind || w.kind === filters.kind)
    && words.every(x => fold(`${w.what} ${w.thirdPartyName} ${w.clientName} ${w.why}`).includes(x)));
  const byWaiting = (a, b) => b.waiting - a.waiting || String(a.thirdPartyName).localeCompare(String(b.thirdPartyName));
  const needs = GROUPS.map(([key, label]) => ({ key, label, items: workShown.filter(w => w.group === key).sort(byWaiting) }));
  const waitShown = waitingRows.filter(inPicked);
  const waiting = WAIT_GROUPS.map(([key, label]) => ({ key, label, items: waitShown.filter(w => w.group === key).sort(byWaiting) }));

  const cards = reachable.map(c => {
    const parties = partiesBy.get(c.id) || [];
    const coverage = { assessed: 0, assessing: 0, not_assessed: 0 };
    for (const p of parties) coverage[clientView.assessmentOf(p)] += 1;
    const pipe = pipeRows.filter(r => r.workspaceId === c.id);
    const conditions = inForce.filter(x => Number(x.workspace_id) === c.id);
    const card = {
      id: c.id, name: c.name, href: homeUrl({ ...filters, clientId: c.id, kind: '', q: '' }), picked: !!picked && picked.id === c.id,
      leadId: c.ws.lead_consultant_id ? Number(c.ws.lead_consultant_id) : null, parties: parties.length, coverage,
      onYou: work.filter(w => w.workspaceId === c.id).length, onClient: pipe.filter(r => r.waiting === 'client').length,
      openConditions: conditions.length, openReviews: pipe.length, late: pipe.filter(r => r.late).length,
    };
    card.issue = biggestIssue({ pipe, conditions, parties, supplier: waitingRows.filter(w => w.workspaceId === c.id && w.group === 'supplier') }, fmt);
    card.busy = card.openReviews + card.onYou;
    return card;
  });
  const leadIds = [...new Set(cards.map(c => c.leadId).filter(Boolean))];
  const leadNames = leadIds.length ? new Map((await db.prepare(`SELECT id, name FROM users WHERE id IN (${leadIds.map(() => '?').join(',')})`).all(...leadIds)).map(u => [Number(u.id), u.name])) : new Map();
  for (const c of cards) c.leadLine = c.leadId ? `Client lead: ${leadNames.get(c.leadId) || 'Someone no longer in the firm'}${c.leadId === me ? ' (you)' : ''}` : 'No client lead (reviews assigned individually)';
  const busiest = [...cards].sort((a, b) => b.busy - a.busy || String(a.name).localeCompare(String(b.name)));
  let shownCards = filters.allClients ? busiest : busiest.slice(0, SHOWN_CLIENTS);
  if (picked && !shownCards.some(c => c.id === picked.id)) shownCards = [...shownCards.slice(0, SHOWN_CLIENTS - 1), cards.find(c => c.id === picked.id)];
  const sum = k => cards.reduce((s, c) => s + c[k], 0);
  const allLate = pipeRows.filter(r => r.late).length;
  const allCard = {
    name: 'All clients', href: homeUrl({ ...filters, clientId: null, kind: '', q: '' }), picked: !picked, clients: cards.length, parties: sum('parties'),
    coverage: { assessed: cards.reduce((s, c) => s + c.coverage.assessed, 0), assessing: cards.reduce((s, c) => s + c.coverage.assessing, 0),
      not_assessed: cards.reduce((s, c) => s + c.coverage.not_assessed, 0) },
    onYou: work.length, onClient: sum('onClient'), openConditions: sum('openConditions'), openReviews: pipeRows.length, late: allLate,
    issue: pipeRows.length ? `${plural(pipeRows.length, 'open review')}, ${allLate ? `${allLate} late` : 'none late'}` : 'No review is open',
  };

  let parties = null;
  if (picked) {
    const leads = await latestLeads(db, picked.id);
    const inForceBy = new Map();
    for (const x of inForce.filter(y => Number(y.workspace_id) === picked.id)) inForceBy.set(Number(x.third_party_id), (inForceBy.get(Number(x.third_party_id)) || 0) + 1);
    parties = (partiesBy.get(picked.id) || []).map(p => {
      const pipe = pipeRows.find(r => r.workspaceId === picked.id && r.thirdPartyId === p.id) || null;
      const track = pipe ? trackBy.get(pipe.id) : null;
      return { id: p.id, name: p.name, tier: p.current_tier || null, href: tpHref(picked.id, p.id), stage: STAGE_LABELS[p.board] || '',
        detail: partyDetail(p, { fmt, pipe, track, inForceBy }), lead: (pipe && pipe.leadName) || leads.get(p.id) || 'No lead' };
    }).sort((a, b) => String(a.name).localeCompare(String(b.name)) || a.id - b.id);
  }

  const needCount = workAll.length;
  const lateReviews = pipeShown.filter(r => r.late).length;
  const clientCount = new Set(pipeShown.map(r => r.workspaceId)).size;
  const summary = [
    needCount ? `${plural(needCount, 'thing')} ${needCount === 1 ? 'needs' : 'need'} you.` : 'Nothing needs you.',
    pipeShown.length ? `${plural(pipeShown.length, 'review')} open${!picked && clientCount > 1 ? ` across ${plural(clientCount, 'client')}` : ''}, ${lateReviews ? `${lateReviews} late` : 'none late'}.` : 'No review is open.',
  ].filter(Boolean).join(' ');

  return {
    filters, picked: picked ? { id: picked.id, name: picked.name, canManage: picked.canManage } : null, summary: picked ? `${picked.name}: ${summary}` : summary,
    clients: cards, shownCards, allCard, hiddenClients: Math.max(0, cards.length - shownCards.length), totalClients: cards.length,
    needs, needCount, needShown: workShown.length, waiting, waitCount: waitShown.length, tickable: waitShown.filter(w => w.link).length,
    parties, kinds: KINDS, lateRule: LATE_RULE, homeUrl: over => homeUrl(filters, over),
    colours: { tiers: TIER_COLOURS, coverage: COVERAGE_COLOURS }, tierLabels: TIER_LABELS, day: v => (v ? fmt.day(v) : ''),
  };
}

async function needsYouCounts(deps, user, workspaceIds = null) {
  const { db } = deps;
  const out = new Map();
  if (!access.isFirmUser(user) || !access.firmCan(user, 'tp.view')) return out;
  const me = Number(user.id);
  const wanted = workspaceIds ? new Set(workspaceIds.map(Number)) : null;
  const reachable = (await reachableClients(deps, user)).filter(c => !wanted || wanted.has(c.id));
  if (!reachable.length) return out;
  const byId = new Map(reachable.map(c => [c.id, c]));
  const add = id => out.set(Number(id), (out.get(Number(id)) || 0) + 1);
  const pipeView = await require('./pipeline').pipeline(deps, user);
  for (const r of (pipeView.allRows || []).filter(x => x.forMe && byId.has(x.workspaceId))) add(r.workspaceId);
  const manageIds = reachable.filter(c => c.canManage).map(c => c.id);
  if (manageIds.length) {
    const proofs = (await require('./conditions').proofQueue(deps, user)).filter(p => byId.has(Number(p.workspace_id)));
    const owners = await assessmentOwners(db, proofs.map(p => ({ ws: p.workspace_id, id: p.assessment_id })));
    for (const p of proofs) {
      const o = owners.get(`${p.workspace_id}:${p.assessment_id}`) || {};
      const lead = o.lead_consultant_id ? Number(o.lead_consultant_id) : null;
      const owner = o.team_owner_id ? Number(o.team_owner_id) : null;
      const mine = lead ? lead === me : owner ? owner === me : true;
      if (mine) add(p.workspace_id);
    }
    const requests = await require('./client-requests').visibleTo(db, user, await db.prepare(`SELECT r.id, r.workspace_id
      FROM tp_client_requests r
      WHERE r.status = 'submitted' AND r.workspace_id IN (${manageIds.map(() => '?').join(',')})`).all(...manageIds));
    for (const q of requests) {
      const c = byId.get(Number(q.workspace_id));
      const lead = c && c.ws.lead_consultant_id ? Number(c.ws.lead_consultant_id) : null;
      if (!lead || lead === me) add(q.workspace_id);
    }
  }
  return out;
}

module.exports = {
  KINDS, GROUPS, WAIT_GROUPS, LATE_RULE, REQUEST_LATE_DAYS, WEEK_DAYS, SHOWN_CLIENTS, STAGE_LABELS, TIER_COLOURS, COVERAGE_COLOURS,
  parseQuery, homeUrl, groupOf, stepWork, supplierWhere, biggestIssue, linkTarget, reachableClients, needsYouCounts, build,
};
