'use strict';

const LIMIT = 20;
const ACCOUNT_ACTIONS = Object.freeze([
  'client_decision.recorded',
  'recommendation.issued',
  'condition.proof_submitted',
  'condition.verified',
  'condition.changes_requested',
  'condition.waived',
  'condition.added',
  'condition.amended',
  'condition.removed',
  'finding.client_commented',
  'finding.firm_commented',
  'issue.client_commented',
  'issue.replied_client',
  'issue.replied',
  'evidence.released',
  'party_document.shared',
]);

async function recent(db, ws, user) {
  const base = `/workspaces/${Number(ws.id)}/client-portal/third-party-risk`;
  const home = await require('./client-view').home(db, ws, {}, user);
  const items = [];
  const seenIssued = new Set();
  for (const r of home.decisionsNeeded) {
    seenIssued.add(Number(r.recommendation.recommendation_id));
    items.push({
      kind: 'decision', at: r.recommendation.issued_at, title: `Decision needed on ${r.name}`,
      text: `${home.firmName} issued recommendation version ${r.recommendation.version}.`,
      href: `${base}/recommendations/${Number(r.recommendation.recommendation_id)}`,
    });
  }
  for (const q of home.requests) {
    if (['accepted', 'declined'].includes(q.status) && q.decided_at) {
      items.push({
        kind: 'request', at: q.decided_at,
        title: q.kind === 'reassessment'
          ? (q.status === 'accepted' ? `Reassessment of ${q.name} started` : `Your reassessment request for ${q.name} was declined`)
          : (q.status === 'accepted' ? `Your request for ${q.name} was accepted` : `Your request for ${q.name} was declined`),
        text: q.decided_by_name ? `Answered by ${q.decided_by_name}.` : '',
        href: `${base}/requests/${Number(q.id)}`,
      });
    } else if (q.status === 'withdrawn' && q.decided_at) {
      items.push({
        kind: 'request', at: q.decided_at,
        title: q.kind === 'reassessment' ? `Reassessment request for ${q.name} withdrawn` : `Request for ${q.name} withdrawn`,
        text: q.decided_by_name ? `Withdrawn by ${q.decided_by_name}.` : '',
        href: `${base}/requests/${Number(q.id)}`,
      });
    } else if (q.status === 'submitted' && q.requested_at) {
      items.push({
        kind: 'request', at: q.requested_at,
        title: q.kind === 'reassessment' ? `Reassessment requested for ${q.name}` : `Request sent for ${q.name}`,
        text: q.requested_by_name ? `Sent by ${q.requested_by_name}.` : '',
        href: `${base}/requests/${Number(q.id)}`,
      });
    }
  }
  const placeholders = ACCOUNT_ACTIONS.map(() => '?').join(',');
  const rawEvents = await db.prepare(`SELECT e.id, e.chain_type, e.chain_id, e.chain_seq, e.third_party_id, e.assessment_id,
      e.action, e.before_state, e.after_state, e.created_at, u.name AS actor_name,
      COALESCE(t.id, atp.id) AS tp_id, COALESCE(t.name, atp.name) AS tp_name
    FROM tp_events e
    LEFT JOIN users u ON u.id = e.actor_user_id
    LEFT JOIN tp_third_parties t ON t.workspace_id = e.workspace_id AND t.id = e.third_party_id
    LEFT JOIN tp_assessments a ON a.workspace_id = e.workspace_id AND a.id = e.assessment_id
    LEFT JOIN tp_third_parties atp ON atp.workspace_id = e.workspace_id AND atp.id = a.third_party_id
    WHERE e.workspace_id = ? AND e.action IN (${placeholders})
    ORDER BY e.created_at DESC, e.id DESC LIMIT 30`).all(ws.id, ...ACCOUNT_ACTIONS);
  const history = require('./history');
  const placement = require('./placement');
  const conclusionLabels = require('./questionnaire-review').CONCLUSION_LABELS;
  const formatted = history.entries(rawEvents, { tierLabel: k => placement.TIER_LABELS[k] || k, conclusionLabels, limit: 30 }).list;
  const byId = new Map(rawEvents.map(e => [Number(e.id), e]));
  for (const entry of formatted) {
    const ev = byId.get(entry.id);
    if (!ev || !ev.tp_id) continue;
    const after = ev.after_state || {};
    if (ev.action === 'recommendation.issued' && after.recommendation_id && seenIssued.has(Number(after.recommendation_id))) continue;
    const tpId = Number(ev.tp_id);
    const kind = ev.action.startsWith('client_decision.') ? 'decision'
      : ev.action.startsWith('condition.') ? 'condition'
      : ev.action.startsWith('finding.') || ev.action.startsWith('issue.') ? 'finding'
      : ev.action.startsWith('recommendation.') ? 'recommendation' : 'document';
    const href = after.recommendation_id && (ev.action === 'recommendation.issued' || ev.action === 'client_decision.recorded')
      ? `${base}/recommendations/${Number(after.recommendation_id)}`
      : ev.action.startsWith('condition.') ? `${base}/third-parties/${tpId}?tab=conditions`
      : ev.action.startsWith('finding.') || ev.action.startsWith('issue.') ? `${base}/third-parties/${tpId}?tab=issues`
      : ev.action === 'evidence.released' || ev.action === 'party_document.shared' ? `${base}/third-parties/${tpId}?tab=documents`
      : `${base}/third-parties/${tpId}?tab=reviews`;
    items.push({
      kind,
      at: entry.at,
      title: ev.tp_name || 'Third party',
      text: entry.text,
      href,
    });
  }
  items.sort((a, b) => new Date(b.at) - new Date(a.at));
  return items.slice(0, LIMIT);
}

module.exports = { recent };
