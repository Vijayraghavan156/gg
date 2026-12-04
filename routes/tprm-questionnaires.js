'use strict';

const { withFlash } = require('../lib/flash');
const { withToast, withoutAddresses } = require('../lib/http-helpers');
const register = require('../lib/tprm/register');
const assessments = require('../lib/tprm/assessments');
const questionnaires = require('../lib/tprm/questionnaires');
const review = require('../lib/tprm/questionnaire-review');
const answerTable = require('../lib/tprm/answer-table');
const reports = require('../lib/tprm/assurance-reports');
const answerRules = require('../lib/tprm/answer-rules');
const { TprmError } = require('../lib/tprm/errors');
const tpf = require('../lib/tprm/format');

const A_BASE = '/tprm/clients/:wsId/third-parties/:tpId/assessments/:aid';
const BASE = `${A_BASE}/questionnaire`;
const EXTRA = `${A_BASE}/questionnaires/:qid`;

function registerRoutes(app, { db, requireAuth, handler, renderAssessment }) {
  const qPart = req => (req.params.qid ? `&q=${Number(req.params.qid)}` : '');
  const stepUrl = (actor, tpId, aid, req = null) => `/tprm/clients/${actor.ws.id}/third-parties/${Number(tpId)}/assessments/${Number(aid)}?step=questionnaire${req ? qPart(req) : ''}#questionnaire`;
  const answersUrl = (actor, tpId, aid, body, anchor = 'questionnaire-answers', req = null) => {
    const filter = review.FILTERS.includes(String(body && body.answers_filter)) ? `&answers=${body.answers_filter}` : '';
    const stepKey = anchor === 'questionnaire' ? 'questionnaire' : 'review';
    const answerId = (/^answer-(\d+)$/.exec(anchor) || [])[1] || (body && body.answer_id) || null;
    const table = stepKey === 'review' ? answerTable.carry(body, answerId) : '';
    return `/tprm/clients/${actor.ws.id}/third-parties/${Number(tpId)}/assessments/${Number(aid)}?step=${stepKey}${filter}${req ? qPart(req) : ''}${table}#${anchor}`;
  };
  const scoped = (req, _res, next) => {
    req.body = req.body && typeof req.body === 'object' ? req.body : {};
    if (req.params.qid) req.body.questionnaire_id = String(Number(req.params.qid) || '');
    else delete req.body.questionnaire_id;
    return next();
  };
  const post = (suffix, ...fns) => {
    app.post(`${BASE}${suffix}`, requireAuth, scoped, ...fns);
    app.post(`${EXTRA}${suffix}`, requireAuth, scoped, ...fns);
  };

  const step = fn => async (req, res, actor) => {
    const thirdParty = await register.getThirdParty(db, actor, req.params.tpId);
    const back = stepUrl(actor, thirdParty.id, req.params.aid, req);
    try {
      return await fn(req, res, actor, thirdParty, back);
    } catch (err) {
      if (err instanceof TprmError && (err.status === 400 || err.status === 409)) return res.redirect(withToast(back, err.message, 'error'));
      throw err;
    }
  };

  app.post(BASE, requireAuth, scoped, handler(step(async (req, res, actor, thirdParty, back) => {
    const q = await questionnaires.prepare(db, actor, thirdParty.id, req.params.aid, req.body);
    const extras = (await questionnaires.listForAssessment(db, actor.ws.id, q.assessment_id)).filter(x => questionnaires.isExtra(x) && x.status === 'draft').length;
    return res.redirect(withToast(back, `Questionnaire prepared: ${q.vendor_question_count} questions for the third party`
      + (extras ? `, and ${extras} more questionnaire${extras === 1 ? '' : 's'} prepared with it, sent with its link` : '')));
  }), { permission: 'tp.manage' }));

  app.post(`${A_BASE}/questionnaires`, requireAuth, scoped, handler(step(async (req, res, actor, thirdParty) => {
    const added = await questionnaires.addQuestionnaires(db, actor, thirdParty.id, req.params.aid, req.body);
    let emailed = null;
    if (req.body.send_email === '1') emailed = await questionnaires.emailLinks(db, actor, added.assessment, added.created);
    const assessment = await assessments.getAssessment(db, actor, thirdParty.id, req.params.aid);
    const first = added.created[0].request;
    return renderAssessment(req, res, actor, thirdParty, assessment, {
      newLink: {
        url: added.created[0].url, title: added.created[0].title,
        recipientName: first.recipient_name, recipientEmail: first.recipient_email, expiresAt: first.expires_at,
        replaced: false, emailed, added: true, also: added.created.slice(1).map(c => ({ url: c.url, title: c.title, expiresAt: c.request.expires_at })),
      },
    });
  }), { permission: 'tp.manage' }));

  post('/modules', handler(step(async (req, res, actor, thirdParty, back) => {
    const result = await questionnaires.changeModule(db, actor, thirdParty.id, req.params.aid, req.body);
    return res.redirect(withToast(back, `${result.module} ${result.op === 'add' ? 'added' : 'removed'}: `
      + `${result.questionnaire.vendor_question_count} questions for the third party`));
  }), { permission: 'tp.manage' }));

  post('/email-preview', handler(step(async (req, res, actor, thirdParty, back) => {
    const a = await assessments.getAssessment(db, actor, thirdParty.id, req.params.aid);
    const kind = ['vendor_invitation', 'vendor_reminder_7', 'conditions_link'].includes(String(req.body.preview_kind))
      ? String(req.body.preview_kind) : 'vendor_invitation';
    if (kind === 'vendor_invitation' && req.body.send_email !== '1' && req.body.force_preview !== '1') {
      const created = await questionnaires.createLink(db, actor, thirdParty.id, req.params.aid, req.body);
      const assessment = await assessments.getAssessment(db, actor, thirdParty.id, req.params.aid);
      return renderAssessment(req, res, actor, thirdParty, assessment, {
        newLink: {
          url: created.url,
          recipientName: created.request.recipient_name,
          recipientEmail: created.request.recipient_email,
          expiresAt: created.request.expires_at,
          replaced: created.replaced.length > 0,
          emailed: null,
          title: req.params.qid ? created.title : null,
          also: created.also.map(c => ({ url: c.url, title: c.title, expiresAt: c.request.expires_at })),
        },
      });
    }
    if (kind === 'conditions_link' && req.body.send_email !== '1' && req.body.force_preview !== '1') {
      const conditionLinks = require('../lib/tprm/condition-links');
      const created = await conditionLinks.create(db, actor, thirdParty.id, req.params.aid, req.body);
      const assessment = await assessments.getAssessment(db, actor, thirdParty.id, req.params.aid);
      return renderAssessment(req, res, actor, thirdParty, assessment, {
        newConditionLink: {
          url: created.url, recipientName: created.link.recipient_name, recipientEmail: created.link.recipient_email,
          expiresAt: created.link.expires_at, replaced: created.replaced.length > 0, emailed: null,
        },
      });
    }
    const aUrl = `/tprm/clients/${actor.ws.id}/third-parties/${thirdParty.id}/assessments/${a.id}`;
    const qUrl = req.params.qid ? `${aUrl}/questionnaires/${Number(req.params.qid)}` : `${aUrl}/questionnaire`;
    const handEmail = require('../lib/tprm/hand-email');
    let preview;
    if (kind === 'vendor_reminder_7') {
      const r = await require('../lib/tprm/messages').manualReminder(db, { workspaceId: actor.ws.id, assessmentId: a.id, questionnaireId: req.params.qid || null,
        actorId: req.user.id, actorName: req.user.name, preview: true });
      if (!r.preview) return res.redirect(withFlash(req, back, `No reminder sent: ${r.reason}`, 'error'));
      preview = r.preview;
    } else if (kind === 'conditions_link') {
      try {
        preview = await require('../lib/tprm/condition-links').previewEmail(db, actor, thirdParty.id, a.id, req.body);
      } catch (err) {
        if (err instanceof TprmError && (err.status === 400 || err.status === 409)) return res.redirect(withToast(`${aUrl}?step=decision#conditions`, err.message, 'error'));
        throw err;
      }
    } else {
      preview = await questionnaires.previewLinkEmail(db, actor, thirdParty.id, a.id, req.body);
    }
    const sendAction = kind === 'vendor_reminder_7' ? `${qUrl}/remind` : kind === 'conditions_link' ? `${aUrl}/conditions-link` : `${qUrl}/links`;
    const sendLabel = kind === 'vendor_reminder_7' ? 'Send reminder now' : 'Create link and send email';
    const fields = handEmail.keep(req.body, kind === 'vendor_reminder_7' ? [] : ['row_version', 'recipient_name', 'recipient_email', 'expires_in_days']);
    if (kind !== 'vendor_reminder_7') fields.send_email = '1';
    return res.render('tprm_hand_email_preview', {
      user: req.user,
      ...(await handEmail.viewModel(db, actor, {
        preview, sendAction, sendLabel, fields, thirdParty,
        backHref: kind === 'conditions_link' ? `${aUrl}?step=decision#conditions` : back,
      })),
    });
  }), { permission: 'tp.manage' }));

  post('/links', handler(step(async (req, res, actor, thirdParty) => {
    const created = await questionnaires.createLink(db, actor, thirdParty.id, req.params.aid, req.body);
    let emailed = null;
    if (req.body.send_email === '1') {
      emailed = await questionnaires.emailLinks(db, actor, created.assessment, [created, ...created.also]);
      if (emailed && emailed.ok) await require('../lib/tprm/signatures').maybeFlagMissing(db, req, res);
    }
    const assessment = await assessments.getAssessment(db, actor, thirdParty.id, req.params.aid);
    return renderAssessment(req, res, actor, thirdParty, assessment, {
      newLink: {
        url: created.url,
        recipientName: created.request.recipient_name,
        recipientEmail: created.request.recipient_email,
        expiresAt: created.request.expires_at,
        replaced: created.replaced.length > 0,
        emailed,
        title: req.params.qid ? created.title : null,
        also: created.also.map(c => ({ url: c.url, title: c.title, expiresAt: c.request.expires_at })),
      },
    });
  }), { permission: 'tp.manage' }));

  post('/not-returned', handler(step(async (req, res, actor, thirdParty, back) => {
    const result = await questionnaires.closeNotReturned(db, actor, thirdParty.id, req.params.aid, req.body);
    return res.redirect(withToast(back, `Questionnaire closed as not returned${result.revoked.length ? ': the link no longer works' : ''}`));
  }), { permission: 'tp.manage' }));

  post('/remind', handler(step(async (req, res, actor, thirdParty, back) => {
    const a = await require('../lib/tprm/assessments').getAssessment(db, actor, thirdParty.id, req.params.aid);
    const r = await require('../lib/tprm/messages').manualReminder(db, { workspaceId: actor.ws.id, assessmentId: a.id, questionnaireId: req.params.qid || null, actorId: req.user.id, actorName: req.user.name });
    if (r.sent) await require('../lib/tprm/signatures').maybeFlagMissing(db, req);
    return res.redirect(withFlash(req, back, r.sent ? `Reminder sent to ${r.recipient || 'the third party'}, and recorded in the assessment history` : `No reminder sent: ${r.reason}`, r.sent ? undefined : 'error'));
  }), { permission: 'tp.manage' }));

  post('/links/:lid/revoke', handler(step(async (req, res, actor, thirdParty, back) => {
    await questionnaires.revokeLink(db, actor, thirdParty.id, req.params.aid, req.params.lid, req.body);
    return res.redirect(withToast(back, 'Link revoked: it no longer opens the questionnaire'));
  }), { permission: 'tp.manage' }));

  const json = fn => async (req, res, actor) => {
    res.set('Cache-Control', 'no-store');
    try {
      const thirdParty = await register.getThirdParty(db, actor, req.params.tpId);
      return res.json({ ok: true, ...(await fn(req, actor, thirdParty)) });
    } catch (err) {
      if (err instanceof TprmError) return res.status(err.status).json({ ok: false, error: err.message });
      throw err;
    }
  };
  const acceptedMessage = r => `${r.count} plain answer${r.count === 1 ? '' : 's'} accepted as Satisfactory (${r.scope})`;

  post('/answers/:ansId/conclusion.json', handler(json(async (req, actor, thirdParty) => {
    const result = await review.setConclusion(db, actor, thirdParty.id, req.params.aid, req.params.ansId, req.body || {});
    const state = await review.reviewState(db, actor, result.questionnaireId);
    const filterCounts = await review.filterCounts(db, actor, thirdParty.id, req.params.aid, req.params.qid || null);
    const a = result.answer;
    return {
      unchanged: !!result.unchanged,
      message: result.unchanged ? 'No changes to save' : `Saved: ${review.CONCLUSION_LABELS[a.review_conclusion]}`,
      answer: { id: Number(a.id), question_id: a.question_id, row_version: Number(a.row_version), conclusion: a.review_conclusion,
        conclusion_label: review.CONCLUSION_LABELS[a.review_conclusion], comment: a.review_comment || '',
        reviewed_line: result.unchanged ? null : `${actor.user.name || actor.user.email}, ${tpf.day(new Date())}` },
      ...state,
      filterCounts,
    };
  })));

  post('/accept-plain.json', handler(json(async (req, actor, thirdParty) => {
    const result = await review.acceptPlain(db, actor, thirdParty.id, req.params.aid, req.body || {});
    return { accepted: result.count, scope: result.scope, message: acceptedMessage(result) };
  })));

  post('/accept-plain', handler(step(async (req, res, actor, thirdParty) => {
    const back = answersUrl(actor, thirdParty.id, req.params.aid, req.body, undefined, req);
    try {
      return res.redirect(withToast(back, acceptedMessage(await review.acceptPlain(db, actor, thirdParty.id, req.params.aid, req.body))));
    } catch (err) {
      if (err instanceof TprmError && (err.status === 400 || err.status === 409)) return res.redirect(withToast(back, err.message, 'error'));
      throw err;
    }
  }), { permission: 'tp.manage' }));

  post('/answers/:ansId/review', handler(step(async (req, res, actor, thirdParty) => {
    const result = await review.setConclusion(db, actor, thirdParty.id, req.params.aid, req.params.ansId, req.body);
    return res.redirect(withToast(answersUrl(actor, thirdParty.id, req.params.aid, req.body, `answer-${Number(req.params.ansId)}`, req),
      result.unchanged ? 'No changes to save' : `Conclusion saved for ${await review.questionLabel(db, actor, result.questionnaireId, result.answer.question_id)}: ${review.CONCLUSION_LABELS[result.answer.review_conclusion]}`));
  }), { permission: 'tp.manage' }));

  post('/clarifications', handler(step(async (req, res, actor, thirdParty) => {
    const result = await review.askClarification(db, actor, thirdParty.id, req.params.aid, req.body);
    return res.redirect(withToast(answersUrl(actor, thirdParty.id, req.params.aid, req.body, undefined, req),
      `Follow-up on ${result.questionLabel} saved, not sent yet. ${result.waiting} waiting: send them together from the top of the review`));
  }), { permission: 'tp.manage' }));

  post('/clarifications/drafts/:did/remove', handler(step(async (req, res, actor, thirdParty) => {
    const result = await review.removeDraftClarification(db, actor, thirdParty.id, req.params.aid, req.params.did, req.body);
    return res.redirect(withToast(answersUrl(actor, thirdParty.id, req.params.aid, req.body, undefined, req), `Follow-up on ${result.questionLabel} removed`));
  }), { permission: 'tp.manage' }));

  post('/clarifications/send-preview', handler(step(async (req, res, actor, thirdParty) => {
    const r = await review.previewClarifications(db, actor, thirdParty.id, req.params.aid, req.body);
    const one = r.count === 1;
    const n = `${r.count} follow-up${one ? '' : 's'}`;
    const aUrl = `/tprm/clients/${actor.ws.id}/third-parties/${thirdParty.id}/assessments/${Number(req.params.aid)}`;
    const handEmail = require('../lib/tprm/hand-email');
    return res.render('tprm_hand_email_preview', {
      user: req.user,
      ...(await handEmail.viewModel(db, actor, {
        preview: r.preview, kind: 'vendor_clarification', noEmail: r.reason, thirdParty,
        note: !r.preview
          ? `${one ? 'The follow-up is' : `The ${n} are`} recorded, and the supplier sees ${one ? 'it' : 'them'} ${r.needsLink ? 'once it has a working link' : 'on its link'}.`
          : `${one ? 'The follow-up goes' : `The ${n} go`} in one email.${r.needsLink ? ` The supplier's link has stopped working, so a new one is made and sent with ${one ? 'it' : 'them'}.` : ''}`,
        sendLabel: `Send ${n}`,
        sendAction: `${aUrl}/${req.params.qid ? `questionnaires/${Number(req.params.qid)}` : 'questionnaire'}/clarifications/send`,
        backHref: answersUrl(actor, thirdParty.id, req.params.aid, req.body, undefined, req),
        fields: handEmail.keep(req.body, ['table', 'answers_filter']),
      })),
    });
  }), { permission: 'tp.manage' }));

  post('/clarifications/send', handler(step(async (req, res, actor, thirdParty) => {
    const sent = await review.sendClarifications(db, actor, thirdParty.id, req.params.aid, req.body);
    const n = `${sent.count} follow-up${sent.count === 1 ? '' : 's'}`;
    let message;
    let kind;
    if (sent.needsLink) {
      try {
        const r = await require('../lib/tprm/questionnaire-tracker').reopen(db, actor, req.params.aid, req.params.qid || null);
        message = r.emailed && r.emailed.ok ? `${n} sent to ${r.recipient} in one email, with a new link` : `${n} recorded and a new link made for ${r.recipient}, but the email was not sent: ${withoutAddresses((r.emailed && r.emailed.error) || 'unknown error')}. Copy the link from the questionnaire step`;
        if (!(r.emailed && r.emailed.ok)) kind = 'warn';
      } catch (err) {
        if (!(err instanceof TprmError)) throw err;
        message = `${n} recorded, but no link could be made: ${err.message}`;
        kind = 'error';
      }
    } else {
      const r = await require('../lib/tprm/messages').clarificationsSent(db, { workspaceId: actor.ws.id, assessmentId: Number(req.params.aid), ids: sent.ids, senderId: req.user.id });
      message = r && r.ok ? `${n} sent to the third party in one email` : `${n} recorded: the third party sees them on its link, but the email was not sent${r && r.skipped === 'disabled' ? ' (email is switched off on this server)' : ''}`;
      if (!(r && r.ok)) kind = 'warn';
    }
    return res.redirect(withFlash(req, answersUrl(actor, thirdParty.id, req.params.aid, req.body, undefined, req), message, kind));
  }), { permission: 'tp.manage' }));

  post('/clarifications/:cid/close', handler(step(async (req, res, actor, thirdParty) => {
    const result = await review.closeClarification(db, actor, thirdParty.id, req.params.aid, req.params.cid, req.body);
    return res.redirect(withToast(answersUrl(actor, thirdParty.id, req.params.aid, req.body, undefined, req), `Clarification on ${result.questionLabel} closed`));
  }), { permission: 'tp.manage' }));

  post('/reports/:rid/check', handler(step(async (req, res, actor, thirdParty) => {
    const result = await reports.checkReport(db, actor, thirdParty.id, req.params.aid, req.params.rid, req.body);
    const label = answerRules.KIND_LABELS[result.report.kind];
    const raised = result.raised.length;
    const asked = raised ? ` Evidence is asked for again on ${raised} question${raised === 1 ? '' : 's'}`
      + (result.needsLink ? ': issue a new link so the third party can answer.' : ': the third party sees it on its link.') : '';
    return res.redirect(withToast(answersUrl(actor, thirdParty.id, req.params.aid, req.body, raised && result.needsLink ? 'questionnaire' : 'questionnaire-reports', req),
      `${label} ${result.status}.${asked}`));
  }), { permission: 'tp.manage' }));

  post('/close', handler(step(async (req, res, actor, thirdParty, back) => {
    await review.closeReview(db, actor, thirdParty.id, req.params.aid, req.body);
    return res.redirect(withToast(back, 'Review of the answers closed'));
  }), { permission: 'tp.manage' }));
}

module.exports = { register: registerRoutes };
