'use strict';

const events = require('./events');
const format = require('./format');
const { withoutAddresses } = require('../http-helpers');

const DAY = 24 * 3600 * 1000;
const OVERDUE_WINDOW_DAYS = 3;
const DECISION_REMINDER_DAYS = 7;
const DECISION_REMINDER_WINDOW_DAYS = 14;
const CONDITION_DUE_DAYS = 7;

const KIND_LABELS = Object.freeze({
  vendor_reminder_7: 'the reminder 7 days before the questionnaire link stops working',
  vendor_reminder_1: 'the reminder the day before the questionnaire link stops working',
  vendor_overdue: 'the notice that the questionnaire link stopped working unanswered',
  vendor_receipt: 'the receipt for the submitted questionnaire',
  vendor_clarification: 'the clarification question',
  conditions_link: 'the conditions link',
  consultant_submitted: 'the notice that the questionnaire was submitted',
  consultant_clarification_answered: 'the notice that a clarification was answered',
  consultant_vendor_comment: 'the third party\'s comments on questions before submitting',
  consultant_client_decided: 'the client\'s decision',
  consultant_proof_uploaded: 'the notice that evidence was sent for a condition',
  vendor_proof_accepted: 'the notice to the third party that its evidence for a condition was accepted',
  vendor_review_complete: 'the notice to the third party that its security review is complete',
  client_decision_needed: 'the request for a decision',
  client_decision_reminder: 'the reminder that a decision is waiting',
  client_condition_due: 'the notice that a condition is due',
  vendor_issue_shared: 'the notice that an issue was shared',
  consultant_issue_reply: 'the third party\'s response on an issue',
  consultant_client_comment: 'the client\'s comment on an issue',
  consultant_client_request: 'the client\'s request to add a new third party',
  vendor_sign_in_code: 'a sign-in code for the third-party portal',
  vendor_sign_in_links: 'sign-in links for the third-party portal, one for each client',
  vendor_invited: 'the invitation to the third-party portal',
  vendor_sections_assigned: 'the sections a colleague was asked to answer',
  vendor_issue_update: 'the reviewers\' reply or agreed fix on an issue',
  consultant_recommendation_issued: 'the notice to the author and lead that the recommendation was issued',
  client_finding_after_recommendation: 'the notice that a finding was recorded after the recommendation',
  client_recommendation_revised: 'the request to decide again on a revised recommendation',
  vendor_evidence_returned: 'the notice to the third party that its evidence for a condition was sent back for changes',
  client_evidence_returned: 'the notice to the client that its evidence for a condition was sent back for changes',
  vendor_condition_waived: 'the notice to the third party that a condition was waived',
  client_condition_waived: 'the notice to the client that a condition was waived',
  vendor_condition_due: 'the reminder to the third party that evidence for a condition is due',
  vendor_condition_overdue: 'the notice to the third party that evidence for a condition is overdue',
  client_condition_overdue: 'the notice to the client that a condition is overdue',
  consultant_condition_overdue: 'the notice to the lead that a condition is overdue',
  client_request_outcome: 'the notice to the client that its request was added or declined',
  vendor_link_extended: 'the notice to the third party that its questionnaire link was extended',
  consultant_document_expiring: 'the notice to the lead that a document on file is expiring',
});
const PAST_KIND_LABELS = Object.freeze({
  consultant_tier_to_confirm: 'the notice to the reviewer that a tier is waiting',
  consultant_tier_confirmed: 'the notice to the lead that the tier is confirmed',
  consultant_tier_returned: 'the notice to the lead that the scope was sent back',
  consultant_recommendation_to_review: 'the notice to the reviewer that a recommendation is waiting',
  consultant_recommendation_returned: 'the notice to the author that changes were requested',
});
const ROLE_LABELS = Object.freeze({ third_party: 'the third party', consultant: 'the consultant', client: 'the client', copy: 'a copy recipient' });
const OFF_REASON = 'your firm has turned this email off';
const CONDITIONS_REASON = 'this third party does not meet the conditions your firm set for this email';
const rules = () => require('./email-rules');
const sendTime = require('./send-time');
const ZONE_COLS = 'w.timezone AS ws_tz, (SELECT f.timezone FROM firms f WHERE f.id = w.firm_id) AS firm_tz';

const lazyEmail = () => require('../email');

function sealedLink(link, now = new Date()) {
  if (!link || !link.token_sealed || link.status !== 'active' || new Date(link.expires_at) <= now) return null;
  try {
    const token = require('../encryption').decrypt(link.token_sealed, link.workspace_id);
    return token ? { url: require('./questionnaires').linkUrl(token), token } : null;
  } catch (_) { return null; }
}
const redactionsOf = sealed => (sealed ? [sealed.url, sealed.token] : []);
const signInUrl = () => abs(`${require('./vendor-session').PORTAL_PATH}sign-in`);

async function mainContact(db, workspaceId, thirdPartyId) {
  return await db.prepare(`SELECT name, email FROM tp_vendor_people WHERE workspace_id = ? AND third_party_id = ? AND status = 'active' AND role = 'main'`)
    .get(workspaceId, thirdPartyId);
}

async function addressee(db, b, link, now = new Date(), { fallback = true } = {}) {
  if (!(await require('./link-access').recipientGone(db, link))) {
    const sealed = sealedLink(link, now);
    return { to: { name: link.recipient_name, email: link.recipient_email }, sealed, url: sealed ? sealed.url : null, signIn: false };
  }
  if (!fallback) return null;
  const main = await mainContact(db, link.workspace_id, b.a.third_party_id);
  return main ? { to: { name: main.name, email: main.email }, sealed: null, url: signInUrl(), signIn: true } : null;
}
const assessmentPath = b => `/tprm/clients/${b.ws.id}/third-parties/${b.a.third_party_id}/assessments/${b.a.id}`;
const portalRecPath = (b, rid) => `/workspaces/${b.ws.id}/client-portal/third-party-risk/recommendations/${rid}`;
const abs = p => `${lazyEmail().appBaseUrl()}${p}`;

async function fallbackOn(db, b, kind) {
  return (await rules().load(db, b.ws.firm_id, kind)).cfg.fallback;
}

async function withLists(db, b, item, data) {
  const w = item.cfg && item.cfg.wording;
  if (!w || !b || !b.a) return data;
  const used = new Set((w.blocks || []).filter(x => x.type === 'auto').map(x => x.auto));
  for (const x of w.blocks || []) if (x.when) used.add(x.when);
  const out = { ...data };
  if (used.has('open findings')) {
    const sharedOnly = item.rule && item.rule.group === 'supplier';
    out.openFindings = (await db.prepare(`SELECT f.title, f.severity FROM tp_findings f WHERE f.workspace_id = ? AND f.assessment_id = ? AND f.status = 'open'
      AND (NOT ?::boolean OR EXISTS (SELECT 1 FROM tp_issues i WHERE i.workspace_id = f.workspace_id AND i.finding_id = f.id AND i.status <> 'withdrawn'))
      ORDER BY CASE f.severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END, f.id LIMIT 50`).all(b.ws.id, b.a.id, sharedOnly))
      .map(f => ({ title: f.title, severity: f.severity ? String(f.severity).charAt(0).toUpperCase() + String(f.severity).slice(1) : '' }));
  }
  if (used.has('open conditions')) {
    out.openConditions = (await db.prepare(`SELECT c.description, c.owner, c.due_date::text AS due_date FROM tp_conditions c
      JOIN tp_recommendations r ON r.workspace_id = c.workspace_id AND r.id = c.recommendation_id
      WHERE c.workspace_id = ? AND r.assessment_id = ? AND r.status = 'issued' AND c.status IN ('open', 'changes_requested') ORDER BY c.position LIMIT 50`).all(b.ws.id, b.a.id))
      .map(c => ({ text: c.description, owner: c.owner === 'vendor' ? 'the supplier' : c.owner === 'client' ? b.clientName : 'your firm', due: c.due_date ? b.f.day(c.due_date) : '' }));
  }
  if (used.has('unanswered questions') && data.questionnaireId) {
    out.unansweredQuestions = (await require('./vendor-answers').progressDetail(db, { workspaceId: Number(b.ws.id), questionnaireId: Number(data.questionnaireId) })).pending.slice(0, 50);
  }
  return out;
}

const subjectOf = b => (b.a
  ? { type: 'assessment', id: Number(b.a.id), tpId: Number(b.a.third_party_id), aId: Number(b.a.id), name: b.a.third_party_name }
  : { type: 'third_party', id: Number(b.tp.id), tpId: Number(b.tp.id), aId: null, name: b.tp.name });
const tracked = b => !!(b && (b.a || b.tp));

async function alreadySent(db, b, key, retryFailed) {
  const s = subjectOf(b);
  return !!(await db.prepare(`SELECT 1 FROM tp_events e WHERE e.workspace_id = ? AND e.chain_type = ? AND e.chain_id = ?
    AND e.action = 'message.sent' AND e.after_state->>'key' = ?
    AND (NOT ?::boolean OR NOT EXISTS (SELECT 1 FROM tp_events f WHERE f.workspace_id = e.workspace_id AND f.chain_type = e.chain_type AND f.chain_id = e.chain_id
      AND f.action = 'message.failed' AND f.after_state->>'key' = e.after_state->>'key' AND f.chain_seq > e.chain_seq)) LIMIT 1`).get(b.ws.id, s.type, s.id, key, !!retryFailed));
}

async function claim(db, b, { kind, key, role, to, actorId = null, extra = null, retryFailed = false }) {
  const s = subjectOf(b);
  const chain = `tp_events:${b.ws.id}:${s.type}:${s.id}`;
  return await db.transaction(async () => {
    await db.lockChain(chain);
    if (await alreadySent(db, b, key, retryFailed)) return false;
    await events.appendEvent(db, {
      workspaceId: b.ws.id, thirdPartyId: s.tpId, assessmentId: s.aId, actorId, action: 'message.sent',
      after: { kind, key, to: role, recipient_name: to.name || null, ...(role === 'third_party' ? { recipient_email: to.email } : role === 'copy' ? {} : { user_id: Number(to.id) }), ...(extra || {}) },
    });
    return true;
  })();
}

async function sendCopies(db, b, given, { kind, key, to, data, redactions = [] }) {
  const item = rules().withClient(given, b.ws.id);
  const list = await rules().copiesFor(db, b, item.cfg, item.rule, to && to.email);
  const out = [];
  if (!list.length) return out;
  const replyTo = await rules().replyToFor(db, b, item.cfg);
  for (const c of list) {
    const ckey = `${key}:copy:${String(c.email).toLowerCase()}`.replace(/[^\x21-\x7e]/g, '');
    if (tracked(b) && !(await claim(db, b, { kind, key: ckey, role: 'copy', to: { name: c.name || 'an address the firm added', email: c.email } }))) { out.push({ skipped: 'already_sent' }); continue; }
    let result;
    try {
      const att = await attach(db, item, b, c.email);
      const cd = rules().copyData(item, data);
      delete cd.files;
      delete cd.filesUntil;
      const m = rules().renderWith(item, { ...cd, ...att.data }, { copy: true, copyNote: rules().copyNoteFor(to) });
      redactions = [...redactions, ...att.redactions];
      result = await lazyEmail().sendEmail({ to: c.email, subject: m.subject, html: m.html, text: m.text, firmId: b.ws.firm_id, workspaceId: b.ws.id,
        relatedType: `tprm:${kind}:copy`, relatedId: tracked(b) ? subjectOf(b).aId || subjectOf(b).tpId : null, outboxRedactions: redactions, replyToOverride: replyTo || undefined,
        idempotencyKey: tracked(b) ? null : ckey.slice(0, 256) });
    } catch (err) {
      result = { ok: false, error: err.message };
    }
    if (!result.ok && tracked(b)) {
      await events.appendEvent(db, { workspaceId: b.ws.id, thirdPartyId: subjectOf(b).tpId, assessmentId: subjectOf(b).aId, actorId: null,
        action: 'message.failed', after: { kind, key: ckey, to: 'copy', error: String(result.error || 'not sent').slice(0, 300) } }).catch(() => {});
    }
    out.push(result);
  }
  return out;
}

async function base(db, workspaceId, assessmentId) {
  const a = await db.prepare(`SELECT a.*, t.name AS third_party_name FROM tp_assessments a
    JOIN tp_third_parties t ON t.workspace_id = a.workspace_id AND t.id = a.third_party_id
    WHERE a.workspace_id = ? AND a.id = ?`).get(workspaceId, assessmentId);
  if (!a) return null;
  const ws = await db.prepare('SELECT * FROM workspaces WHERE id = ?').get(workspaceId);
  const firm = ws ? await db.prepare('SELECT * FROM firms WHERE id = ?').get(ws.firm_id) : null;
  const lh = ws ? await require('./letterhead').getLetterhead(db, ws.firm_id).catch(() => null) : null;
  const f = format.forZone(format.zoneOf(ws, firm));
  return { a, ws, firm, f, clientName: ws.brand_display_name || ws.client_name, firmName: lh ? lh.displayName : '' };
}

async function partyBase(db, workspaceId, thirdPartyId) {
  const tp = await db.prepare(`SELECT t.id, t.name, t.status, (SELECT a.lead_consultant_id FROM tp_assessments a WHERE a.workspace_id = t.workspace_id
      AND a.third_party_id = t.id AND a.status <> 'cancelled' ORDER BY a.id DESC LIMIT 1) AS lead_consultant_id
    FROM tp_third_parties t WHERE t.workspace_id = ? AND t.id = ?`).get(workspaceId, thirdPartyId);
  if (!tp) return null;
  const ws = await db.prepare('SELECT * FROM workspaces WHERE id = ?').get(workspaceId);
  const firm = ws ? await db.prepare('SELECT * FROM firms WHERE id = ?').get(ws.firm_id) : null;
  const lh = ws ? await require('./letterhead').getLetterhead(db, ws.firm_id).catch(() => null) : null;
  const f = format.forZone(format.zoneOf(ws, firm));
  return { a: null, tp, ws, firm, f, clientName: ws.brand_display_name || ws.client_name, firmName: lh ? lh.displayName : '' };
}

async function userRow(db, id) {
  if (!id) return null;
  const u = await db.prepare('SELECT id, name, email, email_notify, tprm_email_notify, active FROM users WHERE id = ?').get(id);
  return u && Number(u.active) !== 0 ? u : null;
}
const reachable = u => !!(u && u.email && u.email_notify !== 'off' && u.tprm_email_notify !== 'off');

async function consultants(db, b, { includeAuthor = false, linkCreator = null } = {}) {
  const rec = await db.prepare(`SELECT author_id FROM tp_recommendations WHERE workspace_id = ? AND assessment_id = ?
    ORDER BY version DESC LIMIT 1`).get(b.ws.id, b.a.id);
  const ids = [b.a.lead_consultant_id, rec && rec.author_id, linkCreator].filter(Boolean).map(Number);
  const chosen = includeAuthor ? [...new Set(ids.slice(0, 2))] : ids.slice(0, 1);
  const out = [];
  for (const id of chosen) { const u = await userRow(db, id); if (u) out.push(u); }
  if (!out.length && !includeAuthor) for (const id of ids.slice(1)) { const u = await userRow(db, id); if (u) { out.push(u); break; } }
  return out;
}

async function contactFor(db, b, linkCreator = null) {
  const [u] = await consultants(db, b, { linkCreator });
  return u && u.email ? { name: u.name || '', email: u.email } : null;
}

async function supplierExited(db, b) {
  const row = await db.prepare('SELECT status FROM tp_third_parties WHERE workspace_id = ? AND id = ?').get(b.ws.id, subjectOf(b).tpId);
  return !!row && row.status === 'exited';
}
const EXITED_REASON = 'the third party has exited, so its links no longer open and nothing is emailed to it';

async function signatureFor(db, b, kind, senderId = null) {
  try { return await require('./signatures').forEmail(db, b, kind, { senderId }); } catch (err) { console.error('[tprm.messages.signature]', err && err.message); return null; }
}

async function deliver(db, b, { kind, key, role, to, data, redactions = [], actorId = null, extra = null, retryFailed = false, manual = false, senderId = null, item: given = null, preview = false }) {
  if (!to || !to.email) return { skipped: 'no_address' };
  if (role === 'third_party' && await supplierExited(db, b)) return { skipped: 'exited' };
  if (!preview && process.env.EMAIL_DELIVERY_DISABLED === '1') return { skipped: 'disabled' };
  const item = rules().withClient(given || await rules().load(db, b.ws.firm_id, kind), b.ws.id);
  if (!manual && !item.cfg.enabled) return { skipped: 'off' };
  if (!manual && !(await rules().matches(db, b, item.cfg.conditions))) return { skipped: 'conditions' };
  if (preview ? await alreadySent(db, b, key, retryFailed) : !(await claim(db, b, { kind, key, role, to, actorId, extra, retryFailed }))) return { skipped: 'already_sent' };
  const att = await attach(db, item, b, to.email, { preview });
  redactions = [...redactions, ...att.redactions];
  data = { ...data, ...att.data };
  const email = lazyEmail();
  const subject = subjectOf(b);
  const signature = await signatureFor(db, b, kind, senderId);
  if (role === 'client' && b.a && (item.def && item.def.namedLinks || []).includes('report') && rules().usesLink(item, 'report')) data = { ...data, links: { ...((data && data.links) || {}), ...(await reportLink(db, b)) } };
  const d = await withLists(db, b, item, { toName: to.name || '', firmName: b.firmName, clientName: b.clientName, thirdPartyName: subject.name, ...data, ...(signature ? { signature } : {}) });
  if (preview) {
    const m = rules().renderWith(item, d);
    return { preview: { subject: m.subject, html: m.html, text: m.text, to: { name: to.name || '', email: to.email }, kind } };
  }
  let result;
  try {
    const m = rules().renderWith(item, d);
    const replyTo = await rules().replyToFor(db, b, item.cfg);
    result = await email.sendEmail({ to: to.email, subject: m.subject, html: m.html, text: m.text, firmId: b.ws.firm_id, workspaceId: b.ws.id,
      relatedType: `tprm:${kind}`, relatedId: subject.aId || subject.tpId, outboxRedactions: redactions, replyToOverride: replyTo || undefined });
  } catch (err) {
    result = { ok: false, error: err.message };
  }
  if (!result.ok) {
    await events.appendEvent(db, { workspaceId: b.ws.id, thirdPartyId: subject.tpId, assessmentId: subject.aId, actorId: null,
      action: 'message.failed', after: { kind, key, to: role, recipient_name: to.name || null, error: String(result.error || 'not sent').slice(0, 300) } }).catch(() => {});
    return result;
  }
  await sendCopies(db, b, item, { kind, key, to, data: d, redactions }).catch(err => console.error('[tprm.messages.copies]', err && err.message));
  return result;
}

async function attach(db, item, b, email, { preview = false } = {}) {
  if (!item || !item.cfg || !item.cfg.files) return { data: {}, redactions: [] };
  if (preview) {
    const ex = await require('./email-files').example(db, b.ws.firm_id, item.kind, item.cfg.files);
    return { data: ex.files ? ex : {}, redactions: [] };
  }
  return await require('./email-files').forSend(db, item, { firmId: b.ws.firm_id, workspaceId: b.ws.id, email, day: b.f ? b.f.day : null });
}

async function reportLink(db, b) {
  const rec = await db.prepare(`SELECT id FROM tp_recommendations WHERE workspace_id = ? AND assessment_id = ? AND status = 'issued' ORDER BY version DESC LIMIT 1`).get(b.ws.id, b.a.id);
  return rec ? { report: abs(`${portalRecPath(b, rec.id)}/report.pdf`) } : {};
}

async function safely(name, fn) {
  try { return await fn(); } catch (err) { console.error(`[tprm.messages.${name}]`, err && err.message); return null; }
}

function vendorSubmitted(db, { workspaceId, assessmentId, requestId, questionnaireId }) {
  return safely('vendorSubmitted', async () => {
    const b = await base(db, workspaceId, assessmentId);
    if (!b) return;
    const req = await db.prepare('SELECT * FROM tp_vendor_requests WHERE workspace_id = ? AND id = ?').get(workspaceId, requestId);
    const q = await db.prepare('SELECT submitted_at, vendor_question_count, kind, template FROM tp_questionnaires WHERE workspace_id = ? AND id = ?').get(workspaceId, questionnaireId);
    if (!q || !q.submitted_at) return;
    const files = (await db.prepare(`SELECT COUNT(DISTINCT e.id)::int AS n FROM tp_evidence e
      JOIN tp_answer_evidence l ON l.workspace_id = e.workspace_id AND l.evidence_id = e.id
      JOIN tp_answers a ON a.workspace_id = l.workspace_id AND a.id = l.answer_id
      WHERE e.workspace_id = ? AND a.questionnaire_id = ? AND e.source = 'vendor'`).get(workspaceId, questionnaireId)).n;
    const allFiles = (await db.prepare(`SELECT COUNT(*)::int AS n FROM tp_evidence WHERE workspace_id = ? AND assessment_id = ? AND source = 'vendor'`)
      .get(workspaceId, assessmentId)).n;
    const facts = { total: Number(q.vendor_question_count) || 0, files: q.kind === 'extra' ? files : allFiles, submittedDay: b.f.day(q.submitted_at),
      ...titleData({ q_kind: q.kind, q_template: q.template }) };
    if (req) {
      await deliver(db, b, { kind: 'vendor_receipt', key: `vendor_receipt:${questionnaireId}`, role: 'third_party',
        to: { name: req.recipient_name, email: req.recipient_email }, data: { ...facts, contact: await contactFor(db, b, req.created_by) } });
    }
    for (const u of (await consultants(db, b, { linkCreator: req && req.created_by })).filter(reachable)) {
      await deliver(db, b, { kind: 'consultant_submitted', key: `consultant_submitted:${questionnaireId}:u${u.id}`, role: 'consultant',
        to: u, data: { ...facts, url: abs(`${assessmentPath(b)}?step=review${q.kind === 'extra' ? `&q=${Number(questionnaireId)}` : ''}`) } });
    }
  });
}

function vendorCommented(db, { workspaceId, assessmentId, requestId, commentIds }) {
  return safely('vendorCommented', async () => {
    const b = await base(db, workspaceId, assessmentId);
    const ids = (commentIds || []).map(Number).filter(Number.isSafeInteger);
    if (!b || !ids.length) return null;
    const rows = await db.prepare(`SELECT id, questionnaire_id, question_id, body, author_name FROM tp_answer_comments
      WHERE workspace_id = ? AND id IN (${ids.map(() => '?').join(',')}) AND author_kind = 'third_party' ORDER BY id`).all(workspaceId, ...ids);
    if (!rows.length) return null;
    const req = requestId ? await db.prepare('SELECT recipient_name, recipient_email, created_by FROM tp_vendor_requests WHERE workspace_id = ? AND id = ?').get(workspaceId, requestId) : null;
    const sent = [];
    const labels = await require('./question-labels').questionLabels(db, b.ws, rows.map(r => r.questionnaire_id));
    for (const u of (await consultants(db, b, { linkCreator: req && req.created_by })).filter(reachable)) {
      sent.push(await deliver(db, b, { kind: 'consultant_vendor_comment', key: `vendor_comment:${rows[0].id}:u${u.id}`, role: 'consultant', to: u,
        data: { comments: rows.map(r => ({ questionId: r.question_id, ref: labels.ref(r.questionnaire_id, r.question_id), body: r.body })), authorName: rows[0].author_name || '',
          replyTo: req && req.recipient_email ? { name: req.recipient_name || '', email: req.recipient_email } : null,
          url: abs(`${assessmentPath(b)}?step=questionnaire`) } }));
    }
    return sent;
  });
}

function clarificationAsked(db, { workspaceId, assessmentId, clarificationId }) {
  return safely('clarificationAsked', async () => {
    const b = await base(db, workspaceId, assessmentId);
    if (!b) return;
    const c = await db.prepare('SELECT * FROM tp_clarifications WHERE workspace_id = ? AND id = ?').get(workspaceId, clarificationId);
    if (!c || c.status !== 'open') return;
    const link = await db.prepare(`SELECT * FROM tp_vendor_requests WHERE workspace_id = ? AND questionnaire_id = ? AND status = 'active'
      AND expires_at > now() ORDER BY created_at DESC LIMIT 1`).get(workspaceId, c.questionnaire_id);
    if (!link) return;
    const who = await addressee(db, b, link, new Date(), { fallback: await fallbackOn(db, b, 'vendor_clarification') });
    if (!who) return;
    await deliver(db, b, { kind: 'vendor_clarification', key: `vendor_clarification:${c.id}`, role: 'third_party',
      to: who.to, redactions: redactionsOf(who.sealed),
      data: { url: who.url, signIn: who.signIn, questionId: c.question_id, ...(await require('./question-labels').clarificationEmailData(db, b.ws, [c])),
        sentDay: b.f.day(link.emailed_at || link.created_at), until: b.f.day(link.expires_at),
        ...(await titleOfQuestionnaire(db, workspaceId, c.questionnaire_id)), contact: await contactFor(db, b, link.created_by) } });
  });
}

function clarificationsSent(db, { workspaceId, assessmentId, ids, senderId = null, preview = false, pending = null }) {
  return safely('clarificationsSent', async () => {
    const b = await base(db, workspaceId, assessmentId);
    if (!b || (!pending && (!ids || !ids.length))) return null;
    const rows = pending ? pending.map(c => ({ ...c, status: 'open' }))
      : await db.prepare(`SELECT id, questionnaire_id, question_id, body, status FROM tp_clarifications WHERE workspace_id = ? AND id IN (${ids.map(() => '?').join(',')}) ORDER BY id`)
        .all(workspaceId, ...ids.map(Number));
    const open = rows.filter(c => c.status === 'open');
    if (!open.length) return null;
    const link = await db.prepare(`SELECT * FROM tp_vendor_requests WHERE workspace_id = ? AND questionnaire_id = ? AND status = 'active'
      AND expires_at > now() ORDER BY created_at DESC LIMIT 1`).get(workspaceId, open[0].questionnaire_id);
    if (!link) return null;
    const who = await addressee(db, b, link, new Date(), { fallback: await fallbackOn(db, b, 'vendor_clarification') });
    if (!who) return null;
    return await deliver(db, b, { kind: 'vendor_clarification', key: pending ? 'vendor_clarification:preview' : `vendor_clarification:${open.map(c => c.id).join('-')}`, role: 'third_party',
      senderId, to: who.to, redactions: redactionsOf(who.sealed), preview,
      data: { url: who.url, signIn: who.signIn, questionId: open.length === 1 ? open[0].question_id : '',
        ...(await require('./question-labels').clarificationEmailData(db, b.ws, open)), count: open.length,
        sentDay: b.f.day(link.emailed_at || link.created_at), until: b.f.day(link.expires_at), ...(await titleOfQuestionnaire(db, workspaceId, open[0].questionnaire_id)),
        contact: await contactFor(db, b, link.created_by) } });
  });
}

function clarificationAnswered(db, { workspaceId, assessmentId, clarificationId }) {
  return safely('clarificationAnswered', async () => {
    const b = await base(db, workspaceId, assessmentId);
    if (!b) return;
    const c = await db.prepare('SELECT * FROM tp_clarifications WHERE workspace_id = ? AND id = ?').get(workspaceId, clarificationId);
    if (!c || !c.responded_at) return;
    const answer = await db.prepare('SELECT id FROM tp_answers WHERE workspace_id = ? AND questionnaire_id = ? AND question_id = ?')
      .get(workspaceId, c.questionnaire_id, c.question_id);
    for (const u of (await consultants(db, b, { linkCreator: c.asked_by })).filter(reachable)) {
      await deliver(db, b, { kind: 'consultant_clarification_answered', key: `clarification_answered:${c.id}:u${u.id}`, role: 'consultant', to: u,
        data: { questionId: c.question_id, response: c.response, withFile: !!c.response_evidence_id,
          url: abs(`${assessmentPath(b)}?step=review&answers=all${answer ? `#answer-${answer.id}` : ''}`) } });
    }
  });
}

function findingAfterRecommendation(db, { workspaceId, assessmentId, findingId }) {
  return safely('findingAfterRecommendation', async () => {
    const b = await base(db, workspaceId, assessmentId);
    if (!b) return;
    const f = await db.prepare('SELECT id, title, after_recommendation_id FROM tp_findings WHERE workspace_id = ? AND id = ?').get(workspaceId, findingId);
    const owner = await userRow(db, b.a.client_decision_owner_id);
    if (!f || !f.after_recommendation_id || !reachable(owner)) return;
    await deliver(db, b, { kind: 'client_finding_after_recommendation', key: `client_finding_after_recommendation:${f.id}:u${owner.id}`, role: 'client', to: owner,
      data: { findingTitle: f.title, url: abs(portalRecPath(b, f.after_recommendation_id)) } });
  });
}

function recommendationIssued(db, { workspaceId, assessmentId, recommendationId }) {
  return safely('recommendationIssued', async () => {
    const b = await base(db, workspaceId, assessmentId);
    if (!b) return;
    const r = await db.prepare('SELECT * FROM tp_recommendations WHERE workspace_id = ? AND id = ?').get(workspaceId, recommendationId);
    const owner = await userRow(db, b.a.client_decision_owner_id);
    if (!r || r.status !== 'issued' || !reachable(owner)) return;
    const replaced = await db.prepare(`SELECT d.id FROM tp_client_decisions d JOIN tp_recommendations p ON p.workspace_id = d.workspace_id AND p.id = d.recommendation_id
      WHERE d.workspace_id = ? AND p.superseded_by_id = ? AND d.outcome <> 'request_more_information'`).get(workspaceId, r.id);
    if (replaced) {
      await deliver(db, b, { kind: 'client_recommendation_revised', key: `client_recommendation_revised:${r.id}:u${owner.id}`, role: 'client', to: owner,
        data: { outcomeLabel: require('./recommendations').outcomeLabel(b.a.type, r.outcome), version: r.version, url: abs(portalRecPath(b, r.id)) } });
      return;
    }
    await deliver(db, b, { kind: 'client_decision_needed', key: `client_decision_needed:${r.id}:u${owner.id}`, role: 'client', to: owner,
      data: { outcomeLabel: require('./recommendations').outcomeLabel(b.a.type, r.outcome), version: r.version, url: abs(portalRecPath(b, r.id)) } });
  });
}

function reviewComplete(db, { workspaceId, assessmentId, decisionId = null }) {
  return safely('reviewComplete', async () => {
    const b = await base(db, workspaceId, assessmentId);
    if (!b || !['recommendation_issued', 'completed'].includes(b.a.status)) return;
    const found = await issueLinkFor(db, workspaceId, assessmentId);
    const link = found && !(await require('./link-access').recipientGone(db, found)) ? found : null;
    const main = !found || link || await fallbackOn(db, b, 'vendor_review_complete') ? await mainContact(db, workspaceId, b.a.third_party_id) : null;
    const to = link ? { name: link.recipient_name, email: link.recipient_email } : main ? { name: main.name, email: main.email } : null;
    if (!to || !to.email) return;
    const sealed = link ? sealedLink(link) : null;
    const waiting = (await db.prepare(`SELECT COUNT(*)::int AS n FROM tp_issues i LEFT JOIN tp_findings f ON f.workspace_id = i.workspace_id AND f.id = i.finding_id
      WHERE i.workspace_id = ? AND i.assessment_id = ? AND i.status = 'open' AND COALESCE(f.status, 'open') = 'open'`).get(workspaceId, assessmentId)).n;
    const latestRec = await db.prepare(`SELECT r.id FROM tp_recommendations r
      WHERE r.workspace_id = ? AND r.assessment_id = ? AND r.status = 'issued'
        AND tp_condition_trackable(r.workspace_id, r.id)
      ORDER BY r.version DESC LIMIT 1`).get(workspaceId, assessmentId);
    const vendorConds = latestRec ? await db.prepare(`SELECT description, to_char(due_date, 'YYYY-MM-DD') AS due_date FROM tp_conditions
      WHERE workspace_id = ? AND recommendation_id = ? AND owner = 'vendor' AND status NOT IN ('verified', 'waived')
      ORDER BY position, id`).all(workspaceId, latestRec.id) : [];
    const conditions = vendorConds.map(c => ({ text: c.description, due: c.due_date ? b.f.day(c.due_date) : '' }));
    if (decisionId && !conditions.length) return;
    const primary = await db.prepare(`SELECT status, not_returned FROM tp_questionnaires WHERE workspace_id = ? AND assessment_id = ? AND kind = 'primary'`).get(workspaceId, assessmentId);
    const notReturned = !!(primary && primary.status === 'closed' && primary.not_returned);
    const key = decisionId ? `vendor_review_complete:${assessmentId}:decision:${decisionId}` : `vendor_review_complete:${assessmentId}`;
    await deliver(db, b, { kind: 'vendor_review_complete', key, role: 'third_party', to,
      redactions: redactionsOf(sealed),
      data: { url: sealed ? sealed.url : signInUrl(), signIn: !sealed, issuesWaiting: waiting, conditions, afterDecision: !!decisionId, notReturned,
        sentDay: link ? b.f.day(link.emailed_at || link.created_at) : '', until: link ? b.f.day(link.expires_at) : '',
        contact: await contactFor(db, b, link ? link.created_by : null) } });
  });
}

function clientDecided(db, { workspaceId, assessmentId, decisionId }) {
  return safely('clientDecided', async () => {
    const b = await base(db, workspaceId, assessmentId);
    if (!b) return;
    const d = await db.prepare(`SELECT d.*, to_char(d.planned_exit_date, 'YYYY-MM-DD') AS planned_exit_day,
        to_char(d.risk_acceptance_until, 'YYYY-MM-DD') AS risk_acceptance_day,
        r.version, r.outcome AS recommended_outcome, u.name AS decider_name FROM tp_client_decisions d
      JOIN tp_recommendations r ON r.workspace_id = d.workspace_id AND r.id = d.recommendation_id
      LEFT JOIN users u ON u.id = d.decided_by WHERE d.workspace_id = ? AND d.id = ?`).get(workspaceId, decisionId);
    if (!d) return;
    const label = o => require('./decisions').outcomeLabel(b.a.type, o);
    for (const u of (await consultants(db, b, { includeAuthor: true })).filter(reachable)) {
      await deliver(db, b, { kind: 'consultant_client_decided', key: `client_decided:${d.id}:u${u.id}`, role: 'consultant', to: u,
        data: { outcomeLabel: d.outcome === 'reject' && b.a.type === 'reassessment' && d.planned_exit_day ? `${label(d.outcome)} by ${b.f.day(d.planned_exit_day)}` : label(d.outcome),
          recommendedLabel: label(d.recommended_outcome), version: d.version, deciderName: d.decider_name,
          diverges: !!d.diverges, riskUntil: d.risk_acceptance_day && require('./decisions').acceptsRisk(d.outcome, d.recommended_outcome) ? b.f.day(d.risk_acceptance_day) : '', rationale: d.rationale,
          url: abs(`${assessmentPath(b)}?step=decision`) } });
    }
    if (d.outcome === 'approve_with_conditions' || (d.outcome === 'reject' && b.a.type === 'reassessment')) {
      await reviewComplete(db, { workspaceId, assessmentId, decisionId: d.id });
    }
  });
}

async function issueLinkFor(db, workspaceId, assessmentId) {
  return await db.prepare(`SELECT r.* FROM tp_vendor_requests r
    JOIN tp_questionnaires q ON q.workspace_id = r.workspace_id AND q.id = r.questionnaire_id
    WHERE r.workspace_id = ? AND r.assessment_id = ? AND r.status IN ('active', 'submitted')
    AND r.expires_at > now() ORDER BY (q.kind = 'primary') DESC, r.created_at DESC LIMIT 1`).get(workspaceId, assessmentId);
}

async function issueRecipient(db, b, workspaceId, assessmentId, issueId, kind = 'vendor_issue_shared') {
  const found = await issueLinkFor(db, workspaceId, assessmentId);
  const link = found && !(await require('./link-access').recipientGone(db, found)) ? found : null;
  const sealed = link ? sealedLink(link) : null;
  const main = !found || link || await fallbackOn(db, b, kind) ? await mainContact(db, workspaceId, b.a.third_party_id) : null;
  const to = link ? { name: link.recipient_name, email: link.recipient_email } : main ? { name: main.name, email: main.email } : null;
  if (!to || !to.email) return null;
  return {
    to,
    url: sealed ? `${sealed.url}/issues#issue-${issueId}` : signInUrl(),
    signIn: !sealed,
    redactions: redactionsOf(sealed),
    sentDay: link ? b.f.day(link.emailed_at || link.created_at) : '',
    until: link ? b.f.day(link.expires_at) : '',
    contact: await contactFor(db, b, link ? link.created_by : null),
  };
}

function issueShared(db, { workspaceId, assessmentId, issueId }) {
  return safely('issueShared', async () => {
    const b = await base(db, workspaceId, assessmentId);
    if (!b) return;
    const issue = await db.prepare('SELECT id, title, body, status, row_version FROM tp_issues WHERE workspace_id = ? AND id = ?').get(workspaceId, issueId);
    if (!issue || issue.status === 'withdrawn') return;
    const r = await issueRecipient(db, b, workspaceId, assessmentId, issue.id);
    if (!r) return { sent: false, reason: 'no_recipient' };
    await deliver(db, b, { kind: 'vendor_issue_shared', key: `vendor_issue_shared:${issue.id}:${issue.row_version}`, role: 'third_party',
      to: r.to, redactions: r.redactions,
      data: { url: r.url, signIn: r.signIn, issueTitle: issue.title, issueBody: issue.body, sentDay: r.sentDay, until: r.until, contact: r.contact } });
    return { sent: true };
  });
}

function issueFirmUpdate(db, { workspaceId, assessmentId, issueId, agreed = false }) {
  return safely('issueFirmUpdate', async () => {
    const b = await base(db, workspaceId, assessmentId);
    if (!b) return;
    const issue = await db.prepare(`SELECT id, title, status, agreed_fix, to_char(agreed_date, 'YYYY-MM-DD') AS agreed_date, row_version
      FROM tp_issues WHERE workspace_id = ? AND id = ?`).get(workspaceId, issueId);
    if (!issue || issue.status === 'withdrawn' || (agreed && issue.status !== 'agreed')) return;
    const m = agreed ? null : await db.prepare(`SELECT id, body FROM tp_issue_messages WHERE workspace_id = ? AND issue_id = ? AND author_kind = 'firm' AND NOT internal
      ORDER BY id DESC LIMIT 1`).get(workspaceId, issueId);
    if (!agreed && !m) return;
    const r = await issueRecipient(db, b, workspaceId, assessmentId, issue.id, 'vendor_issue_update');
    if (!r) return;
    await deliver(db, b, { kind: 'vendor_issue_update', key: agreed ? `vendor_issue_agreed:${issue.id}:${issue.row_version}` : `vendor_issue_reply:${m.id}`,
      role: 'third_party', to: r.to, redactions: r.redactions,
      data: { url: r.url, signIn: r.signIn, agreed, issueTitle: issue.title, body: m ? m.body : '', agreedFix: issue.agreed_fix, agreedDay: issue.agreed_date ? b.f.day(issue.agreed_date) : '',
        sentDay: r.sentDay, until: r.until, contact: r.contact } });
  });
}

async function portalEmail(db, kind, { workspaceId, to, data, key }) {
  return safely(kind, async () => {
    const ws = await db.prepare('SELECT id, firm_id, client_name, brand_display_name, lead_consultant_id FROM workspaces WHERE id = ?').get(workspaceId);
    if (!ws) return null;
    const item = rules().withClient(await rules().load(db, ws.firm_id, kind), ws.id);
    if (!item.cfg.enabled) return { sent: false, reason: OFF_REASON };
    const b = { ws, a: null, clientName: ws.brand_display_name || ws.client_name };
    if (!(await rules().matches(db, b, item.cfg.conditions))) return { sent: false, reason: CONDITIONS_REASON };
    const firm = await require('./vendor-portal').firmBrand(db, ws.firm_id);
    const att = await attach(db, item, b, to.email);
    const d = { ...data, toName: to.name, firmName: firm.name, clientName: b.clientName, url: abs(require('./vendor-session').PORTAL_PATH + 'sign-in'), ...att.data };
    const m = rules().renderWith(item, d);
    const replyTo = await rules().replyToFor(db, b, item.cfg);
    const r = await lazyEmail().sendEmail({ to: to.email, subject: m.subject, html: m.html, text: m.text, firmId: ws.firm_id, workspaceId: ws.id, relatedType: `tprm:${kind}`,
      idempotencyKey: key, replyToOverride: replyTo || undefined, outboxRedactions: att.redactions });
    if (r && r.ok) await sendCopies(db, b, item, { kind, key: key || `${kind}:${Date.now()}`, to, data: d });
    return { sent: true };
  });
}

async function signInCode(db, { email, code, firmId, firmName, minutes }) {
  return safely('signInCode', async () => {
    const m = lazyEmail().renderTprmEmail('vendor_sign_in_code', { code, firmName, minutes });
    await lazyEmail().sendEmail({ to: email, subject: m.subject, html: m.html, firmId, relatedType: 'tprm:vendor_sign_in_code', outboxRedactions: [code] });
    return { sent: true };
  });
}

async function signInLinks(db, { email, firmId, firmName, links, minutes }) {
  return safely('signInLinks', async () => {
    const list = links.map(l => ({ clientName: l.clientName, url: abs(`/vendor/p/in/${l.token}`) }));
    const m = lazyEmail().renderTprmEmail('vendor_sign_in_links', { firmName, links: list, minutes });
    await lazyEmail().sendEmail({ to: email, subject: m.subject, html: m.html, firmId, relatedType: 'tprm:vendor_sign_in_links', outboxRedactions: links.map(l => l.token) });
    return { sent: true };
  });
}

function issueVendorReplied(db, { workspaceId, assessmentId, issueId }) {
  return safely('issueVendorReplied', async () => {
    const b = await base(db, workspaceId, assessmentId);
    if (!b) return;
    const issue = await db.prepare('SELECT id, title FROM tp_issues WHERE workspace_id = ? AND id = ?').get(workspaceId, issueId);
    const m = issue && await db.prepare(`SELECT id, body, proposed_fix, to_char(proposed_date, 'YYYY-MM-DD') AS proposed_date FROM tp_issue_messages
      WHERE workspace_id = ? AND issue_id = ? AND author_kind = 'third_party' ORDER BY id DESC LIMIT 1`).get(workspaceId, issueId);
    if (!m) return;
    for (const u of (await consultants(db, b, { includeAuthor: true })).filter(reachable)) {
      await deliver(db, b, { kind: 'consultant_issue_reply', key: `issue_reply:${m.id}:u${u.id}`, role: 'consultant', to: u,
        data: { issueTitle: issue.title, proposed: !!m.proposed_fix, proposedFix: m.proposed_fix, proposedDay: m.proposed_date ? b.f.day(m.proposed_date) : '',
          body: m.body, url: abs(`${assessmentPath(b)}?step=evidence#issue-${issue.id}`) } });
    }
  });
}

function proofSubmitted(db, { workspaceId, assessmentId, proofId, conditionId }) {
  return safely('proofSubmitted', async () => {
    const b = await base(db, workspaceId, assessmentId);
    if (!b) return;
    const c = await db.prepare('SELECT * FROM tp_conditions WHERE workspace_id = ? AND id = ?').get(workspaceId, conditionId);
    const p = await db.prepare('SELECT * FROM tp_condition_proofs WHERE workspace_id = ? AND id = ?').get(workspaceId, proofId);
    if (!c || !p) return;
    const files = (await db.prepare('SELECT COUNT(*)::int AS n FROM tp_condition_proof_files WHERE workspace_id = ? AND proof_id = ?').get(workspaceId, proofId)).n;
    for (const u of (await consultants(db, b, { includeAuthor: true })).filter(reachable)) {
      await deliver(db, b, { kind: 'consultant_proof_uploaded', key: `proof_uploaded:${p.id}:u${u.id}`, role: 'consultant', to: u,
        data: { position: c.position, conditionText: c.description, files, note: p.note, url: abs(`${assessmentPath(b)}?step=decision#conditions`) } });
    }
  });
}

async function conditionRecipient(db, b, recommendationId, linkId) {
  const left = require('./link-access').recipientLeft('l', 'a.third_party_id');
  const link = await db.prepare(`SELECT l.id, l.recipient_name, l.recipient_email, l.created_by, ${left} AS recipient_left,
      CASE WHEN l.status = 'active' AND l.expires_at > now() THEN l.expires_at END AS open_until
    FROM tp_condition_links l JOIN tp_assessments a ON a.workspace_id = l.workspace_id AND a.id = l.assessment_id
    WHERE l.workspace_id = ? AND l.recommendation_id = ? AND (l.status = 'active' OR (l.status = 'revoked' AND l.revoke_reason = ?))
    ORDER BY (l.id = ?) DESC, l.id DESC LIMIT 1`).get(b.ws.id, recommendationId, require('./condition-links').REVOKE_REASONS.met, Number(linkId) || 0);
  if (link && !link.recipient_left && link.recipient_email) return { to: { name: link.recipient_name, email: link.recipient_email }, linkCreator: link.created_by, linkUntil: link.open_until || null };
  const main = await mainContact(db, b.ws.id, b.a.third_party_id);
  return main && main.email ? { to: { name: main.name, email: main.email }, linkCreator: link ? link.created_by : null, linkUntil: null } : null;
}

async function supplierReachable(db, recommendationIds) {
  const ids = [...new Set((recommendationIds || []).map(Number).filter(Number.isSafeInteger))];
  if (!ids.length) return new Set();
  const left = require('./link-access').recipientLeft('l', 'a.third_party_id');
  const rows = await db.prepare(`SELECT rec.id,
      (SELECT NOT ${left} AND l.recipient_email IS NOT NULL FROM tp_condition_links l JOIN tp_assessments a ON a.workspace_id = l.workspace_id AND a.id = l.assessment_id
        WHERE l.workspace_id = rec.workspace_id AND l.recommendation_id = rec.id AND (l.status = 'active' OR (l.status = 'revoked' AND l.revoke_reason = ?))
        ORDER BY l.id DESC LIMIT 1) AS link_ok,
      EXISTS (SELECT 1 FROM tp_assessments a2 JOIN tp_vendor_people m ON m.workspace_id = a2.workspace_id AND m.third_party_id = a2.third_party_id
        WHERE a2.workspace_id = rec.workspace_id AND a2.id = rec.assessment_id AND m.status = 'active' AND m.role = 'main' AND m.email IS NOT NULL) AS main_ok
    FROM tp_recommendations rec WHERE rec.id IN (${ids.map(() => '?').join(',')})`).all(require('./condition-links').REVOKE_REASONS.met, ...ids);
  return new Set(rows.filter(r => r.link_ok || r.main_ok).map(r => Number(r.id)));
}

async function conditionRow(db, workspaceId, conditionId) {
  return await db.prepare(`SELECT c.id, c.recommendation_id, c.position, c.description, c.owner, c.status, c.due_date::text AS due_date,
      c.waive_until::text AS waive_until, c.row_version FROM tp_conditions c WHERE c.workspace_id = ? AND c.id = ?`).get(workspaceId, conditionId);
}

async function clientOn(db, workspaceId) {
  return await require('./settings').isEnabled(db, workspaceId);
}

const conditionHref = (b, c) => `${assessmentPath(b)}?tab=findings&part=conditions#condition-${Number(c.id)}`;

async function conditionData(db, b, c, r = null) {
  return {
    position: c.position, conditionText: c.description, dueDay: c.due_date ? b.f.day(c.due_date) : '', owner: c.owner,
    ...(r ? { linkUntil: r.linkUntil ? b.f.day(r.linkUntil) : '', contact: await contactFor(db, b, r.linkCreator) } : { url: abs(`${portalRecPath(b, c.recommendation_id)}#conditions`) }),
  };
}

async function remainingFor(db, b, c) {
  const { stateOf } = require('./conditions');
  const today = require('../dates').todayFor(b.ws);
  const others = await db.prepare(`SELECT status, due_date::text AS due_date, waive_until::text AS waive_until FROM tp_conditions
    WHERE workspace_id = ? AND recommendation_id = ? AND owner = 'vendor'`).all(b.ws.id, c.recommendation_id);
  return others.filter(o => !stateOf(o, today).met).length;
}

function evidenceReturned(db, { workspaceId, assessmentId, conditionId, proofId }) {
  return safely('evidenceReturned', async () => {
    const b = await base(db, workspaceId, assessmentId);
    if (!b) return null;
    const c = await conditionRow(db, workspaceId, conditionId);
    const proof = await db.prepare(`SELECT id, condition_link_id, submitted_by_kind, review_comment FROM tp_condition_proofs
      WHERE workspace_id = ? AND id = ? AND condition_id = ? AND review_status = 'changes_requested'`).get(workspaceId, Number(proofId) || 0, conditionId);
    if (!c || !proof || c.status !== 'changes_requested') return null;
    if (c.owner === 'vendor') {
      if (proof.submitted_by_kind !== 'vendor') return null;
      const r = await conditionRecipient(db, b, c.recommendation_id, proof.condition_link_id);
      if (!r) return null;
      return await deliver(db, b, { kind: 'vendor_evidence_returned', key: `vendor_evidence_returned:${proof.id}`, role: 'third_party', to: r.to,
        data: { ...(await conditionData(db, b, c, r)), comment: proof.review_comment || '' } });
    }
    if (c.owner !== 'client' || !(await clientOn(db, workspaceId))) return null;
    const owner = await userRow(db, b.a.client_decision_owner_id);
    if (!reachable(owner)) return null;
    return await deliver(db, b, { kind: 'client_evidence_returned', key: `client_evidence_returned:${proof.id}:u${owner.id}`, role: 'client', to: owner,
      data: { ...(await conditionData(db, b, c)), comment: proof.review_comment || '' } });
  });
}

function conditionWaived(db, { workspaceId, assessmentId, conditionId }) {
  return safely('conditionWaived', async () => {
    const b = await base(db, workspaceId, assessmentId);
    if (!b) return null;
    const c = await conditionRow(db, workspaceId, conditionId);
    if (!c || c.status !== 'waived') return null;
    const waivedUntil = c.waive_until ? b.f.day(c.waive_until) : '';
    if (c.owner === 'vendor') {
      const r = await conditionRecipient(db, b, c.recommendation_id, null);
      if (!r) return null;
      return await deliver(db, b, { kind: 'vendor_condition_waived', key: `vendor_condition_waived:${c.id}:${c.row_version}`, role: 'third_party', to: r.to,
        data: { ...(await conditionData(db, b, c, r)), waivedUntil, remaining: await remainingFor(db, b, c) } });
    }
    if (c.owner !== 'client' || !(await clientOn(db, workspaceId))) return null;
    const owner = await userRow(db, b.a.client_decision_owner_id);
    if (!reachable(owner)) return null;
    return await deliver(db, b, { kind: 'client_condition_waived', key: `client_condition_waived:${c.id}:${c.row_version}:u${owner.id}`, role: 'client', to: owner,
      data: { ...(await conditionData(db, b, c)), waivedUntil } });
  });
}

function proofAccepted(db, { workspaceId, assessmentId, conditionId }) {
  return safely('proofAccepted', async () => {
    const b = await base(db, workspaceId, assessmentId);
    if (!b) return;
    const c = await db.prepare(`SELECT id, recommendation_id, position, description, owner, status FROM tp_conditions
      WHERE workspace_id = ? AND id = ?`).get(workspaceId, conditionId);
    if (!c || c.owner !== 'vendor' || c.status !== 'verified') return;
    const proof = await db.prepare(`SELECT id, condition_link_id, submitted_by_kind FROM tp_condition_proofs WHERE workspace_id = ? AND condition_id = ?
      AND review_status = 'verified' ORDER BY id DESC LIMIT 1`).get(workspaceId, c.id);
    if (!proof) return;
    const r = await conditionRecipient(db, b, c.recommendation_id, proof.condition_link_id);
    if (!r) return;
    const { stateOf } = require('./conditions');
    const today = require('../dates').todayFor(b.ws);
    const others = await db.prepare(`SELECT status, due_date::text AS due_date, waive_until::text AS waive_until FROM tp_conditions
      WHERE workspace_id = ? AND recommendation_id = ? AND owner = 'vendor'`).all(workspaceId, c.recommendation_id);
    const remaining = others.filter(o => !stateOf(o, today).met).length;
    await deliver(db, b, { kind: 'vendor_proof_accepted', key: `proof_accepted:${c.id}:${proof.id}`, role: 'third_party', to: r.to,
      data: { position: c.position, conditionText: c.description, remaining, fromFirm: proof.submitted_by_kind !== 'vendor', contact: await contactFor(db, b, r.linkCreator) } });
  });
}

async function conditionsLinkEmail(db, { workspaceId, assessmentId, link, url, preview = false }) {
  const r = await safely('conditionsLinkEmail', async () => {
    const b = await base(db, workspaceId, assessmentId);
    if (!b) return { ok: false, error: 'The assessment was not found.' };
    const conds = await db.prepare(`SELECT description, due_date::text AS due_date FROM tp_conditions WHERE workspace_id = ? AND recommendation_id = ?
      AND owner = 'vendor' AND status IN ('open', 'changes_requested') ORDER BY position`).all(workspaceId, link.recommendation_id);
    const res = await deliver(db, b, { kind: 'conditions_link', key: `conditions_link:${link.id}`, role: 'third_party', manual: true, senderId: link.created_by || null, preview,
      to: { name: link.recipient_name, email: link.recipient_email }, redactions: [url, String(url).split('/').pop()],
      data: { url, until: b.f.day(link.expires_at), conditions: conds.map(c => ({ text: c.description, due: c.due_date ? b.f.day(c.due_date) : '' })),
        contact: await contactFor(db, b, link.created_by) } });
    if (res && res.skipped === 'exited') return { ok: false, error: EXITED_REASON };
    if (res && res.skipped === 'off') return { ok: false, error: OFF_REASON };
    if (res && res.skipped === 'conditions') return { ok: false, error: CONDITIONS_REASON };
    return res && res.skipped === 'disabled' ? { ok: false, error: 'email delivery is switched off on this server' } : res;
  });
  if (r && r.preview) return { ok: true, preview: r.preview };
  return r && r.ok ? { ok: true } : { ok: false, error: (r && r.error) || 'The email could not be sent.' };
}

async function answeredCount(db, workspaceId, questionnaireId, total) {
  try {
    const c = await require('./vendor-answers').progressCounts(db, { workspaceId: Number(workspaceId), questionnaireId: Number(questionnaireId) });
    return { answered: c.answered, total: c.total };
  } catch (err) {
    console.error('[tprm.messages.answeredCount]', err && err.message);
    const n = (await db.prepare(`SELECT COUNT(*)::int AS n FROM tp_answers WHERE workspace_id = ? AND questionnaire_id = ? AND response IS NOT NULL`)
      .get(workspaceId, questionnaireId)).n;
    return { answered: n, total: Number(total) || 0 };
  }
}

function titleData(link) {
  if (!link || link.q_kind !== 'extra') return {};
  return { questionnaireTitle: require('./questionnaires').titleOf({ kind: link.q_kind, template: link.q_template }) };
}

async function titleOfQuestionnaire(db, workspaceId, questionnaireId) {
  const q = await db.prepare('SELECT kind, template FROM tp_questionnaires WHERE workspace_id = ? AND id = ?').get(workspaceId, questionnaireId);
  return q ? titleData({ q_kind: q.kind, q_template: q.template }) : {};
}

function vendorTiming(cfgOf) {
  const get = k => (cfgOf ? cfgOf(k) : rules().standardConfig(k));
  return { r7: get('vendor_reminder_7'), r1: get('vendor_reminder_1'), overdue: get('vendor_overdue') };
}

function vendorReminderKind(link, now, timing = null) {
  const t = timing || vendorTiming();
  const exp = new Date(link.expires_at).getTime();
  const life = exp - new Date(link.created_at).getTime();
  const left = exp - now.getTime();
  if (left <= 0) return left > -(t.overdue.timing.window + sendTime.slack(t.overdue.sendAt)) * DAY ? 'vendor_overdue' : null;
  if (left <= t.r1.timing.days * DAY) return life >= t.r1.timing.minOpen * DAY ? 'vendor_reminder_1' : null;
  if (left <= t.r7.timing.days * DAY) return life >= t.r7.timing.minOpen * DAY ? 'vendor_reminder_7' : null;
  return null;
}

function vendorOccurrence(kind, link, now, t) {
  const cfg = kind === 'vendor_reminder_7' ? t.r7 : kind === 'vendor_reminder_1' ? t.r1 : t.overdue;
  if (kind === 'vendor_overdue') return 1;
  const first = new Date(link.expires_at).getTime() - cfg.timing.days * DAY;
  return rules().occurrence(now.getTime() - first, cfg);
}

function vendorDueAt(kind, link, cfg, occ) {
  if (kind === 'vendor_overdue') return new Date(link.expires_at);
  return new Date(new Date(link.expires_at).getTime() - cfg.timing.days * DAY + (occ - 1) * (cfg.repeat.every || 0) * DAY);
}

function dueBefore(cfg, row, now, dueYmd) {
  const s = cfg.sendAt;
  const zone = sendTime.zoneOfRow(row);
  const left = s ? sendTime.daysBetween(sendTime.localToday(now, zone), dueYmd) : Number(row.days_left);
  if (left < 0 || left > cfg.timing.days) return 0;
  const occ = rules().occurrence((cfg.timing.days - left) * DAY, cfg);
  if (!occ || !s) return occ;
  const day = sendTime.ymdPlus(dueYmd, -cfg.timing.days + (occ - 1) * (cfg.repeat.every || 0));
  return sendTime.ready(s, day, now, zone) ? occ : 0;
}

function dueAfter(cfg, row, now, dueYmd, legacyLate) {
  const s = cfg.sendAt;
  if (!s) return legacyLate >= 1 && legacyLate <= cfg.timing.window;
  const zone = sendTime.zoneOfRow(row);
  const late = sendTime.daysBetween(dueYmd, sendTime.localToday(now, zone));
  const trigger = sendTime.ymdPlus(dueYmd, 1);
  const shift = sendTime.daysBetween(trigger, sendTime.goDay(trigger, s.workdays));
  return late >= 1 && late - shift <= cfg.timing.window && sendTime.ready(s, trigger, now, zone);
}

async function reminders(db, { now = new Date() } = {}) {
  const at = now.toISOString();
  let sent = 0;
  const count = r => { if (r && r.ok) sent += 1; };
  const R = rules();
  const configs = await R.loadAll(db, ['vendor_reminder_7', 'vendor_reminder_1', 'vendor_overdue', 'client_decision_reminder', 'client_condition_due',
    ...DATED_KINDS]);
  const firms = (await db.prepare('SELECT DISTINCT firm_id FROM workspaces WHERE firm_id IS NOT NULL').all()).map(f => Number(f.firm_id));
  const across = (kind, pick, fn) => [R.standardConfig(kind), ...firms.map(f => configs.get(f, kind))].map(pick).reduce((a, b) => fn(a, b));
  const maxAhead = Math.max(across('vendor_reminder_7', c => c.timing.days, Math.max), across('vendor_reminder_1', c => c.timing.days, Math.max));
  const maxBehind = across('vendor_overdue', c => c.timing.window, Math.max) + 3;
  const links = await db.prepare(`SELECT v.*, w.firm_id, ${ZONE_COLS}, q.vendor_question_count, q.kind AS q_kind, q.template AS q_template FROM tp_vendor_requests v
    JOIN tp_questionnaires q ON q.workspace_id = v.workspace_id AND q.id = v.questionnaire_id
    JOIN tp_assessments a ON a.workspace_id = v.workspace_id AND a.id = v.assessment_id
    JOIN workspaces w ON w.id = v.workspace_id
    JOIN tp_client_settings cs ON cs.workspace_id = v.workspace_id AND cs.enabled AND cs.vendor_reminders
    WHERE v.status = 'active' AND q.status IN ('sent', 'in_progress')
      AND (a.status NOT IN ('completed', 'cancelled') OR (q.kind = 'extra' AND a.status <> 'cancelled'))
      AND v.expires_at > ?::timestamptz - (? * interval '1 day') AND v.expires_at <= ?::timestamptz + (? * interval '1 day')
    ORDER BY v.id`).all(at, maxBehind, at, maxAhead);
  for (const link of links) {
    const t = vendorTiming(k => configs.get(link.firm_id, k));
    const kind = vendorReminderKind(link, now, t);
    if (!kind) continue;
    const cfg = kind === 'vendor_reminder_7' ? t.r7 : kind === 'vendor_reminder_1' ? t.r1 : t.overdue;
    if (!cfg.enabled) continue;
    if (cfg.stop === 'opened' && link.last_opened_at) continue;
    const occ = vendorOccurrence(kind, link, now, t);
    if (!occ) continue;
    if (!sendTime.ready(cfg.sendAt, vendorDueAt(kind, link, cfg, occ), now, sendTime.zoneOfRow(link))) continue;
    await safely('reminders.vendor', async () => {
      const b = await base(db, link.workspace_id, link.assessment_id);
      if (!b) return;
      const who = await addressee(db, b, link, now, { fallback: cfg.fallback });
      if (!who) return;
      const overdue = kind === 'vendor_overdue';
      count(await deliver(db, b, { kind, key: R.occurrenceKey(`${kind}:${link.id}`, occ), role: 'third_party', to: who.to,
        redactions: overdue ? [] : redactionsOf(who.sealed),
        data: { url: overdue ? null : who.url, signIn: !overdue && who.signIn, sentDay: b.f.day(link.emailed_at || link.created_at), until: b.f.day(link.expires_at), ...titleData(link),
          questionnaireId: link.questionnaire_id,
          ...(await answeredCount(db, link.workspace_id, link.questionnaire_id, link.vendor_question_count)), contact: await contactFor(db, b, link.created_by) } }));
    });
  }

  const dr = k => configs.get(k, 'client_decision_reminder');
  const minDays = across('client_decision_reminder', c => c.timing.days, Math.min);
  const maxSpan = across('client_decision_reminder', c => c.timing.days + (c.repeat.times - 1) * c.repeat.every + (c.timing.window - c.timing.days), Math.max) + 3;
  const recs = await db.prepare(`SELECT r.id, r.workspace_id, r.assessment_id, r.issued_at, r.outcome, r.version, w.firm_id, ${ZONE_COLS} FROM tp_recommendations r
    JOIN tp_assessments a ON a.workspace_id = r.workspace_id AND a.id = r.assessment_id
    JOIN workspaces w ON w.id = r.workspace_id
    JOIN tp_client_settings cs ON cs.workspace_id = r.workspace_id AND cs.enabled
    WHERE r.status = 'issued' AND a.status = 'recommendation_issued' AND a.client_decision_owner_id IS NOT NULL
      AND r.issued_at <= ?::timestamptz - (? * interval '1 day') AND r.issued_at > ?::timestamptz - (? * interval '1 day')
      AND NOT EXISTS (SELECT 1 FROM tp_client_decisions d WHERE d.workspace_id = r.workspace_id AND d.recommendation_id = r.id)
    ORDER BY r.id`).all(at, minDays, at, maxSpan);
  for (const r of recs) {
    const cfg = dr(r.firm_id);
    if (!cfg.enabled) continue;
    const since = now.getTime() - (new Date(r.issued_at).getTime() + cfg.timing.days * DAY);
    const occ = R.occurrence(since, cfg);
    if (!occ) continue;
    const dueOcc = (occ - 1) * (cfg.repeat.every || 0) * DAY;
    if (since - dueOcc >= (cfg.timing.window - cfg.timing.days + sendTime.slack(cfg.sendAt)) * DAY) continue;
    if (!sendTime.ready(cfg.sendAt, new Date(new Date(r.issued_at).getTime() + cfg.timing.days * DAY + dueOcc), now, sendTime.zoneOfRow(r))) continue;
    await safely('reminders.decision', async () => {
      const b = await base(db, r.workspace_id, r.assessment_id);
      const owner = b && await userRow(db, b.a.client_decision_owner_id);
      if (!reachable(owner)) return;
      count(await deliver(db, b, { kind: 'client_decision_reminder', key: R.occurrenceKey(`client_decision_reminder:${r.id}:u${owner.id}`, occ), role: 'client', to: owner,
        data: { outcomeLabel: require('./recommendations').outcomeLabel(b.a.type, r.outcome), issuedDay: b.f.day(r.issued_at), url: abs(portalRecPath(b, r.id)) } }));
    });
  }

  const maxDue = across('client_condition_due', c => c.timing.days, Math.max);
  const conds = await db.prepare(`SELECT c.id, c.workspace_id, c.position, c.description, c.due_date::text AS due_date, c.recommendation_id, a.id AS assessment_id, w.firm_id,
      ${ZONE_COLS}, (c.due_date - (?::timestamptz)::date)::int AS days_left
    FROM tp_conditions c
    JOIN tp_recommendations r ON r.workspace_id = c.workspace_id AND r.id = c.recommendation_id
    JOIN tp_assessments a ON a.workspace_id = r.workspace_id AND a.id = r.assessment_id
    JOIN workspaces w ON w.id = c.workspace_id
    JOIN tp_client_settings cs ON cs.workspace_id = c.workspace_id AND cs.enabled
    WHERE c.owner = 'client' AND c.status IN ('open', 'changes_requested') AND r.status = 'issued' AND a.status = 'completed'
      AND a.client_decision_owner_id IS NOT NULL
      AND c.due_date >= (?::timestamptz)::date - 1 AND c.due_date <= (?::timestamptz)::date + ?::integer + 1
    ORDER BY c.id`).all(at, at, at, maxDue);
  for (const c of conds) {
    const cfg = configs.get(c.firm_id, 'client_condition_due');
    if (!cfg.enabled) continue;
    const occ = dueBefore(cfg, c, now, c.due_date);
    if (!occ) continue;
    await safely('reminders.condition', async () => {
      const b = await base(db, c.workspace_id, c.assessment_id);
      if (b && await remindedToday(db, b, c.id, now)) return;
      const owner = b && await userRow(db, b.a.client_decision_owner_id);
      if (!reachable(owner)) return;
      count(await deliver(db, b, { kind: 'client_condition_due', key: R.occurrenceKey(`client_condition_due:${c.id}:${c.due_date}:u${owner.id}`, occ), role: 'client', to: owner,
        data: { position: c.position, conditionText: c.description, dueDay: b.f.day(c.due_date), url: abs(portalRecPath(b, c.recommendation_id)) } }));
    });
  }
  sent += await datedReminders(db, { now, configs, across });
  sent += await require('./own-email-send').dated(db, { now });
  return sent;
}

const DATED_KINDS = Object.freeze(['vendor_condition_due', 'vendor_condition_overdue', 'client_condition_overdue', 'consultant_condition_overdue', 'consultant_document_expiring']);
const REMIND_KEY = 'condition_remind';
const ymdPlus = (ymd, n) => new Date(Date.parse(`${String(ymd).slice(0, 10)}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

async function startDays(db) {
  const rows = await db.prepare('SELECT kind, starts_on::text AS starts_on FROM tp_email_kind_starts').all();
  return Object.fromEntries(rows.map(r => [r.kind, r.starts_on]));
}

async function remindedToday(db, b, conditionId, now) {
  const key = `${REMIND_KEY}:${Number(conditionId)}:${require('../dates').todayFor(b.ws, b.firm || {}, now)}`;
  return !!(await db.prepare(`SELECT 1 FROM tp_events WHERE workspace_id = ? AND chain_type = 'assessment' AND chain_id = ? AND action = 'message.sent'
    AND after_state->>'key' = ? LIMIT 1`).get(b.ws.id, b.a.id, key));
}

async function datedReminders(db, { now, configs, across }) {
  const R = rules();
  const at = now.toISOString();
  const starts = await startDays(db);
  const begun = (kind, trigger) => !!starts[kind] && trigger >= starts[kind];
  let sent = 0;
  const count = r => { if (r && r.ok) sent += 1; };

  const maxDue = across('vendor_condition_due', c => c.timing.days, Math.max);
  const due = await db.prepare(`SELECT c.id, c.workspace_id, c.position, c.description, c.owner, c.due_date::text AS due_date, c.recommendation_id, a.id AS assessment_id, w.firm_id,
      ${ZONE_COLS}, (c.due_date - (?::timestamptz)::date)::int AS days_left
    FROM tp_conditions c
    JOIN tp_recommendations r ON r.workspace_id = c.workspace_id AND r.id = c.recommendation_id
    JOIN tp_assessments a ON a.workspace_id = r.workspace_id AND a.id = r.assessment_id
    JOIN tp_third_parties t ON t.workspace_id = a.workspace_id AND t.id = a.third_party_id AND t.status <> 'exited'
    JOIN workspaces w ON w.id = c.workspace_id
    JOIN tp_client_settings cs ON cs.workspace_id = c.workspace_id AND cs.enabled AND cs.vendor_reminders
    WHERE c.owner = 'vendor' AND c.status IN ('open', 'changes_requested') AND r.status = 'issued' AND a.status = 'completed'
      AND c.due_date >= (?::timestamptz)::date - 1 AND c.due_date <= (?::timestamptz)::date + ?::integer + 1
    ORDER BY c.id`).all(at, at, at, maxDue);
  for (const c of due) {
    const cfg = configs.get(c.firm_id, 'vendor_condition_due');
    if (!cfg.enabled || !begun('vendor_condition_due', ymdPlus(c.due_date, -cfg.timing.days))) continue;
    const occ = dueBefore(cfg, c, now, c.due_date);
    if (!occ) continue;
    await safely('reminders.vendorCondition', async () => {
      const b = await base(db, c.workspace_id, c.assessment_id);
      if (!b || await remindedToday(db, b, c.id, now)) return;
      const r = await conditionRecipient(db, b, c.recommendation_id, null);
      if (!r) return;
      count(await deliver(db, b, { kind: 'vendor_condition_due', key: R.occurrenceKey(`vendor_condition_due:${c.id}:${c.due_date}`, occ), role: 'third_party', to: r.to,
        data: await conditionData(db, b, c, r) }));
    });
  }

  const maxLate = Math.max(...['vendor_condition_overdue', 'client_condition_overdue', 'consultant_condition_overdue'].map(k => across(k, c => c.timing.window, Math.max)));
  const late = await db.prepare(`SELECT c.id, c.workspace_id, c.position, c.description, c.owner, c.due_date::text AS due_date, c.recommendation_id, a.id AS assessment_id,
      w.firm_id, cs.vendor_reminders, ${ZONE_COLS}, ((?::timestamptz)::date - c.due_date)::int AS days_late
    FROM tp_conditions c
    JOIN tp_recommendations r ON r.workspace_id = c.workspace_id AND r.id = c.recommendation_id
    JOIN tp_assessments a ON a.workspace_id = r.workspace_id AND a.id = r.assessment_id
    JOIN tp_third_parties t ON t.workspace_id = a.workspace_id AND t.id = a.third_party_id AND t.status <> 'exited'
    JOIN workspaces w ON w.id = c.workspace_id
    JOIN tp_client_settings cs ON cs.workspace_id = c.workspace_id AND cs.enabled
    WHERE c.owner IN ('vendor', 'client') AND c.status IN ('open', 'changes_requested') AND r.status = 'issued' AND a.status = 'completed'
      AND c.due_date < (?::timestamptz)::date + 1 AND c.due_date >= (?::timestamptz)::date - ?::integer - 3
    ORDER BY c.id`).all(at, at, at, maxLate);
  for (const c of late) {
    const trigger = ymdPlus(c.due_date, 1);
    const within = kind => { const cfg = configs.get(c.firm_id, kind); return cfg.enabled && dueAfter(cfg, c, now, c.due_date, Number(c.days_late)) && begun(kind, trigger); };
    const ownerKind = c.owner === 'vendor' ? 'vendor_condition_overdue' : 'client_condition_overdue';
    const toOwner = within(ownerKind) && (c.owner !== 'vendor' || c.vendor_reminders);
    const toLead = within('consultant_condition_overdue');
    if (!toOwner && !toLead) continue;
    await safely('reminders.overdue', async () => {
      const b = await base(db, c.workspace_id, c.assessment_id);
      if (!b) return;
      if (toOwner && !(await remindedToday(db, b, c.id, now))) {
        if (c.owner === 'vendor') {
          const r = await conditionRecipient(db, b, c.recommendation_id, null);
          if (r) {
            count(await deliver(db, b, { kind: ownerKind, key: `${ownerKind}:${c.id}:${c.due_date}`, role: 'third_party', to: r.to,
              data: { ...(await conditionData(db, b, c, r)), daysLate: c.days_late } }));
          }
        } else {
          const owner = await userRow(db, b.a.client_decision_owner_id);
          if (reachable(owner)) {
            count(await deliver(db, b, { kind: ownerKind, key: `${ownerKind}:${c.id}:${c.due_date}:u${owner.id}`, role: 'client', to: owner,
              data: { ...(await conditionData(db, b, c)), daysLate: c.days_late } }));
          }
        }
      }
      if (toLead) {
        const lead = await R.leadOf(db, b);
        if (!reachable(lead)) return;
        count(await deliver(db, b, { kind: 'consultant_condition_overdue', key: `consultant_condition_overdue:${c.id}:${c.due_date}:u${lead.id}`, role: 'consultant', to: lead,
          data: { position: c.position, conditionText: c.description, dueDay: b.f.day(c.due_date), daysLate: c.days_late, owner: c.owner,
            ownerLabel: c.owner === 'vendor' ? 'The supplier' : b.clientName, url: abs(conditionHref(b, c)) } }));
      }
    });
  }

  const maxDoc = across('consultant_document_expiring', c => c.timing.days, Math.max);
  const docs = await db.prepare(`SELECT d.id, d.workspace_id, d.third_party_id, d.kind, d.title, d.expires_on::text AS expires_on, d.shared_with_client, w.firm_id,
      ${ZONE_COLS}, (d.expires_on - (?::timestamptz)::date)::int AS days_left
    FROM tp_party_documents d
    JOIN tp_third_parties t ON t.workspace_id = d.workspace_id AND t.id = d.third_party_id AND t.status <> 'exited'
    JOIN workspaces w ON w.id = d.workspace_id
    JOIN tp_client_settings cs ON cs.workspace_id = d.workspace_id AND cs.enabled
    WHERE d.deleted_at IS NULL AND d.expires_on IS NOT NULL AND d.expires_on >= (?::timestamptz)::date - 1 AND d.expires_on <= (?::timestamptz)::date + ?::integer + 1
      AND NOT (d.kind IN ('iso27001_certificate', 'soc2_report') AND EXISTS (SELECT 1 FROM tp_party_documents n WHERE n.workspace_id = d.workspace_id
        AND n.third_party_id = d.third_party_id AND n.kind = d.kind AND n.deleted_at IS NULL AND n.id <> d.id AND n.expires_on > d.expires_on))
    ORDER BY d.id`).all(at, at, at, maxDoc);
  for (const d of docs) {
    const cfg = configs.get(d.firm_id, 'consultant_document_expiring');
    if (!cfg.enabled || !begun('consultant_document_expiring', ymdPlus(d.expires_on, -cfg.timing.days)) || !dueBefore(cfg, d, now, d.expires_on)) continue;
    await safely('reminders.document', async () => {
      const b = await partyBase(db, d.workspace_id, d.third_party_id);
      const lead = b && await R.leadOf(db, b);
      if (!reachable(lead)) return;
      count(await deliver(db, b, { kind: 'consultant_document_expiring', key: `consultant_document_expiring:${d.id}:${d.expires_on}:u${lead.id}`, role: 'consultant', to: lead,
        data: { documentTitle: d.title, documentKind: require('./party-documents').KIND_LABELS[d.kind] || 'document', expiresDay: b.f.day(d.expires_on),
          shared: !!d.shared_with_client, url: abs(`/tprm/clients/${b.ws.id}/third-parties/${b.tp.id}?tab=documents#documents`) } }));
    });
  }
  return sent;
}

async function conditionReminder(db, { workspaceId, conditionId, thirdPartyId = null, assessmentId = null, actorId = null, actorName = null, now = new Date(), preview = false }) {
  const c = await db.prepare(`SELECT c.id, c.recommendation_id, c.position, c.description, c.owner, c.status, c.due_date::text AS due_date, r.assessment_id, a.third_party_id,
      a.status AS assessment_status, d.outcome AS decision_outcome
    FROM tp_conditions c JOIN tp_recommendations r ON r.workspace_id = c.workspace_id AND r.id = c.recommendation_id AND r.status = 'issued'
    JOIN tp_assessments a ON a.workspace_id = r.workspace_id AND a.id = r.assessment_id
    LEFT JOIN tp_client_decisions d ON d.workspace_id = r.workspace_id AND d.recommendation_id = r.id
    WHERE c.workspace_id = ? AND c.id = ?`).get(workspaceId, Number(conditionId) || 0);
  if (!c || (thirdPartyId != null && Number(c.third_party_id) !== Number(thirdPartyId)) || (assessmentId != null && Number(c.assessment_id) !== Number(assessmentId))) {
    return { sent: false, notFound: true, reason: 'not found' };
  }
  if (c.decision_outcome !== 'approve_with_conditions' || c.assessment_status !== 'completed') return { sent: false, reason: 'this condition is not in force' };
  if (!['open', 'changes_requested'].includes(c.status)) return { sent: false, reason: 'this condition is not waiting for evidence' };
  if (!c.due_date) return { sent: false, reason: 'this condition has no due date to remind about' };
  if (!['vendor', 'client'].includes(c.owner)) return { sent: false, reason: 'no one outside your firm owns this condition' };
  const b = await base(db, workspaceId, c.assessment_id);
  if (!b) return { sent: false, reason: 'not found' };
  const today = require('../dates').todayFor(b.ws, b.firm || {}, now);
  const lateNow = c.due_date < today;
  const kind = `${c.owner === 'vendor' ? 'vendor' : 'client'}_condition_${lateNow ? 'overdue' : 'due'}`;
  const prefixes = ['vendor_condition_due', 'vendor_condition_overdue', 'client_condition_due', 'client_condition_overdue'].map(k => `${k}:${c.id}:`);
  const recent = await db.prepare(`SELECT 1 FROM tp_events e WHERE e.workspace_id = ? AND e.chain_type = 'assessment' AND e.chain_id = ? AND e.action = 'message.sent'
    AND e.created_at > ?::timestamptz AND (${prefixes.map(() => 'starts_with(e.after_state->>\'key\', ?)').join(' OR ')})
    AND NOT EXISTS (SELECT 1 FROM tp_events f WHERE f.workspace_id = e.workspace_id AND f.chain_type = e.chain_type AND f.chain_id = e.chain_id
      AND f.action = 'message.failed' AND f.after_state->>'key' = e.after_state->>'key' AND f.chain_seq > e.chain_seq) LIMIT 1`)
    .get(b.ws.id, b.a.id, new Date(now.getTime() - DAY).toISOString(), ...prefixes);
  if (recent) return { sent: false, reason: 'the scheduled email about it already went in the last day' };
  let to;
  let role;
  let data;
  if (c.owner === 'vendor') {
    const r = await conditionRecipient(db, b, c.recommendation_id, null);
    if (!r) return { sent: false, reason: 'the supplier has no evidence-link contact or main contact to email' };
    to = r.to;
    role = 'third_party';
    data = await conditionData(db, b, c, r);
  } else {
    const owner = await userRow(db, b.a.client_decision_owner_id);
    if (!reachable(owner)) return { sent: false, reason: 'the client has no decision owner who can be emailed' };
    to = owner;
    role = 'client';
    data = await conditionData(db, b, c);
  }
  if (lateNow) data.daysLate = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${c.due_date}T00:00:00Z`)) / DAY);
  const r = await deliver(db, b, { kind, key: `${REMIND_KEY}:${c.id}:${today}`, role, to, data, manual: true, actorId, senderId: actorId, retryFailed: true, preview,
    extra: { requested_by_name: actorName || null, condition_id: Number(c.id) } });
  if (r && r.preview) return { sent: false, preview: r.preview, kind, recipient: to.name || to.email, reason: null };
  if (r && r.skipped === 'exited') return { sent: false, reason: EXITED_REASON };
  if (r && r.skipped === 'already_sent') return { sent: false, reason: 'a reminder about it already went today' };
  if (r && r.skipped === 'disabled') return { sent: false, reason: 'email sending is switched off on this server' };
  if (r && r.skipped) return { sent: false, reason: 'there is no email address to send to' };
  if (r && r.ok) return { sent: true, kind, recipient: to.name || to.email };
  const why = r && r.error ? withoutAddresses(String(r.error).replace(/\s+/g, ' ')).slice(0, 160) : '';
  return { sent: false, reason: `the email to ${to.name || 'them'} could not be sent${why ? ` (${why})` : ''}. Nothing was recorded as sent: try again` };
}

function clientCommented(db, { workspaceId, assessmentId, issueId }) {
  return safely('clientCommented', async () => {
    const b = await base(db, workspaceId, assessmentId);
    if (!b) return;
    const issue = await db.prepare('SELECT id, title FROM tp_issues WHERE workspace_id = ? AND id = ?').get(workspaceId, issueId);
    const m = issue && await db.prepare(`SELECT id, body, author_name FROM tp_issue_messages
      WHERE workspace_id = ? AND issue_id = ? AND author_kind = 'client' ORDER BY id DESC LIMIT 1`).get(workspaceId, issueId);
    if (!m) return;
    for (const u of (await consultants(db, b, { includeAuthor: true })).filter(reachable)) {
      await deliver(db, b, { kind: 'consultant_client_comment', key: `client_comment:${m.id}:u${u.id}`, role: 'consultant', to: u,
        data: { issueTitle: issue.title, body: m.body, authorName: m.author_name, url: abs(`${assessmentPath(b)}?step=evidence#issue-${issue.id}`) } });
    }
  });
}

function clientFindingComment(db, { workspaceId, assessmentId, commentId }) {
  return safely('clientFindingComment', async () => {
    const b = await base(db, workspaceId, assessmentId);
    if (!b) return;
    const m = await db.prepare(`SELECT c.id, c.body, c.author_name, c.finding_id, f.title FROM tp_finding_comments c
      JOIN tp_findings f ON f.workspace_id = c.workspace_id AND f.id = c.finding_id WHERE c.workspace_id = ? AND c.id = ?`).get(workspaceId, commentId);
    if (!m) return;
    for (const u of (await consultants(db, b, { includeAuthor: true })).filter(reachable)) {
      await deliver(db, b, { kind: 'consultant_client_comment', key: `finding_comment:${m.id}:u${u.id}`, role: 'consultant', to: u,
        data: { issueTitle: m.title, body: m.body, authorName: m.author_name, private: true, url: abs(`${assessmentPath(b)}?step=evidence#finding-${m.finding_id}`) } });
    }
  });
}

function clientRequested(db, { workspaceId, requestId }) {
  return safely('clientRequested', async () => {
    const r = await db.prepare(`SELECT r.id, r.kind, r.third_party_id, r.name, r.service_description, r.preferred_date::text AS preferred_date,
        u.name AS author_name FROM tp_client_requests r
      LEFT JOIN users u ON u.id = r.requested_by WHERE r.workspace_id = ? AND r.id = ?`).get(workspaceId, requestId);
    const ws = r && await db.prepare('SELECT id, firm_id, client_name, brand_display_name, lead_consultant_id FROM workspaces WHERE id = ?').get(workspaceId);
    if (!ws) return;
    const reassessment = r.kind === 'reassessment';
    const candidates = await db.prepare(`SELECT u.id, u.name, u.email, u.email_notify, u.user_type, u.firm_id, u.firm_role,
        EXISTS (SELECT 1 FROM workspace_members m WHERE m.workspace_id = ? AND m.user_id = u.id) AS member FROM users u
      WHERE u.user_type = 'firm' AND u.active = 1 AND u.firm_id = ?
        AND (u.id = ?::bigint OR EXISTS (SELECT 1 FROM workspace_members m WHERE m.workspace_id = ? AND m.user_id = u.id))
      ORDER BY u.id`).all(ws.id, ws.firm_id, ws.lead_consultant_id, ws.id);
    const seesIt = async u => !reassessment || !!(r.third_party_id && await require('./scope').canSee(db, u, ws.id, r.third_party_id));
    const lead = ws.lead_consultant_id ? candidates.find(u => Number(u.id) === Number(ws.lead_consultant_id)) : null;
    let people = [];
    if (lead && reachable(lead) && await seesIt(lead)) people = [lead];
    else for (const u of candidates) if (u.member && await seesIt(u)) people.push(u);
    const firm = await require('./vendor-portal').firmBrand(db, ws.firm_id);
    const item = rules().withClient(await rules().load(db, ws.firm_id, 'consultant_client_request'), ws.id);
    const cb = { ws, a: null, clientName: ws.brand_display_name || ws.client_name };
    if (!item.cfg.enabled || !(await rules().matches(db, cb, item.cfg.conditions))) return;
    let copied = false;
    for (const u of people.filter(reachable)) {
      if (process.env.EMAIL_DELIVERY_DISABLED === '1') continue;
      const already = await db.prepare(`SELECT 1 FROM email_outbox WHERE workspace_id = ? AND related_type = 'tprm:consultant_client_request'
        AND related_id = ? AND lower(to_email) = lower(?) LIMIT 1`).get(ws.id, String(r.id), u.email);
      if (already) continue;
      const att = await attach(db, item, cb, u.email);
      const d = { toName: u.name, firmName: firm.name, clientName: ws.brand_display_name || ws.client_name,
        supplierName: r.name, service: r.service_description, authorName: r.author_name, url: abs(`/tprm/clients/${ws.id}/requests/${r.id}`),
        reassessment, preferredDay: reassessment && r.preferred_date ? format.day(r.preferred_date) : null, ...att.data };
      const m = rules().renderWith(reassessment && !item.cfg.wording ? { ...item, override: null } : item, d);
      const sent = await lazyEmail().sendEmail({ to: u.email, subject: m.subject, html: m.html, text: m.text, firmId: ws.firm_id, workspaceId: ws.id,
        relatedType: 'tprm:consultant_client_request', relatedId: r.id, idempotencyKey: `client_request:${r.id}:u${u.id}`, replyToOverride: (await rules().replyToFor(db, cb, item.cfg)) || undefined, outboxRedactions: att.redactions });
      if (sent && sent.ok && !copied) { copied = true; await sendCopies(db, cb, item, { kind: 'consultant_client_request', key: `client_request:${r.id}`, to: u, data: d }); }
    }
  });
}

function requestDecided(db, { workspaceId, requestId }) {
  return safely('requestDecided', async () => {
    const r = await db.prepare(`SELECT id, kind, status, name, decline_reason, requested_at, requested_by FROM tp_client_requests
      WHERE workspace_id = ? AND id = ?`).get(workspaceId, requestId);
    if (!r || !['accepted', 'declined'].includes(r.status)) return null;
    const ws = await db.prepare('SELECT * FROM workspaces WHERE id = ?').get(workspaceId);
    if (!ws || !(await clientOn(db, ws.id))) return null;
    const kind = 'client_request_outcome';
    const item = rules().withClient(await rules().load(db, ws.firm_id, kind), ws.id);
    const cb = { ws, a: null, clientName: ws.brand_display_name || ws.client_name };
    if (!item.cfg.enabled || !(await rules().matches(db, cb, item.cfg.conditions))) return null;
    const u = await userRow(db, r.requested_by);
    if (!reachable(u) || process.env.EMAIL_DELIVERY_DISABLED === '1') return null;
    const already = await db.prepare(`SELECT 1 FROM email_outbox WHERE workspace_id = ? AND related_type = ? AND related_id = ? AND lower(to_email) = lower(?) LIMIT 1`)
      .get(ws.id, `tprm:${kind}`, String(r.id), u.email);
    if (already) return { skipped: 'already_sent' };
    const firm = await db.prepare('SELECT * FROM firms WHERE id = ?').get(ws.firm_id);
    const lh = await require('./letterhead').getLetterhead(db, ws.firm_id).catch(() => null);
    const f = format.forZone(format.zoneOf(ws, firm));
    const signature = await signatureFor(db, cb, kind);
    const d = { ...(signature ? { signature } : {}), toName: u.name || '', firmName: lh ? lh.displayName : '', clientName: cb.clientName, supplierName: r.name,
      outcome: r.status === 'declined' ? 'declined' : r.kind === 'reassessment' ? 'reassessment' : 'added',
      declineReason: r.status === 'declined' ? r.decline_reason || '' : '', requestedDay: r.requested_at ? f.day(r.requested_at) : '',
      url: abs(`/workspaces/${ws.id}/client-portal/third-party-risk/requests/${r.id}`) };
    const att = await attach(db, item, { ...cb, f }, u.email);
    Object.assign(d, att.data);
    const m = rules().renderWith(item, d);
    const sent = await lazyEmail().sendEmail({ to: u.email, subject: m.subject, html: m.html, text: m.text, firmId: ws.firm_id, workspaceId: ws.id,
      relatedType: `tprm:${kind}`, relatedId: r.id, idempotencyKey: `${kind}:${r.id}:u${u.id}`, replyToOverride: (await rules().replyToFor(db, cb, item.cfg)) || undefined,
      outboxRedactions: att.redactions });
    if (sent && sent.ok) await sendCopies(db, cb, item, { kind, key: `${kind}:${r.id}`, to: u, data: d });
    return sent;
  });
}

function linkExtended(db, { workspaceId, assessmentId, requestId, before, preview = false, days = 0 }) {
  return safely('linkExtended', async () => {
    const b = await base(db, workspaceId, assessmentId);
    if (!b) return null;
    const found = await db.prepare(`SELECT v.*, q.vendor_question_count, q.kind AS q_kind, q.template AS q_template FROM tp_vendor_requests v
      JOIN tp_questionnaires q ON q.workspace_id = v.workspace_id AND q.id = v.questionnaire_id
      WHERE v.workspace_id = ? AND v.assessment_id = ? AND v.id = ? AND v.status = 'active' AND v.expires_at > now()`).get(workspaceId, assessmentId, requestId);
    if (!found) return null;
    const link = preview ? { ...found, expires_at: new Date(new Date(found.expires_at).getTime() + Number(days) * DAY) } : found;
    if (preview) before = found.expires_at;
    const who = await addressee(db, b, link, new Date(), { fallback: await fallbackOn(db, b, 'vendor_link_extended') });
    if (!who) return null;
    return await deliver(db, b, { kind: 'vendor_link_extended', key: `vendor_link_extended:${link.id}:${new Date(link.expires_at).toISOString()}`, role: 'third_party',
      preview, to: who.to, redactions: redactionsOf(who.sealed),
      data: { url: who.url, signIn: who.signIn, sentDay: b.f.day(link.emailed_at || link.created_at), until: b.f.day(link.expires_at), beforeDay: before ? b.f.day(before) : '',
        ...titleData(link), questionnaireId: link.questionnaire_id, ...(await answeredCount(db, workspaceId, link.questionnaire_id, link.vendor_question_count)),
        contact: await contactFor(db, b, link.created_by) } });
  });
}

const STAGE_EVENTS = Object.freeze({
  recommendation_issued: { action: 'recommendation.issued', kind: 'consultant_recommendation_issued' },
});

function stageChanged(db, { workspaceId, assessmentId, step, actorId }) {
  return safely('stageChanged', async () => {
    const spec = STAGE_EVENTS[step];
    if (!spec) return;
    const b = await base(db, workspaceId, assessmentId);
    if (!b) return;
    const ev = await db.prepare(`SELECT e.id, e.actor_user_id, u.name AS actor_name FROM tp_events e LEFT JOIN users u ON u.id = e.actor_user_id
      WHERE e.workspace_id = ? AND e.chain_type = 'assessment' AND e.chain_id = ? AND e.action = ? ORDER BY e.id DESC LIMIT 1`)
      .get(workspaceId, assessmentId, spec.action);
    if (!ev) return;
    const rec = await db.prepare(`SELECT id, version, status, outcome, author_id FROM tp_recommendations
      WHERE workspace_id = ? AND assessment_id = ? ORDER BY version DESC, id DESC LIMIT 1`).get(workspaceId, assessmentId);
    if (!rec || rec.status !== 'issued') return;
    const a = b.a;
    const url = abs(`${assessmentPath(b)}?step=decision#recommendation`);
    const data = { byName: ev.actor_name || null, tierLabel: require('./placement').TIER_LABELS[a.final_tier] || '',
      version: rec.version, outcomeLabel: require('./recommendations').outcomeLabel(a.type, rec.outcome), url };
    const seen = new Set();
    for (const id of [rec.author_id, a.lead_consultant_id].map(Number).filter(Boolean)) {
      if (seen.has(id) || id === Number(actorId) || id === Number(ev.actor_user_id)) continue;
      seen.add(id);
      const u = await userRow(db, id);
      if (!reachable(u)) continue;
      await deliver(db, b, { kind: spec.kind, key: `${spec.kind}:e${ev.id}:u${u.id}`, role: 'consultant', to: u, data });
    }
  });
}

async function manualReminder(db, { workspaceId, assessmentId, questionnaireId = null, now = new Date(), actorId = null, actorName = null, preview = false }) {
  const party = await db.prepare(`SELECT t.status FROM tp_assessments a JOIN tp_third_parties t ON t.workspace_id = a.workspace_id AND t.id = a.third_party_id
    WHERE a.workspace_id = ? AND a.id = ?`).get(workspaceId, assessmentId);
  if (party && party.status === 'exited') return { sent: false, reason: EXITED_REASON };
  const qid = Number(questionnaireId) || 0;
  const link = await db.prepare(`SELECT v.*, q.vendor_question_count, q.status AS q_status, q.kind AS q_kind, q.template AS q_template FROM tp_vendor_requests v
    JOIN tp_questionnaires q ON q.workspace_id = v.workspace_id AND q.id = v.questionnaire_id
    JOIN tp_assessments a ON a.workspace_id = v.workspace_id AND a.id = v.assessment_id
    WHERE v.workspace_id = ? AND v.assessment_id = ? AND ${qid ? 'q.id = ?' : "q.kind = 'primary'"} AND v.status = 'active' AND v.expires_at > ?::timestamptz
      AND q.status IN ('sent', 'in_progress') AND (a.status NOT IN ('completed', 'cancelled') OR (q.kind = 'extra' AND a.status <> 'cancelled'))
    ORDER BY v.created_at DESC, v.id DESC LIMIT 1`).get(workspaceId, assessmentId, ...(qid ? [qid] : []), now.toISOString());
  if (!link) return { sent: false, reason: 'no questionnaire link is open' };
  const b = await base(db, workspaceId, assessmentId);
  if (!b) return { sent: false, reason: 'not found' };
  const who = await addressee(db, b, link, now, { fallback: await fallbackOn(db, b, 'vendor_reminder_7') });
  if (!who) return { sent: false, reason: 'the person the link was sent to was removed and the third party has no main contact' };
  const day = now.toISOString().slice(0, 10);
  const r = await deliver(db, b, { kind: 'vendor_reminder_7', key: `vendor_reminder_manual:${link.id}:${day}`, role: 'third_party', manual: true,
    actorId, senderId: actorId, extra: { requested_by_name: actorName || null }, retryFailed: true, preview,
    to: who.to, redactions: redactionsOf(who.sealed),
    data: { url: who.url, signIn: who.signIn, sentDay: b.f.day(link.emailed_at || link.created_at), until: b.f.day(link.expires_at), ...titleData(link),
      ...(await answeredCount(db, workspaceId, link.questionnaire_id, link.vendor_question_count)), contact: await contactFor(db, b, link.created_by) } });
  if (r && r.preview) return { sent: false, preview: r.preview, recipient: who.to.name, recipientEmail: who.to.email, reason: null };
  if (r && r.skipped === 'exited') return { sent: false, reason: EXITED_REASON };
  if (r && r.skipped === 'already_sent') return { sent: false, reason: 'a reminder already went today' };
  if (r && r.skipped === 'disabled') return { sent: false, reason: 'email sending is switched off on this server' };
  if (r && r.skipped === 'off') return { sent: false, reason: OFF_REASON };
  if (r && r.skipped === 'conditions') return { sent: false, reason: CONDITIONS_REASON };
  if (r && r.skipped) return { sent: false, reason: 'the link has no email address' };
  if (r && r.ok) return { sent: true, recipient: who.to.name, recipientEmail: who.to.email, reason: null };
  const why = r && r.error ? withoutAddresses(String(r.error).replace(/\s+/g, ' ')).slice(0, 160) : '';
  return { sent: false, recipient: who.to.name, recipientEmail: who.to.email, reason: `the email to ${who.to.name || 'the third party'} could not be sent${why ? ` (${why})` : ''}. Nothing was recorded as sent: try again, or copy the link from the assessment` };
}

function conditionAmended(db, { workspaceId, assessmentId, change, condition, before = null, reason, actorId = null }) {
  return safely('conditionAmended', async () => {
    const b = await base(db, workspaceId, assessmentId);
    if (!b || !condition) return;
    const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const actionWord = change === 'added' ? 'added' : change === 'removed' ? 'removed' : 'updated';
    const subject = `Conditions ${actionWord}: ${b.a.third_party_name}`;
    const dueLine = condition.due_date ? `Due date: ${b.f.day(condition.due_date)}` : '';
    const detailLines = [
      `A condition for ${b.a.third_party_name} (${b.ws.client_name}) was ${actionWord}.`,
      `Condition: ${condition.description}`,
      dueLine,
      `Reason: ${reason}`,
    ].filter(Boolean);
    const bodyText = detailLines.join('\n\n');
    const bodyHtml = detailLines.map(line => `<p>${esc(line)}</p>`).join('');
    const owner = await userRow(db, b.a.client_decision_owner_id);
    if (owner && reachable(owner)) {
      await lazyEmail().sendEmail({ to: owner.email, subject, html: bodyHtml, text: bodyText, workspaceId, firmId: b.ws.firm_id, relatedType: 'tprm:condition_amended' });
      await events.appendEvent(db, {
        workspaceId, thirdPartyId: b.a.third_party_id, assessmentId, actorId,
        action: 'message.sent', after: { kind: 'condition_amended', to: 'client', recipient_name: owner.name || null },
      });
    }
    const vendorOwner = condition.owner === 'vendor' || (before && before.owner === 'vendor');
    if (vendorOwner && !(await supplierExited(db, b))) {
      const target = await conditionRecipient(db, b, condition.recommendation_id, null);
      const fallback = target && target.to ? target.to : await mainContact(db, workspaceId, b.a.third_party_id);
      if (fallback && fallback.email) {
        await lazyEmail().sendEmail({ to: fallback.email, subject, html: bodyHtml, text: bodyText, workspaceId, firmId: b.ws.firm_id, relatedType: 'tprm:condition_amended' });
        await events.appendEvent(db, {
          workspaceId, thirdPartyId: b.a.third_party_id, assessmentId, actorId,
          action: 'message.sent', after: { kind: 'condition_amended', to: 'third_party', recipient_name: fallback.name || null },
        });
      }
    }
  });
}

module.exports = {
  base, sendCopies, withLists, signatureFor, OFF_REASON, CONDITIONS_REASON,
  reviewComplete, findingAfterRecommendation,
  manualReminder, clientCommented, clientRequested, clientFindingComment, stageChanged, STAGE_EVENTS, clarificationsSent,
  KIND_LABELS, PAST_KIND_LABELS, ROLE_LABELS, OVERDUE_WINDOW_DAYS, DECISION_REMINDER_DAYS, CONDITION_DUE_DAYS,
  attach, vendorReminderKind, vendorDueAt, dueBefore, dueAfter, sealedLink, deliver, vendorSubmitted, vendorCommented, clarificationAsked, clarificationAnswered, recommendationIssued, clientDecided,
  proofSubmitted, proofAccepted, conditionsLinkEmail, reminders, issueShared, issueFirmUpdate, issueVendorReplied, signInCode, signInLinks, portalEmail,
  evidenceReturned, conditionWaived, conditionAmended, requestDecided, linkExtended, conditionReminder, supplierReachable, partyBase, DATED_KINDS, REMIND_KEY,
  conditionRecipientFor: (db, b, recommendationId) => conditionRecipient(db, b, recommendationId, null),
  addressee, mainContact, userRow, reachable, redactionsOf, signInUrl, abs, supplierExited, clientOn, answeredCount, titleData, portalRecPath, assessmentPath, EXITED_REASON, safely,
};
