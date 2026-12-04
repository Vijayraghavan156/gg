'use strict';

const crypto = require('crypto');
const access = require('./access');
const events = require('./events');
const assessments = require('./assessments');
const assembly = require('./questionnaire-assembly');
const { TprmError } = require('./errors');

const STATUSES = Object.freeze(['draft', 'sent', 'in_progress', 'submitted', 'under_review', 'closed']);
const STATUS_LABELS = Object.freeze({
  draft: 'Draft, not sent',
  sent: 'Sent to the third party',
  in_progress: 'Third party answering',
  submitted: 'Submitted by the third party',
  under_review: 'Under review',
  closed: 'Closed',
});
const STAGES = Object.freeze(['tier_confirmed', 'recommendation_draft']);
const LINKABLE = Object.freeze(['draft', 'sent', 'in_progress']);
const CLARIFICATION_LINKABLE = Object.freeze(['submitted', 'under_review']);
const LINK_STATUS_LABELS = Object.freeze({ active: 'Active', expired: 'Expired', revoked: 'Revoked', submitted: 'Used (submitted)', closed: 'No longer opens' });
const REVOKE_REASONS = Object.freeze({
  replaced: 'Replaced by a new link',
  cancelled: 'Assessment cancelled',
  manual: 'Revoked by the firm',
  reviewed: 'Review closed',
  completed: 'Assessment completed',
  not_returned: 'Questionnaire closed as not returned',
});
const NOT_RETURNED_REASON = 'Not returned by the third party';
const BLOCKS_RECOMMENDATION = Object.freeze(['sent', 'in_progress', 'submitted', 'under_review']);
const NOT_RETURNABLE = Object.freeze(['sent', 'in_progress']);
const LIMITS = Object.freeze({ reason: 500, name: 200, email: 320, expiryDaysMin: 1, expiryDaysMax: 90 });
const DEFAULT_EXPIRY_DAYS = 30;
const TOKEN_BYTES = 32;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const LINK_PATH = '/vendor/q/';

const EVENT_LABELS = Object.freeze({
  'questionnaire.prepared': 'Questionnaire prepared',
  'questionnaire.module_added': 'Questionnaire module added',
  'questionnaire.module_removed': 'Questionnaire module removed',
  'questionnaire.sent': 'Questionnaire sent',
  'questionnaire.closed': 'Questionnaire closed',
  'questionnaire.not_returned': 'Questionnaire closed as not returned',
  'vendor_link.created': 'Link for the third party created',
  'vendor_link.emailed': 'Link emailed to the third party',
  'vendor_link.revoked': 'Link for the third party revoked',
  'vendor_link.extended': 'Link for the third party extended',
  'questionnaire.review_started': 'Review of the answers started',
  'questionnaire.reviewed': 'Review of the answers closed',
  'answer.reviewed': 'Answer reviewed',
  'answer.accepted_in_bulk': 'Answer accepted as Satisfactory with the other plain answers',
  'clarification.asked': 'Clarification asked',
  'clarification.closed': 'Clarification closed',
});

const notFound = () => new TprmError(404, 'This questionnaire does not exist, or it is not available to your account.');
const conflict = () => new TprmError(409,
  'Someone else changed this questionnaire after you opened it. Nothing was saved: reload the page to see the latest version, then make your change again.');
const invalid = errors => new TprmError(400, errors.join(' '), { errors });

const str = value => (Array.isArray(value) ? String(value[0] ?? '') : value == null ? '' : String(value)).trim();
const json = v => JSON.stringify(v);
const hashToken = token => crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');

class LinkKey {
  constructor(tokenHash) {
    this.tokenHash = tokenHash;
    Object.freeze(this);
  }
}

function keyHash(key) {
  if (key instanceof LinkKey) return /^[0-9a-f]{64}$/.test(key.tokenHash) ? key.tokenHash : null;
  const raw = String(key || '');
  return TOKEN_PATTERN.test(raw) ? hashToken(raw) : null;
}

async function questionnaireKeyFor(db, workspaceId, assessmentId, questionnaireId = null) {
  const scope = questionnaireId ? 'r.questionnaire_id = ?' : "q.kind = 'primary'";
  const row = await db.prepare(`SELECT r.token_hash FROM tp_vendor_requests r
    JOIN tp_questionnaires q ON q.workspace_id = r.workspace_id AND q.id = r.questionnaire_id
    WHERE r.workspace_id = ? AND r.assessment_id = ? AND ${scope} AND r.status IN ('active', 'submitted')
    AND r.expires_at > now() ORDER BY r.created_at DESC LIMIT 1`).get(workspaceId, assessmentId, ...(questionnaireId ? [Number(questionnaireId)] : []));
  return row ? new LinkKey(row.token_hash) : null;
}

function requireManage(actor, message) {
  if (!actor || !actor.ws || !access.can(actor.user, actor.perms, 'tp.manage')) {
    throw new TprmError(403, message || 'Your role does not allow changes to this questionnaire.');
  }
}

const isExtra = q => !!q && q.kind === 'extra';
const stageOk = (a, q = null) => !!a && !!a.confirmed_at && (isExtra(q) ? a.status !== 'cancelled' : STAGES.includes(a.status));

function blockedMessage(a, q = null) {
  if (stageOk(a, q)) return null;
  if (isExtra(q)) return a && a.status === 'cancelled' ? 'This assessment is cancelled, so this questionnaire is closed.' : 'Confirm the criticality first.';
  if (!a.confirmed_at && a.status === 'scoping') {
    return 'The questionnaire is assembled from the confirmed criticality: confirm the criticality first.';
  }
  if (a.status === 'cancelled') return 'This assessment is cancelled, so its questionnaire is closed.';
  if (a.status === 'completed') return 'This assessment is completed, so its questionnaire can no longer change.';
  const frozen = assessments.evidenceFrozenMessage(a);
  return (frozen ? frozen.replace('evidence and findings', 'evidence, findings and questionnaire') + ' ' : '')
    + 'The questionnaire cannot be changed or sent again; an active link can still be revoked.';
}

const bankCache = new Map();

async function latestBankVersion(db) {
  const row = await db.prepare(`SELECT id, version, label, content_sha256, question_count, published_at
    FROM tp_question_bank_versions ORDER BY version DESC LIMIT 1`).get();
  return row ? { ...row, id: Number(row.id), version: Number(row.version) } : null;
}

async function bankContent(db, id) {
  const key = Number(id);
  if (bankCache.has(key)) return bankCache.get(key);
  const row = await db.prepare('SELECT content FROM tp_question_bank_versions WHERE id=?').get(key);
  if (!row) throw new TprmError(500, 'The question bank version this questionnaire was assembled from is missing.');
  const content = typeof row.content === 'string' ? JSON.parse(row.content) : row.content;
  bankCache.set(key, content);
  return content;
}

async function bankFor(db, questionnaire) {
  const bank = await bankContent(db, questionnaire.bank_version_id);
  let extra = questionnaire.custom_questions;
  if (extra === undefined && questionnaire.id && questionnaire.workspace_id) {
    const row = await db.prepare('SELECT custom_questions FROM tp_questionnaires WHERE workspace_id = ? AND id = ?').get(questionnaire.workspace_id, questionnaire.id);
    extra = row ? row.custom_questions : [];
  }
  if (typeof extra === 'string') extra = JSON.parse(extra);
  return Array.isArray(extra) && extra.length ? { ...bank, questions: [...bank.questions, ...extra] } : bank;
}

const Q_COLUMNS = `q.id, q.workspace_id, q.assessment_id, q.kind, q.bank_version_id, q.bank_version, q.tier, q.delivery_model,
  q.delivery_model_source, q.modules, q.dynamic_modules, q.sections, q.consultant_check_ids, q.vendor_question_count, q.custom_questions, q.template,
  q.status, q.prepared_by, q.prepared_at, q.sent_at, q.closed_at, q.closed_reason, q.created_at, q.updated_at, q.row_version,
  q.submitted_at, q.review_started_at, q.closed_by, q.not_returned, q.not_returned_reason, q.rulebooks`;

const questionnaireIdOf = value => {
  const id = Number(Array.isArray(value) ? value[0] : value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};

async function getQuestionnaire(db, actor, assessment, { forUpdate = false, questionnaireId = null } = {}) {
  const qid = questionnaireIdOf(questionnaireId);
  const row = await db.prepare(`SELECT ${Q_COLUMNS}${forUpdate ? '' : ', pu.name AS prepared_by_name'}
    FROM tp_questionnaires q ${forUpdate ? '' : 'LEFT JOIN users pu ON pu.id = q.prepared_by'}
    WHERE q.workspace_id = ? AND q.assessment_id = ? AND ${qid ? 'q.id = ?' : "q.kind = 'primary'"}${forUpdate ? ' FOR UPDATE' : ''}`)
    .get(actor.ws.id, assessment.id, ...(qid ? [qid] : []));
  return row || null;
}

async function getPrimary(db, workspaceId, assessmentId) {
  return (await db.prepare(`SELECT ${Q_COLUMNS} FROM tp_questionnaires q WHERE q.workspace_id = ? AND q.assessment_id = ? AND q.kind = 'primary'`)
    .get(Number(workspaceId), Number(assessmentId))) || null;
}

async function getById(db, workspaceId, questionnaireId) {
  const qid = questionnaireIdOf(questionnaireId);
  if (!qid) return null;
  return (await db.prepare(`SELECT ${Q_COLUMNS} FROM tp_questionnaires q WHERE q.workspace_id = ? AND q.id = ?`).get(Number(workspaceId), qid)) || null;
}

async function listForAssessment(db, workspaceId, assessmentId) {
  return await db.prepare(`SELECT ${Q_COLUMNS} FROM tp_questionnaires q WHERE q.workspace_id = ? AND q.assessment_id = ?
    ORDER BY (q.kind = 'primary') DESC, q.id`).all(Number(workspaceId), Number(assessmentId));
}

function titleOf(questionnaire) {
  const meta = questionnaire && (typeof questionnaire.template === 'string' ? JSON.parse(questionnaire.template) : questionnaire.template);
  const name = String((meta && meta.name) || '').trim();
  if (isExtra(questionnaire)) return name || 'Questionnaire';
  return name || 'Security questionnaire';
}

async function listLinks(db, actor, questionnaire) {
  if (!questionnaire) return [];
  const rows = await db.prepare(`SELECT r.id, r.recipient_name, r.recipient_email, r.expires_at, r.status, r.created_by,
      r.created_at, r.revoked_by, r.revoked_at, r.revoke_reason, r.last_opened_at, r.emailed_at, r.row_version,
      (r.status = 'active' AND r.expires_at <= now()) AS expired, ${require('./link-access').closedColumns('r', 'a', 't')},
      cu.name AS created_by_name, ru.name AS revoked_by_name
    FROM tp_vendor_requests r
    JOIN tp_assessments a ON a.workspace_id = r.workspace_id AND a.id = r.assessment_id
    JOIN tp_third_parties t ON t.workspace_id = a.workspace_id AND t.id = a.third_party_id
    LEFT JOIN users cu ON cu.id = r.created_by
    LEFT JOIN users ru ON ru.id = r.revoked_by
    WHERE r.workspace_id = ? AND r.questionnaire_id = ? ORDER BY r.created_at DESC, r.id DESC`).all(actor.ws.id, questionnaire.id);
  const linkAccess = require('./link-access');
  return rows.map(r => {
    const closed = ['active', 'submitted'].includes(r.status) && !r.expired && (r.recipient_left || r.third_party_exited);
    return { ...r, effective_status: r.expired ? 'expired' : closed ? 'closed' : r.status, closed_note: closed ? linkAccess.closedNote(r) : null };
  });
}

async function append(db, actor, assessment, action, before, after) {
  await events.appendEvent(db, {
    workspaceId: actor.ws.id, thirdPartyId: assessment.third_party_id, assessmentId: assessment.id,
    actorId: actor.user.id, action, before, after,
  });
}

async function loadForWrite(db, actor, thirdPartyId, assessmentId, questionnaireId = null) {
  const tp = await require('./register').getThirdParty(db, actor, thirdPartyId, { forUpdate: true });
  const assessment = await assessments.getAssessment(db, actor, tp.id, assessmentId, { forUpdate: true });
  const questionnaire = await getQuestionnaire(db, actor, assessment, { forUpdate: true, questionnaireId });
  if (questionnaireIdOf(questionnaireId) && !questionnaire) throw notFound();
  return { tp, assessment, questionnaire };
}

function assertStage(assessment, questionnaire = null) {
  const message = blockedMessage(assessment, questionnaire);
  if (message) throw new TprmError(409, message);
}

function checkVersion(row, input) {
  const rowVersion = Number(input && input.row_version);
  if (!Number.isInteger(rowVersion) || rowVersion !== Number(row.row_version)) throw conflict();
}

const includedModules = modules => modules.filter(m => m.included).map(m => m.module);
const dynamicFor = included => assembly.DYNAMIC_MODULES.filter(d => !included.includes(d.module)).map(d => ({ ...d }));

const parseJson = v => (typeof v === 'string' ? JSON.parse(v) : v);
function templateOf(questionnaire) {
  const meta = questionnaire && parseJson(questionnaire.template);
  if (!meta) return null;
  return { meta, rows: parseJson(questionnaire.custom_questions) || [] };
}

function contentFor(bank, { tier, deliveryModel, modules, rulebooks = [], template = null }) {
  const included = includedModules(modules);
  const instead = !!(template && template.meta && template.meta.mode === 'instead');
  const result = instead
    ? assembly.assemble(bank, { tier, deliveryModel, modules: [], rulebooks: rulebooks || [], rulebooksOnly: true })
    : assembly.assemble(bank, { tier, deliveryModel, modules: included, rulebooks: rulebooks || [] });
  const extra = template ? require('./q-templates').sectionsFor(template.meta, template.rows) : [];
  const sections = instead ? [...extra, ...result.sections] : [...result.sections, ...extra];
  const vendorTotal = sections.reduce((n, x) => n + x.ids.length, 0);
  return {
    sections,
    consultant_check_ids: result.consultantChecks.map(c => c.id),
    vendor_question_count: vendorTotal,
    dynamic_modules: instead ? [] : dynamicFor(included),
    counts: { ...result.counts, vendorTotal, template: extra.reduce((n, x) => n + x.ids.length, 0) },
    consultantChecks: result.consultantChecks,
  };
}

async function prepare(db, actor, thirdPartyId, assessmentId, input = {}, { allowCombined = false } = {}) {
  requireManage(actor, 'Your role does not allow preparing the questionnaire.');
  try {
    return await db.transaction(async () => {
      const { assessment, questionnaire } = await loadForWrite(db, actor, thirdPartyId, assessmentId);
      assertStage(assessment);
      if (questionnaire) throw new TprmError(409, 'The questionnaire for this assessment is already prepared. Reload the page to see it.');
      if (!assessment.final_tier) throw new TprmError(409, 'This assessment has no final tier.');
      const answers = assessment.answers || {};
      let deliveryModel = assembly.deliveryModelFromAnswers(answers);
      let source = 'assessment_answer';
      if (!deliveryModel) {
        const chosen = str(input.delivery_model);
        if (!assembly.DELIVERY_MODELS.includes(chosen)) {
          throw invalid(['The assessment does not say how the service is delivered. Choose the delivery model for the questionnaire.']);
        }
        deliveryModel = chosen;
        source = 'consultant';
      }
      const bankVersion = await latestBankVersion(db);
      if (!bankVersion) throw new TprmError(409, 'No question bank version is published yet.');
      const bank = await bankContent(db, bankVersion.id);
      const offered = assembly.offeredModules(bank);
      const modules = assembly.autoModules(answers, deliveryModel, bank)
        .filter(m => offered.includes(m.module))
        .map(m => ({ module: m.module, source: 'auto', because: m.because, included: true }));
      const clientRulebooks = await require('./rulebooks').currentForClient(db, actor.ws.id);
      let pinned = clientRulebooks;
      const mode = str(input.questionnaire_mode) || 'automatic';
      if (!require('./q-templates').MODES.includes(mode)) throw invalid(['Choose which questionnaire to send.']);
      if (mode === 'with' && !allowCombined) {
        throw invalid(['Your questionnaire is no longer merged into the automatic one: tick it under "Also send as separate questionnaires" to send it on its own.']);
      }
      const chosenId = mode === 'instead' && !questionnaireIdOf(input.template_id) ? templateIdsOf(input.extra_template_ids)[0] : input.template_id;
      const template = mode === 'automatic' ? null : await require('./q-templates').forQuestionnaire(db, actor.ws.firm_id, chosenId, mode);
      const clash = template ? template.rows.find(r => (bank.questions || []).some(b => b.id === r.id)) : null;
      if (clash) throw invalid([`${clash.id} in "${template.meta.name}" now has the same number as a question bank question. Give that questionnaire a new question code before sending it.`]);
      let leftOut = [];
      if (mode === 'instead' && pinned.length && str(input.rulebooks_choice_shown) === '1' && str(input.include_rulebooks) !== '1') {
        leftOut = pinned.map(r => ({ key: r.key, name: r.name, version: r.version }));
        template.meta.rulebooks_left_out = { rulebooks: leftOut, by: Number(actor.user.id), by_name: actor.user.name || null, at: new Date().toISOString() };
        pinned = [];
      }
      const content = contentFor(bank, { tier: assessment.final_tier, deliveryModel, modules, rulebooks: pinned, template });
      if (!content.vendor_question_count) throw invalid(['This questionnaire would have no questions for the third party.']);
      const row = await db.prepare(`INSERT INTO tp_questionnaires
        (workspace_id, assessment_id, bank_version_id, bank_version, tier, delivery_model, delivery_model_source, modules,
         dynamic_modules, sections, consultant_check_ids, vendor_question_count, prepared_by, rulebooks, custom_questions, template)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?::jsonb, ?::jsonb, ?::jsonb, ?, ?, ?::jsonb, ?::jsonb, ?::jsonb) RETURNING id`)
        .get(actor.ws.id, assessment.id, bankVersion.id, bankVersion.version, assessment.final_tier, deliveryModel, source,
          json(modules), json(content.dynamic_modules), json(content.sections), json(content.consultant_check_ids),
          content.vendor_question_count, actor.user.id, json(pinned), json(template ? template.rows : []), template ? json(template.meta) : null);
      await append(db, actor, assessment, 'questionnaire.prepared', null, {
        questionnaire_id: Number(row.id), bank_version: bankVersion.version, bank_sha256: bankVersion.content_sha256,
        tier: assessment.final_tier, delivery_model: deliveryModel, delivery_model_source: source,
        modules: includedModules(modules), dynamic_modules: content.dynamic_modules.map(d => d.module),
        rulebooks: pinned.map(r => ({ key: r.key, version: r.version, version_id: r.version_id })),
        rulebook_question_count: Object.values(content.counts.rulebooks).reduce((n, c) => n + c, 0),
        vendor_question_count: content.vendor_question_count, consultant_check_count: content.consultant_check_ids.length,
        ...(template ? { firm_questionnaire: { id: template.meta.template_id, name: template.meta.name, version: template.meta.version, mode } } : {}),
        ...(leftOut.length ? { rulebooks_left_out: leftOut.map(r => r.name) } : {}),
      });
      await require('./contract-review').addRulebookClauses(db, actor, assessment, require('./rulebooks').tagsOf(clientRulebooks));
      await require('./exit-plans').syncAssessment(db, actor, assessment, 'questionnaire_prepared');
      const extraIds = templateIdsOf(input.extra_template_ids).filter(id => !(mode === 'instead' && template && Number(template.meta.template_id) === id));
      if (extraIds.length) {
        const primary = await getQuestionnaire(db, actor, assessment, { forUpdate: true });
        const basis = await extraBasis(db, assessment, primary);
        for (const id of extraIds) await insertExtra(db, actor, assessment, id, basis);
      }
      return await getQuestionnaire(db, actor, assessment);
    })();
  } catch (err) {
    if (require('../pg').isUniqueViolation(err)) {
      throw new TprmError(409, 'The questionnaire for this assessment is already prepared. Reload the page to see it.');
    }
    throw err;
  }
}

function templateIdsOf(value) {
  const raw = Array.isArray(value) ? value : value == null || value === '' ? [] : [value];
  const ids = [];
  for (const v of raw) {
    const id = questionnaireIdOf(v);
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

async function insertExtra(db, actor, assessment, templateId, { bankVersion, bank, deliveryModel, source }) {
  const template = await require('./q-templates').forQuestionnaire(db, actor.ws.firm_id, templateId, 'instead');
  const clash = template.rows.find(r => (bank.questions || []).some(b => b.id === r.id));
  if (clash) throw invalid([`${clash.id} in "${template.meta.name}" now has the same number as a question bank question. Give that questionnaire a new question code before sending it.`]);
  const content = contentFor(bank, { tier: assessment.final_tier, deliveryModel, modules: [], rulebooks: [], template });
  if (!content.vendor_question_count) throw invalid([`"${template.meta.name}" has no questions for the third party.`]);
  const row = await db.prepare(`INSERT INTO tp_questionnaires
    (workspace_id, assessment_id, kind, bank_version_id, bank_version, tier, delivery_model, delivery_model_source, modules,
     dynamic_modules, sections, consultant_check_ids, vendor_question_count, prepared_by, rulebooks, custom_questions, template)
    VALUES (?, ?, 'extra', ?, ?, ?, ?, ?, '[]'::jsonb, '[]'::jsonb, ?::jsonb, ?::jsonb, ?, ?, '[]'::jsonb, ?::jsonb, ?::jsonb) RETURNING id`)
    .get(actor.ws.id, assessment.id, bankVersion.id, bankVersion.version, assessment.final_tier, deliveryModel, source,
      json(content.sections), json(content.consultant_check_ids), content.vendor_question_count, actor.user.id,
      json(template.rows), json(template.meta));
  await append(db, actor, assessment, 'questionnaire.prepared', null, {
    questionnaire_id: Number(row.id), kind: 'extra', bank_version: bankVersion.version, vendor_question_count: content.vendor_question_count,
    firm_questionnaire: { id: template.meta.template_id, name: template.meta.name, version: template.meta.version },
  });
  return await getQuestionnaire(db, actor, assessment, { forUpdate: true, questionnaireId: row.id });
}

async function extraBasis(db, assessment, primary) {
  const bankVersion = await latestBankVersion(db);
  if (!bankVersion) throw new TprmError(409, 'No question bank version is published yet.');
  const bank = await bankContent(db, bankVersion.id);
  const fromAnswers = assembly.deliveryModelFromAnswers(assessment.answers || {});
  const deliveryModel = (primary && primary.delivery_model) || fromAnswers || assembly.DELIVERY_MODELS[0];
  const source = primary ? primary.delivery_model_source : fromAnswers ? 'assessment_answer' : 'consultant';
  return { bankVersion, bank, deliveryModel, source };
}

async function templatesInUse(db, workspaceId, assessmentId) {
  const rows = await db.prepare(`SELECT DISTINCT (template->>'template_id')::bigint AS id FROM tp_questionnaires
    WHERE workspace_id = ? AND assessment_id = ? AND template->>'template_id' IS NOT NULL
      AND NOT (status = 'closed' AND not_returned)`).all(Number(workspaceId), Number(assessmentId));
  return new Set(rows.map(r => Number(r.id)));
}

async function addQuestionnaires(db, actor, thirdPartyId, assessmentId, input = {}) {
  requireManage(actor, 'Your role does not allow sending questionnaires.');
  const ids = templateIdsOf(input.template_ids);
  if (!ids.length) throw invalid(['Tick at least one of your questionnaires to send.']);
  const recipient = parseRecipient(input);
  return await db.transaction(async () => {
    const { assessment, questionnaire: primary } = await loadForWrite(db, actor, thirdPartyId, assessmentId);
    assertStage(assessment, { kind: 'extra' });
    if (!assessment.final_tier) throw new TprmError(409, 'This assessment has no final tier.');
    const inUse = await templatesInUse(db, actor.ws.id, assessment.id);
    const taken = ids.filter(id => inUse.has(id));
    if (taken.length) {
      const names = (await require('./q-templates').published(db, actor.ws.firm_id)).filter(t => taken.includes(t.id)).map(t => `"${t.name}"`);
      throw invalid([`${names.join(' and ') || 'That questionnaire'} ${taken.length === 1 ? 'is' : 'are'} already on this assessment. Cancel ${taken.length === 1 ? 'it' : 'them'} there first to send ${taken.length === 1 ? 'it' : 'them'} again.`]);
    }
    const basis = await extraBasis(db, assessment, primary);
    const created = [];
    for (const id of ids) {
      const extra = await insertExtra(db, actor, assessment, id, basis);
      created.push({ ...(await issueLink(db, actor, assessment, extra, recipient)), questionnaire: extra, title: titleOf(extra) });
    }
    return { assessment, created };
  })();
}

async function changeModule(db, actor, thirdPartyId, assessmentId, input = {}) {
  requireManage(actor);
  const op = str(input.op);
  const name = str(input.module);
  const reason = str(input.reason);
  if (!['add', 'remove'].includes(op)) throw invalid(['Choose whether to add or remove the module.']);
  return await db.transaction(async () => {
    const { assessment, questionnaire } = await loadForWrite(db, actor, thirdPartyId, assessmentId);
    if (!questionnaire) throw notFound();
    assertStage(assessment, questionnaire);
    checkVersion(questionnaire, input);
    if (questionnaire.status !== 'draft') {
      throw new TprmError(409, 'The questionnaire has been sent, so its modules can no longer change.');
    }
    const bank = await bankFor(db, questionnaire);
    const errors = [];
    if (!assembly.moduleCatalog(bank).includes(name)) errors.push('Choose a module from the list.');
    else if (assembly.DISABLED_MODULES.includes(name)) errors.push(`The "${name}" module is switched off.`);
    if (!reason) errors.push(`Say why the module is ${op === 'add' ? 'added' : 'removed'}.`);
    else if (reason.length > LIMITS.reason) errors.push(`The reason must be ${LIMITS.reason} characters or fewer.`);
    if (errors.length) throw invalid(errors);
    const modules = (questionnaire.modules || []).map(m => ({ ...m }));
    let entry = modules.find(m => m.module === name);
    if (op === 'add' && entry && entry.included) throw invalid([`"${name}" is already in the questionnaire.`]);
    if (op === 'remove' && !(entry && entry.included)) throw invalid([`"${name}" is not in the questionnaire.`]);
    const stamp = { changed_by: Number(actor.user.id), changed_by_name: actor.user.name || null, changed_at: new Date().toISOString(), reason };
    if (!entry) {
      entry = { module: name, source: 'manual', because: null, included: true, ...stamp };
      modules.push(entry);
    } else {
      Object.assign(entry, { included: op === 'add' }, stamp);
    }
    const content = contentFor(bank, { tier: questionnaire.tier, deliveryModel: questionnaire.delivery_model, modules,
      rulebooks: questionnaire.rulebooks, template: templateOf(questionnaire) });
    const before = { modules: includedModules(questionnaire.modules || []), vendor_question_count: questionnaire.vendor_question_count };
    const res = await db.prepare(`UPDATE tp_questionnaires SET modules = ?::jsonb, dynamic_modules = ?::jsonb, sections = ?::jsonb,
        consultant_check_ids = ?::jsonb, vendor_question_count = ?, updated_at = now(), row_version = row_version + 1
      WHERE workspace_id = ? AND id = ? AND row_version = ?`)
      .run(json(modules), json(content.dynamic_modules), json(content.sections), json(content.consultant_check_ids),
        content.vendor_question_count, actor.ws.id, questionnaire.id, questionnaire.row_version);
    if (res.changes !== 1) throw conflict();
    await append(db, actor, assessment, op === 'add' ? 'questionnaire.module_added' : 'questionnaire.module_removed', before, {
      questionnaire_id: Number(questionnaire.id), module: name, source: entry.source, reason,
      modules: includedModules(modules), vendor_question_count: content.vendor_question_count,
    });
    return { questionnaire: await getQuestionnaire(db, actor, assessment), module: name, op };
  })();
}

function parseRecipient(input) {
  const errors = [];
  const name = str(input.recipient_name);
  const email = str(input.recipient_email).toLowerCase();
  if (!name) errors.push('Give the name of the person at the third party who answers.');
  else if (name.length > LIMITS.name) errors.push(`The name must be ${LIMITS.name} characters or fewer.`);
  if (!email) errors.push('Give their email address.');
  else if (email.length > LIMITS.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.push('Give a valid email address.');
  const daysRaw = str(input.expires_in_days);
  const days = daysRaw === '' ? DEFAULT_EXPIRY_DAYS : Number(daysRaw);
  if (!Number.isInteger(days) || days < LIMITS.expiryDaysMin || days > LIMITS.expiryDaysMax) {
    errors.push(`The link lasts from ${LIMITS.expiryDaysMin} to ${LIMITS.expiryDaysMax} days.`);
  }
  if (errors.length) throw invalid(errors);
  return { name, email, days };
}

async function revokeActive(db, actor, assessment, questionnaire, reason) {
  const active = await db.prepare(`SELECT id, recipient_email, expires_at, (expires_at <= now()) AS expired FROM tp_vendor_requests
    WHERE workspace_id = ? AND questionnaire_id = ? AND status = 'active' FOR UPDATE`).all(actor.ws.id, questionnaire.id);
  for (const r of active) {
    await db.prepare(`UPDATE tp_vendor_requests SET status = 'revoked', revoked_by = ?, revoked_at = now(), revoke_reason = ?,
        updated_at = now(), row_version = row_version + 1 WHERE workspace_id = ? AND id = ?`)
      .run(actor.user.id, reason, actor.ws.id, r.id);
    await append(db, actor, assessment, 'vendor_link.revoked', { request_id: Number(r.id), status: r.expired ? 'expired' : 'active' },
      { request_id: Number(r.id), status: 'revoked', reason, questionnaire_id: Number(questionnaire.id) });
  }
  return active.map(r => Number(r.id));
}

async function linkable(db, actor, questionnaire) {
  if (!questionnaire) return false;
  if (LINKABLE.includes(questionnaire.status)) return true;
  if (!CLARIFICATION_LINKABLE.includes(questionnaire.status)) return false;
  const open = await db.prepare(`SELECT 1 FROM tp_clarifications WHERE workspace_id = ? AND questionnaire_id = ? AND status = 'open' LIMIT 1`)
    .get(actor.ws.id, questionnaire.id);
  return !!open;
}

function linkUrl(token) {
  return `${require('../email').appBaseUrl()}${LINK_PATH}${token}`;
}

async function linkPlan(db, actor, thirdPartyId, assessmentId, input, { pending = [] } = {}) {
  const { assessment, questionnaire } = await loadForWrite(db, actor, thirdPartyId, assessmentId, input.questionnaire_id);
  if (!questionnaire) throw new TprmError(409, 'Prepare the questionnaire before creating a link.');
  assertStage(assessment, questionnaire);
  checkVersion(questionnaire, input);
  if (!(pending.length && CLARIFICATION_LINKABLE.includes(questionnaire.status)) && !(await linkable(db, actor, questionnaire))) {
    throw new TprmError(409, CLARIFICATION_LINKABLE.includes(questionnaire.status)
      ? 'The questionnaire has been submitted: a new link is issued only while a clarification is open, so the third party can answer it.'
      : `The questionnaire is "${STATUS_LABELS[questionnaire.status]}", so no new link can be created.`);
  }
  if (!questionnaire.vendor_question_count) throw new TprmError(409, 'The questionnaire has no questions for the third party.');
  const drafts = !isExtra(questionnaire) && questionnaire.status === 'draft'
    ? await db.prepare(`SELECT ${Q_COLUMNS} FROM tp_questionnaires q WHERE q.workspace_id = ? AND q.assessment_id = ?
        AND q.kind = 'extra' AND q.status = 'draft' ORDER BY q.id FOR UPDATE`).all(actor.ws.id, assessment.id)
    : [];
  return { assessment, questionnaire, drafts };
}

async function createLink(db, actor, thirdPartyId, assessmentId, input = {}) {
  requireManage(actor, 'Your role does not allow sending the questionnaire.');
  const recipient = parseRecipient(input);
  return await db.transaction(async () => {
    const { assessment, questionnaire, drafts } = await linkPlan(db, actor, thirdPartyId, assessmentId, input);
    const main = await issueLink(db, actor, assessment, questionnaire, recipient);
    const also = [];
    for (const extra of drafts) also.push({ ...(await issueLink(db, actor, assessment, extra, recipient)), questionnaire: extra, title: titleOf(extra) });
    return { ...main, assessment, title: titleOf(questionnaire), also };
  })();
}

const PREVIEW_TOKEN = 'example-link-for-preview';

async function previewLinkEmail(db, actor, thirdPartyId, assessmentId, input = {}, { pending = [] } = {}) {
  requireManage(actor, 'Your role does not allow sending the questionnaire.');
  const recipient = parseRecipient(input);
  const plan = await db.transaction(async () => await linkPlan(db, actor, thirdPartyId, assessmentId, input, { pending }))();
  const expiresAt = new Date(Date.now() + recipient.days * 86400000);
  const asItem = q => ({
    request: { id: null, assessment_id: plan.assessment.id, questionnaire_id: q.id, recipient_name: recipient.name, recipient_email: recipient.email, expires_at: expiresAt },
    url: linkUrl(PREVIEW_TOKEN), title: titleOf(q),
  });
  const out = await emailLinks(db, actor, plan.assessment, [asItem(plan.questionnaire), ...plan.drafts.map(asItem)], { preview: true, pending });
  if (!out.preview) throw new TprmError(409, `The email could not be prepared: ${out.error || 'unknown error'}`);
  return out.preview;
}

async function issueLink(db, actor, assessment, questionnaire, recipient) {
  const replaced = await revokeActive(db, actor, assessment, questionnaire, REVOKE_REASONS.replaced);
  const token = crypto.randomBytes(TOKEN_BYTES).toString('base64url');
  const row = await db.prepare(`INSERT INTO tp_vendor_requests
    (workspace_id, assessment_id, questionnaire_id, token_hash, token_sealed, recipient_name, recipient_email, expires_at, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, now() + (?::integer * interval '1 day'), ?) RETURNING id, expires_at`)
    .get(actor.ws.id, assessment.id, questionnaire.id, hashToken(token), require('../encryption').encrypt(token, actor.ws.id),
      recipient.name, recipient.email, recipient.days, actor.user.id);
  if (questionnaire.status === 'draft') {
    const res = await db.prepare(`UPDATE tp_questionnaires SET status = 'sent', sent_at = now(), updated_at = now(),
        row_version = row_version + 1 WHERE workspace_id = ? AND id = ? AND row_version = ?`)
      .run(actor.ws.id, questionnaire.id, questionnaire.row_version);
    if (res.changes !== 1) throw conflict();
    await append(db, actor, assessment, 'questionnaire.sent', { status: 'draft' },
      { status: 'sent', questionnaire_id: Number(questionnaire.id), vendor_question_count: questionnaire.vendor_question_count });
    await require('./vendor-answers').prefillFromPrevious(db, {
      workspaceId: actor.ws.id, assessment, questionnaireId: questionnaire.id,
      ids: (questionnaire.sections || []).flatMap(s => s.ids), actorId: actor.user.id,
    });
  } else {
    await db.prepare(`UPDATE tp_questionnaires SET updated_at = now(), row_version = row_version + 1
      WHERE workspace_id = ? AND id = ?`).run(actor.ws.id, questionnaire.id);
  }
  await append(db, actor, assessment, 'vendor_link.created', null, {
    request_id: Number(row.id), questionnaire_id: Number(questionnaire.id), recipient_name: recipient.name,
    recipient_email: recipient.email, expires_at: new Date(row.expires_at).toISOString(), expires_in_days: recipient.days,
    ...(replaced.length ? { replaced_request_ids: replaced } : {}),
  });
  const request = await db.prepare('SELECT * FROM tp_vendor_requests WHERE workspace_id = ? AND id = ?').get(actor.ws.id, row.id);
  delete request.token_sealed;
  return { request, token, url: linkUrl(token), replaced };
}

async function emailLink(db, actor, assessment, request, url, { title = '', preview = false, pending = [] } = {}) {
  requireManage(actor);
  const email = require('../email');
  const clientName = actor.ws.brand_display_name || actor.ws.client_name;
  let result;
  try {
    const format = require('./format');
    const firm = await db.prepare('SELECT timezone FROM firms WHERE id = ?').get(actor.ws.firm_id);
    const lh = await require('./letterhead').getLetterhead(db, actor.ws.firm_id).catch(() => null);
    const facts = await require('./vendor-answers').invitationFacts(db, {
      workspaceId: actor.ws.id, assessmentId: Number(request.assessment_id), questionnaireId: Number(request.questionnaire_id),
      firmId: actor.ws.firm_id, clientName,
    });
    const q = await db.prepare('SELECT status, kind, template FROM tp_questionnaires WHERE workspace_id = ? AND id = ?').get(actor.ws.id, request.questionnaire_id);
    const named = title || (isExtra(q) ? titleOf(q) : '');
    const open = q && (pending.length || CLARIFICATION_LINKABLE.includes(q.status))
      ? [...(await db.prepare(`SELECT questionnaire_id, question_id, body FROM tp_clarifications WHERE workspace_id = ? AND questionnaire_id = ? AND status = 'open'
          ORDER BY id`).all(actor.ws.id, request.questionnaire_id)), ...pending] : [];
    const rules = require('./email-rules');
    const messages = require('./messages');
    const b = await messages.base(db, actor.ws.id, Number(assessment.id));
    const until = format.forZone(format.zoneOf(actor.ws, firm)).day(request.expires_at);
    const contact = actor.user && actor.user.email ? { name: actor.user.name || '', email: actor.user.email } : null;
    const thirdPartyName = ((await db.prepare('SELECT name FROM tp_third_parties WHERE workspace_id = ? AND id = ?').get(actor.ws.id, assessment.third_party_id)) || {}).name || '';
    const redactions = [url, String(url).split('/').pop()];
    const to = { name: request.recipient_name, email: request.recipient_email };
    const signature = actor.user ? await messages.signatureFor(db, b, open.length ? 'vendor_clarification' : 'vendor_invitation', actor.user.id) : null;
    let item;
    let d;
    if (open.length) {
      item = rules.withClient(await rules.load(db, actor.ws.firm_id, 'vendor_clarification'), actor.ws.id);
      d = {
        toName: request.recipient_name, firmName: lh ? lh.displayName : '', clientName, url, until, thirdPartyName,
        questionId: open.length === 1 ? open[0].question_id : '',
        ...(named ? { questionnaireTitle: named } : {}),
        ...(await require('./question-labels').clarificationEmailData(db, actor.ws, open)),
        count: open.length,
        contact,
        ...(signature ? { signature } : {}),
      };
      const att = b ? await messages.attach(db, item, b, request.recipient_email, { preview }) : { data: {}, redactions: [] };
      Object.assign(d, att.data);
      const m = rules.renderWith(item, d);
      if (preview) return { ok: true, preview: { subject: m.subject, html: m.html, text: m.text, to, kind: item.kind } };
      result = await email.sendEmail({ to: request.recipient_email, subject: m.subject, html: m.html, text: m.text, firmId: actor.ws.firm_id,
        workspaceId: actor.ws.id, relatedType: 'tp_vendor_request', relatedId: request.id, outboxRedactions: [...redactions, ...att.redactions],
        replyToOverride: (b && await rules.replyToFor(db, b, item.cfg)) || undefined });
    } else {
      item = rules.withClient(await rules.load(db, actor.ws.firm_id, 'vendor_invitation'), actor.ws.id);
      d = { toName: request.recipient_name, clientName, thirdPartyName, firmName: lh ? lh.displayName : '', until, contact, facts, questionnaireTitle: named, url, ...(signature ? { signature } : {}) };
      const replyTo = (b && await rules.replyToFor(db, b, item.cfg)) || null;
      if (item.cfg.wording || item.cfg.files) {
        const att = b ? await messages.attach(db, item, b, request.recipient_email, { preview }) : { data: {}, redactions: [] };
        Object.assign(d, att.data);
        const m = rules.renderWith(item, d);
        if (preview) return { ok: true, preview: { subject: m.subject, html: m.html, text: m.text, to, kind: item.kind } };
        result = await email.sendEmail({ to: request.recipient_email, subject: m.subject, html: m.html, text: m.text, firmId: actor.ws.firm_id, workspaceId: actor.ws.id,
          relatedType: 'tp_vendor_request', relatedId: request.id, outboxRedactions: [...redactions, ...att.redactions], replyToOverride: replyTo || undefined });
      } else {
        result = await email.sendVendorQuestionnaireEmail({
          toEmail: request.recipient_email, toName: request.recipient_name, clientName, url,
          expiresAt: request.expires_at, workspaceId: actor.ws.id, firmId: actor.ws.firm_id, requestId: request.id,
          firmName: lh ? lh.displayName : '', expiryDay: until, contact, facts, title: named, override: item.override, thirdPartyName, replyTo,
          signature: item.cfg.signature !== false ? signature : null, renderOnly: preview,
        });
        if (preview) return { ok: true, preview: { subject: result.subject, html: result.html, text: result.text, to, kind: item.kind } };
      }
    }
    if (result && result.ok && result.provider !== 'disabled' && b) {
      await messages.sendCopies(db, b, item, { kind: item.kind, key: `${item.kind}:link${request.id}:${Date.now()}`, to, data: d, redactions })
        .catch(err => console.error('[tprm.questionnaires.copies]', err && err.message));
    }
  } catch (err) {
    if (preview) throw err;
    result = { ok: false, error: err.message };
  }
  if (!result.ok) return { ok: false, error: result.error || 'The email could not be sent.' };
  if (result.provider === 'disabled') return { ok: false, error: 'email delivery is switched off on this server' };
  await db.transaction(async () => {
    await db.prepare(`UPDATE tp_vendor_requests SET emailed_at = now(), updated_at = now(), row_version = row_version + 1
      WHERE workspace_id = ? AND id = ? AND status = 'active'`).run(actor.ws.id, request.id);
    await append(db, actor, assessment, 'vendor_link.emailed', null,
      { request_id: Number(request.id), questionnaire_id: Number(request.questionnaire_id), recipient_email: request.recipient_email, provider: result.provider || null });
  })();
  return { ok: true };
}

async function emailLinks(db, actor, assessment, items, { preview = false, pending = [] } = {}) {
  const list = (items || []).filter(i => i && i.request && i.url);
  if (!list.length) return { ok: false, error: 'there is no link to send' };
  if (list.length === 1) return await emailLink(db, actor, assessment, list[0].request, list[0].url, { preview, pending });
  requireManage(actor);
  const email = require('../email');
  const clientName = actor.ws.brand_display_name || actor.ws.client_name;
  let result;
  try {
    const format = require('./format');
    const firm = await db.prepare('SELECT timezone FROM firms WHERE id = ?').get(actor.ws.firm_id);
    const zone = format.forZone(format.zoneOf(actor.ws, firm));
    const lh = await require('./letterhead').getLetterhead(db, actor.ws.firm_id).catch(() => null);
    const first = list[0].request;
    const item = await require('./email-rules').load(db, actor.ws.firm_id, 'vendor_invitation');
    const b = await require('./messages').base(db, actor.ws.id, Number(assessment.id));
    const signature = item.cfg.signature !== false && actor.user ? await require('./messages').signatureFor(db, b, 'vendor_invitation', actor.user.id) : null;
    result = await email.sendVendorQuestionnaireEmail({
      toEmail: first.recipient_email, toName: first.recipient_name, clientName, workspaceId: actor.ws.id, firmId: actor.ws.firm_id,
      requestId: first.id, firmName: lh ? lh.displayName : '',
      contact: actor.user && actor.user.email ? { name: actor.user.name || '', email: actor.user.email } : null,
      list: list.map(i => ({ title: i.title, url: i.url, until: zone.day(i.request.expires_at) })),
      signature, renderOnly: preview,
    });
    if (preview) return { ok: true, preview: { subject: result.subject, html: result.html, text: result.text, to: { name: first.recipient_name, email: first.recipient_email }, kind: 'vendor_invitation' } };
  } catch (err) {
    if (preview) throw err;
    result = { ok: false, error: err.message };
  }
  if (!result.ok) return { ok: false, error: result.error || 'The email could not be sent.' };
  if (result.provider === 'disabled') return { ok: false, error: 'email delivery is switched off on this server' };
  await db.transaction(async () => {
    for (const i of list) {
      await db.prepare(`UPDATE tp_vendor_requests SET emailed_at = now(), updated_at = now(), row_version = row_version + 1
        WHERE workspace_id = ? AND id = ? AND status = 'active'`).run(actor.ws.id, i.request.id);
      await append(db, actor, assessment, 'vendor_link.emailed', null, { request_id: Number(i.request.id), questionnaire_id: Number(i.request.questionnaire_id),
        recipient_email: i.request.recipient_email, provider: result.provider || null, together: list.length });
    }
  })();
  return { ok: true };
}

async function revokeLink(db, actor, thirdPartyId, assessmentId, requestId, input = {}) {
  requireManage(actor, 'Your role does not allow revoking the link.');
  const reason = str(input.reason) || REVOKE_REASONS.manual;
  if (reason.length > LIMITS.reason) throw invalid([`The reason must be ${LIMITS.reason} characters or fewer.`]);
  const id = Number(requestId);
  if (!Number.isSafeInteger(id) || id < 1) throw notFound();
  return await db.transaction(async () => {
    const { assessment, questionnaire } = await loadForWrite(db, actor, thirdPartyId, assessmentId, input.questionnaire_id);
    if (!questionnaire) throw notFound();
    const request = await db.prepare(`SELECT id, status, row_version, (expires_at <= now()) AS expired FROM tp_vendor_requests
      WHERE workspace_id = ? AND questionnaire_id = ? AND id = ? FOR UPDATE`).get(actor.ws.id, questionnaire.id, id);
    if (!request) throw notFound();
    checkVersion(request, input);
    if (request.status !== 'active') throw new TprmError(409, 'This link is no longer active.');
    await db.prepare(`UPDATE tp_vendor_requests SET status = 'revoked', revoked_by = ?, revoked_at = now(), revoke_reason = ?,
        updated_at = now(), row_version = row_version + 1 WHERE workspace_id = ? AND id = ?`)
      .run(actor.user.id, reason, actor.ws.id, id);
    await append(db, actor, assessment, 'vendor_link.revoked', { request_id: id, status: request.expired ? 'expired' : 'active' },
      { request_id: id, status: 'revoked', reason, questionnaire_id: Number(questionnaire.id) });
    return { assessment };
  })();
}

const EXTEND_DAYS = 14;

async function extendPlan(db, actor, id, days) {
  const found = await db.prepare(`SELECT v.assessment_id, v.questionnaire_id, a.third_party_id FROM tp_vendor_requests v
    JOIN tp_assessments a ON a.workspace_id = v.workspace_id AND a.id = v.assessment_id WHERE v.workspace_id = ? AND v.id = ?`).get(actor.ws.id, id);
  if (!found) throw notFound();
  const { tp, assessment, questionnaire } = await loadForWrite(db, actor, found.third_party_id, found.assessment_id, found.questionnaire_id);
  if (!questionnaire) throw notFound();
  const link = await db.prepare(`SELECT id, recipient_name, expires_at, row_version FROM tp_vendor_requests
    WHERE workspace_id = ? AND questionnaire_id = ? AND id = ? AND status = 'active' AND expires_at > now() FOR UPDATE`).get(actor.ws.id, questionnaire.id, id);
  const open = !!link && tp.status !== 'exited' && ['sent', 'in_progress'].includes(questionnaire.status)
    && (isExtra(questionnaire) ? assessment.status !== 'cancelled' : !['completed', 'cancelled'].includes(assessment.status));
  if (!open) throw new TprmError(409, 'This link is no longer open, so it cannot be extended.');
  if (new Date(link.expires_at).getTime() + Number(days) * 86400000 > Date.now() + LIMITS.expiryDaysMax * 86400000) {
    throw new TprmError(409, `A link runs at most ${LIMITS.expiryDaysMax} days from today, so this one cannot be extended by ${Number(days)} more days.`);
  }
  return { tp, assessment, questionnaire, link };
}

async function extendLink(db, actor, requestId, { days = EXTEND_DAYS } = {}) {
  requireManage(actor, 'Your role does not allow extending the link.');
  const id = Number(requestId);
  if (!Number.isSafeInteger(id) || id < 1) throw notFound();
  const out = await db.transaction(async () => {
    const { tp, assessment, questionnaire, link } = await extendPlan(db, actor, id, days);
    const row = await db.prepare(`UPDATE tp_vendor_requests SET expires_at = expires_at + (?::integer * interval '1 day'),
        updated_at = now(), row_version = row_version + 1 WHERE workspace_id = ? AND id = ? RETURNING expires_at`).get(Number(days), actor.ws.id, id);
    await append(db, actor, assessment, 'vendor_link.extended', { request_id: id, expires_at: new Date(link.expires_at).toISOString() },
      { request_id: id, questionnaire_id: Number(questionnaire.id), recipient_name: link.recipient_name, expires_at: new Date(row.expires_at).toISOString(), extended_by_days: Number(days) });
    return { assessment, thirdParty: tp, recipient: link.recipient_name, before: link.expires_at, expiresAt: row.expires_at };
  })();
  await require('./messages').linkExtended(db, { workspaceId: actor.ws.id, assessmentId: Number(out.assessment.id), requestId: id, before: out.before });
  return out;
}

async function previewExtend(db, actor, requestId, { days = EXTEND_DAYS } = {}) {
  requireManage(actor, 'Your role does not allow extending the link.');
  const id = Number(requestId);
  if (!Number.isSafeInteger(id) || id < 1) throw notFound();
  const plan = await db.transaction(async () => await extendPlan(db, actor, id, days))();
  const expiresAt = new Date(new Date(plan.link.expires_at).getTime() + Number(days) * 86400000);
  const r = await require('./messages').linkExtended(db, { workspaceId: actor.ws.id, assessmentId: Number(plan.assessment.id), requestId: id, preview: true, days });
  return { thirdParty: plan.tp, recipient: plan.link.recipient_name, before: plan.link.expires_at, expiresAt, preview: r && r.preview ? r.preview : null, skipped: r ? r.skipped || null : 'no_recipient' };
}

async function closeForCancelledAssessment(db, actor, assessment) {
  const open = await db.prepare(`SELECT id, status FROM tp_questionnaires WHERE workspace_id = ? AND assessment_id = ? AND status <> 'closed'
    ORDER BY (kind = 'primary') DESC, id FOR UPDATE`).all(actor.ws.id, assessment.id);
  if (!open.length) return null;
  const revoked = [];
  for (const questionnaire of open) {
    const ids = await revokeActive(db, actor, assessment, questionnaire, REVOKE_REASONS.cancelled);
    revoked.push(...ids);
    await db.prepare(`UPDATE tp_questionnaires SET status = 'closed', closed_at = now(), closed_reason = ?, updated_at = now(),
        row_version = row_version + 1 WHERE workspace_id = ? AND id = ?`).run(REVOKE_REASONS.cancelled, actor.ws.id, questionnaire.id);
    await append(db, actor, assessment, 'questionnaire.closed', { status: questionnaire.status },
      { status: 'closed', reason: REVOKE_REASONS.cancelled, questionnaire_id: Number(questionnaire.id), revoked_request_ids: ids });
  }
  return { revoked };
}

async function closeNotReturned(db, actor, thirdPartyId, assessmentId, input = {}) {
  requireManage(actor, 'Your role does not allow closing the questionnaire.');
  const reason = str(input.reason);
  if (!reason) throw invalid(['Say why the questionnaire is closed without the third party\'s answers.']);
  if (reason.length > LIMITS.reason) throw invalid([`The reason must be ${LIMITS.reason} characters or fewer.`]);
  return await db.transaction(async () => {
    const { assessment, questionnaire } = await loadForWrite(db, actor, thirdPartyId, assessmentId, input.questionnaire_id);
    if (!questionnaire) throw notFound();
    checkVersion(questionnaire, input);
    if (isExtra(questionnaire) ? assessment.status === 'cancelled' : ['completed', 'cancelled'].includes(assessment.status)) {
      throw new TprmError(409, `This assessment is ${assessment.status}, so its questionnaire can no longer change.`);
    }
    if (!NOT_RETURNABLE.includes(questionnaire.status)) {
      throw new TprmError(409, questionnaire.status === 'draft'
        ? 'The questionnaire has not been sent, so there is nothing to close: a draft does not hold up the recommendation.'
        : `The questionnaire is "${STATUS_LABELS[questionnaire.status]}": only a sent questionnaire the third party has not submitted is closed as not returned.`);
    }
    const revoked = await revokeActive(db, actor, assessment, questionnaire, REVOKE_REASONS.not_returned);
    const res = await db.prepare(`UPDATE tp_questionnaires SET status = 'closed', closed_at = now(), closed_reason = ?, closed_by = ?,
        not_returned = true, not_returned_reason = ?, updated_at = now(), row_version = row_version + 1
      WHERE workspace_id = ? AND id = ? AND row_version = ?`)
      .run(NOT_RETURNED_REASON, actor.user.id, reason, actor.ws.id, questionnaire.id, questionnaire.row_version);
    if (res.changes !== 1) throw conflict();
    await append(db, actor, assessment, 'questionnaire.not_returned', { status: questionnaire.status }, {
      status: 'closed', reason: NOT_RETURNED_REASON, not_returned_reason: reason, questionnaire_id: Number(questionnaire.id),
      revoked_request_ids: revoked,
    });
    return { assessment, revoked };
  })();
}

async function recommendationGate(db, workspaceId, assessmentId) {
  const q = await db.prepare(`SELECT status, not_returned, not_returned_reason, closed_at FROM tp_questionnaires
    WHERE workspace_id = ? AND assessment_id = ? AND kind = 'primary'`).get(workspaceId, assessmentId);
  if (!q) return { blocked: null, status: null, notReturned: null };
  let blocked = null;
  if (NOT_RETURNABLE.includes(q.status)) {
    blocked = 'The questionnaire was sent to the third party and is not closed. Close the review of its answers once it is '
      + 'submitted, or close it as not returned, before the recommendation is issued.';
  } else if (BLOCKS_RECOMMENDATION.includes(q.status)) {
    blocked = 'The third party submitted the questionnaire: close the review of its answers (every answer concluded, every '
      + 'clarification closed) before the recommendation is issued.';
  }
  return {
    blocked,
    status: q.status,
    notReturned: q.not_returned ? { reason: q.not_returned_reason, closedAt: q.closed_at } : null,
  };
}

async function publicLink(db, token) {
  return await require('./vendor-answers').linkContext(db, token);
}

function reminderTarget(links, main) {
  const open = links.find(l => l.status === 'active' && !l.expired);
  if (!open || open.third_party_exited) return null;
  if (!open.recipient_left) return { name: open.recipient_name, email: open.recipient_email, signIn: false };
  return main ? { name: main.name, email: main.email, signIn: true, from: open.recipient_name } : null;
}

async function panel(db, actor, assessment, { answersFilter = null, raise = null, questionnaireId = null } = {}) {
  const canManage = access.can(actor.user, actor.perms, 'tp.manage');
  const questionnaire = await getQuestionnaire(db, actor, assessment, { questionnaireId });
  const blocked = blockedMessage(assessment, questionnaire);
  const deliveryFromAnswers = assembly.deliveryModelFromAnswers(assessment.answers || {});
  const data = {
    Q: module.exports,
    A: assembly,
    questionnaire,
    blocked,
    tierConfirmed: !!assessment.confirmed_at,
    canPrepare: canManage && !blocked && !questionnaire,
    firmQuestionnaires: canManage && !blocked && !questionnaire && actor.ws.firm_id ? await require('./q-templates').published(db, actor.ws.firm_id) : [],
    modeLabels: require('./q-templates').MODE_LABELS,
    canEditModules: canManage && !blocked && !!questionnaire && questionnaire.status === 'draft',
    canLink: canManage && !blocked && await linkable(db, actor, questionnaire),
    canRevoke: canManage,
    canCloseNotReturned: canManage && !!questionnaire && NOT_RETURNABLE.includes(questionnaire.status)
      && (isExtra(questionnaire) ? assessment.status !== 'cancelled' : !['completed', 'cancelled'].includes(assessment.status)),
    deliveryFromAnswers,
    links: await listLinks(db, actor, questionnaire),
    mainContact: await require('./vendor-people').mainContact(db, actor.ws.id, assessment.third_party_id),
    eventLabels: { ...EVENT_LABELS },
    limits: LIMITS,
    defaultExpiryDays: DEFAULT_EXPIRY_DAYS,
  };
  if (questionnaire) {
    const bank = await bankFor(db, questionnaire);
    const byId = new Map(bank.questions.map(row => [row.id, row]));
    const content = contentFor(bank, { tier: questionnaire.tier, deliveryModel: questionnaire.delivery_model, modules: questionnaire.modules || [], template: templateOf(questionnaire),
      rulebooks: questionnaire.rulebooks });
    data.byId = byId;
    data.counts = content.counts;
    data.sections = questionnaire.sections || [];
    data.consultantChecks = (questionnaire.consultant_check_ids || []).map(id => byId.get(id)).filter(Boolean);
    const included = includedModules(questionnaire.modules || []);
    data.addable = assembly.offeredModules(bank).filter(m => !included.includes(m));
    data.note = assembly.DELIVERY_MODEL_NOTES[questionnaire.delivery_model] || null;
    data.rulebooks = (questionnaire.rulebooks || []).map(r => ({ ...r,
      questions: (data.sections.find(s => s.kind === 'rulebook' && s.title === r.name) || { ids: [] }).ids.length,
      checks: content.consultantChecks.filter(c => c.kind === 'rulebook' && c.title === r.name).length }));
    data.activeLink = data.links.find(l => l.effective_status === 'active') || null;
    data.draftExtras = !isExtra(questionnaire) && questionnaire.status === 'draft'
      ? (await listForAssessment(db, actor.ws.id, assessment.id)).filter(x => isExtra(x) && x.status === 'draft').map(titleOf) : [];
    data.remindTo = reminderTarget(data.links, data.mainContact);
    data.review = await require('./questionnaire-review').reviewData(db, actor, assessment, questionnaire, bank, { filter: answersFilter, raise });
    Object.assign(data.eventLabels, require('./vendor-answers').EVENT_LABELS, require('./assurance-reports').EVENT_LABELS);
  } else {
    data.note = deliveryFromAnswers ? (assembly.DELIVERY_MODEL_NOTES[deliveryFromAnswers] || null) : null;
    data.rulebooksToPin = await require('./rulebooks').currentForClient(db, actor.ws.id);
  }
  return data;
}

async function overview(db, actor, assessment) {
  const canManage = access.can(actor.user, actor.perms, 'tp.manage');
  const rows = await listForAssessment(db, actor.ws.id, assessment.id);
  const mainContact = await require('./vendor-people').mainContact(db, actor.ws.id, assessment.third_party_id);
  const items = [];
  for (const q of rows) {
    const links = await listLinks(db, actor, q);
    const active = links.find(l => l.effective_status === 'active') || null;
    let progress = null;
    if (q.status !== 'draft') {
      try {
        const counts = await require('./vendor-answers').progressCounts(db, { workspaceId: actor.ws.id, questionnaireId: Number(q.id) });
        progress = { answered: counts.answered, total: counts.total, attention: counts.attention };
      } catch (err) {
        progress = { answered: 0, total: Number(q.vendor_question_count) || 0, attention: 0 };
      }
    }
    const blocked = blockedMessage(assessment, q);
    items.push({
      id: Number(q.id), kind: q.kind, extra: isExtra(q), title: titleOf(q), status: q.status, statusLabel: STATUS_LABELS[q.status],
      notReturned: !!q.not_returned, rowVersion: Number(q.row_version), questionCount: Number(q.vendor_question_count) || 0,
      progress, links, activeLink: active, lastLink: links[0] || null, lastLinkLabel: links[0] ? LINK_STATUS_LABELS[links[0].effective_status] : null,
      remindTo: ['sent', 'in_progress'].includes(q.status) ? reminderTarget(links, mainContact) : null,
      canLink: canManage && !blocked && await linkable(db, actor, q),
      canRevoke: canManage,
      canCloseNotReturned: canManage && NOT_RETURNABLE.includes(q.status) && (isExtra(q) ? assessment.status !== 'cancelled' : !['completed', 'cancelled'].includes(assessment.status)),
      canEnter: canManage && !!active && ['sent', 'in_progress'].includes(q.status),
    });
  }
  const primary = items.find(i => !i.extra) || null;
  const recipientFrom = (primary && primary.lastLink) || items.map(i => i.lastLink).find(Boolean) || null;
  const blocked = blockedMessage(assessment, { kind: 'extra' });
  const inUse = await templatesInUse(db, actor.ws.id, assessment.id);
  const published = canManage && !blocked && actor.ws.firm_id ? await require('./q-templates').published(db, actor.ws.firm_id) : [];
  return {
    items, primary, extras: items.filter(i => i.extra),
    canAdd: canManage && !blocked && !!assessment.final_tier && !!actor.ws.firm_id,
    blocked,
    templates: published.filter(t => !inUse.has(t.id)),
    allTemplatesUsed: published.length > 0 && published.every(t => inUse.has(t.id)),
    recipient: recipientFrom ? { name: recipientFrom.recipient_name, email: recipientFrom.recipient_email }
      : mainContact ? { name: mainContact.name, email: mainContact.email } : null,
    limits: LIMITS, defaultExpiryDays: DEFAULT_EXPIRY_DAYS,
  };
}

async function extrasWithSupplier(db, workspaceId, assessmentId) {
  const rows = await db.prepare(`SELECT q.id, q.kind, q.template, q.sent_at FROM tp_questionnaires q
    WHERE q.workspace_id = ? AND q.assessment_id = ? AND q.kind = 'extra' AND q.status IN ('sent', 'in_progress') ORDER BY q.sent_at, q.id`)
    .all(Number(workspaceId), Number(assessmentId));
  return rows.map(r => ({ id: Number(r.id), title: titleOf(r), sentAt: r.sent_at }));
}

async function linkWorkspaceId(db, token) {
  const row = await db.prepare('SELECT workspace_id FROM tp_vendor_requests WHERE token_hash = ?').get(keyHash(token) || '');
  return row ? Number(row.workspace_id) : null;
}

async function firmEntryTarget(db, workspaceId, thirdPartyId, assessmentId, questionnaireId = null) {
  const qid = questionnaireIdOf(questionnaireId);
  const a = await db.prepare(`SELECT a.id, q.id AS questionnaire_id, q.status AS q_status FROM tp_assessments a
    JOIN tp_questionnaires q ON q.workspace_id = a.workspace_id AND q.assessment_id = a.id AND ${qid ? 'q.id = ?' : "q.kind = 'primary'"}
    WHERE a.workspace_id = ? AND a.id = ? AND a.third_party_id = ?`).get(...(qid ? [qid] : []), Number(workspaceId), Number(assessmentId) || 0, Number(thirdPartyId) || 0);
  if (!a) return null;
  const link = await db.prepare(`SELECT token_hash FROM tp_vendor_requests WHERE workspace_id = ? AND questionnaire_id = ? AND status = 'active'
    AND expires_at > now() ORDER BY created_at DESC, id DESC LIMIT 1`).get(Number(workspaceId), Number(a.questionnaire_id));
  return { assessmentId: Number(a.id), questionnaireId: Number(a.questionnaire_id), questionnaireStatus: a.q_status, key: link ? new LinkKey(link.token_hash) : null };
}

module.exports = { overview, extrasWithSupplier, templateOf, bankFor, isExtra, titleOf, getPrimary, getById, listForAssessment, questionnaireIdOf,
  LinkKey, keyHash, questionnaireKeyFor, firmEntryTarget,
  STATUSES, STATUS_LABELS, STAGES, LINKABLE, CLARIFICATION_LINKABLE, LINK_STATUS_LABELS, REVOKE_REASONS, LIMITS, DEFAULT_EXPIRY_DAYS, EXTEND_DAYS, extendLink, previewExtend,
  TOKEN_PATTERN, LINK_PATH, EVENT_LABELS, NOT_RETURNED_REASON, BLOCKS_RECOMMENDATION, NOT_RETURNABLE,
  hashToken, linkUrl, blockedMessage, latestBankVersion, bankContent, getQuestionnaire, listLinks, contentFor, loadForWrite, revokeActive,
  append, checkVersion, linkable,
  prepare, changeModule, createLink, previewLinkEmail, emailLink, emailLinks, addQuestionnaires, revokeLink, closeForCancelledAssessment, closeNotReturned, recommendationGate,
  publicLink, panel, linkUrl,
  linkWorkspaceId,
};
