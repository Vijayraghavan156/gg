'use strict';

const clientView = require('./client-view');
const charts = require('./client-charts');
const { todayFor, ymdInZone, workspaceTimeZone } = require('../dates');

const OVERVIEW_DAYS = 90;
const COMING_MONTHS = 7;
const CONTRACT_WARN_DAYS = 90;
const QUESTIONNAIRE_WARN_DAYS = 21;
const DECISION_WAIT_DAYS = 7;
const BOARD_NAMES = 3;
const DONE_DAYS = 30;
const DONE_LIMIT = 8;
const LIST_PAGE = 25;

const TYPES = Object.freeze([
  { key: 'questionnaire', label: 'Questionnaires due', colour: '#2a78d6' },
  { key: 'contract', label: 'Contracts ending', colour: '#b8407a' },
  { key: 'condition', label: 'Conditions due', colour: '#6250d6' },
  { key: 'review', label: 'Reviews due', colour: '#1a9e6e' },
]);
const TYPE_KEYS = TYPES.map(t => t.key);
const COVERAGE = Object.freeze([
  { key: 'decided', label: 'Decided', colour: '#2e9d4e' },
  { key: 'waiting', label: 'Waiting for your decision', colour: '#6250d6' },
  { key: 'review', label: 'Under review', colour: '#2a78d6' },
  { key: 'not_started', label: 'Not started', colour: '#b8bec5' },
]);
const TIER_KEYS = Object.freeze(['critical', 'high', 'medium', 'low', 'none']);
const RANK = Object.freeze({ critical: 1, high: 2, medium: 3, low: 4 });

const DAY = 86400000;
const ymdPlus = (ymd, days) => new Date(Date.parse(`${ymd}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY);
const monthKey = ymd => String(ymd).slice(0, 7);
const tierOf = r => r.current_tier || 'none';
const byCriticality = (a, b) => (RANK[a.current_tier] || 9) - (RANK[b.current_tier] || 9) || String(a.name).localeCompare(String(b.name));

function ymdOf(value, tz) {
  if (!value) return null;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : ymdInZone(d, tz);
}

function listNames(names, max = 3) {
  const shown = names.slice(0, max);
  const rest = names.length - shown.length;
  if (rest > 0) return `${shown.join(', ')} and ${rest} more`;
  if (shown.length <= 1) return shown.join('');
  return `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
}

const COUNT_WORDS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine'];
const countWord = n => COUNT_WORDS[n] || String(n);

async function load(db, ws) {
  const today = todayFor(ws);
  const tz = workspaceTimeZone(ws);
  const firmName = await clientView.firmNameFor(db, ws);
  const rows = await clientView.baseRows(db, ws, today, firmName);
  const current = rows.filter(r => r.status !== 'exited');
  const conditionsLib = require('./conditions');
  const owned = await conditionsLib.clientOwnedOpen(db, ws);
  const services = await db.prepare(`SELECT s.third_party_id, s.contract_end::text AS contract_end FROM tp_services s
    WHERE s.workspace_id = ? AND s.contract_end IS NOT NULL ORDER BY s.contract_end, s.id`).all(ws.id);
  const questionnaires = await db.prepare(`SELECT q.id, q.kind, q.status, q.template->>'name' AS title, a.third_party_id,
      (SELECT r.expires_at FROM tp_vendor_requests r WHERE r.workspace_id = q.workspace_id AND r.questionnaire_id = q.id
        AND r.status = 'active' ORDER BY r.created_at DESC, r.id DESC LIMIT 1) AS expires_at
    FROM tp_questionnaires q JOIN tp_assessments a ON a.workspace_id = q.workspace_id AND a.id = q.assessment_id
    WHERE q.workspace_id = ? AND q.status IN ('sent', 'in_progress') AND q.submitted_at IS NULL
      AND a.status NOT IN ('completed', 'cancelled')`).all(ws.id);
  const conditionRows = await db.prepare(`SELECT c.id, c.position, c.description, c.owner, c.status, c.due_date::text AS due_date,
      c.recommendation_id, a.third_party_id, d.outcome AS decision_outcome, a.status AS assessment_status
    FROM tp_conditions c
    JOIN tp_recommendations r ON r.workspace_id = c.workspace_id AND r.id = c.recommendation_id AND r.status = 'issued'
    JOIN tp_assessments a ON a.workspace_id = r.workspace_id AND a.id = r.assessment_id
    LEFT JOIN LATERAL (SELECT dd.outcome FROM tp_client_decisions dd WHERE dd.workspace_id = r.workspace_id AND dd.recommendation_id = r.id
      AND dd.outcome <> 'request_more_information' ORDER BY dd.decided_at DESC, dd.id DESC LIMIT 1) d ON true
    WHERE c.workspace_id = ? AND c.due_date IS NOT NULL AND a.status <> 'cancelled'`).all(ws.id);
  const findings = await db.prepare(`SELECT f.severity, a.third_party_id, COUNT(*)::int AS n FROM tp_findings f
    JOIN tp_assessments a ON a.workspace_id = f.workspace_id AND a.id = f.assessment_id
    WHERE f.workspace_id = ? AND f.status = 'open' AND a.status <> 'cancelled'
      AND (
        EXISTS (SELECT 1 FROM tp_recommendations r WHERE r.workspace_id = a.workspace_id AND r.assessment_id = a.id AND r.issued_at IS NOT NULL)
        OR EXISTS (SELECT 1 FROM tp_issues i WHERE i.workspace_id = f.workspace_id AND i.finding_id = f.id AND i.status <> 'withdrawn')
      )
    GROUP BY f.severity, a.third_party_id`).all(ws.id);
  const requests = await require('./client-requests').list(db, ws.id);
  return { ws, today, tz, firmName, rows, current, owned,
    ownConditions: owned.filter(conditionsLib.needsClient), proofPending: owned.filter(c => !conditionsLib.needsClient(c)),
    services, questionnaires, conditionRows, findings, requests,
    decisionsNeeded: current.filter(r => r.approval && r.approval.pending === 'decision_needed' && r.recommendation) };
}

function datedItems(m) {
  const byId = new Map(m.rows.map(r => [r.id, r]));
  const live = id => { const r = byId.get(Number(id)); return r && r.status !== 'exited' ? r : null; };
  const items = [];
  for (const q of m.questionnaires) {
    const r = live(q.third_party_id);
    const date = ymdOf(q.expires_at, m.tz);
    if (!r || !date) continue;
    items.push({ type: 'questionnaire', date, row: r, who: 'supplier',
      what: q.kind === 'extra' && q.title ? `${String(q.title).trim()} due` : 'Questionnaire due', questionnaireId: Number(q.id), primary: q.kind === 'primary' });
  }
  for (const s of m.services) {
    const r = live(s.third_party_id);
    if (!r) continue;
    const reviewOpen = !!(r.approval && (r.approval.openAssessment || r.approval.pending));
    items.push({ type: 'contract', date: s.contract_end, row: r, who: 'you', what: 'Contract ends', note: reviewOpen ? 'review still open' : '' });
  }
  for (const c of m.conditionRows) {
    const r = live(c.third_party_id);
    if (!r) continue;
    const tracked = c.decision_outcome === 'approve_with_conditions' && c.assessment_status === 'completed';
    const waiting = !c.decision_outcome && c.assessment_status === 'recommendation_issued';
    if (tracked && !['open', 'changes_requested', 'proof_submitted'].includes(c.status)) continue;
    if (!tracked && !waiting) continue;
    items.push({ type: 'condition', date: c.due_date, row: r, who: c.owner === 'client' ? 'you' : 'supplier',
      what: 'Condition due', note: waiting ? 'only if you decide with conditions' : c.status === 'proof_submitted' ? 'evidence sent' : '',
      conditional: waiting, recommendationId: Number(c.recommendation_id), conditionId: Number(c.id) });
  }
  for (const r of m.current) {
    const due = clientView.reviewDue(r, m.today);
    if (due && ['overdue', 'due_today', 'due'].includes(due.key) && r.next_due_date) {
      items.push({ type: 'review', date: r.next_due_date, row: r, who: 'firm', what: 'Review due' });
    }
    const until = r.approval && r.approval.until;
    if (until && r.approval.state === 'approved') items.push({ type: 'review', date: until, row: r, who: 'you', what: 'Approval ends' });
  }
  items.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : TYPE_KEYS.indexOf(a.type) - TYPE_KEYS.indexOf(b.type) || String(a.row.name).localeCompare(String(b.row.name))));
  return items;
}

const { assessmentOf } = clientView;

function criticalityTable(current) {
  const counts = list => ({ total: list.length,
    inUse: list.filter(r => r.status === 'in_use').length, exiting: list.filter(r => r.status === 'exiting').length, proposed: list.filter(r => r.status === 'proposed').length,
    assessed: list.filter(r => assessmentOf(r) === 'assessed').length, assessing: list.filter(r => assessmentOf(r) === 'assessing').length,
    notAssessed: list.filter(r => assessmentOf(r) === 'not_assessed').length });
  const rows = TIER_KEYS.map(k => ({ key: k, label: charts.CRITICALITY_LABELS[k], colour: charts.COLOURS[k], ...counts(current.filter(r => tierOf(r) === k)) }));
  return { rows, ...counts(current) };
}

function findingsBySeverity(m, base = '') {
  const ids = new Set(m.current.map(r => r.id));
  const list = m.findings.filter(f => ids.has(Number(f.third_party_id)));
  const rows = ['critical', 'high', 'medium', 'low'].map(k => ({ key: k, label: charts.CRITICALITY_LABELS[k], colour: charts.COLOURS[k],
    count: list.filter(f => f.severity === k).reduce((s, f) => s + Number(f.n), 0) }));
  if (base) for (const r of rows) if (r.count) r.href = `${base}/findings?severity=${r.key}`;
  const total = rows.reduce((s, r) => s + r.count, 0);
  const parties = [...new Set(list.map(f => Number(f.third_party_id)))].map(id => m.rows.find(r => r.id === id)).filter(Boolean);
  let caption = 'No open findings';
  if (total) {
    const word = total === 1 ? '1 open finding' : `${total} open findings`;
    caption = parties.length === 1 ? `${word}, ${total === 1 ? '' : total === 2 ? 'both ' : 'all '}on ${parties[0].name}` : `${word} on ${parties.length} third parties`;
  }
  return { rows, total, caption, svg: charts.hbars(rows, { label: 'Open findings by severity' }) };
}

function boardOf(m, progress = new Map()) {
  const labels = clientView.boardLabels(m.firmName);
  return clientView.BOARD.map(key => {
    const list = m.current.filter(r => r.board === key);
    if (key === 'decision') list.sort((a, b) => new Date(a.recommendation.issued_at) - new Date(b.recommendation.issued_at));
    else list.sort(byCriticality);
    const items = list.slice(0, BOARD_NAMES).map(r => {
      const q = progress.get(r.id) || null;
      const item = { id: r.id, name: r.name, tier: tierOf(r), status: r.status, remains: r.recommendation ? r.recommendation.residual_rating : null,
        progress: q && q.percent != null && ['supplier', 'firm_review'].includes(key) ? q.percent : null, due: null, note: '' };
      if (key === 'supplier' && q && q.dueAt) item.due = ymdOf(q.dueAt, m.tz);
      if (key === 'firm_review' && r.approval && r.approval.pending === 'information_requested') item.note = 'answering your question';
      if (key === 'decision') {
        item.recommendationId = Number(r.recommendation.recommendation_id);
        item.days = Math.max(0, daysBetween(ymdOf(r.recommendation.issued_at, m.tz), m.today));
      }
      if (key === 'decided' && r.approval) item.note = r.approval.label || '';
      return item;
    });
    return { key, label: labels[key], count: list.length, items, more: Math.max(0, list.length - BOARD_NAMES) };
  });
}

function riskMapOf(m) {
  const cells = {};
  const placed = [];
  for (const r of m.current) {
    const remains = r.recommendation && r.recommendation.residual_rating;
    if (!r.current_tier || !remains) continue;
    const k = `${r.current_tier}:${remains}`;
    if (!cells[k]) cells[k] = { count: 0, names: [] };
    cells[k].count += 1;
    cells[k].names.push(r.name);
    placed.push(r);
  }
  const act = placed.filter(r => charts.zoneOf(r.current_tier, r.recommendation.residual_rating) === 'act').sort(byCriticality);
  return { cells, placed: placed.length, waiting: m.current.length - placed.length, act: act.map(r => ({ id: r.id, name: r.name })) };
}

function contractWarnings(m, items, horizon) {
  const end = ymdPlus(m.today, horizon);
  const seen = new Set();
  return items.filter(i => i.type === 'contract' && i.note && i.date >= m.today && i.date <= end)
    .filter(i => (seen.has(i.row.id) ? false : seen.add(i.row.id)))
    .map(i => ({ id: i.row.id, name: i.row.name, date: i.date, days: daysBetween(m.today, i.date) }));
}

function contractSentence(list, day) {
  if (!list.length) return null;
  const title = list.length === 1 ? 'A contract ends before its review is finished' : `${countWord(list.length)} contracts end before their review is finished`;
  const sameDate = list.every(x => x.date === list[0].date);
  const when = d => `${day(d.date)}, in ${d.days} day${d.days === 1 ? '' : 's'}`;
  const text = sameDate
    ? `${listNames(list.map(x => x.name))} ${list.length === 1 ? 'ends' : 'end'} on ${when(list[0])}. ${list.length === 1 ? 'Its review is' : 'Their reviews are'} still open.`
    : `${list.slice(0, 3).map(x => `${x.name} ends on ${when(x)}`).join('; ')}${list.length > 3 ? `; and ${list.length - 3} more` : ''}. ${list.length === 1 ? 'Its review is' : 'Their reviews are'} still open.`;
  return { title, text };
}

function needsAttention(m, items, progress, day) {
  const out = [];
  const contracts = contractWarnings(m, items, CONTRACT_WARN_DAYS);
  const cs = contractSentence(contracts, day);
  if (cs) out.push({ key: 'contracts', tone: 'problem', ...cs, link: 'coming-up', linkText: 'See dates' });
  const qEnd = ymdPlus(m.today, QUESTIONNAIRE_WARN_DAYS);
  const unstarted = m.current.filter(r => ['critical', 'high'].includes(r.current_tier) && r.board === 'supplier').map(r => {
    const q = progress.get(r.id);
    const due = q && q.dueAt ? ymdOf(q.dueAt, m.tz) : null;
    return q && q.status === 'sent' && Number(q.percent || 0) === 0 && due && due >= m.today && due <= qEnd ? { r, due } : null;
  }).filter(Boolean).sort((a, b) => (a.due < b.due ? -1 : 1));
  if (unstarted.length) {
    const one = unstarted.length === 1;
    const first = unstarted[0];
    out.push({ key: 'questionnaire', tone: 'attention',
      title: one ? `Your ${charts.CRITICALITY_LABELS[first.r.current_tier]} supplier has not started its questionnaire` : `${countWord(unstarted.length)} Critical or High suppliers have not started their questionnaires`,
      text: one ? `${first.r.name} has ${daysBetween(m.today, first.due)} days left and 0% answered.`
        : `${listNames(unstarted.map(x => x.r.name))}: 0% answered, due within ${QUESTIONNAIRE_WARN_DAYS} days.`,
      link: one ? `third-parties/${first.r.id}?tab=questionnaires` : 'third-parties?stage=supplier', linkText: 'Open' });
  }
  const waits = m.decisionsNeeded.map(r => ({ r, days: daysBetween(ymdOf(r.recommendation.issued_at, m.tz), m.today) }))
    .filter(x => x.days > DECISION_WAIT_DAYS).sort((a, b) => b.days - a.days);
  if (waits.length) {
    const one = waits.length === 1;
    out.push({ key: 'decision', tone: 'info',
      title: one ? `A decision has been waiting ${waits[0].days} days` : `${countWord(waits.length)} decisions have been waiting more than ${DECISION_WAIT_DAYS} days`,
      text: one ? `${waits[0].r.name}, recommendation issued ${day(ymdOf(waits[0].r.recommendation.issued_at, m.tz))}.` : `${listNames(waits.map(x => x.r.name))}.`,
      link: one ? `recommendations/${Number(waits[0].r.recommendation.recommendation_id)}` : 'needs-you', linkText: 'Review and decide' });
  }
  return out;
}

function groupForTimeline(items, colourOf, nameOf) {
  const groups = new Map();
  for (const i of items) {
    const k = `${i.date}|${i.type}|${i.conditional ? 1 : 0}|${i.type === 'condition' ? i.row.id : ''}`;
    if (!groups.has(k)) groups.set(k, { date: i.date, type: i.type, conditional: !!i.conditional, items: [] });
    groups.get(k).items.push(i);
  }
  return [...groups.values()].map(g => {
    const names = [...new Set(g.items.map(i => i.row.name))];
    const many = g.items.length > 1;
    const what = g.type === 'questionnaire' ? (many ? 'questionnaires due' : 'questionnaire due')
      : g.type === 'contract' ? (many ? 'contracts end' : 'contract ends')
        : g.type === 'condition' ? (many ? 'conditions due' : 'condition due')
          : g.items.every(i => i.what === 'Approval ends') ? (many ? 'approvals end' : 'approval ends') : (many ? 'reviews due' : 'review due');
    return { date: g.date, colour: colourOf(g.type), dashed: g.conditional, title: nameOf(names), what, conditional: g.conditional, type: g.type };
  });
}

async function progressFor(db, ws, ids) {
  if (!ids.length) return new Map();
  return await require('./questionnaire-progress').forThirdParties(db, ws, ids);
}

async function overview(db, ws, { tpf, base = '' }) {
  const m = await load(db, ws);
  const day = d => tpf.day(d);
  const short = d => tpf.day(d).replace(/ \d{4}$/, '');
  const pre = boardOf(m);
  const shownIds = pre.filter(c => ['supplier', 'firm_review'].includes(c.key)).flatMap(c => c.items.map(i => i.id));
  const urgentIds = m.current.filter(r => ['critical', 'high'].includes(r.current_tier) && r.board === 'supplier').map(r => r.id);
  const progress = await progressFor(db, ws, [...new Set([...shownIds, ...urgentIds])]);
  const items = datedItems(m);
  const end = ymdPlus(m.today, OVERVIEW_DAYS);
  const window = items.filter(i => i.date >= m.today && i.date <= end);
  const colour = t => TYPES.find(x => x.key === t).colour;
  const groups = groupForTimeline(window, colour, names => listNames(names, 2))
    .map(g => ({ ...g, sub: `${g.what}, ${short(g.date)}${g.conditional ? ', if you decide with conditions' : ''}` }));
  const tl = charts.timeline(groups, { today: m.today, days: OVERVIEW_DAYS, monthLabel: short });
  const crit = criticalityTable(m.current);
  const risk = riskMapOf(m);
  return {
    today: m.today, firmName: m.firmName, decisionsNeeded: m.decisionsNeeded, ownConditions: m.ownConditions, proofPending: m.proofPending,
    criticality: crit,
    donut: charts.donut(crit.rows.map(r => ({ label: r.label, count: r.total, colour: r.colour })), { centre: String(crit.total), sub: crit.total === 1 ? 'third party' : 'third parties', label: 'Third parties by criticality' }),
    findings: findingsBySeverity(m, base),
    board: boardOf(m, progress),
    risk, riskSvg: charts.riskMap(risk.cells, { href: (t, r) => `${base}/third-parties?tier=${t}&risk=${r}` }),
    attention: needsAttention(m, items, progress, day),
    timeline: { svg: tl.svg, count: window.length, hidden: tl.total - tl.labelled, groups: groups.length, types: [...new Set(window.map(i => i.type))] },
    counts: menuCounts(m, items),
  };
}

function comingEnd(today) {
  const d = new Date(Date.parse(`${today.slice(0, 7)}-01T00:00:00Z`));
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + COMING_MONTHS, 0)).toISOString().slice(0, 10);
}

function menuCounts(m, items) {
  const end = comingEnd(m.today);
  return {
    needs: m.decisionsNeeded.length + m.ownConditions.length,
    parties: m.current.length,
    comingUp: (items || datedItems(m)).filter(i => i.date <= end).length,
    requests: m.requests.filter(r => r.status === 'submitted').length,
  };
}

async function shell(db, ws, user, { counts = null } = {}) {
  const firm = ws.firm_id ? await require('./vendor-portal').firmBrand(db, ws.firm_id).catch(() => null) : null;
  const brand = await require('./client-brand').forWorkspace(db, ws.id).catch(() => null);
  const lead = ws.lead_consultant_id ? await db.prepare('SELECT name, email FROM users WHERE id = ?').get(ws.lead_consultant_id) : null;
  const shades = require('./vendor-portal').brandShades(firm && firm.colour);
  let menu = counts;
  if (!menu) menu = menuCounts(await load(db, ws));
  const firmName = (firm && firm.name) || await clientView.firmNameFor(db, ws);
  return {
    clientName: (brand && brand.name) || ws.brand_display_name || ws.client_name || 'Client',
    clientLogo: brand && brand.logo ? brand.logo : null,
    firm: { name: firmName, logo: firm ? firm.logo : null, logoOnDark: firm ? !!firm.logoOnDark : false },
    accent: { base: shades.base, ink: shades.ink, text: shades.text },
    lead: lead && (lead.name || lead.email) ? { name: lead.name || lead.email, email: lead.email || null } : null,
    counts: menu,
    userName: user ? user.name || user.email : '',
  };
}

async function needsYou(db, ws, user) {
  const m = await load(db, ws);
  const tz = m.tz;
  const decisions = m.decisionsNeeded.map(r => ({ row: r, days: Math.max(0, daysBetween(ymdOf(r.recommendation.issued_at, tz), m.today)),
    issued: ymdOf(r.recommendation.issued_at, tz) }));
  const recIds = decisions.map(d => Number(d.row.recommendation.recommendation_id));
  const extra = recIds.length ? await db.prepare(`SELECT r.id, r.outcome, a.type,
      (SELECT COUNT(*)::int FROM tp_findings f WHERE f.workspace_id = r.workspace_id AND f.assessment_id = r.assessment_id) AS findings,
      (SELECT COUNT(*)::int FROM tp_conditions c WHERE c.workspace_id = r.workspace_id AND c.recommendation_id = r.id) AS conditions
    FROM tp_recommendations r JOIN tp_assessments a ON a.workspace_id = r.workspace_id AND a.id = r.assessment_id
    WHERE r.workspace_id = ? AND r.id IN (${recIds.map(() => '?').join(',')})`).all(ws.id, ...recIds) : [];
  const D = require('./decisions');
  for (const d of decisions) {
    const x = extra.find(e => Number(e.id) === Number(d.row.recommendation.recommendation_id)) || {};
    d.outcomeLabel = x.outcome ? D.outcomeLabel(x.type, x.outcome) : '';
    d.findings = Number(x.findings) || 0;
    d.conditions = Number(x.conditions) || 0;
    d.type = x.type === 'reassessment' ? 'reassessment' : 'onboarding';
  }
  const pendingConditions = m.conditionRows.filter(c => !c.decision_outcome && c.assessment_status === 'recommendation_issued' && c.owner === 'client');
  const since = ymdPlus(m.today, -DONE_DAYS);
  const done = await db.prepare(`SELECT * FROM (
      SELECT 'decision' AS kind, d.decided_at AS at, u.name AS who, t.name AS party, t.id AS third_party_id, d.recommendation_id AS ref, d.outcome AS detail, a.type AS atype
        FROM tp_client_decisions d JOIN tp_assessments a ON a.workspace_id = d.workspace_id AND a.id = d.assessment_id
        JOIN tp_third_parties t ON t.workspace_id = a.workspace_id AND t.id = a.third_party_id LEFT JOIN users u ON u.id = d.decided_by
        WHERE d.workspace_id = ? AND d.decided_at >= ?::date
      UNION ALL
      SELECT 'evidence', p.submitted_at, u.name, t.name, t.id, c.recommendation_id, c.position::text, NULL
        FROM tp_condition_proofs p JOIN tp_conditions c ON c.workspace_id = p.workspace_id AND c.id = p.condition_id
        JOIN tp_recommendations r ON r.workspace_id = c.workspace_id AND r.id = c.recommendation_id
        JOIN tp_assessments a ON a.workspace_id = r.workspace_id AND a.id = r.assessment_id
        JOIN tp_third_parties t ON t.workspace_id = a.workspace_id AND t.id = a.third_party_id LEFT JOIN users u ON u.id = p.submitted_by
        WHERE p.workspace_id = ? AND p.submitted_by_kind = 'client' AND p.submitted_at >= ?::date
      UNION ALL
      SELECT 'request', q.requested_at, u.name, q.name, q.third_party_id, q.id, q.kind, NULL
        FROM tp_client_requests q LEFT JOIN users u ON u.id = q.requested_by
        WHERE q.workspace_id = ? AND q.requested_at >= ?::date
    ) x ORDER BY at DESC LIMIT ${DONE_LIMIT}`).all(ws.id, since, ws.id, since, ws.id, since);
  for (const d of done) {
    d.outcomeLabel = d.kind === 'decision' ? D.outcomeLabel(d.atype, d.detail) || '' : '';
  }
  return { today: m.today, firmName: m.firmName, decisions, ownConditions: m.ownConditions, proofPending: m.proofPending,
    pendingConditions: pendingConditions.map(c => ({ ...c, party: (m.rows.find(r => r.id === Number(c.third_party_id)) || {}).name })),
    done, counts: menuCounts(m) };
}

function monthsFrom(today, n, label) {
  const out = [];
  const base = new Date(Date.parse(`${today.slice(0, 7)}-01T00:00:00Z`));
  for (let i = 0; i < n; i += 1) {
    const d = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + i, 1));
    const key = d.toISOString().slice(0, 7);
    out.push({ key, label: label(d, i), parts: {}, total: 0 });
  }
  return out;
}

function parseComing(q = {}) {
  const str = v => String(v == null ? '' : v);
  return {
    month: /^\d{4}-\d{2}$/.test(str(q.month)) ? str(q.month) : '',
    type: TYPE_KEYS.includes(str(q.type)) ? str(q.type) : '',
    who: ['you', 'supplier', 'firm'].includes(str(q.who)) ? str(q.who) : '',
    range: ['7m', '90d', 'all'].includes(str(q.range)) ? str(q.range) : '7m',
    page: Math.max(1, Math.min(1000, Number.parseInt(q.page, 10) || 1)),
  };
}

async function comingUp(db, ws, query, { tpf, self = '' }) {
  const m = await load(db, ws);
  const f = parseComing(query);
  const items = datedItems(m);
  const monthName = (d, i) => d.toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' }) + (i > 0 && d.getUTCMonth() === 0 ? ` ${d.getUTCFullYear()}` : '');
  const months = monthsFrom(m.today, COMING_MONTHS, monthName);
  for (const i of items) {
    if (i.date < m.today) continue;
    const mo = months.find(x => x.key === monthKey(i.date));
    if (!mo) continue;
    mo.parts[i.type] = (mo.parts[i.type] || 0) + 1;
    mo.total += 1;
  }
  const windowEnd = f.range === '90d' ? ymdPlus(m.today, OVERVIEW_DAYS) : f.range === '7m' ? comingEnd(m.today) : '9999-12-31';
  const overdue = items.filter(i => i.date < m.today);
  let list = items.filter(i => i.date <= windowEnd);
  if (f.month) list = list.filter(i => monthKey(i.date) === f.month && i.date >= m.today);
  if (f.type) list = list.filter(i => i.type === f.type);
  if (f.who) list = list.filter(i => i.who === f.who);
  const pages = Math.max(1, Math.ceil(list.length / LIST_PAGE));
  const page = Math.min(f.page, pages);
  const rows = list.slice((page - 1) * LIST_PAGE, page * LIST_PAGE).map(i => ({ ...i, days: daysBetween(m.today, i.date) }));
  const qIds = [...new Set(rows.filter(i => i.type === 'questionnaire' && i.primary).map(i => i.row.id))];
  const progress = await progressFor(db, ws, qIds);
  for (const r of rows) {
    if (r.type !== 'questionnaire' || !r.primary) continue;
    const q = progress.get(r.row.id);
    if (q && q.percent != null) r.note = q.status === 'sent' ? 'not started' : `${q.percent}% answered${q.percent === 100 ? ', not submitted' : ''}`;
  }
  const busiest = months.reduce((b, x) => (x.total > (b ? b.total : 0) ? x : b), null);
  const warnings = contractWarnings(m, items, CONTRACT_WARN_DAYS);
  return {
    today: m.today, firmName: m.firmName, filters: { ...f, page }, months, types: TYPES,
    chart: charts.monthBars(months, TYPES, { selected: f.month, href: mo => `${self}?month=${mo.key}` }),
    total: months.reduce((s, x) => s + x.total, 0), busiest: busiest ? busiest.label : null,
    warning: contractSentence(warnings, d => tpf.day(d)),
    overdue: overdue.length, rows, count: list.length, page, pages, pageSize: LIST_PAGE, counts: menuCounts(m, items),
  };
}

const FINDING_STATUSES = ['open', 'closed', 'all'];

function parseFindings(q = {}) {
  const severity = TIER_KEYS.includes(String(q.severity || '')) && q.severity !== 'none' ? String(q.severity) : '';
  const status = FINDING_STATUSES.includes(String(q.status || '')) ? String(q.status) : 'open';
  const tp = /^\d+$/.test(String(q.tp || '')) ? Number(q.tp) : null;
  const page = Math.max(1, Number.parseInt(q.page, 10) || 1);
  return { severity, status, tp, page };
}

async function findingsPage(db, ws, query, { self = '', base = '' } = {}) {
  const m = await load(db, ws);
  const items = datedItems(m);
  const f = parseFindings(query);
  const current = new Map(m.current.map(r => [Number(r.id), r]));
  const all = (await db.prepare(`SELECT f.id, f.severity, f.title, f.description, f.status, f.created_at, f.after_recommendation_id, a.third_party_id
    FROM tp_findings f JOIN tp_assessments a ON a.workspace_id = f.workspace_id AND a.id = f.assessment_id
    WHERE f.workspace_id = ? AND a.status <> 'cancelled'
      AND (
        EXISTS (SELECT 1 FROM tp_recommendations r WHERE r.workspace_id = a.workspace_id AND r.assessment_id = a.id AND r.issued_at IS NOT NULL)
        OR EXISTS (SELECT 1 FROM tp_issues i WHERE i.workspace_id = f.workspace_id AND i.finding_id = f.id AND i.status <> 'withdrawn')
      )
    ORDER BY CASE f.status WHEN 'open' THEN 0 ELSE 1 END,
      CASE f.severity WHEN 'critical' THEN 1 WHEN 'high' THEN 2 WHEN 'medium' THEN 3 ELSE 4 END, f.created_at DESC, f.id DESC`).all(ws.id))
    .filter(x => current.has(Number(x.third_party_id)));
  const parties = [...new Set(all.map(x => Number(x.third_party_id)))].map(id => current.get(id))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  const tp = f.tp && current.has(f.tp) ? f.tp : null;
  const scoped = all.filter(x => (f.status === 'all' || (f.status === 'open' ? x.status === 'open' : x.status !== 'open'))
    && (!tp || Number(x.third_party_id) === tp));
  const qs = over => { const p = new URLSearchParams(); const v = { severity: f.severity, status: f.status === 'open' ? '' : f.status, tp: tp || '', ...over };
    for (const [k, x] of Object.entries(v)) if (x) p.set(k, x); const s = p.toString(); return s ? `?${s}` : ''; };
  const bars = ['critical', 'high', 'medium', 'low'].map(k => {
    const count = scoped.filter(x => x.severity === k).length;
    return { key: k, label: charts.CRITICALITY_LABELS[k], colour: charts.COLOURS[k], count, href: count ? `${self}${qs({ severity: k })}` : null };
  });
  const list = f.severity ? scoped.filter(x => x.severity === f.severity) : scoped;
  const pages = Math.max(1, Math.ceil(list.length / LIST_PAGE));
  const page = Math.min(f.page, pages);
  const clamp = v => { const t = String(v || '').replace(/\s+/g, ' ').trim(); return t.length > 180 ? `${t.slice(0, 177).replace(/\s+\S*$/, '')}...` : t; };
  const rows = list.slice((page - 1) * LIST_PAGE, page * LIST_PAGE).map(x => {
    const party = current.get(Number(x.third_party_id));
    return { id: Number(x.id), severity: x.severity, title: x.title, summary: clamp(x.description), status: x.status, created_at: x.created_at,
      after: !!x.after_recommendation_id, party: { id: party.id, name: party.name, tier: party.current_tier || null },
      href: `${base}/third-parties/${Number(party.id)}?tab=issues#issue-${Number(x.id)}` };
  });
  return {
    firmName: m.firmName, filters: { ...f, tp, page }, parties, rows, count: list.length, page, pages, pageSize: LIST_PAGE,
    total: scoped.length, chart: charts.hbars(bars, { labelWidth: 70, width: 290, barMax: 170, label: 'Findings by severity' }), qs,
    counts: menuCounts(m, items),
  };
}

async function reports(db, ws, { tpf }) {
  const m = await load(db, ws);
  const high = m.current.filter(r => ['critical', 'high'].includes(r.current_tier));
  const coverageKey = r => (r.board === 'decided' ? 'decided' : r.board === 'decision' ? 'waiting' : r.board === 'not_started' ? 'not_started' : 'review');
  const coverage = TIER_KEYS.map(k => {
    const list = m.current.filter(r => tierOf(r) === k);
    const parts = COVERAGE.map(c => ({ ...c, count: list.filter(r => coverageKey(r) === c.key).length }));
    return { key: k, label: charts.CRITICALITY_LABELS[k], colour: charts.COLOURS[k], total: list.length,
      decided: parts[0].count, bar: charts.segments(parts) };
  });
  const dueRows = m.current.map(r => ({ r, due: clientView.reviewDue(r, m.today) }))
    .filter(x => x.due && ['overdue', 'due_today', 'due'].includes(x.due.key) && x.r.next_due_date)
    .sort((a, b) => (a.r.next_due_date < b.r.next_due_date ? -1 : 1));
  const recs = await db.prepare(`SELECT r.id, r.version, r.issued_at, t.id AS third_party_id, t.name FROM tp_recommendations r
    JOIN tp_assessments a ON a.workspace_id = r.workspace_id AND a.id = r.assessment_id
    JOIN tp_third_parties t ON t.workspace_id = a.workspace_id AND t.id = a.third_party_id
    WHERE r.workspace_id = ? AND r.status = 'issued' AND a.status <> 'cancelled' ORDER BY r.issued_at DESC, r.id DESC`).all(ws.id);
  const waiting = m.decisionsNeeded.map(r => ({ id: r.id, name: r.name, days: Math.max(0, daysBetween(ymdOf(r.recommendation.issued_at, m.tz), m.today)) }))
    .sort((a, b) => b.days - a.days);
  return {
    today: m.today, firmName: m.firmName,
    highDecided: high.filter(r => r.board === 'decided').length, highTotal: high.length,
    highOpen: high.filter(r => r.board !== 'decided').length,
    overdue: dueRows.filter(x => x.due.key === 'overdue').map(x => ({ id: x.r.id, name: x.r.name, date: x.r.next_due_date })),
    waiting, coverage, coverageTypes: COVERAGE,
    nextReviews: dueRows.slice(0, 8).map(x => ({ id: x.r.id, name: x.r.name, tier: tierOf(x.r), date: x.r.next_due_date, overdue: x.due.key === 'overdue' })),
    moreReviews: Math.max(0, dueRows.length - 8),
    recommendations: recs.map(r => ({ id: Number(r.id), version: r.version, issued: ymdOf(r.issued_at, m.tz), thirdPartyId: Number(r.third_party_id), name: r.name })),
    registerCount: m.current.length, counts: menuCounts(m),
    neverAssessed: m.current.filter(r => r.board === 'not_started' && !r.last_assessment_date).length,
    assessedBefore: m.current.filter(r => r.board === 'not_started' && !!r.last_assessment_date).length,
  };
}

function parseRequests(q = {}) {
  const str = v => String(v == null ? '' : v);
  return {
    kind: ['new_supplier', 'reassessment'].includes(str(q.kind)) ? str(q.kind) : '',
    status: ['submitted', 'accepted', 'declined', 'withdrawn'].includes(str(q.status)) ? str(q.status) : '',
    page: Math.max(1, Math.min(1000, Number.parseInt(q.page, 10) || 1)),
  };
}

async function requestsPage(db, ws, query) {
  const m = await load(db, ws);
  const f = parseRequests(query);
  let list = m.requests;
  if (f.kind) list = list.filter(r => r.kind === f.kind);
  if (f.status) list = list.filter(r => r.status === f.status);
  const pages = Math.max(1, Math.ceil(list.length / LIST_PAGE));
  const page = Math.min(f.page, pages);
  const words = { submitted: 'waiting', accepted: 'accepted', declined: 'declined', withdrawn: 'withdrawn' };
  const summary = Object.keys(words).map(k => [k, m.requests.filter(r => r.status === k).length]).filter(x => x[1]).map(([k, n]) => `${n} ${words[k]}`).join(' · ');
  return { filters: { ...f, page }, rows: list.slice((page - 1) * LIST_PAGE, page * LIST_PAGE), total: list.length, all: m.requests.length, summary,
    waiting: m.requests.filter(r => r.status === 'submitted').length, page, pages, counts: menuCounts(m) };
}

function thirdPartiesCharts(m, base) {
  const crit = criticalityTable(m.current);
  const labels = clientView.boardLabels(m.firmName);
  const stages = clientView.BOARD.map(k => ({ key: k, label: labels[k], count: m.current.filter(r => r.board === k).length,
    colour: k === 'decision' ? '#ef6c00' : '#2a78d6' }));
  return {
    criticality: crit,
    donut: charts.donut(crit.rows.map(r => ({ label: r.label, count: r.total, colour: r.colour })), { centre: String(crit.total), sub: crit.total === 1 ? 'third party' : 'third parties', label: 'Third parties by criticality' }),
    stages, stagesSvg: charts.hbars(stages, { labelWidth: 170, width: 420, barMax: 190, href: s => `${base}?stage=${s.key}`, label: 'Where they stand' }),
  };
}

async function thirdPartiesPage(db, ws, query, user) {
  const home = await clientView.home(db, ws, query, user, { questionnaires: true });
  const m = await load(db, ws);
  const items = datedItems(m);
  const next = new Map();
  for (const i of items) {
    if (i.date < m.today || i.conditional) continue;
    if (!next.has(i.row.id)) next.set(i.row.id, []);
    next.get(i.row.id).push(i);
  }
  return { home, m, next, labels: clientView.boardLabels(m.firmName), counts: menuCounts(m, items) };
}

async function lookAfter(db, ws, user) {
  if (!user) return { reviews: [], owned: [] };
  const m = await load(db, ws);
  const decides = await db.prepare(`SELECT DISTINCT a.third_party_id FROM tp_assessments a
    WHERE a.workspace_id = ? AND a.client_decision_owner_id = ? AND a.status NOT IN ('completed', 'cancelled')`).all(ws.id, user.id);
  const ids = new Set(decides.map(x => Number(x.third_party_id)));
  const labels = clientView.boardLabels(m.firmName);
  const rows = m.current.filter(r => ids.has(r.id) || Number(r.client_owner_user_id) === Number(user.id)).sort(byCriticality).map(r => ({
    id: r.id, name: r.name, tier: tierOf(r),
    part: [ids.has(r.id) ? 'Decision owner' : null, Number(r.client_owner_user_id) === Number(user.id) ? 'Owner' : null].filter(Boolean).join(', '),
    stage: labels[r.board] || '', recommendationId: r.board === 'decision' ? Number(r.recommendation.recommendation_id) : null,
    days: r.board === 'decision' ? Math.max(0, daysBetween(ymdOf(r.recommendation.issued_at, m.tz), m.today)) : null,
  }));
  return { rows, counts: menuCounts(m) };
}

function reviewSteps(a, extra = {}) {
  if (!a) return null;
  const order = ['scoping', 'tier_confirmed', 'recommendation_draft', 'recommendation_issued', 'information_requested', 'completed'];
  const at = order.indexOf(a.status);
  const done = {
    requested: true,
    criticality: !!a.confirmed_at,
    questionnaire: !!extra.submittedAt || at >= order.indexOf('recommendation_draft'),
    recommendation: !!extra.issuedAt,
    decision: !!extra.decidedAt,
  };
  const steps = [
    { key: 'requested', label: 'Requested', date: a.created_at },
    { key: 'criticality', label: 'Criticality set', date: a.confirmed_at },
    { key: 'questionnaire', label: 'Questionnaire', date: extra.submittedAt || null },
    { key: 'recommendation', label: 'Recommendation', date: extra.issuedAt || null },
    { key: 'decision', label: 'Your decision', date: extra.decidedAt || null },
    { key: 'end', label: a.type === 'onboarding' ? 'In use' : 'Decided', date: null },
  ];
  let current = steps.findIndex(s => s.key !== 'end' && !done[s.key]);
  if (a.status === 'completed') current = -1;
  return steps.map((s, i) => ({ ...s, state: current === -1 ? (s.key === 'end' && extra.endDone ? 'done' : s.key === 'end' ? 'todo' : 'done') : i < current ? 'done' : i === current ? 'current' : 'todo' }));
}

async function partyExtras(db, ws, party) {
  const t = party.thirdParty;
  const tz = workspaceTimeZone(ws);
  const open = party.approval && party.approval.openAssessment ? party.approval.openAssessment : null;
  const latestAid = open ? Number(open.id) : party.latest ? Number(party.latest.assessment_id) : null;
  const a = latestAid ? await db.prepare(`SELECT a.id, a.type, a.status, a.created_at, a.confirmed_at FROM tp_assessments a
    WHERE a.workspace_id = ? AND a.id = ?`).get(ws.id, latestAid) : null;
  const qs = latestAid ? await db.prepare(`SELECT q.id, q.kind, q.status, q.template->>'name' AS title, q.submitted_at, q.not_returned, q.vendor_question_count,
      (SELECT MIN(r.created_at) FROM tp_vendor_requests r WHERE r.workspace_id = q.workspace_id AND r.questionnaire_id = q.id) AS sent_at,
      (SELECT r.expires_at FROM tp_vendor_requests r WHERE r.workspace_id = q.workspace_id AND r.questionnaire_id = q.id ORDER BY r.created_at DESC, r.id DESC LIMIT 1) AS expires_at
    FROM tp_questionnaires q WHERE q.workspace_id = ? AND q.assessment_id = ? AND (q.kind = 'primary' OR q.status <> 'draft') ORDER BY q.kind = 'primary' DESC, q.id`).all(ws.id, latestAid) : [];
  const questionnaires = [];
  for (const q of qs) {
    let answered = null;
    let total = null;
    if (q.kind === 'primary' && party.questionnaire && Number(party.questionnaire.assessmentId) === latestAid) {
      answered = party.questionnaire.answered;
      total = party.questionnaire.total;
    } else if (q.status !== 'draft') {
      try {
        const c = (await require('./vendor-answers').progressDetail(db, { workspaceId: Number(ws.id), questionnaireId: Number(q.id) })).counts;
        answered = c.answered;
        total = c.total;
      } catch (_) {
        total = Number(q.vendor_question_count) || null;
      }
    }
    const submitted = ymdOf(q.submitted_at, tz);
    const state = q.status === 'draft' ? 'Not sent yet' : q.not_returned ? 'Not returned' : submitted ? `Submitted ${submitted}` : q.status === 'closed' ? 'Closed' : answered ? 'Being answered' : 'Sent, not started';
    questionnaires.push({ id: Number(q.id), kind: q.kind, title: q.kind === 'primary' ? 'Security questionnaire' : (String(q.title || '').trim() || 'Questionnaire'),
      status: q.status, state, submitted, sent: ymdOf(q.sent_at, tz), due: !submitted && ['sent', 'in_progress'].includes(q.status) ? ymdOf(q.expires_at, tz) : null,
      answered, total, percent: total ? Math.round(100 * (answered || 0) / total) : null });
  }
  const primary = questionnaires.find(q => q.kind === 'primary');
  const latestRec = party.reviews.find(r => Number(r.assessment_id) === latestAid) || null;
  const steps = reviewSteps(a, { submittedAt: primary && primary.submitted ? primary.submitted : null,
    issuedAt: latestRec ? latestRec.issued_at : null, decidedAt: latestRec && latestRec.decision_outcome && latestRec.decision_outcome !== 'request_more_information' ? latestRec.decided_at : null,
    endDone: a && a.status === 'completed' });
  const today = party.today;
  const services = await db.prepare(`SELECT s.id, s.contract_end::text AS contract_end FROM tp_services s WHERE s.workspace_id = ? AND s.third_party_id = ?`).all(ws.id, t.id);
  const ends = services.map(s => s.contract_end).filter(Boolean).sort();
  const contractEnd = ends.find(d => d >= today) || ends[ends.length - 1] || null;
  const sc = party.scoping;
  const pick = id => (sc ? [...sc.criticality, ...sc.context].find(r => r.id === id) : null);
  const dataRow = pick('data_handled');
  const accessRow = pick('system_access');
  const finals = party.reviews.filter(r => r.decision_outcome && r.decision_outcome !== 'request_more_information');
  const replaced = new Map();
  for (const r of finals) {
    const later = finals.filter(x => Number(x.version) > Number(r.version) && Number(x.assessment_id) === Number(r.assessment_id))
      .sort((x, y) => Number(x.version) - Number(y.version))[0];
    if (later) replaced.set(Number(r.recommendation_id), Number(later.version));
  }
  const findings = ['critical', 'high', 'medium', 'low'].map(k => {
    const open = party.issues.filter(i => i.status === 'open' && i.severity === k);
    return { key: k, label: charts.CRITICALITY_LABELS[k], colour: charts.COLOURS[k], count: open.length,
      href: open.length ? `?tab=issues#issue-${Number(open[0].id)}` : null };
  });
  const live = party.liveConditions;
  const met = live.filter(c => ['verified', 'waived'].includes(c.status)).length;
  const typeLabel = a ? await require('./assessments').typeLabelFor(db, ws.id, t, { id: Number(a.id), type: a.type, third_party_id: t.id, created_at: a.created_at }) : null;
  return {
    assessment: a, typeLabel, steps, questionnaires, contractEnd,
    data: dataRow ? dataRow.answer : null, access: accessRow ? accessRow.answer : null,
    replaced,
    findings, findingsSvg: charts.hbars(findings, { labelWidth: 70, width: 260, barMax: 120, label: 'Findings by severity' }),
    findingsOpen: party.issues.filter(i => i.status === 'open').length, findingsClosed: party.issues.filter(i => i.status !== 'open').length,
    conditionsMet: met, conditionsTotal: live.length,
    conditionsSvg: charts.donut([{ label: 'Met', count: met, colour: '#2e9d4e' }, { label: 'Not met yet', count: live.length - met, colour: '#d9dde1' }],
      { total: live.length, centre: `${met}/${live.length}`, sub: 'met', size: 140, label: 'Conditions met' }),
    riskSvg: charts.riskScale(t.current_tier, party.latest ? party.latest.residual_rating : null, { width: 320 }),
  };
}


function sections(base, id, c) {
  const self = `${base}/third-parties/${Number(id)}`;
  return [
    { key: 'overview', label: 'Overview', href: self },
    c.latest ? { key: 'recommendation', label: 'Recommendation', href: `${base}/recommendations/${Number(c.latest.id)}`, count: `v${c.latest.version}` } : null,
    { key: 'issues', label: 'Findings', href: `${self}?tab=issues`, count: c.findings || '' },
    { key: 'conditions', label: 'Conditions', href: `${self}?tab=conditions`, count: c.conditions || '' },
    { key: 'questionnaires', label: 'Questionnaires', href: `${self}?tab=questionnaires`, count: c.questionnaires || '' },
    { key: 'documents', label: 'Documents', href: `${self}?tab=documents`, count: c.documents || '' },
    { key: 'scoping', label: 'Scoping', href: `${self}?tab=scoping` },
    { key: 'contracts', label: 'Contracts', href: `${self}?tab=contracts` },
    { key: 'reviews', label: 'History', href: `${self}?tab=reviews`, count: c.reviews || '' },
  ].filter(Boolean);
}

async function partyMenu(db, ws, thirdPartyId, base) {
  const id = Number(thirdPartyId);
  const recs = await db.prepare(`SELECT r.id, r.version, r.status, r.assessment_id FROM tp_recommendations r JOIN tp_assessments a ON a.workspace_id = r.workspace_id AND a.id = r.assessment_id
    WHERE r.workspace_id = ? AND a.third_party_id = ? AND r.issued_at IS NOT NULL AND a.status <> 'cancelled' ORDER BY (r.status = 'issued') DESC, r.issued_at DESC, r.id DESC`).all(ws.id, id);
  const latest = recs.find(r => r.status === 'issued') || recs[0] || null;
  const aids = [...new Set(recs.map(r => Number(r.assessment_id)))];
  const inList = aids.map(() => '?').join(',');
  const findings = (await db.prepare(`SELECT COUNT(*)::int AS n FROM tp_findings f
    JOIN tp_assessments a ON a.workspace_id = f.workspace_id AND a.id = f.assessment_id
    WHERE f.workspace_id = ? AND a.third_party_id = ? AND a.status <> 'cancelled'
      AND (
        EXISTS (SELECT 1 FROM tp_recommendations r WHERE r.workspace_id = a.workspace_id AND r.assessment_id = a.id AND r.issued_at IS NOT NULL)
        OR EXISTS (SELECT 1 FROM tp_issues i WHERE i.workspace_id = f.workspace_id AND i.finding_id = f.id AND i.status <> 'withdrawn')
      )`).get(ws.id, id)).n;
  const evidence = aids.length ? (await db.prepare(`SELECT COUNT(*)::int AS n FROM tp_evidence WHERE workspace_id = ? AND released_to_client AND assessment_id IN (${inList})`).get(ws.id, ...aids)).n : 0;
  const conditions = latest ? (await db.prepare('SELECT COUNT(*)::int AS n FROM tp_conditions WHERE workspace_id = ? AND recommendation_id = ?').get(ws.id, latest.id)).n : 0;
  const open = await db.prepare(`SELECT a.id FROM tp_assessments a WHERE a.workspace_id = ? AND a.third_party_id = ? AND a.status NOT IN ('completed', 'cancelled')
    ORDER BY a.created_at DESC, a.id DESC LIMIT 1`).get(ws.id, id);
  const qAid = open ? Number(open.id) : latest ? Number(latest.assessment_id) : null;
  const questionnaires = qAid ? (await db.prepare(`SELECT COUNT(*)::int AS n FROM tp_questionnaires WHERE workspace_id = ? AND assessment_id = ? AND (kind = 'primary' OR status <> 'draft')`).get(ws.id, qAid)).n : 0;
  const docs = await require('./party-documents').forClient(db, ws, id, todayFor(ws));
  return sections(base, id, { latest, findings, conditions, questionnaires, documents: evidence + docs.length, reviews: recs.length });
}

function likelyCriticality(model, answers) {
  const picked = answers && typeof answers === 'object' && !Array.isArray(answers) ? answers : {};
  try {
    const r = require('./criticality').scoreTier(model, picked);
    return { tier: r.tier, explanation: `${charts.CRITICALITY_LABELS[r.tier]} because you answered "${r.decidingAnswer.label}" to "${require('./client-wording').forClient(r.decidingQuestion.text)}"` };
  } catch (err) {
    if (err && err.code === 'unanswered') return { tier: null, message: 'Answer every question under How much it matters to see the likely criticality.' };
    return { tier: null, message: 'The likely criticality cannot be worked out from these answers. Your consultants set it.' };
  }
}

const CONDITION_STATES = Object.freeze([
  { key: 'met', label: 'Met', colour: '#2e9d4e' },
  { key: 'evidence', label: 'Evidence sent', colour: '#2a78d6' },
  { key: 'changes', label: 'Changes asked for', colour: '#eb6834' },
  { key: 'open', label: 'Open', colour: '#b8bec5' },
]);
const conditionState = c => (['verified', 'waived'].includes(c.status) ? 'met' : c.status === 'proof_submitted' ? 'evidence' : c.status === 'changes_requested' ? 'changes' : 'open');

function conditionsSummary(list, today, { owner = '', status = '' } = {}) {
  const parts = CONDITION_STATES.map(s => ({ ...s, count: list.filter(c => conditionState(c) === s.key).length }));
  const overdue = list.filter(c => c.due_date && c.due_date < today && !['verified', 'waived'].includes(c.status)).length;
  let rows = list.slice().sort((a, b) => String(a.due_date || '9999').localeCompare(String(b.due_date || '9999')) || a.position - b.position);
  if (owner) rows = rows.filter(c => c.owner === owner);
  if (status) rows = rows.filter(c => conditionState(c) === status);
  return { parts, total: list.length, met: parts[0].count, overdue, yours: list.filter(c => c.owner === 'client').length,
    bar: charts.segments(parts.map(p => ({ ...p, text: p.count ? `${p.count} ${p.key === 'changes' ? 'changes' : p.label.toLowerCase()}` : '', ink: p.key === 'open' }))), rows };
}

module.exports = {
  OVERVIEW_DAYS, COMING_MONTHS, CONTRACT_WARN_DAYS, QUESTIONNAIRE_WARN_DAYS, DECISION_WAIT_DAYS, BOARD_NAMES, LIST_PAGE, TYPES, COVERAGE, CONDITION_STATES,
  listNames, load, datedItems, assessmentOf, criticalityTable, findingsBySeverity, findingsPage, parseFindings, boardOf, riskMapOf, contractWarnings, contractSentence, needsAttention,
  menuCounts, shell, overview, needsYou, comingUp, parseComing, reports, requestsPage, parseRequests, thirdPartiesPage, thirdPartiesCharts,
  lookAfter, reviewSteps, partyExtras, conditionState, conditionsSummary, sections, partyMenu, likelyCriticality,
};
