'use strict';

const { withToast } = require('../lib/http-helpers');
const register = require('../lib/tprm/register');
const aiReview = require('../lib/tprm/ai-review');
const answerTable = require('../lib/tprm/answer-table');
const { TprmError } = require('../lib/tprm/errors');

const BASE = '/tprm/clients/:wsId/third-parties/:tpId/assessments/:aid';

function registerRoutes(app, { db, requireAuth, handler }) {
  const panelUrl = (actor, tpId, aid, qid = null) => `/tprm/clients/${actor.ws.id}/third-parties/${Number(tpId)}/assessments/${Number(aid)}?step=review${qid ? `&q=${Number(qid)}` : ''}#ai-review`;

  const step = fn => async (req, res, actor) => {
    const thirdParty = await register.getThirdParty(db, actor, req.params.tpId);
    const back = panelUrl(actor, thirdParty.id, req.params.aid, req.params.qid);
    try {
      return await fn(req, res, actor, thirdParty, back);
    } catch (err) {
      if (err instanceof TprmError && (err.status === 400 || err.status === 409)) return res.redirect(withToast(back, err.message, 'error'));
      throw err;
    }
  };

  const runHandler = handler(step(async (req, res, actor, thirdParty, back) => {
    const result = await aiReview.requestRun(db, actor, thirdParty.id, req.params.aid, { ...(req.body || {}), questionnaire_id: req.params.qid || '' });
    if (result.notConfigured) return res.redirect(withToast(back, `${aiReview.NOT_CONFIGURED} The run was recorded; nothing was sent`));
    if (!result.created) return res.redirect(withToast(back, 'Brevis is already reviewing this assessment, or about to'));
    if (result.overLimit) return res.redirect(withToast(back, 'Brevis is reviewing past the limit; your reason is recorded. Reload the page in a minute to see its suggestions'));
    return res.redirect(withToast(back, 'Brevis is reviewing. Reload the page in a minute to see its suggestions'));
  }), { permission: 'tp.manage' });
  app.post(`${BASE}/ai-review`, requireAuth, runHandler);
  app.post(`${BASE}/questionnaires/:qid/ai-review`, requireAuth, runHandler);

  const FILTER_NAMES = require('../lib/tprm/questionnaire-review').FILTERS;
  const wantsJson = req => /application\/json/.test(String(req.get('accept') || ''));
  const answerBack = (req, back) => {
    const answerId = Number((req.body || {}).answer_id);
    if (!Number.isSafeInteger(answerId) || answerId < 1) return back;
    const f = String((req.body || {}).answers_filter || '');
    return back.replace('#ai-review', `${FILTER_NAMES.includes(f) ? `&answers=${f}` : ''}${answerTable.carry(req.body, answerId)}#answer-${answerId}`);
  };
  const decided = (req, res, back, message, tone, suggestion = null) => {
    if (wantsJson(req)) return res.status(tone === 'error' ? 400 : 200).json({ ok: tone !== 'error', message });
    const scoped = suggestion && suggestion.extra ? back.replace('?step=review', `?step=review&q=${Number(suggestion.questionnaire_id)}`) : back;
    return res.redirect(withToast(answerBack(req, scoped), message, tone));
  };
  const decideStep = fn => step(async (req, res, actor, thirdParty, back) => {
    try {
      return await fn(req, res, actor, thirdParty, back);
    } catch (err) {
      if (err instanceof TprmError && (err.status === 400 || err.status === 409)) return decided(req, res, back, err.message, 'error');
      throw err;
    }
  });

  app.post(`${BASE}/ai-suggestions/:sid/accept`, requireAuth, handler(decideStep(async (req, res, actor, thirdParty, back) => {
    const { finding, conclusion, suggestion } = await aiReview.accept(db, actor, thirdParty.id, req.params.aid, req.params.sid);
    if (!finding) return decided(req, res, back, `Reviewer conclusion set from Brevis's suggestion: ${aiReview.CONCLUSION_LABELS[conclusion]}`, undefined, suggestion);
    return decided(req, res, back, `Finding added from Brevis's suggestion: ${finding.title}`, undefined, suggestion);
  }), { permission: 'tp.manage' }));

  app.post(`${BASE}/ai-suggestions/accept-many`, requireAuth, handler(async (req, res, actor) => {
    const thirdParty = await register.getThirdParty(db, actor, req.params.tpId);
    const qid = Number((req.body || {}).questionnaire_id) || null;
    const back = `/tprm/clients/${actor.ws.id}/third-parties/${Number(thirdParty.id)}/assessments/${Number(req.params.aid)}?step=review${qid ? `&q=${qid}` : ''}${answerTable.carry(req.body)}#questionnaire-answers`;
    try {
      const out = await aiReview.acceptMany(db, actor, thirdParty.id, req.params.aid, req.body || {});
      const n = out.accepted.length;
      const head = n ? `Brevis accepted for ${n} answer${n === 1 ? '' : 's'}: ${out.accepted.map(x => x.questionId).join(', ')}` : 'No Brevis suggestion was accepted';
      const tail = out.skipped ? `. ${out.skipped} left as ${out.skipped === 1 ? 'it was' : 'they were'}: a conclusion was set meanwhile, or the suggestion was replaced` : '';
      return res.redirect(withToast(back, `${head}${tail}`, n ? undefined : 'error'));
    } catch (err) {
      if (err instanceof TprmError && (err.status === 400 || err.status === 409)) return res.redirect(withToast(back, err.message, 'error'));
      throw err;
    }
  }, { permission: 'tp.manage' }));

  app.post(`${BASE}/ai-suggestions/:sid/reject`, requireAuth, handler(decideStep(async (req, res, actor, thirdParty, back) => {
    const { suggestion } = await aiReview.reject(db, actor, thirdParty.id, req.params.aid, req.params.sid, req.body);
    return decided(req, res, back, 'Brevis suggestion rejected', undefined, suggestion);
  }), { permission: 'tp.manage' }));
}

module.exports = { register: registerRoutes };
