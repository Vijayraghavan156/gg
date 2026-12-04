'use strict';

const access = require('./access');
const linkAccess = require('./link-access');
const { TprmError } = require('./errors');

const DAY = 24 * 3600 * 1000;
const SOON_DAYS = 7;
const REOPEN_DAYS = require('./questionnaires').DEFAULT_EXPIRY_DAYS;
const STATES = Object.freeze(['overdue', 'link_closed', 'due_soon', 'not_opened', 'in_progress']);
const STATE_LABELS = Object.freeze({
  overdue: 'Overdue: the link stopped working', link_closed: 'Link no longer opens', due_soon: 'Due soon', not_opened: 'Not opened yet', in_progress: 'Being answered',
});
const STATE_TONES = Object.freeze({ overdue: 'problem', link_closed: 'attention', due_soon: 'attention', not_opened: 'attention', in_progress: 'quiet' });
const FILTERS = Object.freeze(['all', 'overdue', 'link_closed', 'due_soon', 'not_opened', 'mine']);

const ymd = d => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d || '').slice(0, 10));

function stateOf(r, now) {
  const expires = r.expires_at ? new Date(r.expires_at) : null;
  if (!expires || r.link_status !== 'active' || expires <= now) return 'overdue';
  if (r.recipient_left || r.third_party_exited) return 'link_closed';
  if (expires - now <= SOON_DAYS * DAY) return 'due_soon';
  if (!r.last_opened_at) return 'not_opened';
  return 'in_progress';
}

async function rowsFor(db, workspaceIds) {
  if (!workspaceIds.length) return [];
  return await db.prepare(`SELECT q.id AS questionnaire_id, q.workspace_id, q.assessment_id, q.kind AS q_kind, q.template->>'name' AS q_title, q.status AS q_status, q.vendor_question_count, q.row_version AS q_row_version,
      a.third_party_id, a.type, a.final_tier, a.due_date::text AS review_due, a.lead_consultant_id, t.name AS third_party_name, lu.name AS lead_name,
      v.id AS link_id, v.status AS link_status, v.recipient_name, v.recipient_email, v.created_at AS sent_at, v.expires_at, v.last_opened_at,
      CASE WHEN v.id IS NULL THEN false ELSE ${linkAccess.recipientLeft('v', 'a.third_party_id')} END AS recipient_left,
      CASE WHEN v.id IS NULL THEN false ELSE ${linkAccess.recipientRemoved('v', 'a.third_party_id')} END AS recipient_removed,
      (t.status = 'exited') AS third_party_exited,
      ${linkAccess.mainContactSql('q.workspace_id', 'a.third_party_id', 'name')} AS main_name, ${linkAccess.mainContactSql('q.workspace_id', 'a.third_party_id', 'email')} AS main_email,
      (SELECT COUNT(*)::int FROM tp_answers x WHERE x.workspace_id = q.workspace_id AND x.questionnaire_id = q.id AND x.response IS NOT NULL) AS answered
    FROM tp_questionnaires q
    JOIN tp_assessments a ON a.workspace_id = q.workspace_id AND a.id = q.assessment_id
    JOIN tp_third_parties t ON t.workspace_id = a.workspace_id AND t.id = a.third_party_id
    LEFT JOIN users lu ON lu.id = a.lead_consultant_id
    LEFT JOIN LATERAL (SELECT r.id, r.workspace_id, r.status, r.recipient_name, r.recipient_email, r.created_at, r.expires_at, r.last_opened_at FROM tp_vendor_requests r
      WHERE r.workspace_id = q.workspace_id AND r.questionnaire_id = q.id ORDER BY r.created_at DESC, r.id DESC LIMIT 1) v ON true
    WHERE q.workspace_id IN (${workspaceIds.map(() => '?').join(',')}) AND q.status IN ('sent', 'in_progress')
      AND (a.status NOT IN ('completed', 'cancelled') OR (q.kind = 'extra' AND a.status <> 'cancelled'))
    ORDER BY q.assessment_id, (q.kind = 'primary') DESC, q.id`).all(...workspaceIds);
}

async function completeCounts(db, r) {
  try {
    const c = await require('./vendor-answers').progressCounts(db, { workspaceId: Number(r.workspace_id), questionnaireId: Number(r.questionnaire_id) });
    return { answered: c.answered, total: c.total };
  } catch (err) {
    console.error('[tprm.questionnaire-tracker.completeCounts]', err && err.message);
    return { answered: Number(r.answered) || 0, total: Number(r.vendor_question_count) || 0 };
  }
}

async function list(deps, user, { query = {}, now = new Date(), clientId = null } = {}) {
  const filter = FILTERS.includes(String(query.show)) ? String(query.show) : 'all';
  const { fold } = require('./text-fold');
  const words = fold(String(query.q || '').trim().slice(0, 100)).split(/\s+/).filter(Boolean);
  const empty = { rows: [], all: 0, counts: Object.fromEntries(FILTERS.map(f => [f, 0])), filter, q: String(query.q || '').trim().slice(0, 100) };
  if (!access.isFirmUser(user) || !access.firmCan(user, 'tp.view')) return empty;
  const { enabled } = await access.listFirmClients(deps, user);
  const reachable = [];
  for (const c of enabled) {
    if (clientId != null && Number(c.id) !== Number(clientId)) continue;
    const loaded = await access.loadFirmWorkspace(deps, user, c.id);
    if (loaded) reachable.push({ id: Number(c.id), name: c.name, canManage: access.can(user, loaded.perms, 'tp.manage') });
  }
  const byId = new Map(reachable.map(c => [c.id, c]));
  const today = ymd(now);
  const me = Number(user.id);
  const visible = await require('./scope').keep(deps.db, user, await rowsFor(deps.db, reachable.map(c => c.id)));
  const progress = new Map();
  for (const r of visible) progress.set(Number(r.questionnaire_id), await completeCounts(deps.db, r));
  const rows = visible.map(r => {
    const counts = progress.get(Number(r.questionnaire_id));
    const state = stateOf(r, now);
    const client = byId.get(Number(r.workspace_id));
    const expires = r.expires_at ? new Date(r.expires_at) : null;
    const closed = state === 'link_closed';
    const remindTo = closed && !r.third_party_exited && r.main_email ? { name: r.main_name, email: r.main_email } : null;
    return {
      questionnaireId: Number(r.questionnaire_id), extra: r.q_kind === 'extra', linkId: r.link_id ? Number(r.link_id) : null,
      title: require('./questionnaires').titleOf({ kind: r.q_kind, template: r.q_title ? { name: r.q_title } : null }), assessmentId: Number(r.assessment_id), workspaceId: Number(r.workspace_id), thirdPartyId: Number(r.third_party_id),
      clientName: client.name, canManage: client.canManage, thirdPartyName: r.third_party_name, type: r.type, tier: r.final_tier, leadName: r.lead_name,
      recipientName: r.recipient_name, recipientEmail: r.recipient_email, sentAt: r.sent_at, expiresAt: r.expires_at, lastOpenedAt: r.last_opened_at,
      daysLeft: expires ? Math.ceil((expires - now) / DAY) : null, answered: counts.answered, total: counts.total,
      rowVersion: Number(r.q_row_version), state, stateLabel: STATE_LABELS[state], stateTone: STATE_TONES[state],
      reviewDue: r.review_due || null, reviewLate: !!r.review_due && r.review_due < today,
      mine: Number(r.lead_consultant_id) === me,
      closedNote: closed ? linkAccess.closedNote(r) : null, remindTo,
      canRemind: closed ? !!remindTo : state !== 'overdue',
      canReopen: state === 'overdue' && !!r.recipient_email && !r.recipient_left && !r.third_party_exited,
    };
  });
  const counts = { all: rows.length, overdue: 0, link_closed: 0, due_soon: 0, not_opened: 0, mine: rows.filter(r => r.mine).length };
  for (const r of rows) if (counts[r.state] != null) counts[r.state] += 1;
  const order = s => STATES.indexOf(s);
  const shown = rows.filter(r => (filter === 'all' || (filter === 'mine' ? r.mine : r.state === filter))
    && words.every(w => fold(`${r.clientName} ${r.thirdPartyName} ${r.title} ${r.recipientName || ''} ${r.remindTo ? r.remindTo.name : ''} ${r.leadName || ''}`).includes(w)))
    .sort((a, b) => order(a.state) - order(b.state) || String(a.expiresAt || '').localeCompare(String(b.expiresAt || '')) || a.questionnaireId - b.questionnaireId);
  return { rows: shown, all: rows.length, counts, filter, q: String(query.q || '').trim().slice(0, 100) };
}

async function latestLink(db, workspaceId, assessmentId, questionnaireId = null) {
  const qid = require('./questionnaires').questionnaireIdOf(questionnaireId);
  return await db.prepare(`SELECT q.id, r.recipient_name, r.recipient_email, q.row_version, q.status AS q_status, a.third_party_id
    FROM tp_questionnaires q JOIN tp_assessments a ON a.workspace_id = q.workspace_id AND a.id = q.assessment_id
    LEFT JOIN LATERAL (SELECT recipient_name, recipient_email FROM tp_vendor_requests v WHERE v.workspace_id = q.workspace_id AND v.questionnaire_id = q.id
      ORDER BY v.created_at DESC, v.id DESC LIMIT 1) r ON true
    WHERE q.workspace_id = ? AND q.assessment_id = ? AND ${qid ? 'q.id = ?' : "q.kind = 'primary'"}`).get(workspaceId, assessmentId, ...(qid ? [qid] : []));
}

async function reopen(db, actor, assessmentId, questionnaireId = null) {
  const questionnaires = require('./questionnaires');
  const last = await latestLink(db, actor.ws.id, Number(assessmentId) || 0, questionnaireId);
  if (!last) throw new TprmError(404, 'This questionnaire does not exist, or it is not available to your account.');
  if (!last.recipient_email) throw new TprmError(409, 'No one was sent this questionnaire yet. Send it from the assessment.');
  const created = await questionnaires.createLink(db, actor, last.third_party_id, assessmentId, {
    recipient_name: last.recipient_name, recipient_email: last.recipient_email, row_version: String(last.row_version),
    ...(questionnaireId ? { questionnaire_id: String(last.id) } : {}),
  });
  const emailed = await questionnaires.emailLink(db, actor, created.assessment, created.request, created.url);
  return { recipient: last.recipient_name, expiresAt: created.request.expires_at, emailed };
}

async function previewReopen(db, actor, assessmentId, questionnaireId = null, { pending = [] } = {}) {
  const questionnaires = require('./questionnaires');
  const last = await latestLink(db, actor.ws.id, Number(assessmentId) || 0, questionnaireId);
  if (!last) throw new TprmError(404, 'This questionnaire does not exist, or it is not available to your account.');
  if (!last.recipient_email) throw new TprmError(409, 'No one was sent this questionnaire yet. Send it from the assessment.');
  const preview = await questionnaires.previewLinkEmail(db, actor, last.third_party_id, assessmentId, {
    recipient_name: last.recipient_name, recipient_email: last.recipient_email, row_version: String(last.row_version),
    ...(questionnaireId ? { questionnaire_id: String(last.id) } : {}),
  }, { pending });
  return { recipient: last.recipient_name, thirdPartyId: Number(last.third_party_id), preview };
}

async function cancel(db, actor, assessmentId, input = {}, questionnaireId = null) {
  const questionnaires = require('./questionnaires');
  const last = await latestLink(db, actor.ws.id, Number(assessmentId) || 0, questionnaireId);
  if (!last) throw new TprmError(404, 'This questionnaire does not exist, or it is not available to your account.');
  return await questionnaires.closeNotReturned(db, actor, last.third_party_id, assessmentId, { reason: input.reason, row_version: String(last.row_version),
    ...(questionnaireId ? { questionnaire_id: String(last.id) } : {}) });
}

module.exports = { STATES, STATE_LABELS, STATE_TONES, FILTERS, SOON_DAYS, REOPEN_DAYS, stateOf, list, reopen, previewReopen, cancel };
