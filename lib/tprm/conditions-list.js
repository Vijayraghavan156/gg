'use strict';

const access = require('./access');
const scope = require('./scope');
const format = require('./format');
const firmHome = require('./firm-home');
const conditions = require('./conditions');
const placement = require('./placement');
const { fold } = require('./text-fold');
const { todayFor, workspaceTimeZone } = require('../dates');

const PATH = '/tprm/conditions';
const PAGE_SIZE = 25;
const WITH_CONDITIONS = 'approve_with_conditions';
const MORE_INFO = 'request_more_information';
const STATES = Object.freeze(['open', 'sent', 'changes', 'met', 'waived']);
const STATE_LABELS = Object.freeze({ open: 'Open', sent: 'Evidence sent', changes: 'Changes asked for', met: 'Met', waived: 'Waived' });
const STATE_COLOURS = Object.freeze({ met: '#2e9d4e', sent: '#2a78d6', changes: '#ef6c00', open: '#b8bec5', waived: '#4b5158' });
const NOT_MET = Object.freeze(['open', 'sent', 'changes']);
const STATUS_OPTIONS = Object.freeze([['', 'Not met yet'], ['open', 'Open'], ['sent', 'Evidence sent'], ['changes', 'Changes asked for'],
  ['met', 'Met'], ['waived', 'Waived'], ['done', 'Met or waived'], ['all', 'Any state']]);
const OWNER_OPTIONS = Object.freeze([['', 'Client or supplier'], ['client', 'Client'], ['supplier', 'Supplier']]);
const DUE_OPTIONS = Object.freeze([['', 'Due: any time'], ['week', 'Due within 7 days'], ['month', 'Due within 30 days'],
  ['quarter', 'Due within 90 days'], ['later', 'Due after 90 days'], ['none', 'No due date']]);
const DUE_DAYS = Object.freeze({ week: 7, month: 30, quarter: 90 });
const SORTS = Object.freeze(['due', 'party', 'client', 'who', 'now']);
const OLD_SORTS = Object.freeze({ third_party: 'party', name: 'party' });
const SORT_LABELS = Object.freeze({
  due: ['due date, soonest first', 'due date, latest first'], party: ['third party, A to Z', 'third party, Z to A'],
  client: ['client, A to Z', 'client, Z to A'], who: ['who does it, client first', 'who does it, supplier first'],
  now: ['where it is, evidence to check first', 'where it is, waived first'],
});
const NOW_RANK = Object.freeze({ sent: 1, changes: 2, open: 3, met: 4, waived: 5 });
const MONTHS = 6;
const MONTH_COLOUR = '#4b5158';
const LATE_RULE = 'Late means past the due date and not met yet, in the client\'s time zone.';
const QUERY_KEYS = Object.freeze(['q', 'client', 'owner', 'status', 'due', 'late', 'lead', 'sort', 'dir', 'page']);

const plural = (n, one, many) => `${n} ${n === 1 ? one : (many || `${one}s`)}`;
const tierLabel = t => placement.TIER_LABELS[t] || 'Not set';
const short = (text, max) => { const t = String(text || '').replace(/\s+/g, ' ').trim(); return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t; };
const DAY = 24 * 3600 * 1000;
const dayNumber = ymd => Date.UTC(Number(ymd.slice(0, 4)), Number(ymd.slice(5, 7)) - 1, Number(ymd.slice(8, 10))) / DAY;
const addDays = (ymd, n) => new Date((dayNumber(ymd) + n) * DAY).toISOString().slice(0, 10);

function parseQuery(q = {}) {
  const pick = (v, list) => (list.includes(String(v)) ? String(v) : '');
  const sortRaw = String(q.sort == null ? '' : q.sort);
  return {
    q: String(q.q == null ? '' : q.q).replace(/\s+/g, ' ').trim().slice(0, 100),
    client: /^\d{1,12}$/.test(String(q.client || '')) ? String(Number(q.client)) : '',
    owner: pick(q.owner, ['client', 'supplier']),
    status: pick(q.status, STATUS_OPTIONS.map(o => o[0]).filter(Boolean)),
    due: pick(q.due, DUE_OPTIONS.map(o => o[0]).filter(Boolean)),
    late: String(q.late) === '1',
    lead: /^\d{1,12}$/.test(String(q.lead || '')) ? String(Number(q.lead)) : String(q.lead) === 'none' ? 'none' : '',
    sort: pick(sortRaw, SORTS) || OLD_SORTS[sortRaw] || '',
    dir: String(q.dir) === 'desc' ? 'desc' : 'asc',
    page: Math.max(1, Math.min(1000, Number.parseInt(q.page, 10) || 1)),
    act: /^\d{1,12}$/.test(String(q.act || '')) ? Number(q.act) : null,
  };
}

function queryString(f, over = {}) {
  const v = { ...f, ...over };
  const p = new URLSearchParams();
  for (const k of ['q', 'client', 'owner', 'status', 'due', 'lead']) if (v[k]) p.set(k, v[k]);
  if (v.late) p.set('late', '1');
  if (v.sort) p.set('sort', v.sort);
  if (v.sort && v.dir === 'desc') p.set('dir', 'desc');
  if (v.page && v.page > 1) p.set('page', String(v.page));
  if (v.act) p.set('act', String(v.act));
  const s = p.toString();
  return s ? `?${s}` : '';
}

const listUrl = (f, over = {}) => `${PATH}${queryString({ ...f, act: null }, over)}`;
const csvUrl = f => `${PATH}.csv${queryString({ ...f, page: 1, act: null })}`;

function backUrl(raw) {
  const b = String(raw == null ? '' : raw);
  if (!new RegExp(`^${PATH}(\\?[A-Za-z0-9_=&%.+*-]*)?$`).test(b)) return null;
  const qs = b.indexOf('?') >= 0 ? b.slice(b.indexOf('?') + 1) : '';
  const p = new URLSearchParams(qs);
  const kept = new URLSearchParams();
  for (const [k, v] of p) if (QUERY_KEYS.includes(k)) kept.set(k, v);
  const s = kept.toString();
  return `${PATH}${s ? `?${s}` : ''}`;
}

const ROW_SQL = `SELECT c.id, c.workspace_id, c.recommendation_id, c.position, c.description, c.owner, c.due_date::text AS due_date, c.status,
    c.verified_at, c.waived_at, c.waive_reason, c.waive_until::text AS waive_until, c.row_version,
    vu.name AS verified_by_name, wu.name AS waived_by_name, f.title AS finding_title,
    r.assessment_id, r.version, r.issued_at, a.third_party_id, a.type AS assessment_type, a.status AS assessment_status, a.lead_consultant_id, lu.name AS lead_name,
    a.client_decision_owner_id, ou.name AS owner_name, ou.email AS owner_email, ou.active AS owner_active,
    ou.email_notify AS owner_email_notify, ou.tprm_email_notify AS owner_tprm_email_notify,
    t.name AS third_party_name, t.current_tier, t.status AS third_party_status, d.id AS decision_id, d.outcome AS decision_outcome,
    p.id AS pending_proof_id, p.submitted_at AS pending_since, p.submitted_by AS pending_by, p.submitted_by_kind AS pending_kind,
    p.note AS pending_note, pu.name AS pending_by_name
  FROM tp_conditions c
  JOIN tp_recommendations r ON r.workspace_id = c.workspace_id AND r.id = c.recommendation_id AND r.status = 'issued'
  JOIN tp_assessments a ON a.workspace_id = r.workspace_id AND a.id = r.assessment_id
  JOIN tp_third_parties t ON t.workspace_id = a.workspace_id AND t.id = a.third_party_id
  LEFT JOIN tp_client_decisions d ON d.workspace_id = r.workspace_id AND d.recommendation_id = r.id
  LEFT JOIN tp_findings f ON f.workspace_id = c.workspace_id AND f.id = c.finding_id
  LEFT JOIN users vu ON vu.id = c.verified_by
  LEFT JOIN users wu ON wu.id = c.waived_by
  LEFT JOIN users lu ON lu.id = a.lead_consultant_id
  LEFT JOIN users ou ON ou.id = a.client_decision_owner_id
  LEFT JOIN tp_condition_proofs p ON p.workspace_id = c.workspace_id AND p.condition_id = c.id AND p.review_status = 'pending'
  LEFT JOIN users pu ON pu.id = p.submitted_by`;

async function loadRows(db, user, clientIds) {
  if (!clientIds.length) return [];
  const marks = clientIds.map(() => '?').join(',');
  const rows = await db.prepare(`${ROW_SQL}
    WHERE c.workspace_id IN (${marks})
      AND (d.id IS NULL OR d.outcome IN (?, ?) OR (d.outcome = 'reject' AND a.type = 'reassessment' AND t.status = 'exiting'))
    ORDER BY c.due_date NULLS LAST, c.id`).all(...clientIds, WITH_CONDITIONS, MORE_INFO);
  return await scope.keep(db, user, rows);
}

async function changesOf(db, rows) {
  const ids = rows.filter(r => r.status === 'changes_requested').map(r => Number(r.id));
  if (!ids.length) return new Map();
  const list = await db.prepare(`SELECT DISTINCT ON (p.condition_id) p.condition_id, p.reviewed_at, p.review_comment, ru.name AS reviewed_by_name
    FROM tp_condition_proofs p LEFT JOIN users ru ON ru.id = p.reviewed_by
    WHERE p.condition_id IN (${ids.map(() => '?').join(',')}) AND p.review_status = 'changes_requested'
    ORDER BY p.condition_id, p.id DESC`).all(...ids);
  return new Map(list.map(x => [Number(x.condition_id), x]));
}

async function linksOf(db, rows) {
  const ids = [...new Set(rows.filter(r => r.owner === 'vendor').map(r => Number(r.assessment_id)))];
  if (!ids.length) return new Map();
  const list = await db.prepare(`SELECT DISTINCT ON (l.assessment_id) l.assessment_id, l.recipient_name, l.created_at, l.expires_at
    FROM tp_condition_links l
    WHERE l.assessment_id IN (${ids.map(() => '?').join(',')}) AND l.status = 'active' AND l.expires_at > now()
    ORDER BY l.assessment_id, l.id DESC`).all(...ids);
  return new Map(list.map(x => [Number(x.assessment_id), x]));
}

async function proofFiles(db, workspaceId, proofId) {
  return await db.prepare(`SELECT id, original_name, size_bytes FROM tp_condition_proof_files
    WHERE workspace_id = ? AND proof_id = ? ORDER BY id`).all(Number(workspaceId), Number(proofId));
}

async function mainContact(db, workspaceId, thirdPartyId) {
  return await db.prepare(`SELECT name, email FROM tp_vendor_people WHERE workspace_id = ? AND third_party_id = ? AND status = 'active'
    AND role = 'main' ORDER BY id LIMIT 1`).get(Number(workspaceId), Number(thirdPartyId)) || null;
}

function stateKey(r, st) {
  if (r.status === 'verified') return 'met';
  if (st.status === 'waived') return 'waived';
  if (r.status === 'proof_submitted') return 'sent';
  if (r.status === 'changes_requested') return 'changes';
  return 'open';
}

function dueWords(r, today, met) {
  if (!r.due_date) return { text: 'No due date', late: false };
  const n = dayNumber(r.due_date) - dayNumber(today);
  if (met) return { text: '', late: false };
  if (n > 0) return { text: `${plural(n, 'day')} left`, late: false };
  if (n === 0) return { text: 'Due today', late: false };
  return { text: `${plural(-n, 'day')} late`, late: true };
}

function autoEmail(r, cfg, today, fmt) {
  if (r.owner !== 'client' || !['open', 'changes_requested'].includes(r.status) || !r.due_date) return '';
  if (!cfg || !cfg.enabled || !cfg.timing || !Number(cfg.timing.days) || (cfg.conditions && cfg.conditions.length)) return '';
  if (r.assessment_status !== 'completed' || !r.owner_name || !r.owner_email || Number(r.owner_active) === 0) return '';
  if (r.owner_email_notify === 'off' || r.owner_tprm_email_notify === 'off') return '';
  const days = Number(cfg.timing.days);
  const on = addDays(r.due_date, -days);
  if (on < today) return '';
  return `We email ${r.owner_name} automatically on ${fmt.short(on)}, ${plural(days, 'day')} before.`;
}

const ownerReachable = r => !!(r.owner_email && Number(r.owner_active) !== 0 && r.owner_email_notify !== 'off' && r.owner_tprm_email_notify !== 'off');

function remindable(r) {
  return r.inForce && r.canManage && ['open', 'changes_requested'].includes(r.status) && !!r.due_date && r.assessment_status === 'completed'
    && (r.owner === 'client' || (r.owner === 'vendor' && r.third_party_status !== 'exited' && !!r.link));
}

async function markRemind(db, rows) {
  const vendor = rows.filter(r => remindable(r) && r.owner === 'vendor');
  const reach = vendor.length ? await require('./messages').supplierReachable(db, vendor.map(r => r.recommendation_id)) : new Set();
  for (const r of rows) {
    r.canRemind = remindable(r) && (r.owner === 'client' ? ownerReachable(r) : reach.has(Number(r.recommendation_id)));
    r.remindTo = r.owner === 'client' ? r.owner_name || 'the client' : 'the supplier';
  }
}

function nowWords(r, ctx) {
  const { key, st, link, change, mine, canManage, fmt, autoLine } = ctx;
  if (key === 'met') return `Accepted ${fmt.short(r.verified_at)}${r.verified_by_name ? ` by ${r.verified_by_name}` : ''}.`;
  if (key === 'waived') return `Waived by ${r.waived_by_name || 'a manager'} on ${fmt.short(r.waived_at)}, ${r.waive_until ? `until ${fmt.short(r.waive_until)}` : 'with no end date'}.`;
  if (key === 'sent') {
    const who = r.pending_kind === 'vendor' ? 'the supplier, through the evidence link' : r.pending_by_name || (r.pending_kind === 'client' ? 'the client' : 'your team');
    const next = mine ? 'You sent it, so someone else checks it.' : canManage ? 'Waiting for you to check.' : 'Waiting for the team to check.';
    return `Evidence sent ${fmt.short(r.pending_since)} by ${who}. ${next}`;
  }
  if (key === 'changes') {
    const said = change && change.review_comment ? `: ${short(change.review_comment, 140)}` : '.';
    return `Sent back${change && change.reviewed_at ? ` ${fmt.short(change.reviewed_at)}` : ''}${change && change.reviewed_by_name ? ` by ${change.reviewed_by_name}` : ''}${said}`;
  }
  const first = st.waiverExpired ? `The waiver ended ${fmt.short(r.waive_until)}.` : 'No evidence sent yet.';
  if (r.owner === 'vendor') {
    return `${first} ${link ? `Evidence link sent to ${link.recipient_name} on ${fmt.short(link.created_at)}, open until ${fmt.short(link.expires_at)}.` : 'No evidence link sent to them yet.'}`;
  }
  return [first, autoLine].filter(Boolean).join(' ');
}

function matchText(r) {
  return fold([r.description, r.third_party_name, r.client_name, r.finding_title, r.owner_name, r.lead_name].filter(Boolean).join(' '));
}

function passes(r, f, today, { waiting = false } = {}) {
  if (f.client && String(r.workspace_id) !== f.client) return false;
  if (f.owner && (f.owner === 'client' ? r.owner !== 'client' : r.owner !== 'vendor')) return false;
  if (f.lead === 'none' ? !!r.lead_consultant_id : f.lead && String(r.lead_consultant_id) !== f.lead) return false;
  if (f.due) {
    const d = r.due_date;
    if (f.due === 'none') { if (d) return false; } else if (!d) return false;
    else if (f.due === 'later') { if (d <= addDays(today, 90)) return false; } else if (d < today || d > addDays(today, DUE_DAYS[f.due])) return false;
  }
  if (!waiting) {
    if (f.late && !r.late) return false;
    const s = f.status;
    if (!s && !NOT_MET.includes(r.key)) return false;
    if (s === 'done' && !['met', 'waived'].includes(r.key)) return false;
    if (STATES.includes(s) && r.key !== s) return false;
  }
  if (f.q) {
    const words = fold(f.q).split(/\s+/).filter(Boolean);
    if (!words.every(w => r.text.includes(w))) return false;
  }
  return true;
}

const SORT_KEY = {
  due: r => r.due_date || '9999-99-99',
  party: r => fold(r.third_party_name),
  client: r => fold(r.client_name),
  who: r => (r.owner === 'client' ? '1' : '2'),
  now: r => String(NOW_RANK[r.key] || 9),
};

function sortRows(list, sort, dir) {
  const key = SORT_KEY[sort] || SORT_KEY.due;
  const sign = dir === 'desc' ? -1 : 1;
  return list.slice().sort((a, b) => {
    const x = key(a);
    const y = key(b);
    if (x !== y) return (x < y ? -1 : 1) * sign;
    return String(a.due_date || '9999').localeCompare(String(b.due_date || '9999')) || fold(a.third_party_name).localeCompare(fold(b.third_party_name))
      || a.position - b.position || a.id - b.id;
  });
}

function sentence(inForce, waiting, clientCount, fmt) {
  const parts = [];
  if (!inForce.length) parts.push('No condition is in force.');
  else {
    parts.push(`${plural(inForce.length, 'condition')} in force at ${plural(clientCount, 'client')}.`);
    const met = inForce.filter(r => r.key === 'met' || r.key === 'waived').length;
    const late = inForce.filter(r => r.late).length;
    const next = inForce.filter(r => NOT_MET.includes(r.key) && r.due_date && !r.late).map(r => r.due_date).sort()[0];
    const bits = [met ? `${met} met` : 'None met', late ? `${late} overdue` : 'none overdue'];
    if (next) bits.push(`the first due ${fmt.short(next)}`);
    parts.push(`${bits.join(', ')}.`);
  }
  if (waiting.length) {
    const recs = [...new Map(waiting.map(r => [`${r.workspace_id}:${r.recommendation_id}`, r])).values()];
    parts.push(recs.length === 1
      ? `${waiting.length === 1 ? '1 more applies' : `${waiting.length} more apply`} if ${recs[0].client_name} decides ${recs[0].third_party_name} "with conditions".`
      : `${waiting.length} more apply if the clients decide ${recs.length} recommendations "with conditions".`);
  }
  return parts.join(' ');
}

function stand(inForce) {
  const n = k => inForce.filter(r => r.key === k).length;
  const waived = n('waived');
  const parts = [
    { key: 'met', label: 'Met', n: n('met') + waived, note: waived ? `${waived} waived` : '' },
    { key: 'sent', label: 'Evidence sent', n: n('sent') },
    { key: 'changes', label: 'Changes asked for', n: n('changes') },
    { key: 'open', label: 'Open', n: n('open') },
  ].map(p => ({ ...p, colour: STATE_COLOURS[p.key] }));
  const toCheck = inForce.filter(r => r.canReview).length;
  const others = inForce.filter(r => r.key === 'sent' && !r.canReview).length;
  return { total: inForce.length, parts, toCheck, others };
}

function byMonth(inForce, today) {
  const start = today.slice(0, 7);
  const months = [];
  for (let i = 0; i < MONTHS; i += 1) {
    const d = new Date(Date.UTC(Number(start.slice(0, 4)), Number(start.slice(5, 7)) - 1 + i, 1));
    const key = d.toISOString().slice(0, 7);
    months.push({ key, label: format.MONTHS[d.getUTCMonth()], n: 0 });
  }
  let overdue = 0;
  for (const r of inForce) {
    if (!NOT_MET.includes(r.key) || !r.due_date) continue;
    if (r.late) { overdue += 1; continue; }
    const m = months.find(x => x.key === r.due_date.slice(0, 7));
    if (m) m.n += 1;
  }
  const max = Math.max(1, ...months.map(m => m.n));
  return { months: months.map(m => ({ ...m, pct: Math.round((m.n / max) * 100) })), overdue, colour: MONTH_COLOUR };
}

async function build(deps, user, query = {}, { now = new Date() } = {}) {
  const { db } = deps;
  const f = parseQuery(query);
  const reachable = await firmHome.reachableClients(deps, user);
  const byId = new Map(reachable.map(c => [c.id, c]));
  if (f.client && !byId.has(Number(f.client))) f.client = '';
  const firm = user.firm_id ? await db.prepare('SELECT timezone FROM firms WHERE id = ?').get(Number(user.firm_id)) : null;
  const zoned = format.forZone(workspaceTimeZone({}, firm || {}), { now });
  const year = ` ${zoned.today.slice(0, 4)}`;
  const fmt = { ...zoned, short: v => { if (!v) return ''; const t = zoned.day(v); return t.endsWith(year) ? t.slice(0, -year.length) : t; } };
  const todayOf = id => todayFor(byId.get(Number(id)).ws, firm || {}, now);
  const manager = access.isManager(user);
  const me = Number(user.id);

  const raw = await loadRows(db, user, reachable.map(c => c.id));
  const changes = await changesOf(db, raw);
  const links = await linksOf(db, raw);
  const rules = await require('./email-rules').loadAll(db, ['client_condition_due']);
  const rows = raw.map(r => {
    const client = byId.get(Number(r.workspace_id));
    const today = todayOf(r.workspace_id);
    const st = conditions.stateOf(r, today);
    const key = stateKey(r, st);
    const inForce = conditions.isTrackedDecision(r.decision_outcome, r.assessment_type, r.third_party_status);
    const met = key === 'met' || key === 'waived';
    const due = dueWords(r, today, met);
    const late = inForce && !met && due.late;
    const link = r.owner === 'vendor' ? links.get(Number(r.assessment_id)) || null : null;
    const mine = !!r.pending_proof_id && r.pending_by != null && Number(r.pending_by) === me;
    const canManage = !!client.canManage;
    const canReview = inForce && canManage && key === 'sent' && !!r.pending_proof_id && !mine;
    const canWaive = inForce && canManage && manager && st.canWaive;
    const canLink = inForce && canManage && r.owner === 'vendor' && st.canSubmit && r.assessment_status === 'completed' && !link;
    const autoLine = inForce ? autoEmail(r, rules.get(client.ws.firm_id, 'client_condition_due'), today, fmt) : '';
    const tier = r.current_tier && firmHome.TIER_COLOURS[r.current_tier] ? r.current_tier : 'none';
    const href = `/tprm/clients/${Number(r.workspace_id)}/third-parties/${Number(r.third_party_id)}/assessments/${Number(r.assessment_id)}?tab=findings&part=conditions#condition-${Number(r.id)}`;
    const row = {
      ...r, id: Number(r.id), workspace_id: Number(r.workspace_id), third_party_id: Number(r.third_party_id), assessment_id: Number(r.assessment_id),
      position: Number(r.position), client_name: client.name, today, key, inForce, late, link, mine, canManage, canReview, canWaive, canLink,
      stateLabel: STATE_LABELS[key], stateColour: STATE_COLOURS[key], dueText: r.due_date ? fmt.day(r.due_date) : '', dueNote: due.text,
      tier, tierLabel: tierLabel(tier), tierColour: firmHome.TIER_COLOURS[tier], href,
      who: r.owner === 'client' ? 'Client' : 'Supplier',
      whoName: r.owner === 'client' ? (r.owner_name || 'No decision owner named') : (link ? link.recipient_name : r.third_party_name),
      linked: r.finding_title ? `Fixes the finding: ${r.finding_title}` : 'Not linked to a finding',
      waitingNote: inForce ? '' : `${client.name} · recommendation v${Number(r.version)}, issued${r.issued_at ? ` ${fmt.short(r.issued_at)}` : ''}, ${r.decision_outcome === MORE_INFO ? 'the client asked for more information' : 'no decision yet'}`,
    };
    row.now = inForce ? nowWords(r, { key, st, link, change: changes.get(row.id), mine, canManage, fmt, autoLine }) : '';
    row.action = canReview ? { kind: 'check', label: 'Check evidence' } : canLink ? { kind: 'link', label: 'Send the evidence link' } : { kind: 'open', label: 'Open' };
    row.text = matchText(row);
    return row;
  });

  const inClient = r => !f.client || String(r.workspace_id) === f.client;
  const allInForce = rows.filter(r => r.inForce && inClient(r));
  const allWaiting = rows.filter(r => !r.inForce && inClient(r));
  const shownToday = f.client ? todayOf(f.client) : zoned.today;
  const inForce = sortRows(rows.filter(r => r.inForce && passes(r, f, r.today)), f.sort || 'due', f.sort ? f.dir : 'asc');
  const waitingShown = !f.late && (!f.status || f.status === 'all');
  const waiting = waitingShown ? sortRows(rows.filter(r => !r.inForce && passes(r, f, r.today, { waiting: true })), 'due', 'asc') : [];

  const pages = Math.max(1, Math.ceil(inForce.length / PAGE_SIZE));
  const page = Math.min(f.page, pages);
  const filters = { ...f, page };
  const pageRows = inForce.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  await markRemind(db, pageRows);
  const open = f.act ? pageRows.find(r => r.id === f.act && (r.canReview || r.canLink || r.canWaive)) || null : null;
  if (open) {
    open.files = open.canReview ? await proofFiles(db, open.workspace_id, open.pending_proof_id) : [];
    open.contact = open.canLink ? await mainContact(db, open.workspace_id, open.third_party_id) : null;
  }

  const leadsSeen = new Map();
  let noLead = false;
  for (const r of rows) { if (r.lead_consultant_id) leadsSeen.set(String(r.lead_consultant_id), r.lead_name || 'Someone no longer in the firm'); else noLead = true; }
  const any = !!(f.q || f.client || f.owner || f.status || f.due || f.late || f.lead);

  return {
    filters, any, page, pages, pageSize: PAGE_SIZE, total: inForce.length, rows: pageRows, allRows: inForce, open,
    from: inForce.length ? (page - 1) * PAGE_SIZE + 1 : 0, to: (page - 1) * PAGE_SIZE + pageRows.length,
    waiting: page === pages ? waiting : [], waitingCount: waiting.length, waitingShown,
    allWaiting: waiting,
    sort: f.sort || 'due', dir: f.sort ? f.dir : 'asc', sortedBy: SORT_LABELS[f.sort || 'due'][f.sort && f.dir === 'desc' ? 1 : 0],
    summary: sentence(allInForce, allWaiting, new Set(allInForce.map(r => r.workspace_id)).size, fmt),
    stand: stand(allInForce), months: byMonth(allInForce, shownToday),
    pickedClient: f.client ? byId.get(Number(f.client)).name : '',
    options: {
      clients: reachable.map(c => ({ id: String(c.id), name: c.name })).sort((a, b) => a.name.localeCompare(b.name)),
      owners: OWNER_OPTIONS, statuses: STATUS_OPTIONS, dues: DUE_OPTIONS,
      leads: [...leadsSeen].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)), noLead,
    },
    hasConditions: rows.length > 0, lateRule: LATE_RULE,
    url: over => listUrl(filters, over), actUrl: id => `${listUrl(filters, { act: id })}#condition-row-${id}`,
    back: listUrl(filters), csvHref: csvUrl(filters), sortHref: key => listUrl(filters, { sort: key, dir: (f.sort || 'due') === key && (f.sort ? f.dir : 'asc') === 'asc' ? 'desc' : 'asc', page: 1 }),
    fmt, limits: conditions.LIMITS,
  };
}

const CSV_HEADER = ['Group', 'Client', 'Third party', 'Criticality', 'Condition', 'Linked finding', 'Who does it', 'Person', 'Due', 'Where it is',
  'Detail', 'Lead'];

function csvTable(m) {
  const line = (r, group) => [group, r.client_name, r.third_party_name, r.tierLabel, r.description, r.finding_title || '', r.who,
    r.owner === 'client' ? (r.owner_name || '') : r.whoName, r.due_date || '', r.inForce ? r.stateLabel : 'Waiting for the client\'s decision',
    r.now, r.lead_name || ''];
  return {
    header: CSV_HEADER,
    rows: [...m.allRows.map(r => line(r, 'In force')), ...m.allWaiting.map(r => line(r, 'Waiting for the client\'s decision'))],
  };
}

module.exports = {
  PATH, PAGE_SIZE, STATES, STATE_LABELS, STATE_COLOURS, STATUS_OPTIONS, OWNER_OPTIONS, DUE_OPTIONS, SORTS, SORT_LABELS, LATE_RULE,
  parseQuery, listUrl, csvUrl, backUrl, build, csvTable,
};
