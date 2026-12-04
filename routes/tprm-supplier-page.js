'use strict';

const access = require('../lib/tprm/access');
const register = require('../lib/tprm/register');
const assessments = require('../lib/tprm/assessments');
const criticality = require('../lib/tprm/criticality');
const clientSettings = require('../lib/tprm/client-settings');
const placement = require('../lib/tprm/placement');
const recommendations = require('../lib/tprm/recommendations');
const decisions = require('../lib/tprm/decisions');
const questionnaires = require('../lib/tprm/questionnaires');
const aiReview = require('../lib/tprm/ai-review');
const vendorPeople = require('../lib/tprm/vendor-people');
const team = require('../lib/tprm/team');
const supplierPage = require('../lib/tprm/supplier-page');

function clientView(ws) {
  return { id: ws.id, name: ws.brand_display_name || ws.client_name, sector: ws.sector || null };
}

function renderer({ db, lookup }) {
  const tpUrl = (actor, tpId) => `/tprm/clients/${actor.ws.id}/third-parties/${tpId}`;

  async function assessmentLocals(req, res, actor, thirdParty, assessment, { form = null, newLink = null } = {}) {
    const services = await register.listServices(db, actor, thirdParty.id);
    const [model, settings, events, owners] = [
      await assessments.modelOf(db, assessment),
      await clientSettings.get(db, actor.ws.id),
      await assessments.assessmentEvents(db, actor, assessment, 5000),
      await assessments.decisionOwnerCandidates(db, actor.ws.id),
    ];
    const leads = await assessments.leadCandidates(db, actor.ws, { include: [assessment.lead_consultant_id] });
    const activeModel = await criticality.getActiveModel(db, Number(actor.ws.firm_id));
    const values = form || {
      services: (assessment.services_in_scope || []).length ? assessment.services_in_scope.map(s => String(s.id))
        : (assessment.status === 'scoping' && services.length === 1 ? [String(services[0].id)] : []),
      answers: assessment.answers || {},
      designation_choice: assessment.client_designation_choice || '',
      override_direction: assessment.client_designation_choice === 'keep_client_designation' ? 'none' : assessment.override_direction,
      override_tier: assessment.client_designation_choice === 'keep_client_designation' ? '' : (assessment.override_direction !== 'none' ? assessment.final_tier : ''),
      override_reason: assessment.client_designation_choice === 'keep_client_designation' ? '' : (assessment.override_reason || ''),
      override_preset: assessment.client_designation_used && assessment.client_designation_choice !== 'keep_client_designation' ? 'client_designation' : '',
    };
    const preview = assessments.evaluate({ model, assessment, thirdParty, services, settings, user: req.user, input: values, checkAuthority: false });
    const canManage = access.can(req.user, actor.perms, 'tp.manage');
    const tierRule = await require('../lib/tprm/deciders').rule(db, actor, { leadId: assessment.lead_consultant_id, leadName: assessment.lead_consultant_name });
    const q = req.query || {};
    const questionnairePanel = await questionnaires.panel(db, actor, assessment, { answersFilter: q.answers, raise: q.raise });
    const extraId = questionnaires.questionnaireIdOf(q.q || (req.params && req.params.qid));
    let extraPanel = extraId ? await questionnaires.panel(db, actor, assessment, { answersFilter: q.answers, raise: q.raise, questionnaireId: extraId }) : null;
    if (extraPanel && !questionnaires.isExtra(extraPanel.questionnaire)) extraPanel = null;
    const questionnaireList = await questionnaires.overview(db, actor, assessment);
    const extraAiPanel = extraPanel ? await aiReview.panel(db, actor, assessment, { questionnaireId: extraPanel.questionnaire.id }) : null;
    const recommendation = await recommendations.pageData(db, actor, assessment, { lookup });
    const decisionPanel = await decisions.firmPanel(db, actor, assessment);
    const tpf = res.locals.tpf || require('../lib/tprm/format').forZone('UTC');
    const base = `${tpUrl(actor, thirdParty.id)}/assessments/${assessment.id}`;
    const statusLine = require('../lib/tprm/status-line').statusLine({
      assessment, thirdParty, qp: questionnairePanel, rd: recommendation, dp: decisionPanel,
      viewer: { canManage }, base, tierLabel: k => (k ? placement.TIER_LABELS[k] : ''), day: d => tpf.day(d),
    });
    const contractReview = require('../lib/tprm/contract-review');
    const issues = require('../lib/tprm/issues');
    return {
      typeLabel: await assessments.typeLabelFor(db, actor.ws.id, thirdParty, assessment),
      statusLine, assessment, model, services, events, owners, leads, values, preview,
      modelIsActive: !!activeModel && Number(activeModel.id) === Number(model.id),
      clientSaysCritical: assessments.clientSaysCritical(thirdParty, settings),
      canConfirmTier: tierRule.allowed,
      confirmTierNote: tierRule.allowed ? null : tierRule.message('tier'),
      tierRule,
      canReview: access.can(req.user, actor.perms, 'tp.review'),
      isManager: access.isManager(req.user),
      questionnairePanel, extraPanel, extraAiPanel, questionnaireList, newLink,
      evidencePanel: await require('../lib/tprm/evidence').panel(db, actor, assessment),
      issuesPanel: {
        list: await issues.forAssessment(db, actor.ws.id, assessment.id),
        labels: issues.STATUS_LABELS,
        canManage: canManage && !['cancelled', 'completed'].includes(assessment.status),
        canReply: canManage && assessment.status !== 'cancelled',
        canUpdateFixDate: canManage && assessment.status !== 'cancelled' && (access.isManager(req.user) || Number(assessment.lead_consultant_id) === Number(req.user.id)),
      },
      recommendation,
      canCancel: canManage && await assessments.canCancel(db, actor, assessment),
      decisionPanel,
      decisionEventLabels: decisions.EVENT_LABELS,
      aiPanel: await aiReview.panel(db, actor, assessment),
      aiEventLabels: aiReview.EVENT_LABELS,
      contractReviewPanel: await contractReview.panel(db, actor, assessment),
      contractReviewLabels: contractReview.EVENT_LABELS,
      cr: contractReview,
      dataLocationPanel: await require('../lib/tprm/rulebooks').assessmentPanel(db, actor, assessment),
    };
  }

  async function render(req, res, actor, thirdParty, assessment, opts = {}) {
    const { status = 200, errors = [], form = null, newLink = null, extra = {}, fromAssessment = false } = opts;
    const canManage = access.can(req.user, actor.perms, 'tp.manage');
    const aLocals = assessment ? await assessmentLocals(req, res, actor, thirdParty, assessment, { form, newLink }) : {
      services: await register.listServices(db, actor, thirdParty.id), events: [], tierRule: null,
    };
    const sameNamed = await register.sameNamed(db, actor.ws.id, thirdParty.name, thirdParty.id);
    const duplicates = await require('../lib/tprm/scope').keep(db, actor.user, sameNamed.map(d => ({ ...d, workspace_id: actor.ws.id })), { tp: 'id' });
    const assessmentList = await assessments.listForThirdParty(db, actor, thirdParty.id);
    const approval = await decisions.currentApproval(db, actor.ws, thirdParty.id);
    const party = await require('../lib/tprm/firm-party').build(db, actor.ws, thirdParty.id);
    const people = await vendorPeople.list(db, actor.ws.id, thirdParty.id);
    const peoplePanel = { list: people, openLinks: await vendorPeople.withOpenLinks(db, actor.ws.id, thirdParty.id), labels: vendorPeople.ROLE_LABELS, errors: [], values: {}, editErrors: {}, ...(extra.peoplePanel || {}) };
    const teamPanel = { team: await team.forThirdParty(db, actor.ws.id, thirdParty.id), people: await team.candidates(db, actor.ws), errors: [], ...(extra.teamPanel || {}) };
    const tpHref = tpUrl(actor, thirdParty.id);
    const viewingCurrent = !assessment || Number(assessment.id) === Number(await supplierPage.pickAssessment(db, actor.ws.id, thirdParty.id));
    const base = viewingCurrent ? tpHref : `${tpHref}/assessments/${assessment.id}`;
    const query = { ...(req.query || {}) };
    if (extra.tab && !query.tab) query.tab = extra.tab;
    if (!query.tab && !query.step && (extra.serviceErrors || []).length) query.tab = 'services';
    if (!query.tab && !query.step && extra.teamPanel && (extra.teamPanel.errors || []).length) query.tab = 'people';
    if (newLink && !query.tab && !query.step) query.tab = 'answers';
    if (errors.length && !query.tab && !query.step) query.tab = 'scoping';
    const page = await supplierPage.build({ db }, actor, {
      thirdParty, assessment, typeLabel: aLocals.typeLabel || null,
      qp: aLocals.questionnairePanel || null, ql: aLocals.questionnaireList || null, rd: aLocals.recommendation || null,
      dp: aLocals.decisionPanel || null, ep: aLocals.evidencePanel || null, ap: aLocals.aiPanel || null, crp: aLocals.contractReviewPanel || null,
      services: aLocals.services, approval, party, assessmentList, events: aLocals.events, base, tpHref, canManage,
      tierRule: aLocals.tierRule, query, people, preferCurrent: fromAssessment, issues: aLocals.issuesPanel ? aLocals.issuesPanel.list : [],
      xp: aLocals.extraPanel || null, xap: aLocals.extraAiPanel || null,
    });
    if (page.tab === 'history' && String(query.export) === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="history-${Number(thirdParty.id)}.csv"`);
      return res.send(supplierPage.historyCsv(page.history));
    }
    const exitPlans = require('../lib/tprm/exit-plans');
    return res.status(status).render('tprm_supplier', {
      user: req.user,
      active: 'tprm-portfolio',
      tpClient: clientView(actor.ws),
      tp: placement,
      at: assessments,
      canManage,
      canSettings: access.can(req.user, actor.perms, 'tp.settings'),
      handEmails: canManage ? await require('../lib/tprm/own-emails').handCount(db, actor.ws.firm_id) : 0,
      thirdParty, duplicates, approval, party, assessmentList, page, viewingCurrent,
      today: register.today(actor),
      clientOwner: thirdParty.client_owner_user_id ? (await register.clientPeople(db, actor.ws.id)).find(u => Number(u.id) === Number(thirdParty.client_owner_user_id)) || null : null,
      peoplePanel, teamPanel,
      serviceErrors: extra.serviceErrors || [], serviceValues: extra.serviceValues || {},
      exitPlansPanel: await exitPlans.thirdPartyPanel(db, actor, thirdParty.id),
      subprocessorsPanel: await require('../lib/tprm/subprocessors').panel(db, actor, thirdParty.id),
      partyDataLocationPanel: await require('../lib/tprm/rulebooks').thirdPartyPanel(db, actor, thirdParty.id),
      errors,
      history: aLocals.events,
      ...aLocals,
    });
  }

  return { render };
}

module.exports = { renderer };
