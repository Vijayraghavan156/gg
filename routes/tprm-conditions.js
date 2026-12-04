'use strict';

const fs = require('fs');
const path = require('path');
const { withToast, auditCtx } = require('../lib/http-helpers');
const access = require('../lib/tprm/access');
const conditions = require('../lib/tprm/conditions');
const conditionLinks = require('../lib/tprm/condition-links');
const conditionsList = require('../lib/tprm/conditions-list');
const { TprmError } = require('../lib/tprm/errors');

const PROOF_INLINE = Object.freeze({ '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' });

const NOT_FOUND = 'This third-party risk client does not exist, or it is not available to your account.';
const BASE = '/tprm/clients/:wsId/third-parties/:tpId/assessments/:aid/conditions/:cid';
const PORTAL = '/workspaces/:wsId/client-portal/third-party-risk';
const FORBIDDEN = 'Your role does not allow changes to this assessment\'s conditions.';

function removeFiles(files) {
  for (const file of files || []) {
    try {
      if (file && file.path && fs.existsSync(file.path)) fs.unlinkSync(file.path);
    } catch (_) {}
  }
}

function registerRoutes(app, deps) {
  const { db, requireAuth, requireWorkspace, getWorkspace, permissionsFor, listWorkspaces, upload, resolveUploadPath, logAction } = deps;
  const lookup = { db, getWorkspace, permissionsFor, listWorkspaces };
  const aUrl = req => `/tprm/clients/${Number(req.params.wsId)}/third-parties/${Number(req.params.tpId)}/assessments/${Number(req.params.aid)}`;
  const recUrl = (wsId, rid) => `/workspaces/${Number(wsId)}/client-portal/third-party-risk/recommendations/${Number(rid)}`;
  const target = req => ({ via: 'firm', thirdPartyId: req.params.tpId, assessmentId: req.params.aid, conditionId: req.params.cid });
  const listBack = req => conditionsList.backUrl(req.body && req.body.back);
  const backTo = (req, anchor, { act = null } = {}) => {
    const list = listBack(req);
    if (!list) return `${aUrl(req)}?step=decision#conditions`;
    return act ? `${list}${list.includes('?') ? '&' : '?'}act=${Number(act)}#condition-row-${Number(act)}` : `${list}#${anchor}`;
  };

  function sendError(req, res, err, next) {
    if (err instanceof TprmError) {
      return res.status(err.status >= 400 && err.status < 600 ? err.status : 500)
        .render('error', { user: req.user, ws: req.workspace || null, message: err.message });
    }
    return next(err);
  }

  async function loadActor(req, res, permission) {
    const loaded = await access.loadFirmWorkspace(lookup, req.user, req.params.wsId);
    if (!loaded) { res.status(404).render('error', { user: req.user, message: NOT_FOUND }); return null; }
    const actor = { user: req.user, perms: loaded.perms, ws: loaded.ws };
    if (permission !== 'tp.view' && !access.can(req.user, actor.perms, permission)) {
      res.status(403).render('error', { user: req.user, message: FORBIDDEN });
      return null;
    }
    return actor;
  }

  function handler(fn, { permission = 'tp.view' } = {}) {
    return async (req, res, next) => {
      try {
        const actor = req.tprmActor || await loadActor(req, res, permission);
        if (!actor) return undefined;
        return await fn(req, res, actor);
      } catch (err) {
        return sendError(req, res, err, next);
      }
    };
  }

  const files = upload.array('files', conditions.LIMITS.filesPerProof);
  function acceptFiles(req, res, next) {
    files(req, res, err => {
      if (!err) return next();
      if (err && typeof err.code === 'string' && err.code.startsWith('LIMIT_')) {
        removeFiles(Array.isArray(req.files) ? req.files : []);
        const message = err.code === 'LIMIT_FILE_SIZE'
          ? 'A file is larger than the 50 MB limit. Nothing was submitted.'
          : err.code === 'LIMIT_UNEXPECTED_FILE' || err.code === 'LIMIT_FILE_COUNT'
            ? `Attach at most ${conditions.LIMITS.filesPerProof} files at a time. Nothing was submitted.`
            : 'The upload could not be read. Nothing was submitted.';
        return res.status(400).render('error', { user: req.user, ws: req.workspace || null, message });
      }
      return next(err);
    });
  }

  async function beforeFirmUpload(req, res, next) {
    try {
      const actor = await loadActor(req, res, 'tp.manage');
      if (!actor) return undefined;
      await conditions.assertCanSubmit(db, actor, target(req));
      req.tprmActor = actor;
      return next();
    } catch (err) {
      return sendError(req, res, err, next);
    }
  }

  app.post(`${BASE}/proofs`, requireAuth, beforeFirmUpload, acceptFiles, handler(async (req, res, actor) => {
    const staged = Array.isArray(req.files) ? req.files : [];
    try {
      await conditions.submitProof(db, actor, target(req), staged, req.body);
    } catch (err) {
      removeFiles(staged);
      if (err instanceof TprmError && (err.status === 400 || err.status === 409)) {
        return res.redirect(withToast(`${aUrl(req)}?step=decision#conditions`, err.message, 'error'));
      }
      throw err;
    }
    return res.redirect(withToast(`${aUrl(req)}?step=decision#conditions`, 'Evidence uploaded. Someone else verifies it'));
  }, { permission: 'tp.manage' }));

  function reviewRoute(path, fn, message) {
    app.post(`${BASE}/${path}`, requireAuth, handler(async (req, res, actor) => {
      const back = backTo(req, `condition-row-${Number(req.params.cid)}`);
      try {
        await fn(db, actor, req.params.tpId, req.params.aid, req.params.cid, req.body);
      } catch (err) {
        if (err instanceof TprmError && (err.status === 400 || err.status === 409)) {
          return res.redirect(withToast(backTo(req, '', { act: req.params.cid }), err.message, 'error'));
        }
        throw err;
      }
      return res.redirect(withToast(back, message));
    }, { permission: 'tp.manage' }));
  }
  app.post(`${BASE}/remind-preview`, requireAuth, handler(async (req, res, actor) => {
    const row = `condition-row-${Number(req.params.cid)}`;
    if (!(await require('../lib/tprm/scope').canSee(db, req.user, actor.ws.id, Number(req.params.tpId)))) return res.status(404).render('error', { user: req.user, message: NOT_FOUND });
    const r = await require('../lib/tprm/messages').conditionReminder(db, { workspaceId: actor.ws.id, conditionId: Number(req.params.cid),
      thirdPartyId: Number(req.params.tpId), assessmentId: Number(req.params.aid), actorId: req.user.id, actorName: req.user.name, preview: true });
    if (r.notFound) return res.status(404).render('error', { user: req.user, message: NOT_FOUND });
    if (!r.preview) return res.redirect(withToast(backTo(req, row), `Not sent: ${r.reason}`, 'error'));
    const handEmail = require('../lib/tprm/hand-email');
    const thirdParty = await require('../lib/tprm/register').getThirdParty(db, actor, req.params.tpId);
    return res.render('tprm_hand_email_preview', {
      user: req.user,
      ...(await handEmail.viewModel(db, actor, {
        preview: r.preview, thirdParty, sendLabel: 'Send reminder now', backHref: backTo(req, row),
        sendAction: `${aUrl(req)}/conditions/${Number(req.params.cid)}/remind`,
        fields: handEmail.keep(req.body, ['back']),
      })),
    });
  }, { permission: 'tp.manage' }));

  app.post(`${BASE}/remind`, requireAuth, handler(async (req, res, actor) => {
    const row = `condition-row-${Number(req.params.cid)}`;
    if (!(await require('../lib/tprm/scope').canSee(db, req.user, actor.ws.id, Number(req.params.tpId)))) return res.status(404).render('error', { user: req.user, message: NOT_FOUND });
    const r = await require('../lib/tprm/messages').conditionReminder(db, { workspaceId: actor.ws.id, conditionId: Number(req.params.cid),
      thirdPartyId: Number(req.params.tpId), assessmentId: Number(req.params.aid), actorId: req.user.id, actorName: req.user.name });
    if (r.notFound) return res.status(404).render('error', { user: req.user, message: NOT_FOUND });
    await logAction(req.user.id, actor.ws.id, r.sent ? 'tprm_condition_reminded' : 'tprm_condition_remind_not_sent', 'tp_condition', Number(req.params.cid),
      { assessment_id: Number(req.params.aid), kind: r.kind || null, sent: !!r.sent, reason: r.sent ? null : String(r.reason || '').slice(0, 200) }, auditCtx(req));
    if (r.sent) await require('../lib/tprm/signatures').maybeFlagMissing(db, req);
    return res.redirect(withToast(backTo(req, row), r.sent ? `Reminder sent to ${r.recipient}` : `Not sent: ${r.reason}`, r.sent ? undefined : 'error'));
  }, { permission: 'tp.manage' }));

  reviewRoute('verify', conditions.verify, 'Evidence accepted: the condition is met');
  reviewRoute('request-changes', conditions.requestChanges, 'Sent back for changes');
  reviewRoute('waive', conditions.waive, 'Condition waived');

  const COND_BASE = '/tprm/clients/:wsId/third-parties/:tpId/assessments/:aid/conditions';
  app.post(`${COND_BASE}/add`, requireAuth, handler(async (req, res, actor) => {
    try {
      const added = await conditions.addPostDecision(db, actor, req.params.tpId, req.params.aid, req.body);
      await require('../lib/tprm/messages').conditionAmended(db, { workspaceId: actor.ws.id, assessmentId: added.assessment.id, change: 'added', condition: added.condition, reason: added.reason, actorId: req.user.id });
      await logAction(req.user.id, actor.ws.id, 'tprm_condition_added', 'tp_condition', Number(added.condition.id), { assessment_id: Number(req.params.aid), reason: added.reason }, auditCtx(req));
      return res.redirect(withToast(backTo(req, `condition-${added.condition.id}`), 'Condition added'));
    } catch (err) {
      if (err instanceof TprmError && (err.status === 400 || err.status === 409)) {
        return res.redirect(withToast(`${aUrl(req)}?step=decision#conditions`, err.message, 'error'));
      }
      throw err;
    }
  }, { permission: 'tp.manage' }));

  app.post(`${BASE}/amend`, requireAuth, handler(async (req, res, actor) => {
    try {
      const edited = await conditions.editPostDecision(db, actor, req.params.tpId, req.params.aid, req.params.cid, req.body);
      await require('../lib/tprm/messages').conditionAmended(db, { workspaceId: actor.ws.id, assessmentId: edited.assessment.id, change: 'updated', condition: edited.condition, before: edited.before, reason: edited.reason, actorId: req.user.id });
      await logAction(req.user.id, actor.ws.id, 'tprm_condition_amended', 'tp_condition', Number(edited.condition.id), { assessment_id: Number(req.params.aid), reason: edited.reason }, auditCtx(req));
      return res.redirect(withToast(backTo(req, `condition-${edited.condition.id}`), 'Condition updated'));
    } catch (err) {
      if (err instanceof TprmError && (err.status === 400 || err.status === 409)) {
        return res.redirect(withToast(`${aUrl(req)}?step=decision#condition-${Number(req.params.cid)}`, err.message, 'error'));
      }
      throw err;
    }
  }, { permission: 'tp.manage' }));

  app.post(`${BASE}/remove`, requireAuth, handler(async (req, res, actor) => {
    try {
      const removed = await conditions.removePostDecision(db, actor, req.params.tpId, req.params.aid, req.params.cid, req.body);
      await require('../lib/tprm/messages').conditionAmended(db, { workspaceId: actor.ws.id, assessmentId: removed.assessment.id, change: 'removed', condition: removed.condition, reason: removed.reason, actorId: req.user.id });
      await logAction(req.user.id, actor.ws.id, 'tprm_condition_removed', 'tp_condition', Number(req.params.cid), { assessment_id: Number(req.params.aid), reason: removed.reason }, auditCtx(req));
      return res.redirect(withToast(backTo(req, 'conditions'), 'Condition removed'));
    } catch (err) {
      if (err instanceof TprmError && (err.status === 400 || err.status === 409)) {
        return res.redirect(withToast(`${aUrl(req)}?step=decision#condition-${Number(req.params.cid)}`, err.message, 'error'));
      }
      throw err;
    }
  }, { permission: 'tp.manage' }));

  const LINK = '/tprm/clients/:wsId/third-parties/:tpId/assessments/:aid/conditions-link';
  const linkRow = req => (/^\d{1,12}$/.test(String(req.body.row || '')) ? Number(req.body.row) : null);
  app.post(`${LINK}-preview`, requireAuth, handler(async (req, res, actor) => {
    if (req.body.send_email !== '1') return await createLink(req, res, actor);
    const back = backTo(req, 'conditions-list', { act: linkRow(req) });
    let preview;
    try {
      preview = await conditionLinks.previewEmail(db, actor, req.params.tpId, req.params.aid, req.body);
    } catch (err) {
      if (err instanceof TprmError && (err.status === 400 || err.status === 409)) return res.redirect(withToast(back, err.message, 'error'));
      throw err;
    }
    const handEmail = require('../lib/tprm/hand-email');
    const fields = handEmail.keep(req.body, ['recipient_name', 'recipient_email', 'expires_in_days', 'back', 'row']);
    fields.send_email = '1';
    return res.render('tprm_hand_email_preview', {
      user: req.user,
      ...(await handEmail.viewModel(db, actor, {
        preview, thirdParty: await require('../lib/tprm/register').getThirdParty(db, actor, req.params.tpId),
        sendLabel: 'Create link and send email', sendAction: `${aUrl(req)}/conditions-link`, fields, backHref: back,
      })),
    });
  }, { permission: 'tp.manage' }));

  app.post(LINK, requireAuth, handler(async (req, res, actor) => createLink(req, res, actor), { permission: 'tp.manage' }));

  async function createLink(req, res, actor) {
    let created;
    const back = backTo(req, 'conditions-list');
    try {
      created = await conditionLinks.create(db, actor, req.params.tpId, req.params.aid, req.body);
    } catch (err) {
      if (err instanceof TprmError && (err.status === 400 || err.status === 409)) {
        return res.redirect(withToast(backTo(req, 'conditions-list', { act: linkRow(req) }), err.message, 'error'));
      }
      throw err;
    }
    const emailed = req.body.send_email === '1'
      ? await require('../lib/tprm/messages').conditionsLinkEmail(db, { workspaceId: actor.ws.id, assessmentId: created.head.assessment_id,
        link: { ...created.link, recommendation_id: created.head.recommendation_id, created_by: actor.user.id }, url: created.url })
      : null;
    if (emailed && emailed.ok) await require('../lib/tprm/signatures').maybeFlagMissing(db, req, res);
    res.set('Cache-Control', 'no-store');
    return res.render('tprm_condition_link_created', {
      user: req.user,
      active: 'tprm-portfolio',
      back,
      backLabel: listBack(req) ? 'Back to the conditions' : null,
      newLink: {
        url: created.url,
        recipientName: created.link.recipient_name,
        recipientEmail: created.link.recipient_email,
        expiresAt: created.link.expires_at,
        replaced: created.replaced.length > 0,
        conditions: created.conditionIds.length,
        emailed,
      },
    });
  }

  app.post(`${LINK}/:lid/revoke`, requireAuth, handler(async (req, res, actor) => {
    try {
      await conditionLinks.revoke(db, actor, req.params.tpId, req.params.aid, req.params.lid, req.body);
    } catch (err) {
      if (err instanceof TprmError && (err.status === 400 || err.status === 409)) {
        return res.redirect(withToast(`${aUrl(req)}?step=decision#conditions`, err.message, 'error'));
      }
      throw err;
    }
    return res.redirect(withToast(`${aUrl(req)}?step=decision#conditions`, 'Conditions link revoked: it no longer opens'));
  }, { permission: 'tp.manage' }));

  app.get(`${BASE}/files/:fid/download`, requireAuth, handler(async (req, res, actor) => {
    const file = await conditions.firmProofFile(db, actor, req.params.tpId, req.params.aid, req.params.cid, req.params.fid);
    const stored = await resolveUploadPath(file.stored_path, actor.ws.firm_id, actor.ws.id);
    if (!stored || !fs.existsSync(stored)) {
      if (req.query.inline === '1') {
        res.set('X-Content-Type-Options', 'nosniff');
        return res.status(404).type('text/plain; charset=utf-8').end(Buffer.from('This file is missing from storage, so it cannot be shown. Contact your administrator.', 'utf8'));
      }
      return res.status(404).render('error', { user: req.user, message: 'This file is missing from storage. Contact your administrator.' });
    }
    res.set('X-Content-Type-Options', 'nosniff');
    const inlineType = req.query.inline === '1' ? PROOF_INLINE[path.extname(String(file.original_name || '')).toLowerCase()] : null;
    if (inlineType) {
      res.type(inlineType);
      res.set('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(file.original_name)}`);
      return res.sendFile(path.basename(stored), { root: path.dirname(stored) });
    }
    return res.download(stored, file.original_name);
  }));

  const firmOnly = (req, res) => {
    if (access.isFirmUser(req.user) && access.firmCan(req.user, 'tp.view')) return true;
    res.status(403).render('error', { user: req.user, message: 'Third-party risk is available to consulting-team accounts.' });
    return false;
  };

  app.get('/tprm/conditions', requireAuth, async (req, res, next) => {
    try {
      if (!firmOnly(req, res)) return undefined;
      return res.render('tprm_conditions', {
        user: req.user,
        active: 'tprm-portfolio',
        cl: await conditionsList.build(lookup, req.user, req.query || {}),
      });
    } catch (err) {
      return next(err);
    }
  });

  app.get('/tprm/conditions.csv', requireAuth, async (req, res, next) => {
    try {
      if (!firmOnly(req, res)) return undefined;
      const table = conditionsList.csvTable(await conditionsList.build(lookup, req.user, req.query || {}));
      res.set('Content-Type', 'text/csv; charset=utf-8');
      res.set('Content-Disposition', 'attachment; filename="conditions.csv"');
      res.set('Cache-Control', 'no-store');
      res.set('X-Content-Type-Options', 'nosniff');
      return res.send(require('../lib/tprm/register-export').csv(table.header, table.rows));
    } catch (err) {
      return next(err);
    }
  });

  app.get('/tprm/review', requireAuth, async (req, res, next) => {
    try {
      if (access.isFirmUser(req.user) && access.firmCan(req.user, 'tp.manage')) {
        res.locals.conditionProofQueue = await conditions.proofQueue(lookup, req.user);
        res.locals.conditionLabels = conditions;
      }
    } catch (err) {
      return next(err);
    }
    return next();
  });

  const portalReady = (req, res) => access.isClientUser(req.user) && res.locals.tpPortalEnabled === true;
  const portalNotFound = (req, res) => res.status(404).render('error', {
    user: req.user, ws: req.workspace, message: 'This page does not exist, or it is not available to your account.',
  });
  const portalActor = (req, res) => ({ user: req.user, perms: res.locals.userPerms, ws: req.workspace });

  async function beforePortalUpload(req, res, next) {
    try {
      if (!portalReady(req, res)) return portalNotFound(req, res);
      req.tprmCondition = await conditions.assertCanSubmit(db, portalActor(req, res), { via: 'portal', conditionId: req.params.cid });
      return next();
    } catch (err) {
      return sendError(req, res, err, next);
    }
  }

  app.post(`${PORTAL}/conditions/:cid/proofs`, requireAuth, requireWorkspace, beforePortalUpload, acceptFiles, async (req, res, next) => {
    const staged = Array.isArray(req.files) ? req.files : [];
    const back = `${recUrl(req.workspace.id, req.tprmCondition.recommendation_id)}#conditions`;
    try {
      const result = await conditions.submitProof(db, portalActor(req, res), { via: 'portal', conditionId: req.params.cid }, staged, req.body);
      await logAction(req.user.id, req.workspace.id, 'tprm_condition_proof_submitted', 'tp_condition', Number(req.params.cid),
        { proof_id: result.proof.id, files: result.proof.files.length }, auditCtx(req));
      return res.redirect(withToast(back, 'Your evidence has been sent to your consultants'));
    } catch (err) {
      removeFiles(staged);
      if (err instanceof TprmError && (err.status === 400 || err.status === 409)) {
        return res.redirect(withToast(back, err.message, 'error'));
      }
      return sendError(req, res, err, next);
    }
  });

  app.get(`${PORTAL}/conditions/files/:fid/download`, requireAuth, requireWorkspace, async (req, res) => {
    if (!portalReady(req, res)) return portalNotFound(req, res);
    const file = await conditions.portalProofFile(db, req.workspace, req.params.fid);
    if (!file) return portalNotFound(req, res);
    const stored = await resolveUploadPath(file.stored_path, req.workspace.firm_id, req.workspace.id);
    if (!stored || !fs.existsSync(stored)) return portalNotFound(req, res);
    res.set('X-Content-Type-Options', 'nosniff');
    return res.download(stored, file.original_name);
  });
}

module.exports = { register: registerRoutes };
