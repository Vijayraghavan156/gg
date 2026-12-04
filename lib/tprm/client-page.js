'use strict';

const access = require('./access');
const scope = require('./scope');
const format = require('./format');
const placement = require('./placement');
const clientView = require('./client-view');
const firmHome = require('./firm-home');
const { fold } = require('./text-fold');
const { todayFor } = require('../dates');

const PAGE_SIZE = 25;
const BOARD_CAP = 6;
const STAGES = clientView.BOARD;
const STAGE_LABELS = firmHome.STAGE_LABELS;
const STAGE_COLOURS = Object.freeze({
  not_started: '#64748b', scoping: '#7c3aed', supplier: '#d97706', firm_review: '#0891b2', decision: '#be185d', decided: '#1f3a5f',
});
const TIER_KEYS = Object.freeze([...placement.TIERS, 'none']);
const TIER_LABELS = Object.freeze({ ...placement.TIER_LABELS, none: 'Not set' });
const TIER_RANK = Object.freeze({ critical: 1, high: 2, medium: 3, low: 4, none: 5 });
const USES = Object.freeze(['in_use', 'proposed', 'exiting', 'exited', 'all']);
const USE_LABELS = Object.freeze({ '': 'In use and not yet', in_use: 'In use', proposed: 'Not in use yet', exiting: 'Exiting', exited: 'Ended', all: 'All, ended included' });
const SORTS = Object.freeze(['name', 'tier', 'stage', 'next', 'findings', 'lead']);
const SORT_LABELS = Object.freeze({
  name: ['third party, A to Z', 'third party, Z to A'], tier: ['criticality, most critical first', 'criticality, least critical first'],
  stage: ['where it stands, earliest stage first', 'where it stands, latest stage first'], next: ['next date, soonest first', 'next date, latest first'],
  findings: ['open findings, fewest first', 'open findings, most first'], lead: ['lead, A to Z', 'lead, Z to A'],
});
const COLOURS = Object.freeze({ coverage: firmHome.COVERAGE_COLOURS, tiers: firmHome.TIER_COLOURS, stages: STAGE_COLOURS });
const OLD_SORTS = Object.freeze({ next_due: 'next', name: 'name', tier: 'tier' });
const NEXT_RULE = 'Next date is the earliest of: the questionnaire link ending, the review due date, a condition due date, the approval ending and the reassessment due date.';

const DAY = 24 * 3600 * 1000;
const plural = (n, one, many) => `${n} ${n === 1 ? one : (many || `${one}s`)}`;
const firstName = name => String(name || '').split(/\s+/)[0] || '';
const tpHref = (ws, tp) => `/tprm/clients/${ws}/third-parties/${tp}`;
const aHref = (ws, tp, aid, step) => `${tpHref(ws, tp)}/assessments/${aid}${step ? `?step=${step}` : ''}`;
const short = (text, max = 60) => { const t = String(text || '').replace(/\s+/g, ' ').trim(); return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t; };
const dot = text => String(text || '').trim().replace(/\.?$/, '.');

function parseQuery(q = {}) {
  const pick = (v, list) => (list.includes(String(v)) ? String(v) : '');
  const oldUse = pick(q.status, USES);
  const lead = /^\d{1,12}$/.test(String(q.lead || '')) ? String(Number(q.lead)) : String(q.lead) === 'none' ? 'none' : '';
  const sort = pick(q.sort, SORTS) || OLD_SORTS[String(q.sort)] || '';
  return {
    view: String(q.view) === 'board' ? 'board' : 'list',
    q: String(q.q == null ? '' : q.q).replace(/\s+/g, ' ').trim().slice(0, 100),
    tier: pick(q.tier, TIER_KEYS),
    stage: pick(q.stage, STAGES),
    use: pick(q.use, USES) || oldUse,
    lead,
    sort,
    dir: String(q.dir) === 'desc' ? 'desc' : 'asc',
    page: Math.max(1, Math.min(1000, Number.parseInt(q.page, 10) || 1)),
  };
}

function listUrl(wsId, filters, over = {}) {
  const f = { ...filters, ...over };
  const p = new URLSearchParams();
  if (f.view === 'board') p.set('view', 'board');
  for (const k of ['q', 'tier', 'stage', 'use', 'lead']) if (f[k]) p.set(k, f[k]);
  if (f.sort) p.set('sort', f.sort);
  if (f.sort && f.dir === 'desc') p.set('dir', 'desc');
  if (f.page && f.page > 1) p.set('page', String(f.page));
  const s = p.toString();
  return `/tprm/clients/${wsId}${s ? `?${s}` : ''}`;
}

function exportUrl(wsId, filters = {}) {
  const u = listUrl(wsId, { ...filters, view: 'list', page: 1 });
  return `/tprm/clients/${wsId}/register.csv${u.slice(`/tprm/clients/${wsId}`.length)}`;
}

function shortDays(ws, now) {
  const zoned = format.forZone(format.zoneOf(ws), { now });
  const year = ` ${zoned.today.slice(0, 4)}`;
  return { ...zoned, full: v => (v ? zoned.day(v) : ''), day: v => { if (!v) return ''; const t = zoned.day(v); return t.endsWith(year) ? t.slice(0, -year.length) : t; } };
}

async function leadsOf(db, wsId) {
  const rows = await db.prepare(`SELECT DISTINCT ON (a.third_party_id) a.third_party_id, a.lead_consultant_id, u.name AS lead_name
    FROM tp_assessments a LEFT JOIN users u ON u.id = a.lead_consultant_id
    WHERE a.workspace_id = ? AND a.status <> 'cancelled'
    ORDER BY a.third_party_id, CASE WHEN a.status = 'completed' THEN 1 ELSE 0 END, a.created_at DESC, a.id DESC`).all(Number(wsId));
  return new Map(rows.map(r => [Number(r.third_party_id), r.lead_consultant_id ? { id: Number(r.lead_consultant_id), name: r.lead_name || 'Someone no longer in the firm' } : null]));
}

async function servicesOf(db, wsId) {
  const rows = await db.prepare('SELECT third_party_id, description FROM tp_services WHERE workspace_id = ? ORDER BY third_party_id, id').all(Number(wsId));
  const by = new Map();
  for (const r of rows) {
    const k = Number(r.third_party_id);
    if (!by.has(k)) by.set(k, []);
    by.get(k).push(r.description || '');
  }
  return by;
}

async function contactsOf(db, wsId) {
  const rows = await db.prepare('SELECT id, primary_contact_name, client_label FROM tp_third_parties WHERE workspace_id = ?').all(Number(wsId));
  return new Map(rows.map(r => [Number(r.id), { contact: r.primary_contact_name || '', label: r.client_label || '' }]));
}

function supplierPerson(t, pipe) {
  if (t && t.state === 'link_closed' && t.remindTo) return `${t.remindTo.name} (main contact, by sign-in)`;
  return (t && t.recipientName) || (pipe && pipe.waitingName) || 'The supplier';
}

function whereItStands(p, { pipe, track, fmt }) {
  const lead = pipe ? (pipe.leadName || 'No lead') : null;
  const ap = p.approval || {};
  switch (p.board) {
    case 'not_started':
      return p.last_assessment_date
        ? { step: 'Assessed before', detail: `Last assessed ${fmt.full(p.last_assessment_date)}. No review open.` }
        : { step: 'Not assessed', detail: p.status === 'exited' ? 'Never assessed.' : 'No review started.' };
    case 'scoping':
      return pipe && pipe.tier
        ? { step: 'Criticality to confirm', detail: `${lead}. ${TIER_LABELS[pipe.tier]} saved, not confirmed.` }
        : { step: 'Being scoped', detail: `${lead}. ${pipe ? `Started ${fmt.day(pipe.createdAt)}.` : 'Criticality not set yet.'}` };
    case 'supplier': {
      if (!track) return { step: 'Questionnaire with the supplier', detail: `${supplierPerson(null, pipe)}.` };
      return { step: 'Questionnaire with the supplier', detail: `${supplierPerson(track, pipe)}. ${firmHome.supplierWhere(track, fmt).where}` };
    }
    case 'firm_review': {
      if (!pipe) return { step: 'Review under way', detail: '' };
      if (pipe.waiting === 'third_party') {
        return { step: 'Clarifications with the supplier', detail: `${supplierPerson(track, pipe)}. ${pipe.openClarifications ? `${plural(pipe.openClarifications, 'clarification')} open.` : 'Waiting on the supplier.'}` };
      }
      const work = firmHome.stepWork(pipe, fmt);
      const person = pipe.status === 'recommendation_draft' && pipe.authorName ? pipe.authorName : lead;
      if (pipe.status === 'tier_confirmed' && pipe.stepKey === 'review' && pipe.unreviewed > 0) {
        return { step: 'Review of answers', detail: `${person}. ${work.detail}` };
      }
      return { step: String(pipe.step).replace(/\btier\b/g, 'criticality').replace(/third party/g, 'supplier'), detail: `${person}. ${dot(work.team)}` };
    }
    case 'decision': {
      const rec = p.recommendation;
      return { step: 'Recommendation with the client', detail: `${(pipe && pipe.ownerName) || 'No decision owner named'}. ${rec && rec.issued_at ? `Issued ${fmt.day(rec.issued_at)}, no decision yet.` : 'No decision yet.'}` };
    }
    case 'decided': {
      const d = ap.decision;
      const step = d ? require('./decisions').outcomeLabel(d.type, d.outcome) : 'Decided';
      const parts = [];
      const c = d && d.outcome === 'approve_with_conditions' ? ap.conditions : null;
      if (c) parts.push(`${c.met} of ${plural(c.total, 'condition')} met${c.overdue ? `, ${c.overdue} overdue` : ''}.`);
      if (ap.label) parts.push(dot(ap.label));
      return { step, detail: parts.join(' ') };
    }
    default:
      return { step: 'Ended', detail: p.exit_date ? `Ended ${fmt.full(p.exit_date)}.` : '' };
  }
}

function nextDate(p, { pipe, track, today, conditions, fmt }) {
  const c = [];
  if (p.status === 'exited') return null;
  if (p.board === 'supplier' && track && track.expiresAt) c.push({ date: fmt.ymd(track.expiresAt), what: 'link ends' });
  if (pipe && pipe.due) c.push({ date: pipe.due, what: 'review due' });
  for (const x of conditions.get(p.id) || []) if (x.due_date) c.push({ date: x.due_date, what: x.owner === 'client' ? 'client condition due' : 'supplier condition due' });
  if (!pipe && p.approval && p.approval.state === 'approved' && p.approval.until) c.push({ date: p.approval.until, what: 'approval ends' });
  if (!pipe && p.status === 'in_use' && p.next_due_date) c.push({ date: p.next_due_date, what: 'reassessment due' });
  if (!c.length) return null;
  c.sort((a, b) => a.date.localeCompare(b.date));
  const late = c[0].date < today;
  return { ...c[0], late, label: late ? c[0].what.replace(/ ends$/, ' ended').replace(/ due$/, ' was due') : c[0].what };
}

async function load(deps, actor, { now = new Date() } = {}) {
  const { db } = deps;
  const ws = actor.ws;
  const wsId = Number(ws.id);
  const today = todayFor(ws, null, now);
  const fmt = shortDays(ws, now);
  const firmName = await clientView.firmNameFor(db, ws);
  const visible = await scope.visibleIds(db, actor.user, [wsId]);
  const all = (await clientView.baseRows(db, ws, today, firmName)).filter(r => !visible || visible.has(Number(r.id)));
  const pipeView = await require('./pipeline').pipeline(deps, actor.user, { clientId: wsId });
  const pipeBy = new Map((pipeView.allRows || []).filter(r => r.workspaceId === wsId).map(r => [r.thirdPartyId, r]));
  const tracker = await require('./questionnaire-tracker').list(deps, actor.user, { now, clientId: wsId });
  const trackBy = new Map(tracker.rows.filter(t => !t.extra && t.workspaceId === wsId).map(t => [t.assessmentId, t]));
  const inForceRows = await scope.keep(db, actor.user, await require('./conditions').inForce(db, [wsId], () => today));
  const conditions = new Map();
  for (const x of inForceRows) {
    const k = Number(x.third_party_id);
    if (!conditions.has(k)) conditions.set(k, []);
    conditions.get(k).push(x);
  }
  const extras = await require('./register-hub').extras(db, wsId);
  const leads = await leadsOf(db, wsId);
  const services = await servicesOf(db, wsId);
  const contacts = await contactsOf(db, wsId);
  const rows = all.map(p => {
    const pipe = pipeBy.get(p.id) || null;
    const track = pipe ? trackBy.get(pipe.id) || null : null;
    const x = extras.get(p.id) || {};
    const savedTier = pipe && pipe.status === 'scoping' && pipe.tier ? pipe.tier : null;
    const tier = savedTier || p.current_tier || 'none';
    let tierNote = '';
    if (savedTier) tierNote = 'saved, not confirmed';
    else if (p.tier_source === 'provisional_from_client_label') tierNote = 'from the client\'s label';
    else if (x.residual) tierNote = `risk that remains ${TIER_LABELS[x.residual] || x.residual}`;
    const lead = pipe ? (pipe.leadId ? { id: pipe.leadId, name: pipe.leadName || 'Someone no longer in the firm' } : null) : leads.get(p.id) || null;
    const where = whereItStands(p, { pipe, track, fmt });
    const svc = services.get(p.id) || [];
    const more = contacts.get(p.id) || { contact: '', label: '' };
    return {
      id: p.id, name: p.name, href: tpHref(wsId, p.id), status: p.status,
      use: p.status === 'in_use' ? 'In use' : p.status === 'proposed' ? 'Not in use yet' : p.status === 'exiting' ? (p.exit_date ? `Exiting by ${fmt.day(p.exit_date)}` : 'Exiting') : 'Ended',
      service: p.category || (svc.length ? short(svc[0], 40) : ''),
      clientLabel: more.label,
      tier, tierLabel: TIER_LABELS[tier], tierNote,
      stage: p.board, stageLabel: p.board ? STAGE_LABELS[p.board] : 'Ended', step: where.step, detail: where.detail,
      stageHref: pipe ? aHref(wsId, p.id, pipe.id) : null,
      next: nextDate(p, { pipe, track, today, conditions, fmt }),
      findings: Number(x.open_findings) || 0,
      lead,
      openReview: pipe ? { id: pipe.id, late: pipe.late, due: pipe.due, createdAt: pipe.createdAt, href: aHref(wsId, p.id, pipe.id) } : null,
      approval: p.approval || null,
      nextDueDate: p.next_due_date, lastAssessmentDate: p.last_assessment_date,
      coverage: p.status === 'exited' ? null : clientView.assessmentOf(p),
      text: fold([p.name, p.legal_name, p.category, more.label, ...svc, lead && lead.name, p.owner_name, more.contact,
        track && track.recipientName, pipe && pipe.ownerName].filter(Boolean).join(' ')),
    };
  });
  const lateReviews = [...pipeBy.values()].filter(r => !visible || visible.has(r.thirdPartyId)).filter(r => r.late).length;
  const openReviews = [...pipeBy.values()].filter(r => !visible || visible.has(r.thirdPartyId)).length;
  return { ws, wsId, today, fmt, firmName, rows, openReviews, lateReviews };
}

async function leadName(db, ws) {
  if (!ws.lead_consultant_id) return null;
  const u = await db.prepare('SELECT name FROM users WHERE id = ?').get(Number(ws.lead_consultant_id));
  return (u && u.name) || 'someone no longer in the firm';
}

function sentence(m, lead) {
  const current = m.rows.filter(r => r.status !== 'exited');
  const inUse = current.filter(r => r.status === 'in_use').length;
  const exiting = current.filter(r => r.status === 'exiting').length;
  const notYet = current.filter(r => r.status === 'proposed').length;
  const parts = [];
  if (!current.length) parts.push('No third parties yet.');
  else {
    const split = [
      inUse ? `${inUse} in use` : '',
      exiting ? `${exiting} exiting` : '',
      notYet ? `${notYet} not in use yet` : '',
    ].filter(Boolean).join(', ');
    parts.push(`${plural(current.length, 'third party', 'third parties')}: ${split}.`);
  }
  if (m.openReviews) parts.push(`${plural(m.openReviews, 'review')} open, ${m.lateReviews ? `${m.lateReviews} late` : 'none late'}.`);
  else if (current.length) parts.push('No review open.');
  parts.push(lead ? `Client lead: ${lead}.` : 'No client lead set (client requests go to any manager or consultant, and each review has its own review lead).');
  return parts.join(' ');
}

async function head(deps, actor, model = null, { now = new Date() } = {}) {
  const m = model || await load(deps, actor, { now });
  const canManage = access.can(actor.user, actor.perms, 'tp.manage');
  const currentLeadName = await leadName(deps.db, actor.ws);
  const leadCandidates = canManage ? await require('./assessments').leadCandidates(deps.db, actor.ws) : [];
  return {
    id: m.wsId, name: actor.ws.brand_display_name || actor.ws.client_name,
    count: m.rows.filter(r => r.status !== 'exited').length,
    summary: sentence(m, currentLeadName),
    clientLeadId: actor.ws.lead_consultant_id ? Number(actor.ws.lead_consultant_id) : null,
    clientLeadName: currentLeadName,
    leadCandidates,
    canManage,
    canSettings: access.can(actor.user, actor.perms, 'tp.settings'),
  };
}

function matches(r, f, { ignoreStage = false } = {}) {
  if (f.use !== 'all' && (f.use ? r.status !== f.use : r.status === 'exited')) return false;
  if (f.tier && r.tier !== f.tier) return false;
  if (!ignoreStage && f.stage && r.stage !== f.stage) return false;
  if (f.lead === 'none' ? !!r.lead : f.lead && (!r.lead || String(r.lead.id) !== f.lead)) return false;
  if (f.q) {
    const words = fold(f.q).split(/\s+/).filter(Boolean);
    if (!words.every(w => r.text.includes(w))) return false;
  }
  return true;
}

const SORT_KEY = {
  name: r => fold(r.name),
  tier: r => String(TIER_RANK[r.tier]),
  stage: r => String(r.stage ? STAGES.indexOf(r.stage) : 9),
  next: r => (r.next ? r.next.date : '9999-99-99'),
  findings: r => String(r.findings).padStart(6, '0'),
  lead: r => (r.lead ? fold(r.lead.name) : '￿'),
};

function sortRows(list, sort, dir) {
  const key = SORT_KEY[sort] || SORT_KEY.next;
  const sign = dir === 'desc' ? -1 : 1;
  return list.slice().sort((a, b) => {
    const x = key(a);
    const y = key(b);
    if (x !== y) return (x < y ? -1 : 1) * sign;
    return fold(a.name).localeCompare(fold(b.name)) || a.id - b.id;
  });
}

function charts(m) {
  const current = m.rows.filter(r => r.status !== 'exited');
  const coverage = { assessed: 0, assessing: 0, not_assessed: 0 };
  for (const r of current) coverage[r.coverage] += 1;
  const stages = STAGES.map(k => ({ key: k, label: STAGE_LABELS[k], colour: STAGE_COLOURS[k], count: current.filter(r => r.stage === k).length }));
  return { total: current.length, coverage, stages };
}

function leadOptions(m) {
  const seen = new Map();
  let none = false;
  for (const r of m.rows) {
    if (r.lead) seen.set(r.lead.id, r.lead.name);
    else none = true;
  }
  return { people: [...seen].map(([id, name]) => ({ id: String(id), name })).sort((a, b) => a.name.localeCompare(b.name)), none };
}

async function register(deps, actor, query = {}, { now = new Date() } = {}) {
  const m = await load(deps, actor, { now });
  const f = parseQuery(query);
  const filtered = sortRows(m.rows.filter(r => matches(r, f)), f.sort || 'next', f.sort ? f.dir : 'asc');
  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const page = Math.min(f.page, pages);
  const filters = { ...f, page };
  const pageRows = filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const boardRows = sortRows(m.rows.filter(r => r.stage && matches(r, f, { ignoreStage: true })), 'next', 'asc');
  const board = STAGES.map(k => {
    const list = boardRows.filter(r => r.stage === k);
    return { key: k, label: STAGE_LABELS[k], colour: STAGE_COLOURS[k], count: list.length, cards: list.slice(0, BOARD_CAP),
      more: Math.max(0, list.length - BOARD_CAP), moreHref: listUrl(m.wsId, filters, { view: 'list', stage: k, page: 1 }) };
  });
  const exited = m.rows.filter(r => r.status === 'exited').length;
  return {
    filters, today: m.today, fmt: m.fmt, total: filtered.length, page, pages, pageSize: PAGE_SIZE, rows: pageRows, allRows: filtered,
    from: filtered.length ? (page - 1) * PAGE_SIZE + 1 : 0, to: (page - 1) * PAGE_SIZE + pageRows.length,
    sort: f.sort || 'next', dir: f.sort ? f.dir : 'asc', sortedBy: SORT_LABELS[f.sort || 'next'][f.sort && f.dir === 'desc' ? 1 : 0], colours: COLOURS,
    charts: charts(m), board, boardCap: BOARD_CAP, exited, leads: leadOptions(m), nextRule: NEXT_RULE,
    options: { tiers: TIER_KEYS.map(k => [k, TIER_LABELS[k]]), stages: STAGES.map(k => [k, STAGE_LABELS[k]]), uses: ['', ...USES].map(k => [k, USE_LABELS[k]]) },
    url: over => listUrl(m.wsId, filters, over),
    any: !!(f.q || f.tier || f.stage || f.use || f.lead),
    model: m,
  };
}

async function reassessments(deps, actor, { now = new Date() } = {}) {
  const { db } = deps;
  const m = await load(deps, actor, { now });
  const clientSettings = require('./client-settings');
  const settings = await clientSettings.get(db, m.wsId);
  const iv = await clientSettings.intervals(db, actor.ws, settings);
  const own = placement.TIERS.filter(t => settings[`interval_months_${t}`] != null);
  const reassessment = require('./reassessment');
  const inUse = m.rows.filter(r => r.status === 'in_use');
  const triggers = await reassessment.openTriggers(db, m.wsId, inUse.map(r => ({ id: r.id, next_due_date: r.nextDueDate })));
  const every = r => (r.tier !== 'none' && iv.effective[r.tier] ? `Every ${iv.effective[r.tier]} months` : '-');
  const wasDue = r => {
    if (r.nextDueDate) return { date: m.fmt.full(r.nextDueDate), late: r.nextDueDate < m.today };
    return { date: '', note: r.lastAssessmentDate ? 'No date until the criticality is set' : 'Not assessed yet' };
  };
  const base = r => ({ id: r.id, name: r.name, href: r.href, tier: r.tier, tierLabel: r.tierLabel, every: every(r), due: wasDue(r),
    trigger: (triggers.get(r.id) || {}).label || null });
  const needs = inUse.filter(r => !r.openReview && (!r.nextDueDate || r.nextDueDate <= m.today))
    .sort((a, b) => String(a.nextDueDate || '').localeCompare(String(b.nextDueDate || '')) || a.name.localeCompare(b.name)).map(base);
  const being = inUse.filter(r => r.openReview).sort((a, b) => String(a.nextDueDate || '').localeCompare(String(b.nextDueDate || '')) || a.name.localeCompare(b.name))
    .map(r => ({ ...base(r), where: `Being reassessed since ${m.fmt.day(r.openReview.createdAt)}. ${r.step}.`, detail: r.detail, open: r.openReview.href, late: r.openReview.late }));
  const coming = inUse.filter(r => !r.openReview && r.nextDueDate && r.nextDueDate > m.today)
    .sort((a, b) => a.nextDueDate.localeCompare(b.nextDueDate) || a.name.localeCompare(b.name))
    .map(r => ({ ...base(r), approval: r.approval && r.approval.label ? r.approval.label : '' }));
  const lead = needs.length ? `${needs.length === 1 ? '1 needs' : `${needs.length} need`} a reassessment started` : 'none needs a reassessment started';
  const tail = [being.length ? `${being.length === 1 ? '1 is' : `${being.length} are`} being reassessed now` : '',
    coming.length ? `${coming[0].name} is next due on ${coming[0].due.date}` : ''].filter(Boolean);
  const summary = inUse.length
    ? { start: `Of the ${plural(inUse.length, 'third party', 'third parties')} in use, `, strong: lead, rest: tail.length ? `. ${tail.join(', and ')}.` : '.' }
    : { start: '', strong: 'No third party is in use yet', rest: ', so nothing is due for reassessment.' };
  return {
    summary, needs, being, coming, today: m.today, model: m, colours: COLOURS,
    intervals: placement.TIERS.map(t => ({ key: t, label: TIER_LABELS[t], months: iv.effective[t], own: settings[`interval_months_${t}`] != null })),
    intervalsNote: !own.length ? 'Firm defaults; this client uses them' : own.length === placement.TIERS.length ? 'Set for this client' : `Firm defaults, with this client's own for ${own.map(t => TIER_LABELS[t]).join(', ')}`,
    autoDays: settings.auto_reassess_days == null ? null : Number(settings.auto_reassess_days),
    canStart: access.can(actor.user, actor.perms, 'tp.manage'),
  };
}

async function reports(deps, actor, { now = new Date() } = {}) {
  const { db } = deps;
  const m = await load(deps, actor, { now });
  const current = m.rows.filter(r => r.status !== 'exited');
  const coverage = TIER_KEYS.map(k => {
    const list = current.filter(r => r.tier === k);
    const c = { assessed: 0, assessing: 0, not_assessed: 0 };
    for (const r of list) c[r.coverage] += 1;
    return { key: k, label: TIER_LABELS[k], total: list.length, ...c };
  });
  const conc = await require('./concentration').forClient(db, actor);
  const ids = new Set(m.rows.map(r => r.id));
  const recs = (await db.prepare(`SELECT r.id, r.version, r.issued_at, a.id AS assessment_id, t.id AS third_party_id, t.name FROM tp_recommendations r
    JOIN tp_assessments a ON a.workspace_id = r.workspace_id AND a.id = r.assessment_id
    JOIN tp_third_parties t ON t.workspace_id = a.workspace_id AND t.id = a.third_party_id
    WHERE r.workspace_id = ? AND r.status = 'issued' AND a.status <> 'cancelled' ORDER BY r.issued_at DESC, r.id DESC`).all(m.wsId))
    .filter(r => ids.has(Number(r.third_party_id)))
    .map(r => ({ id: Number(r.id), version: r.version, issued: m.fmt.full(r.issued_at), name: r.name,
      href: `${aHref(m.wsId, Number(r.third_party_id), Number(r.assessment_id))}/recommendations/${Number(r.id)}/report.pdf` }));
  return {
    coverage, current: current.length, model: m, colours: COLOURS,
    services: conc ? { total: conc.total, thirdParties: conc.thirdParties, withoutServices: conc.withoutServices,
      headlines: [...(conc.headlines || []), ...((conc.fourth && conc.fourth.headlines) || [])] } : null,
    recommendations: recs,
  };
}

async function setClientLead(db, workspaceId, leadId) {
  await db.prepare('UPDATE workspaces SET lead_consultant_id = ? WHERE id = ?').run(leadId, Number(workspaceId));
}

module.exports = {
  PAGE_SIZE, BOARD_CAP, STAGES, STAGE_LABELS, STAGE_COLOURS, TIER_KEYS, TIER_LABELS, USES, USE_LABELS, SORTS, SORT_LABELS, NEXT_RULE,
  COLOURS,
  parseQuery, listUrl, exportUrl, nextDate, whereItStands, matches, sortRows, load, head, register, reassessments, reports, sentence, setClientLead,
};
