'use strict';

const { withToast } = require('../lib/http-helpers');
const access = require('../lib/tprm/access');
const register = require('../lib/tprm/register');
const assessments = require('../lib/tprm/assessments');
const placement = require('../lib/tprm/placement');
const decisions = require('../lib/tprm/decisions');
const questionnaires = require('../lib/tprm/questionnaires');
const { TprmError } = require('../lib/tprm/errors');

const NOT_FOUND = 'This third-party risk client does not exist, or it is not available to your account.';
const BASE = '/tprm/clients/:wsId/third-parties/:tpId/assessments';

function registerRoutes(app, deps) {
  const { db, requireAuth, getWorkspace, permissionsFor, listWorkspaces } = deps;
  const lookup = { db, getWorkspace, permissionsFor, listWorkspaces };
  const tpUrl = (actor, tpId) => `/tprm/clients/${actor.ws.id}/third-parties/${tpId}`;
  const aUrl = (actor, a) => `${tpUrl(actor, a.third_party_id)}/assessments/${a.id}`;

  const FORBIDDEN = {
    'tp.manage': 'Your role does not allow changes to this client\'s assessments.',
  };

  function handler(fn, { permission = 'tp.view' } = {}) {
    return async (req, res, next) => {
      try {
        const loaded = await access.loadFirmWorkspace(lookup, req.user, req.params.wsId);
        if (!loaded) return res.status(404).render('error', { user: req.user, message: NOT_FOUND });
        const actor = { user: req.user, perms: loaded.perms, ws: loaded.ws };
        if (permission !== 'tp.view' && !access.can(req.user, actor.perms, permission)) {
          return res.status(403).render('error', { user: req.user, message: FORBIDDEN[permission] });
        }
        return await fn(req, res, actor);
      } catch (err) {
        if (err instanceof TprmError) {
          return res.status(err.status >= 400 && err.status < 600 ? err.status : 500).render('error', { user: req.user, message: err.message });
        }
        return next(err);
      }
    };
  }

  const page = require('./tprm-supplier-page').renderer({ db, lookup });
  async function renderAssessment(req, res, actor, thirdParty, assessment, { form = null, errors = [], status = 200, newLink = null } = {}) {
    return page.render(req, res, actor, thirdParty, assessment, { form, errors, status, newLink, fromAssessment: true });
  }

  app.post('/tprm/clients/:wsId/third-parties/:tpId/assessments', requireAuth, handler(async (req, res, actor) => {
    const thirdParty = await register.getThirdParty(db, actor, req.params.tpId);
    try {
      const assessment = await assessments.start(db, actor, thirdParty.id);
      return res.redirect(withToast(aUrl(actor, assessment), `${assessment.type_label || assessments.TYPE_LABELS[assessment.type]} started`));
    } catch (err) {
      if (err instanceof TprmError && err.status === 409) {
        const target = err.openAssessmentId ? `${tpUrl(actor, thirdParty.id)}/assessments/${err.openAssessmentId}` : tpUrl(actor, thirdParty.id);
        return res.redirect(withToast(target, err.message, 'error'));
      }
      throw err;
    }
  }, { permission: 'tp.manage' }));

  app.get(`${BASE}/:aid`, requireAuth, handler(async (req, res, actor) => {
    const thirdParty = await register.getThirdParty(db, actor, req.params.tpId);
    const assessment = await assessments.getAssessment(db, actor, thirdParty.id, req.params.aid);
    return renderAssessment(req, res, actor, thirdParty, assessment);
  }));

  app.post(`${BASE}/:aid/scope`, requireAuth, handler(async (req, res, actor) => {
    const thirdParty = await register.getThirdParty(db, actor, req.params.tpId);
    try {
      if (req.body.intent === 'set_tier') {
        const { assessment } = await assessments.setTier(db, actor, thirdParty.id, req.params.aid, req.body);
        return res.redirect(withToast(aUrl(actor, assessment), `Criticality confirmed: ${placement.TIER_LABELS[assessment.final_tier]}`));
      }
      const result = await assessments.saveScope(db, actor, thirdParty.id, req.params.aid, req.body);
      return res.redirect(withToast(aUrl(actor, result.assessment), result.unchanged ? 'No changes to save' : 'Scope saved'));
    } catch (err) {
      if (err instanceof TprmError && err.status === 400) {
        const assessment = await assessments.getAssessment(db, actor, thirdParty.id, req.params.aid);
        return renderAssessment(req, res, actor, thirdParty, assessment, { form: req.body, errors: err.errors || [err.message], status: 400 });
      }
      throw err;
    }
  }, { permission: 'tp.manage' }));

  app.post(`${BASE}/:aid/confirm-tier`, requireAuth, handler(async (req, res, actor) => {
    const thirdParty = await register.getThirdParty(db, actor, req.params.tpId);
    const clientId = /^\d{1,12}$/.test(String(req.body.client || '')) ? Number(req.body.client) : null;
    const home = require('../lib/tprm/firm-home').homeUrl({ clientId }, {});
    const scopeUrl = `${tpUrl(actor, thirdParty.id)}/assessments/${Number(req.params.aid)}?step=scope`;
    try {
      const { assessment } = await assessments.confirmSavedTier(db, actor, thirdParty.id, req.params.aid, req.body);
      return res.redirect(withToast(req.body.from === 'home' ? home : aUrl(actor, assessment), `Criticality confirmed for ${thirdParty.name}: ${placement.TIER_LABELS[assessment.final_tier]}`));
    } catch (err) {
      if (err instanceof TprmError && [400, 409].includes(err.status)) return res.redirect(withToast(scopeUrl, err.message, 'error'));
      throw err;
    }
  }, { permission: 'tp.manage' }));

  app.post(`${BASE}/:aid/cancel`, requireAuth, handler(async (req, res, actor) => {
    const thirdParty = await register.getThirdParty(db, actor, req.params.tpId);
    try {
      await assessments.cancel(db, actor, thirdParty.id, req.params.aid, req.body);
      return res.redirect(withToast(tpUrl(actor, thirdParty.id), 'Assessment cancelled'));
    } catch (err) {
      if (err instanceof TprmError && err.status === 400) {
        return res.redirect(withToast(`${tpUrl(actor, thirdParty.id)}/assessments/${Number(req.params.aid)}`, err.message, 'error'));
      }
      throw err;
    }
  }, { permission: 'tp.manage' }));

  app.post(`${BASE}/:aid/details`, requireAuth, handler(async (req, res, actor) => {
    const thirdParty = await register.getThirdParty(db, actor, req.params.tpId);
    try {
      const result = await assessments.updateDetails(db, actor, thirdParty.id, req.params.aid, req.body);
      return res.redirect(withToast(aUrl(actor, result.assessment), result.unchanged ? 'No changes to save' : 'Assessment details saved'));
    } catch (err) {
      if (err instanceof TprmError && err.status === 400) {
        return res.redirect(withToast(`${tpUrl(actor, thirdParty.id)}/assessments/${Number(req.params.aid)}`, err.message, 'error'));
      }
      throw err;
    }
  }, { permission: 'tp.manage' }));

  require('./tprm-questionnaires').register(app, { db, requireAuth, handler, renderAssessment });
  require('./tprm-ai-review').register(app, { db, requireAuth, handler });

  app.get('/tprm/review', requireAuth, async (req, res) => {
    const reviewer = access.isFirmUser(req.user) && access.firmCan(req.user, 'tp.review');
    if (!access.isFirmUser(req.user) || (!reviewer && !access.firmCan(req.user, 'tp.manage'))) {
      return res.status(403).render('error', {
        user: req.user,
        message: 'The review queue is for consultants, senior consultants and managers.',
      });
    }
    const readOnly = !reviewer;
    const informationQueue = readOnly ? undefined : await decisions.informationRequestQueue(lookup, req.user);
    const questionnaireQueue = await require('../lib/tprm/questionnaire-review').reviewQueue(lookup, req.user);
    const typeLabels = await assessments.typeLabelsFor(db, [
      ...[informationQueue || [], questionnaireQueue].flat().map(r => ({ id: r.assessment_id, type: r.type })),
    ]);
    res.render('tprm_review', {
      user: req.user,
      active: 'tprm-portfolio',
      tp: placement,
      at: assessments,
      typeLabels,
      readOnly,
      informationQueue,
      questionnaireQueue,
      qStatusLabels: questionnaires.STATUS_LABELS,
    });
  });
}

module.exports = { register: registerRoutes };
