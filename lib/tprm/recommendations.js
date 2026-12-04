'use strict';

const access = require('./access');
const events = require('./events');
const placement = require('./placement');
const assessments = require('./assessments');
const findings = require('./findings');
const deciders = require('./deciders');
const { TprmError } = require('./errors');
const { isUniqueViolation } = require('../pg');
const { todayFor } = require('../dates');

const exitPlans = () => require('./exit-plans');

const STATUSES = Object.freeze(['draft', 'issued', 'withdrawn']);
const OPEN_STATUSES = Object.freeze(['draft']);
const EDITABLE_STATUSES = Object.freeze(['draft']);
const STATUS_LABELS = Object.freeze({ draft: 'Draft', issued: 'Issued', withdrawn: 'Withdrawn' });

const OUTCOMES = Object.freeze(['approve', 'approve_with_conditions', 'reject']);
const OUTCOME_LABELS = Object.freeze({
  onboarding: Object.freeze({ approve: 'Onboard', approve_with_conditions: 'Onboard with conditions', reject: 'Do not onboard' }),
  reassessment: Object.freeze({ approve: 'Continue', approve_with_conditions: 'Continue with conditions', reject: 'Exit' }),
});
const WITH_CONDITIONS = 'approve_with_conditions';
const RESIDUAL_RATINGS = Object.freeze(['low', 'medium', 'high', 'critical']);
const RESIDUAL_LABELS = placement.TIER_LABELS;
const CONDITION_OWNERS = Object.freeze(['vendor', 'client']);
const CONDITION_OWNER_LABELS = Object.freeze({ vendor: 'Third party', client: 'Client' });
const LIMITS = Object.freeze({ rationale: 10000, comment: 2000, reason: 1000, condition: 2000, conditions: 50 });

const ASSESSMENT_STAGES = Object.freeze({
  draft: 'recommendation_draft', issued: 'recommendation_issued',
});
const RECOMMENDATION_STAGES = Object.freeze(Object.values(ASSESSMENT_STAGES));
const INFORMATION_REQUESTED = 'information_requested';
const NEW_VERSION_FROM = Object.freeze(['recommendation_issued', INFORMATION_REQUESTED]);

const EVENT_LABELS = Object.freeze({
  'recommendation.drafted': 'Recommendation started',
  'recommendation.saved': 'Recommendation draft saved',
  'recommendation.submitted': 'Recommendation submitted for review',
  'recommendation.changes_requested': 'Changes requested on the recommendation',
  'recommendation.issued': 'Recommendation issued',
  'recommendation.superseded': 'Earlier recommendation superseded',
  'recommendation.withdrawn': 'Recommendation withdrawn',
  'recommendation.new_version_started': 'New recommendation version started',
  'recommendation.revision_started': 'Recommendation revised after the client decided',
  'recommendation.recalled': 'Recommendation recalled to draft',
  'recommendation.reassigned': 'Recommendation handed to another consultant',
  'recommendation.returned_to_draft': 'Recommendation returned to draft',
});

function outcomeLabel(type, outcome) {
  if (outcome === 'request_more_information') return 'Need more information';
  const labels = OUTCOME_LABELS[type] || OUTCOME_LABELS.onboarding;
  return outcome ? labels[outcome] || outcome : null;
}

const notFound = () => new TprmError(404, 'This recommendation does not exist, or it is not available to your account.');
const assessmentNotFound = () => new TprmError(404, 'This assessment does not exist, or it is not available to your account.');
const conflict = () => new TprmError(409,
  'Someone else changed this recommendation after you opened it. Nothing was saved: reload the page to see the latest version, then make your change again.');
const invalid = errors => new TprmError(400, errors.join(' '), { errors });

function requirePermission(actor, permission, message) {
  if (!actor || !actor.ws || !access.can(actor.user, actor.perms, permission)) {
    throw new TprmError(403, message || 'Your role does not allow this change.');
  }
}

const str = value => (Array.isArray(value) ? String(value[0] ?? '') : value == null ? '' : String(value)).trim();
const isAuthor = (rec, user) => !!rec && !!user && Number(rec.author_id) === Number(user.id);

const REC_COLUMNS = `r.id, r.workspace_id, r.assessment_id, r.version, r.status, r.outcome, r.residual_rating, r.rationale,
  r.valid_until::text AS valid_until, r.author_id, r.submitted_at, r.reviewer_id, r.reviewed_at, r.review_comment,
  r.issued_at, r.withdrawn_by, r.withdrawn_at, r.withdraw_reason, r.superseded_by_id, r.created_at, r.updated_at, r.row_version,
  r.override_outcome, r.override_outcome_reason, r.override_outcome_by, r.override_outcome_at, r.self_issue_reason`;
const REC_NAMES = `au.name AS author_name, rv.name AS reviewer_name, wu.name AS withdrawn_by_name, ou.name AS override_outcome_by_name`;
const REC_JOINS = `LEFT JOIN users au ON au.id = r.author_id
  LEFT JOIN users rv ON rv.id = r.reviewer_id
  LEFT JOIN users wu ON wu.id = r.withdrawn_by
  LEFT JOIN users ou ON ou.id = r.override_outcome_by`;

async function assessmentOf(db, actor, thirdPartyId, assessmentId, { forUpdate = false } = {}) {
  requirePermission(actor, 'tp.view');
  const tpId = Number(thirdPartyId);
  const id = Number(assessmentId);
  if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(tpId) || tpId < 1) throw assessmentNotFound();
  const row = await db.prepare(`SELECT a.id, a.workspace_id, a.third_party_id, a.type, a.status, a.final_tier,
      a.confirmed_at, a.client_decision_owner_id, a.lead_consultant_id, a.row_version, a.created_at
    FROM tp_assessments a WHERE a.workspace_id = ? AND a.third_party_id = ? AND a.id = ?${forUpdate ? ' FOR UPDATE' : ''}`)
    .get(actor.ws.id, tpId, id);
  if (!row) throw assessmentNotFound();
  return row;
}

async function conditionsOf(db, workspaceId, recommendationIds) {
  const ids = [...new Set(recommendationIds.map(Number))];
  if (!ids.length) return new Map();
  const rows = await db.prepare(`SELECT c.id, c.recommendation_id, c.position, c.description, c.owner,
      c.due_date::text AS due_date, c.status, c.automatic, c.auto_service_id, c.finding_id, c.carried_from_condition_id,
      c.verified_at, vu.name AS verified_by_name
    FROM tp_conditions c LEFT JOIN users vu ON vu.id = c.verified_by
    WHERE c.workspace_id = ? AND c.recommendation_id IN (${ids.map(() => '?').join(',')})
    ORDER BY c.recommendation_id, c.position, c.id`).all(workspaceId, ...ids);
  const out = new Map(ids.map(id => [id, []]));
  for (const r of rows) out.get(Number(r.recommendation_id)).push(r);
  return out;
}

async function getRecommendation(db, actor, assessment, recommendationId, { forUpdate = false } = {}) {
  requirePermission(actor, 'tp.view');
  const id = Number(recommendationId);
  if (!Number.isSafeInteger(id) || id < 1) throw notFound();
  const row = forUpdate
    ? await db.prepare(`SELECT ${REC_COLUMNS} FROM tp_recommendations r
        WHERE r.workspace_id = ? AND r.assessment_id = ? AND r.id = ? FOR UPDATE`).get(actor.ws.id, assessment.id, id)
    : await db.prepare(`SELECT ${REC_COLUMNS}, ${REC_NAMES} FROM tp_recommendations r ${REC_JOINS}
        WHERE r.workspace_id = ? AND r.assessment_id = ? AND r.id = ?`).get(actor.ws.id, assessment.id, id);
  if (!row) throw notFound();
  row.conditions = (await conditionsOf(db, actor.ws.id, [row.id])).get(Number(row.id));
  return row;
}

async function listForAssessment(db, actor, assessment) {
  requirePermission(actor, 'tp.view');
  const rows = await db.prepare(`SELECT ${REC_COLUMNS}, ${REC_NAMES} FROM tp_recommendations r ${REC_JOINS}
    WHERE r.workspace_id = ? AND r.assessment_id = ? ORDER BY r.version DESC`).all(actor.ws.id, assessment.id);
  const conditions = await conditionsOf(db, actor.ws.id, rows.map(r => r.id));
  for (const r of rows) r.conditions = conditions.get(Number(r.id)) || [];
  return rows;
}

const UNSAVED_CHANGES = 'You have changes to this draft that are not saved yet. Save the draft, or discard your changes, then issue it.';
const authorUnsaved = name => `${name || 'The author'} has changes to this draft that are not saved yet. It can be issued once they save the draft or discard those changes.`;

async function unsavedChanges(db, actor, recommendationId, userId = actor.user.id) {
  const { draft } = await require('../form-drafts').get(db, { workspaceId: actor.ws.id, actorId: Number(userId),
    kind: 'tprm-recommendation', recordId: String(Number(recommendationId)), contextKey: '' });
  return !!draft;
}

async function issueRule(db, actor, assessment, rec) {
  const decide = await deciders.rule(db, actor, { leadId: assessment.lead_consultant_id, leadName: assessment.lead_consultant_name });
  const allowed = decide.restricted ? decide.allowed : isAuthor(rec, actor.user);
  return { decide, allowed, message: decide.restricted ? decide.message('issue') : 'Only the author of this recommendation can issue it.' };
}

function submitProblems(rec, today) {
  const problems = [];
  if (!rec.outcome) problems.push('Choose the recommendation.');
  if (!rec.residual_rating) problems.push('Choose the residual risk rating.');
  if (!str(rec.rationale)) problems.push('Write the rationale.');
  if (!rec.valid_until) {
    if (rec.outcome !== 'reject') problems.push('Set the date the recommendation is valid until.');
  } else if (today && rec.valid_until <= today) problems.push('"Valid until" must be a date after today.');
  const conditions = rec.conditions || [];
  if (rec.outcome === WITH_CONDITIONS && !conditions.length) {
    problems.push('Add at least one condition: the recommendation is "with conditions".');
  }
  if (rec.outcome && rec.outcome !== WITH_CONDITIONS && conditions.length) {
    problems.push('Remove the conditions, or choose the "with conditions" recommendation: only that one carries conditions.');
  }
  if (rec.outcome === WITH_CONDITIONS) {
    let n = 0;
    conditions.forEach(c => {
      const name = c.automatic ? 'The automatic exit plan condition' : `Condition ${(n += 1)}`;
      if (!c.owner) problems.push(`${name}: choose who owns it (the third party or the client).`);
      if (!c.due_date) problems.push(`${name}: set a due date.`);
      else if (today && c.due_date < today && c.status !== 'verified') problems.push(`${name}: the due date is in the past.`);
    });
  }
  return problems;
}

async function pageData(db, actor, assessment, { lookup = null } = {}) {
  const user = actor.user;
  const versions = await listForAssessment(db, actor, assessment);
  const open = versions.find(r => OPEN_STATUSES.includes(r.status)) || null;
  const issued = versions.find(r => r.status === 'issued') || null;
  const canManage = access.can(user, actor.perms, 'tp.manage');
  const assessmentOpen = !['completed', 'cancelled'].includes(assessment.status);
  const canReassign = !!open && assessmentOpen && canManage && access.isManager(user);
  const drafting = !!open && assessmentOpen && canManage && EDITABLE_STATUSES.includes(open.status);
  const may = drafting ? await issueRule(db, actor, assessment, open) : null;
  const canIssue = !!may && may.allowed;
  const unsaved = canIssue && await unsavedChanges(db, actor, open.id, open.author_id);
  const questionnaire = await require('./questionnaires').recommendationGate(db, actor.ws.id, assessment.id);
  const openSupplierIssues = assessmentOpen ? await db.prepare(`SELECT i.id, i.finding_id, i.title, i.status
    FROM tp_issues i
    LEFT JOIN tp_findings f ON f.workspace_id = i.workspace_id AND f.id = i.finding_id
    WHERE i.workspace_id = ? AND i.assessment_id = ? AND i.status IN ('open', 'proposed')
      AND COALESCE(f.status, 'open') = 'open'
    ORDER BY i.id`).all(actor.ws.id, assessment.id) : [];
  const openClarificationsRaw = assessmentOpen ? await db.prepare(`SELECT c.id, c.questionnaire_id, c.question_id, c.status, c.body
    FROM tp_clarifications c
    WHERE c.workspace_id = ? AND c.assessment_id = ? AND c.status IN ('open', 'answered')
    ORDER BY c.id`).all(actor.ws.id, assessment.id) : [];
  let openClarifications = openClarificationsRaw;
  if (openClarificationsRaw.length) {
    const qLib = require('./questionnaires');
    const clientName = actor.ws.brand_display_name || actor.ws.client_name || 'the client';
    const qIds = [...new Set(openClarificationsRaw.map(c => Number(c.questionnaire_id)).filter(Boolean))];
    const qMeta = new Map();
    for (const qid of qIds) {
      const qRow = await qLib.getById(db, actor.ws.id, qid);
      if (!qRow) continue;
      const bank = await qLib.bankFor(db, qRow).catch(() => null);
      const byId = bank ? new Map(bank.questions.map(x => [x.id, x])) : new Map();
      qMeta.set(qid, { byId, order: require('./question-labels').questionOrder(qRow) });
    }
    openClarifications = openClarificationsRaw.map(c => {
      const m = qMeta.get(Number(c.questionnaire_id));
      const qObj = m ? m.byId.get(c.question_id) : null;
      const num = m && m.order.has(c.question_id) ? m.order.get(c.question_id) : null;
      const rawText = qObj && qObj.question ? String(qObj.question).replace(/<Client>/g, clientName).trim() : '';
      return { ...c, question_number: num, question_text: rawText || null };
    });
  }
  const releasedEvidence = await require('./evidence').listReleasedEvidence(db, actor.ws, assessment.id);
  return {
    R: module.exports,
    versions,
    open,
    issued,
    earlier: versions.filter(r => r !== open && r !== issued),
    findings: await findings.listFindings(db, actor, assessment),
    findingSeverityLabels: findings.SEVERITY_LABELS,
    findingStatusLabels: findings.STATUS_LABELS,
    openSupplierIssues,
    openClarifications,
    releasedEvidence,
    ownerNamed: !!assessment.client_decision_owner_id,
    owners: assessment.client_decision_owner_id ? [] : await assessments.decisionOwnerCandidates(db, actor.ws.id),
    ready: assessmentOpen && (assessment.status === 'tier_confirmed' || RECOMMENDATION_STAGES.includes(assessment.status)
      || assessment.status === INFORMATION_REQUESTED),
    assessmentOpen,
    canCreate: canManage && assessmentOpen && assessment.status === 'tier_confirmed' && !open,
    canEdit: !!open && assessmentOpen && canManage && isAuthor(open, user) && EDITABLE_STATUSES.includes(open.status),
    canIssue,
    issueNote: may && !may.allowed && may.decide.restricted ? may.message : null,
    unsavedChanges: unsaved,
    unsavedMessage: unsaved ? (isAuthor(open, user) ? UNSAVED_CHANGES : authorUnsaved(open.author_name)) : null,
    canWithdraw: !!open && assessmentOpen && canManage && isAuthor(open, user),
    canReassign,
    authorCandidates: canReassign && lookup
      ? (await authorCandidates(lookup, actor.ws)).filter(c => Number(c.id) !== Number(open.author_id)) : [],
    issuedEver: versions.some(r => r.issued_at),
    isAuthor: isAuthor(open, user),
    problems: open && EDITABLE_STATUSES.includes(open.status) ? submitProblems(open, todayFor(actor.ws)) : [],
    questionnaireBlocked: open && EDITABLE_STATUSES.includes(open.status) ? questionnaire.blocked : null,
    questionnaireNotReturned: questionnaire.notReturned,
    extrasOut: assessmentOpen ? await require('./questionnaires').extrasWithSupplier(db, actor.ws.id, assessment.id) : [],
    exitPlans: await exitPlans().recommendationPanel(db, actor, assessment, open),
    exitPlanProblems: open && EDITABLE_STATUSES.includes(open.status) ? await exitPlans().gateProblems(db, actor.ws.id, assessment.id, open) : [],
    labels: OUTCOME_LABELS[assessment.type] || OUTCOME_LABELS.onboarding,
    eventLabels: { ...EVENT_LABELS, ...exitPlans().EVENT_LABELS },
  };
}

function snapshot(rec, conditions, type) {
  return {
    recommendation_id: Number(rec.id), version: rec.version, status: rec.status,
    outcome: rec.outcome, outcome_label: outcomeLabel(type, rec.outcome), residual_rating: rec.residual_rating,
    rationale: rec.rationale, valid_until: rec.valid_until,
    conditions: (conditions || []).map(c => ({ description: c.description, owner: c.owner, due_date: c.due_date,
      ...(c.finding_id ? { finding_id: Number(c.finding_id) } : {}),
      ...(c.automatic ? { automatic: true, service_id: Number(c.auto_service_id) } : {}) })),
  };
}

async function append(db, actor, assessment, action, before, after) {
  await events.appendEvent(db, {
    workspaceId: actor.ws.id, thirdPartyId: assessment.third_party_id, assessmentId: assessment.id,
    actorId: actor.user.id, action, before, after,
  });
}

function checkVersion(row, input) {
  const rowVersion = Number(input && input.row_version);
  if (!Number.isInteger(rowVersion) || rowVersion !== row.row_version) throw conflict();
}

function requireOpenAssessment(assessment) {
  if (['completed', 'cancelled'].includes(assessment.status)) {
    throw new TprmError(409, `This assessment is ${assessment.status}, so its recommendation cannot change.`);
  }
}

const wrongStatus = rec => new TprmError(409,
  `This recommendation is "${STATUS_LABELS[rec.status] || rec.status}", so that step is not available. Reload the page to see where it is.`);

async function setAssessmentStatus(db, actor, assessment, status) {
  if (assessment.status === status) return;
  const from = assessment.status;
  const res = await db.prepare(`UPDATE tp_assessments SET status = ?, updated_at = now(), row_version = row_version + 1
    WHERE workspace_id = ? AND id = ?`).run(status, actor.ws.id, assessment.id);
  if (res.changes !== 1) throw conflict();
  await append(db, actor, assessment, 'assessment.stage_changed', { status: from }, { from, to: status });
}

async function nextVersion(db, workspaceId, assessmentId) {
  const row = await db.prepare(`SELECT COALESCE(MAX(version), 0) + 1 AS v FROM tp_recommendations
    WHERE workspace_id = ? AND assessment_id = ?`).get(workspaceId, assessmentId);
  return Number(row.v);
}

async function carriedSource(db, workspaceId, recommendationId, c) {
  const from = Number(c.carried_from || c.carry_from) || 0;
  if (!from) return null;
  const s = await db.prepare(`SELECT s.id, s.description, s.owner, s.due_date::text AS due_date FROM tp_conditions s
    JOIN tp_recommendations sr ON sr.workspace_id = s.workspace_id AND sr.id = s.recommendation_id
    JOIN tp_recommendations nr ON nr.workspace_id = s.workspace_id AND nr.id = ?
    WHERE s.workspace_id = ? AND s.id = ? AND s.status = 'verified' AND sr.assessment_id = nr.assessment_id AND sr.version < nr.version`)
    .get(recommendationId, workspaceId, from);
  if (!s) return null;
  const same = s.description === c.description && (s.owner || null) === (c.owner || null) && (s.due_date || null) === (c.due_date || null);
  return same ? s : null;
}

async function insertConditions(db, workspaceId, recommendationId, conditions, start = 0) {
  let position = start;
  for (const c of conditions.filter(x => !x.automatic)) {
    position += 1;
    const carried = await carriedSource(db, workspaceId, recommendationId, c);
    if (carried) {
      await db.prepare(`INSERT INTO tp_conditions (workspace_id, recommendation_id, position, description, owner, due_date, finding_id,
          status, verified_by, verified_at, carried_from_condition_id)
        SELECT ?, ?, ?, ?, ?, ?::date, ?, 'verified', s.verified_by, s.verified_at, s.id FROM tp_conditions s WHERE s.workspace_id = ? AND s.id = ?`)
        .run(workspaceId, recommendationId, position, c.description, c.owner || null, c.due_date || null, c.finding_id ? Number(c.finding_id) : null,
          workspaceId, carried.id);
      continue;
    }
    await db.prepare(`INSERT INTO tp_conditions (workspace_id, recommendation_id, position, description, owner, due_date, finding_id)
      VALUES (?, ?, ?, ?, ?, ?::date, ?)`).run(workspaceId, recommendationId, position, c.description, c.owner || null, c.due_date || null,
      c.finding_id ? Number(c.finding_id) : null);
  }
}

const carryMet = list => list.filter(c => !c.automatic).map(c => (c.status === 'verified' ? { ...c, carry_from: c.id } : c));

async function insertDraft(db, actor, assessment, content = {}) {
  const version = await nextVersion(db, actor.ws.id, assessment.id);
  const row = await db.prepare(`INSERT INTO tp_recommendations
    (workspace_id, assessment_id, version, status, outcome, residual_rating, rationale, valid_until, author_id)
    VALUES (?, ?, ?, 'draft', ?, ?, ?, ?::date, ?) RETURNING id`)
    .get(actor.ws.id, assessment.id, version, content.outcome || null, content.residual_rating || null,
      content.rationale || null, content.valid_until || null, actor.user.id);
  await insertConditions(db, actor.ws.id, row.id, content.conditions || []);
  return await getRecommendation(db, actor, assessment, row.id);
}

const alreadyOpen = () => new TprmError(409,
  'This assessment already has a recommendation that is not issued yet. Continue that one, or withdraw it first.');

async function createDraft(db, actor, thirdPartyId, assessmentId, input) {
  requirePermission(actor, 'tp.manage', 'Your role does not allow drafting a recommendation.');
  try {
    return await db.transaction(async () => {
      const assessment = await assessmentOf(db, actor, thirdPartyId, assessmentId, { forUpdate: true });
      checkVersion(assessment, input);
      requireOpenAssessment(assessment);
      if (assessment.status !== 'tier_confirmed') {
        if (assessment.status === INFORMATION_REQUESTED) {
          throw new TprmError(409, 'The client asked for more information: start a revised recommendation instead.');
        }
        if (RECOMMENDATION_STAGES.includes(assessment.status)) {
          throw assessment.status === ASSESSMENT_STAGES.issued
            ? new TprmError(409, 'A recommendation is already issued on this assessment. A new version is started when the client asks for more information.')
            : alreadyOpen();
        }
        throw new TprmError(409, 'The tier must be confirmed before a recommendation is drafted.');
      }
      const rec = await insertDraft(db, actor, assessment, { conditions: await require('./issues').agreedFixes(db, actor.ws.id, assessment.id) });
      await setAssessmentStatus(db, actor, assessment, ASSESSMENT_STAGES.draft);
      await append(db, actor, assessment, 'recommendation.drafted', { assessment_status: assessment.status },
        { recommendation_id: Number(rec.id), version: rec.version, status: 'draft', author_id: actor.user.id,
          assessment_status: ASSESSMENT_STAGES.draft });
      const synced = await exitPlans().syncRecommendation(db, actor, assessment, rec, 'recommendation_drafted');
      return synced.changed ? await getRecommendation(db, actor, assessment, rec.id) : rec;
    })();
  } catch (err) {
    if (isUniqueViolation(err)) throw alreadyOpen();
    throw err;
  }
}

function parseDraft(input) {
  const errors = [];
  const outcome = str(input.outcome) || null;
  if (outcome && !OUTCOMES.includes(outcome)) errors.push('Choose the recommendation from the list.');
  const residual = str(input.residual_rating) || null;
  if (residual && !RESIDUAL_RATINGS.includes(residual)) errors.push('Choose the residual risk rating from the list.');
  const rationale = str(input.rationale) || null;
  if (rationale && rationale.length > LIMITS.rationale) errors.push(`The rationale must be ${LIMITS.rationale} characters or fewer.`);
  const validUntil = str(input.valid_until) || null;
  if (validUntil && !placement.isYmd(validUntil)) errors.push('"Valid until" must be a date written YYYY-MM-DD.');

  const raw = input.conditions;
  const entries = Array.isArray(raw) ? raw.map((v, i) => [i, v])
    : raw && typeof raw === 'object' ? Object.entries(raw).map(([k, v]) => [Number(k), v]).sort((a, b) => a[0] - b[0]) : [];
  const conditions = [];
  for (const [, c] of entries) {
    if (!c || typeof c !== 'object' || str(c.remove)) continue;
    const description = str(c.description);
    const owner = str(c.owner) || null;
    const dueDate = str(c.due_date) || null;
    const findingRaw = str(c.finding_id);
    if (!description && !owner && !dueDate) continue;
    const n = conditions.length + 1;
    if (!description) { errors.push(`Condition ${n}: describe the condition, or tick "Remove".`); continue; }
    if (description.length > LIMITS.condition) errors.push(`Condition ${n}: the description must be ${LIMITS.condition} characters or fewer.`);
    if (owner && !CONDITION_OWNERS.includes(owner)) errors.push(`Condition ${n}: choose the owner from the list.`);
    if (dueDate && !placement.isYmd(dueDate)) errors.push(`Condition ${n}: the due date must be a date written YYYY-MM-DD.`);
    const findingId = findingRaw ? Number(findingRaw) : null;
    if (findingRaw && (!Number.isSafeInteger(findingId) || findingId < 1)) errors.push(`Condition ${n}: choose the finding it addresses from the list.`);
    conditions.push({ description, owner, due_date: dueDate, finding_id: findingId && findingId > 0 ? findingId : null,
      carried_from: Number(str(c.carried_from)) || null });
  }
  if (conditions.length > LIMITS.conditions) errors.push(`A recommendation can carry at most ${LIMITS.conditions} conditions.`);
  const autoDue = new Map();
  const autoRaw = input.auto_conditions;
  if (autoRaw && typeof autoRaw === 'object' && !Array.isArray(autoRaw)) {
    for (const [k, v] of Object.entries(autoRaw)) {
      const id = /^c\d+$/.test(k) ? Number(k.slice(1)) : NaN;
      if (!Number.isSafeInteger(id) || id < 1 || !v || typeof v !== 'object') continue;
      const due = str(v.due_date) || null;
      if (due && !placement.isYmd(due)) { errors.push('An automatic condition\'s due date must be a date written YYYY-MM-DD.'); continue; }
      autoDue.set(id, due);
    }
  }
  if (errors.length) throw invalid(errors);
  return { outcome, residual_rating: residual, rationale, valid_until: validUntil, conditions, autoDue };
}

const CONTENT_FIELDS = ['outcome', 'residual_rating', 'rationale', 'valid_until'];
const manualOf = list => (list || []).filter(c => !c.automatic);
const conditionKey = c => [c.description, c.owner || null, c.due_date || null, c.finding_id ? Number(c.finding_id) : null,
  Number(c.carried_from_condition_id || c.carried_from) || null];
const sameConditions = (a, b) => JSON.stringify(manualOf(a).map(conditionKey)) === JSON.stringify(manualOf(b).map(conditionKey));

async function loadForAuthor(db, actor, thirdPartyId, assessmentId, recommendationId, input, verb) {
  requirePermission(actor, 'tp.manage', `Your role does not allow you to ${verb} a recommendation.`);
  const assessment = await assessmentOf(db, actor, thirdPartyId, assessmentId, { forUpdate: true });
  const rec = await getRecommendation(db, actor, assessment, recommendationId, { forUpdate: true });
  checkVersion(rec, input);
  requireOpenAssessment(assessment);
  if (!isAuthor(rec, actor.user)) {
    throw new TprmError(403, `Only the author of this recommendation can ${verb} it.`);
  }
  return { assessment, rec };
}

async function saveDraft(db, actor, thirdPartyId, assessmentId, recommendationId, input) {
  const values = parseDraft(input || {});
  return await db.transaction(async () => {
    const { assessment, rec } = await loadForAuthor(db, actor, thirdPartyId, assessmentId, recommendationId, input, 'edit');
    if (!EDITABLE_STATUSES.includes(rec.status)) throw wrongStatus(rec);
    if (values.outcome === 'approve' && await exitPlans().approveBarred(db, actor.ws.id, rec)) {
      throw invalid([exitPlans().OVERRIDE_KEEPS_CONDITIONS]);
    }
    const before = {};
    const after = {};
    for (const f of CONTENT_FIELDS) {
      if ((rec[f] ?? null) !== (values[f] ?? null)) { before[f] = rec[f] ?? null; after[f] = values[f] ?? null; }
    }
    const cited = [...new Set(values.conditions.map(c => c.finding_id).filter(Boolean))];
    if (cited.length) {
      const known = new Set((await db.prepare(`SELECT f.id FROM tp_findings f WHERE f.workspace_id = ? AND f.assessment_id = ?`)
        .all(actor.ws.id, assessment.id)).map(r => Number(r.id)));
      const bad = values.conditions.map((c, i) => (c.finding_id && !known.has(c.finding_id) ? i + 1 : null)).filter(Boolean);
      if (bad.length) throw invalid(bad.map(n => `Condition ${n}: choose the finding it addresses from this assessment's findings.`));
    }
    const conditionsChanged = !sameConditions(rec.conditions, values.conditions);
    if (conditionsChanged) {
      before.conditions = snapshot(rec, manualOf(rec.conditions), assessment.type).conditions;
      after.conditions = values.conditions;
    }
    const autoChanges = rec.conditions.filter(c => c.automatic && values.autoDue.has(Number(c.id))
      && (values.autoDue.get(Number(c.id)) || null) !== (c.due_date || null));
    if (autoChanges.length) {
      before.automatic_due_dates = autoChanges.map(c => ({ condition_id: Number(c.id), due_date: c.due_date || null }));
      after.automatic_due_dates = autoChanges.map(c => ({ condition_id: Number(c.id), due_date: values.autoDue.get(Number(c.id)) || null }));
    }
    let current = rec;
    if (Object.keys(after).length) {
      const res = await db.prepare(`UPDATE tp_recommendations SET outcome = ?, residual_rating = ?, rationale = ?,
          valid_until = ?::date, updated_at = now(), row_version = row_version + 1
        WHERE workspace_id = ? AND id = ? AND row_version = ?`)
        .run(values.outcome, values.residual_rating, values.rationale, values.valid_until, actor.ws.id, rec.id, rec.row_version);
      if (res.changes !== 1) throw conflict();
      for (const c of autoChanges) {
        await db.prepare('UPDATE tp_conditions SET due_date = ?::date, updated_at = now(), row_version = row_version + 1 WHERE workspace_id = ? AND id = ?')
          .run(values.autoDue.get(Number(c.id)) || null, actor.ws.id, c.id);
      }
      if (conditionsChanged) {
        await db.prepare('DELETE FROM tp_conditions WHERE workspace_id = ? AND recommendation_id = ? AND NOT automatic').run(actor.ws.id, rec.id);
        const autoMax = rec.conditions.filter(c => c.automatic).reduce((m, c) => Math.max(m, Number(c.position) || 0), 0);
        await insertConditions(db, actor.ws.id, rec.id, values.conditions, autoMax);
      }
      await append(db, actor, assessment, 'recommendation.saved',
        { recommendation_id: Number(rec.id), version: rec.version, ...before },
        { recommendation_id: Number(rec.id), version: rec.version, ...after });
      current = await getRecommendation(db, actor, assessment, rec.id, { forUpdate: true });
    }
    const synced = await exitPlans().syncRecommendation(db, actor, assessment, current, 'recommendation_saved');
    if (!Object.keys(after).length && !synced.changed) return { recommendation: rec, unchanged: true };
    return { recommendation: await getRecommendation(db, actor, assessment, rec.id), synced };
  })();
}

async function issue(db, actor, thirdPartyId, assessmentId, recommendationId, input) {
  requirePermission(actor, 'tp.manage', 'Your role does not allow you to issue a recommendation.');
  return await db.transaction(async () => {
    const assessment = await assessmentOf(db, actor, thirdPartyId, assessmentId, { forUpdate: true });
    const rec = await getRecommendation(db, actor, assessment, recommendationId, { forUpdate: true });
    if (rec.status === 'issued' && Number(rec.reviewer_id) === Number(actor.user.id)
        && Number(input && input.row_version) === rec.row_version - 1) {
      return { recommendation: await getRecommendation(db, actor, assessment, rec.id), alreadyIssued: true };
    }
    checkVersion(rec, input);
    requireOpenAssessment(assessment);
    const may = await issueRule(db, actor, assessment, rec);
    if (!may.allowed) throw new TprmError(403, may.message);
    if (rec.status !== 'draft') throw wrongStatus(rec);
    if (await unsavedChanges(db, actor, rec.id, rec.author_id)) {
      const author = isAuthor(rec, actor.user) ? null : await db.prepare('SELECT name FROM users WHERE id = ?').get(rec.author_id);
      throw new TprmError(409, author === null ? UNSAVED_CHANGES : authorUnsaved(author && author.name));
    }
    const synced = await exitPlans().syncRecommendation(db, actor, assessment, rec, 'recommendation_issued');
    if (synced.changed) {
      throw new TprmError(409, 'The automatic exit plan conditions of this draft are out of date. Save the draft, check the conditions, then issue it.');
    }
    const problems = submitProblems(rec, todayFor(actor.ws));
    const exitProblems = await exitPlans().gateProblems(db, actor.ws.id, assessment.id, rec);
    if (problems.length || exitProblems.length) throw invalid([...problems, ...exitProblems]);
    const gate = await require('./questionnaires').recommendationGate(db, actor.ws.id, assessment.id);
    if (gate.blocked) throw new TprmError(409, gate.blocked);

    if (!assessment.client_decision_owner_id) {
      const ownerRaw = str(input && input.client_decision_owner_id);
      const ownerId = ownerRaw ? Number(ownerRaw) : null;
      if (!ownerId) {
        throw invalid(['Name the client decision owner before issuing: the client user who records the client\'s decision.']);
      }
      const candidates = await assessments.decisionOwnerCandidates(db, actor.ws.id);
      if (!Number.isSafeInteger(ownerId) || !candidates.some(c => Number(c.id) === ownerId)) {
        throw invalid(['The client decision owner must be a client owner or ISMS manager of this client.']);
      }
      const named = await db.prepare(`UPDATE tp_assessments SET client_decision_owner_id = ?, updated_at = now(),
          row_version = row_version + 1 WHERE workspace_id = ? AND id = ? AND client_decision_owner_id IS NULL`)
        .run(ownerId, actor.ws.id, assessment.id);
      if (named.changes !== 1) throw conflict();
      await append(db, actor, assessment, 'assessment.details_updated', { client_decision_owner_id: null },
        { client_decision_owner_id: ownerId, client_decision_owner_name: (candidates.find(c => Number(c.id) === ownerId) || {}).name || null, named_at: 'issue' });
      assessment.client_decision_owner_id = ownerId;
    }
    const issuedFindings = await db.prepare(`SELECT id FROM tp_findings WHERE workspace_id = ? AND assessment_id = ? ORDER BY id`)
      .all(actor.ws.id, assessment.id);

    const previous = await db.prepare(`SELECT id, version FROM tp_recommendations
      WHERE workspace_id = ? AND assessment_id = ? AND status = 'issued' FOR UPDATE`).get(actor.ws.id, assessment.id);
    if (previous) {
      await db.prepare(`UPDATE tp_recommendations SET status = 'withdrawn', withdrawn_at = now(), superseded_by_id = ?,
          updated_at = now(), row_version = row_version + 1 WHERE workspace_id = ? AND id = ?`)
        .run(rec.id, actor.ws.id, previous.id);
    }
    const res = await db.prepare(`UPDATE tp_recommendations SET status = 'issued', submitted_at = now(), reviewer_id = ?, reviewed_at = now(),
        issued_at = now(), updated_at = now(), row_version = row_version + 1
      WHERE workspace_id = ? AND id = ? AND row_version = ?`).run(actor.user.id, actor.ws.id, rec.id, rec.row_version);
    if (res.changes !== 1) throw conflict();
    await setAssessmentStatus(db, actor, assessment, ASSESSMENT_STAGES.issued);
    const reportSnapshot = await require('./report').takeSnapshot(db, actor.ws, rec.id, { actorId: actor.user.id, afterIssue: false });
    await append(db, actor, assessment, 'recommendation.issued', { status: 'draft' }, {
      ...snapshot({ ...rec, status: 'issued' }, rec.conditions, assessment.type),
      author_id: Number(rec.author_id), issued_by: actor.user.id,
      findings: { count: issuedFindings.length, ids: issuedFindings.map(f => Number(f.id)) },
      client_decision_owner_id: Number(assessment.client_decision_owner_id),
      supersedes: previous ? { recommendation_id: Number(previous.id), version: previous.version } : null,
      assessment_status: ASSESSMENT_STAGES.issued,
      report_snapshot: reportSnapshot ? { id: Number(reportSnapshot.id), sha256: reportSnapshot.content_sha256 } : null,
    });
    if (previous) {
      await append(db, actor, assessment, 'recommendation.superseded',
        { recommendation_id: Number(previous.id), version: previous.version, status: 'issued' },
        { recommendation_id: Number(previous.id), version: previous.version, status: 'withdrawn',
          superseded_by: { recommendation_id: Number(rec.id), version: rec.version } });
    }
    return { recommendation: await getRecommendation(db, actor, assessment, rec.id), alreadyIssued: false };
  })();
}

async function withdraw(db, actor, thirdPartyId, assessmentId, recommendationId, input) {
  const reason = str(input && input.reason);
  return await db.transaction(async () => {
    const { assessment, rec } = await loadForAuthor(db, actor, thirdPartyId, assessmentId, recommendationId, input, 'withdraw');
    if (!OPEN_STATUSES.includes(rec.status)) throw wrongStatus(rec);
    if (!reason) throw invalid(['Give a reason for withdrawing the recommendation.']);
    if (reason.length > LIMITS.reason) throw invalid([`The reason must be ${LIMITS.reason} characters or fewer.`]);
    const res = await db.prepare(`UPDATE tp_recommendations SET status = 'withdrawn', withdrawn_by = ?, withdrawn_at = now(),
        withdraw_reason = ?, updated_at = now(), row_version = row_version + 1
      WHERE workspace_id = ? AND id = ? AND row_version = ?`).run(actor.user.id, reason, actor.ws.id, rec.id, rec.row_version);
    if (res.changes !== 1) throw conflict();
    const issued = await db.prepare(`SELECT r.id, EXISTS (SELECT 1 FROM tp_client_decisions d
        WHERE d.workspace_id = r.workspace_id AND d.recommendation_id = r.id) AS decided
      FROM tp_recommendations r WHERE r.workspace_id = ? AND r.assessment_id = ? AND r.status = 'issued'`)
      .get(actor.ws.id, assessment.id);
    const stage = issued ? (issued.decided ? INFORMATION_REQUESTED : ASSESSMENT_STAGES.issued) : 'tier_confirmed';
    await setAssessmentStatus(db, actor, assessment, stage);
    await append(db, actor, assessment, 'recommendation.withdrawn',
      { recommendation_id: Number(rec.id), version: rec.version, status: rec.status },
      { recommendation_id: Number(rec.id), version: rec.version, status: 'withdrawn', reason, assessment_status: stage });
    return await getRecommendation(db, actor, assessment, rec.id);
  })();
}

async function authorCandidates(lookup, ws) {
  const users = await lookup.db.prepare(`SELECT id, name, email, user_type, firm_id, firm_role FROM users
    WHERE user_type = 'firm' AND firm_id = ? AND active = 1 ORDER BY lower(COALESCE(name, email)), id`).all(ws.firm_id);
  const out = [];
  for (const u of users) {
    if (await access.loadFirmWorkspace(lookup, u, ws.id, { permission: 'tp.manage' })) out.push(u);
  }
  return out;
}

async function reassign(db, actor, thirdPartyId, assessmentId, recommendationId, input, { lookup } = {}) {
  requirePermission(actor, 'tp.manage', 'Your role does not allow handing a recommendation to another consultant.');
  if (!access.isManager(actor.user)) {
    throw new TprmError(403, 'Only a manager can hand a recommendation to another consultant.');
  }
  if (!lookup) throw new TypeError('reassign needs lookup ({ db, getWorkspace, permissionsFor })');
  const raw = str(input && input.author_id);
  const newAuthorId = raw ? Number(raw) : null;
  if (!newAuthorId || !Number.isSafeInteger(newAuthorId) || newAuthorId < 1) {
    throw invalid(['Choose the consultant who takes over the recommendation.']);
  }
  const reason = str(input && input.reason) || null;
  if (reason && reason.length > LIMITS.reason) throw invalid([`The reason must be ${LIMITS.reason} characters or fewer.`]);
  return await db.transaction(async () => {
    const assessment = await assessmentOf(db, actor, thirdPartyId, assessmentId, { forUpdate: true });
    const rec = await getRecommendation(db, actor, assessment, recommendationId, { forUpdate: true });
    checkVersion(rec, input);
    requireOpenAssessment(assessment);
    if (!OPEN_STATUSES.includes(rec.status)) throw wrongStatus(rec);
    if (Number(rec.author_id) === newAuthorId) throw invalid(['That consultant is already the author of this recommendation.']);
    const target = await db.prepare(`SELECT id, name, email, user_type, firm_id, firm_role FROM users
      WHERE id = ? AND user_type = 'firm' AND active = 1`).get(newAuthorId);
    if (!target || !(await access.loadFirmWorkspace(lookup, target, actor.ws.id, { permission: 'tp.manage' }))) {
      throw invalid(['The new author must be a consultant who can work on this client\'s third-party risk (tp.manage).']);
    }
    const res = await db.prepare(`UPDATE tp_recommendations SET author_id = ?,
        updated_at = now(), row_version = row_version + 1 WHERE workspace_id = ? AND id = ? AND row_version = ?`)
      .run(newAuthorId, actor.ws.id, rec.id, rec.row_version);
    if (res.changes !== 1) throw conflict();
    await append(db, actor, assessment, 'recommendation.reassigned',
      { recommendation_id: Number(rec.id), version: rec.version, status: rec.status, author_id: Number(rec.author_id) },
      { recommendation_id: Number(rec.id), version: rec.version, status: rec.status, author_id: newAuthorId, reason });
    return await getRecommendation(db, actor, assessment, rec.id);
  })();
}

async function startNewVersion(db, actor, thirdPartyId, assessmentId, input) {
  requirePermission(actor, 'tp.manage', 'Your role does not allow starting a new recommendation version.');
  const reason = str(input && input.reason);
  if (!reason) throw invalid(['Say why a new version of the recommendation is needed.']);
  if (reason.length > LIMITS.reason) throw invalid([`The reason must be ${LIMITS.reason} characters or fewer.`]);
  try {
    return await db.transaction(async () => {
      const assessment = await assessmentOf(db, actor, thirdPartyId, assessmentId, { forUpdate: true });
      requireOpenAssessment(assessment);
      if (!NEW_VERSION_FROM.includes(assessment.status)) {
        throw new TprmError(409, 'A new version is started only after a recommendation has been issued and no other version is in progress.');
      }
      const issuedRow = await db.prepare(`SELECT id FROM tp_recommendations WHERE workspace_id = ? AND assessment_id = ? AND status = 'issued'`)
        .get(actor.ws.id, assessment.id);
      if (!issuedRow) throw new TprmError(409, 'This assessment has no issued recommendation to start a new version from.');
      const from = await getRecommendation(db, actor, assessment, issuedRow.id);
      const rec = await insertDraft(db, actor, assessment, {
        outcome: from.outcome, residual_rating: from.residual_rating, rationale: from.rationale, valid_until: from.valid_until,
        conditions: carryMet(from.conditions),
      });
      await setAssessmentStatus(db, actor, assessment, ASSESSMENT_STAGES.draft);
      await append(db, actor, assessment, 'recommendation.new_version_started',
        { recommendation_id: Number(from.id), version: from.version, status: 'issued' },
        { recommendation_id: Number(rec.id), version: rec.version, status: 'draft', author_id: actor.user.id, reason,
          copied_from_version: from.version, assessment_status: ASSESSMENT_STAGES.draft });
      const synced = await exitPlans().syncRecommendation(db, actor, assessment, rec, 'new_version_started');
      return synced.changed ? await getRecommendation(db, actor, assessment, rec.id) : rec;
    })();
  } catch (err) {
    if (isUniqueViolation(err)) throw alreadyOpen();
    throw err;
  }
}

async function reviseCheck(db, workspaceId, assessment) {
  if (assessment.status !== 'completed') return { problem: 'Only a completed assessment, where the client has decided, is revised this way.' };
  const tp = await db.prepare('SELECT status FROM tp_third_parties WHERE workspace_id = ? AND id = ?').get(workspaceId, assessment.third_party_id);
  if (tp && tp.status === 'exited') return { problem: 'The third party has exited, so its recommendation is no longer revised.' };
  const later = await db.prepare(`SELECT 1 FROM tp_assessments o WHERE o.workspace_id = ? AND o.third_party_id = ? AND o.id <> ? AND o.status <> 'cancelled'
    AND (o.created_at > (SELECT x.created_at FROM tp_assessments x WHERE x.workspace_id = o.workspace_id AND x.id = ?) OR o.status <> 'completed') LIMIT 1`)
    .get(workspaceId, assessment.third_party_id, assessment.id, assessment.id);
  if (later) return { problem: 'A later review of this third party exists or is under way: revise that one instead.' };
  const live = await db.prepare(`SELECT r.id, r.version, d.id AS decision_id FROM tp_recommendations r
    JOIN tp_client_decisions d ON d.workspace_id = r.workspace_id AND d.recommendation_id = r.id
    WHERE r.workspace_id = ? AND r.assessment_id = ? AND r.status = 'issued'`).get(workspaceId, assessment.id);
  if (!live) return { problem: 'This assessment has no decided recommendation to revise.' };
  return { problem: null, live };
}

async function reviseAfterDecision(db, actor, thirdPartyId, assessmentId, input) {
  requirePermission(actor, 'tp.review', 'Only a senior consultant or a manager can revise a recommendation the client has decided on.');
  const reason = str(input && input.reason);
  if (!reason) throw invalid(['Say why the recommendation is revised after the client decided.']);
  if (reason.length > LIMITS.reason) throw invalid([`The reason must be ${LIMITS.reason} characters or fewer.`]);
  try {
    return await db.transaction(async () => {
      const assessment = await assessmentOf(db, actor, thirdPartyId, assessmentId, { forUpdate: true });
      const check = await reviseCheck(db, actor.ws.id, assessment);
      if (check.problem) throw new TprmError(409, check.problem);
      await db.prepare(`INSERT INTO tp_recommendation_revisions (workspace_id, assessment_id, from_recommendation_id, from_decision_id, reason, started_by)
        VALUES (?, ?, ?, ?, ?, ?)`).run(actor.ws.id, assessment.id, check.live.id, check.live.decision_id, reason, actor.user.id);
      await setAssessmentStatus(db, actor, assessment, ASSESSMENT_STAGES.draft);
      const revoked = await require('./condition-links').revokeActive(db, actor.ws.id,
        { assessment_id: Number(assessment.id), third_party_id: Number(assessment.third_party_id) }, actor.user.id,
        require('./condition-links').REVOKE_REASONS.revised);
      const from = await getRecommendation(db, actor, assessment, check.live.id);
      const rec = await insertDraft(db, actor, { ...assessment, status: ASSESSMENT_STAGES.draft }, {
        outcome: from.outcome, residual_rating: from.residual_rating, rationale: from.rationale, valid_until: from.valid_until,
        conditions: carryMet(from.conditions),
      });
      await append(db, actor, assessment, 'recommendation.revision_started',
        { recommendation_id: Number(from.id), version: from.version, status: 'issued', assessment_status: 'completed', decision_id: Number(check.live.decision_id) },
        { recommendation_id: Number(rec.id), version: rec.version, status: 'draft', author_id: actor.user.id, reason,
          copied_from_version: from.version, assessment_status: ASSESSMENT_STAGES.draft,
          ...(revoked.length ? { revoked_condition_link_ids: revoked } : {}) });
      const synced = await exitPlans().syncRecommendation(db, actor, { ...assessment, status: ASSESSMENT_STAGES.draft }, rec, 'new_version_started');
      return synced.changed ? await getRecommendation(db, actor, assessment, rec.id) : rec;
    })();
  } catch (err) {
    if (isUniqueViolation(err)) throw new TprmError(409, 'A recommendation is already being drafted for this third party, or another review is under way.');
    throw err;
  }
}

async function draftRecord(db, workspaceId, recommendationId) {
  return await db.prepare("SELECT id, row_version FROM tp_recommendations WHERE workspace_id = ? AND id = ? AND status = 'draft'")
    .get(Number(workspaceId), Number(recommendationId)) || null;
}

module.exports = {
  STATUSES, OPEN_STATUSES, EDITABLE_STATUSES, STATUS_LABELS, OUTCOMES, OUTCOME_LABELS, WITH_CONDITIONS,
  RESIDUAL_RATINGS, RESIDUAL_LABELS, CONDITION_OWNERS, CONDITION_OWNER_LABELS, LIMITS, ASSESSMENT_STAGES,
  RECOMMENDATION_STAGES, INFORMATION_REQUESTED, NEW_VERSION_FROM, EVENT_LABELS, UNSAVED_CHANGES,
  outcomeLabel, submitProblems, getRecommendation, listForAssessment, pageData,
  createDraft, saveDraft, issue, withdraw, authorCandidates, reassign, startNewVersion, reviseAfterDecision, reviseCheck,
  draftRecord,
};
