'use strict';

const welcomeMessage = require('../lib/tprm/welcome');
const vendorPortal = require('../lib/tprm/vendor-portal');
const { withFlash } = require('../lib/flash');
const { withToast, auditCtx } = require('../lib/http-helpers');
const access = require('../lib/tprm/access');
const register = require('../lib/tprm/register');
const assessments = require('../lib/tprm/assessments');
const tpImport = require('../lib/tprm/import');
const clientSettings = require('../lib/tprm/client-settings');
const tpSettings = require('../lib/tprm/settings');
const clientBrand = require('../lib/tprm/client-brand');
const placement = require('../lib/tprm/placement');
const vendorPeople = require('../lib/tprm/vendor-people');
const team = require('../lib/tprm/team');
const { TprmError } = require('../lib/tprm/errors');

const NOT_FOUND = 'This third-party risk client does not exist, or it is not available to your account.';

function clientView(ws) {
  return { id: ws.id, name: ws.brand_display_name || ws.client_name, sector: ws.sector || null };
}

function registerRoutes(app, deps) {
  const { db, requireAuth, getWorkspace, permissionsFor, listWorkspaces, logAction, csvUpload, tabularUpload, logoUpload } = deps;
  const importUpload = tabularUpload || csvUpload;
  const acceptImportFile = (req, res, next) => (req.is('multipart/form-data') ? importUpload.single('file')(req, res, next) : next());
  const lookup = { db, getWorkspace, permissionsFor, listWorkspaces };
  const base = actor => `/tprm/clients/${actor.ws.id}`;
  const headOf = actor => require('../lib/tprm/client-page').head(lookup, actor);

  function renderPage(req, res, view, actor, locals = {}, status = 200) {
    return res.status(status).render(view, {
      user: req.user,
      active: 'tprm-portfolio',
      tpClient: clientView(actor.ws),
      tp: placement,
      canManage: access.can(req.user, actor.perms, 'tp.manage'),
      canSettings: access.can(req.user, actor.perms, 'tp.settings'),
      ...locals,
    });
  }

  function fail(req, res, err) {
    if (!(err instanceof TprmError)) throw err;
    const message = err.status === 404 ? (err.message || NOT_FOUND) : err.message;
    return res.status(err.status).render('error', { user: req.user, message });
  }

  function handler(fn, { permission = 'tp.view' } = {}) {
    return async (req, res, next) => {
      try {
        const loaded = await access.loadFirmWorkspace(lookup, req.user, req.params.wsId);
        if (!loaded) return res.status(404).render('error', { user: req.user, message: NOT_FOUND });
        const actor = { user: req.user, perms: loaded.perms, ws: loaded.ws };
        if (permission !== 'tp.view' && !access.can(req.user, actor.perms, permission)) {
          return res.status(403).render('error', {
            user: req.user,
            message: permission === 'tp.settings'
              ? 'Only a manager can change third-party risk settings for this client.'
              : 'Your role does not allow changes to this client\'s third parties.',
          });
        }
        return await fn(req, res, actor);
      } catch (err) {
        if (err instanceof TprmError) return fail(req, res, err);
        return next(err);
      }
    };
  }

  async function renderThirdPartyForm(req, res, actor, { thirdParty = null, values = {}, errors = [], duplicates = [], status = 200 }) {
    const settings = await clientSettings.get(db, actor.ws.id);
    if (!thirdParty) {
      const model = await require('../lib/tprm/criticality').getActiveModel(db, Number(actor.ws.firm_id));
      const known = await register.listThirdParties(db, actor, { status: 'all' });
      return renderPage(req, res, 'tprm_third_party_add', actor, {
        values, duplicates, errors: errors.map(register.addFormMessage),
        labels: Object.keys(settings.label_tier_map || {}),
        scopingCount: model && Array.isArray(model.questions) ? model.questions.length : 0,
        canStart: !!model,
        knownNames: known.rows.map(r => ({ id: Number(r.id), name: r.name })),
        formAction: `${base(actor)}/third-parties`,
      }, status);
    }
    const canManageRecord = register.canDeleteOrMerge(actor, thirdParty);
    const hasReviews = await register.hasAssessments(db, actor.ws.id, thirdParty.id);
    const others = canManageRecord ? await register.mergeCandidates(db, actor, thirdParty.id) : [];
    return renderPage(req, res, 'tprm_third_party_form', actor, {
      thirdParty, values, errors, duplicates,
      labels: Object.keys(settings.label_tier_map || {}),
      clientPeople: await register.clientPeople(db, actor.ws.id),
      canDeleteRecord: canManageRecord && !hasReviews,
      canMergeRecord: canManageRecord && others.length > 0,
      hasReviews,
      mergeTargets: others,
      formAction: thirdParty ? `${base(actor)}/third-parties/${thirdParty.id}` : `${base(actor)}/third-parties`,
    }, status);
  }

  async function saveThirdParty(req, res, actor, thirdParty) {
    const confirmDuplicate = req.body.confirm_duplicate === '1';
    const firstService = !thirdParty && req.body.first_service === '1' ? req.body : null;
    try {
      const result = thirdParty
        ? await register.updateThirdParty(db, actor, thirdParty.id, req.body, { confirmDuplicate })
        : await register.createThirdParty(db, actor, req.body, { confirmDuplicate, firstService });
      if (result.needsConfirmation) {
        return await renderThirdPartyForm(req, res, actor, { thirdParty, values: req.body, duplicates: result.duplicates, status: 200 });
      }
      const saved = result.thirdParty;
      const added = result.service ? 'Third party and its first service added' : 'Third party added';
      if (!thirdParty && req.body.start_review === '1') {
        try {
          await assessments.start(db, actor, saved.id);
          return res.redirect(withToast(`${base(actor)}/third-parties/${saved.id}?tab=scoping`, `${added}, and its review started`));
        } catch (err) {
          if (!(err instanceof TprmError)) throw err;
          return res.redirect(withToast(`${base(actor)}/third-parties/${saved.id}`, `${added}. The review did not start: ${err.message}`, 'warn'));
        }
      }
      const message = thirdParty
        ? (result.unchanged ? 'No changes to save' : result.cancelledAssessment ? 'Third party marked exited and its open assessment cancelled' : 'Third party updated')
        : (result.duplicates.length ? `${added}. Another third party has the same name; check it is not a duplicate` : added);
      return res.redirect(withToast(`${base(actor)}/third-parties/${saved.id}`, message,
        !thirdParty && result.duplicates.length ? 'warn' : undefined));
    } catch (err) {
      if (err instanceof TprmError && err.status === 400) {
        return await renderThirdPartyForm(req, res, actor, { thirdParty, values: req.body, errors: err.errors || [err.message], status: 400 });
      }
      throw err;
    }
  }

  app.get('/tprm/clients/:wsId/third-parties/new', requireAuth, handler(async (req, res, actor) =>
    renderThirdPartyForm(req, res, actor, { values: { status: 'proposed' } }), { permission: 'tp.manage' }));

  app.post('/tprm/clients/:wsId/third-parties', requireAuth, handler(async (req, res, actor) =>
    saveThirdParty(req, res, actor, null), { permission: 'tp.manage' }));

  const supplierPage = require('./tprm-supplier-page').renderer({ db, lookup });
  async function renderThirdParty(req, res, actor, thirdParty, extra = {}, status = 200) {
    const aid = await require('../lib/tprm/supplier-page').pickAssessment(db, actor.ws.id, thirdParty.id);
    const assessment = aid ? await assessments.getAssessment(db, actor, thirdParty.id, aid) : null;
    return supplierPage.render(req, res, actor, thirdParty, assessment, { status, extra });
  }

  app.post('/tprm/clients/:wsId/third-parties/:tpId/end-exit', requireAuth, handler(async (req, res, actor) => {
    const thirdParty = await register.getThirdParty(db, actor, req.params.tpId);
    const result = await register.completeExit(db, actor, thirdParty.id, req.body || {});
    await logAction(req.user.id, actor.ws.id, 'tprm_third_party_exit_completed', 'tp_third_party', thirdParty.id,
      { exit_date: result.thirdParty.exit_date }, auditCtx(req));
    return res.redirect(withToast(`${base(actor)}/third-parties/${thirdParty.id}`,
      result.unchanged ? 'Already marked ended' : 'Third party marked ended'));
  }, { permission: 'tp.manage' }));

  app.post('/tprm/clients/:wsId/third-parties/:tpId/delete', requireAuth, handler(async (req, res, actor) => {
    try {
      const result = await register.deleteThirdParty(db, actor, req.params.tpId, req.body || {});
      await logAction(req.user.id, actor.ws.id, 'tprm_third_party_deleted', 'tp_third_party', result.deleted.id,
        { name: result.deleted.name }, auditCtx(req));
      return res.redirect(withToast(base(actor), `Deleted ${result.deleted.name}`));
    } catch (err) {
      if (err instanceof TprmError && (err.status === 400 || err.status === 409)) {
        return res.redirect(withToast(`${base(actor)}/third-parties/${Number(req.params.tpId)}/edit`, err.message, 'error'));
      }
      throw err;
    }
  }, { permission: 'tp.manage' }));

  app.post('/tprm/clients/:wsId/third-parties/:tpId/merge', requireAuth, handler(async (req, res, actor) => {
    try {
      const result = await register.mergeThirdParties(db, actor, req.params.tpId, req.body && req.body.target_id, req.body || {});
      await logAction(req.user.id, actor.ws.id, 'tprm_third_party_merged', 'tp_third_party', result.target.id,
        { merged_from_id: result.source.id, merged_from_name: result.source.name, moved: result.moved }, auditCtx(req));
      const identical = result.moved.identical_services || 0;
      return res.redirect(withToast(`${base(actor)}/third-parties/${result.target.id}`,
        `Merged ${result.labels.source} into ${result.labels.target}${identical ? `. ${identical} identical service${identical === 1 ? ' was' : 's were'} not copied` : ''}`));
    } catch (err) {
      if (err instanceof TprmError && (err.status === 400 || err.status === 409)) {
        return res.redirect(withToast(`${base(actor)}/third-parties/${Number(req.params.tpId)}/edit`, err.message, 'error'));
      }
      throw err;
    }
  }, { permission: 'tp.manage' }));

  app.post('/tprm/clients/:wsId/third-parties/:tpId/team', requireAuth, handler(async (req, res, actor) => {
    const thirdParty = await register.getThirdParty(db, actor, req.params.tpId);
    try {
      const result = await team.set(db, actor, thirdParty.id, req.body);
      return res.redirect(withToast(`${base(actor)}/third-parties/${thirdParty.id}#team`, result.unchanged ? 'Nothing changed' : 'Team saved'));
    } catch (err) {
      if (err instanceof TprmError && err.status === 400) {
        return renderThirdParty(req, res, actor, thirdParty, { teamPanel: { errors: err.errors || [err.message], open: true } }, 400);
      }
      throw err;
    }
  }, { permission: 'tp.manage' }));

  const backOf = (req, actor) => {
    const b = String((req.body && req.body.back) || '');
    return new RegExp(`^/tprm/clients/${Number(actor.ws.id)}(\\?[A-Za-z0-9_=&%.+-]*)?$`).test(b) ? b : base(actor);
  };

  app.post('/tprm/clients/:wsId/third-parties/bulk-start', requireAuth, handler(async (req, res, actor) => {
    const raw = req.body && req.body.ids;
    const ids = [...new Set((Array.isArray(raw) ? raw : raw ? [raw] : []).map(Number).filter(n => Number.isSafeInteger(n) && n > 0))].slice(0, 50);
    if (!ids.length) return res.redirect(withToast(backOf(req, actor), 'Tick at least one third party first.', 'error'));
    let started = 0;
    const skipped = [];
    for (const id of ids) {
      try {
        const tp = await register.getThirdParty(db, actor, id);
        await assessments.start(db, actor, tp.id);
        started += 1;
      } catch (err) {
        if (!(err instanceof TprmError)) throw err;
        skipped.push(err.status === 404 ? 'one that was not found' : err.message.replace(/\.$/, ''));
      }
    }
    if (started) await logAction(req.user.id, actor.ws.id, 'tprm_bulk_assessments_started', 'workspace', actor.ws.id, { started, asked: ids.length }, auditCtx(req));
    const msg = `${started} assessment${started === 1 ? '' : 's'} started` + (skipped.length ? `. ${skipped.length} not started: ${[...new Set(skipped)].join('; ')}` : '');
    return res.redirect(withToast(backOf(req, actor), msg, started ? undefined : 'error'));
  }, { permission: 'tp.manage' }));

  const bulkIds = req => [...new Set((Array.isArray(req.body.ids) ? req.body.ids : req.body.ids ? [req.body.ids] : []).map(Number).filter(n => Number.isSafeInteger(n) && n > 0))].slice(0, 50);
  const openAssessmentOf = async (actor, tpId) => assessments.openAssessment(db, actor.ws.id, tpId);

  app.post('/tprm/clients/:wsId/third-parties/bulk-remind-preview', requireAuth, handler(async (req, res, actor) => {
    const ids = bulkIds(req);
    if (!ids.length) return res.redirect(withToast(backOf(req, actor), 'Tick at least one third party first.', 'error'));
    const ready = [];
    const why = [];
    for (const id of ids) {
      try {
        const tp = await register.getThirdParty(db, actor, id);
        const open = await openAssessmentOf(actor, tp.id);
        if (!open) { why.push(`${tp.name}: no review open`); continue; }
        const r = await require('../lib/tprm/messages').manualReminder(db, { workspaceId: actor.ws.id, assessmentId: Number(open.id), actorId: req.user.id, actorName: req.user.name, preview: true });
        if (r.preview) ready.push({ id: Number(tp.id), thirdParty: tp, preview: r.preview });
        else why.push(`${tp.name}: ${r.recipientEmail ? String(r.reason).split(r.recipientEmail).join(r.recipient || 'the recipient') : r.reason}`);
      } catch (err) {
        if (!(err instanceof TprmError)) throw err;
        why.push('one that was not found');
      }
    }
    if (!ready.length) return res.redirect(withFlash(req, backOf(req, actor), `0 reminders sent. Not sent: ${why.join('; ')}`, 'error'));
    const handEmail = require('../lib/tprm/hand-email');
    return res.render('tprm_hand_email_preview', {
      user: req.user,
      ...(await handEmail.viewModel(db, actor, {
        preview: ready[0].preview, thirdParty: null, backHref: backOf(req, actor),
        sendLabel: ready.length === 1 ? 'Send reminder now' : `Send ${ready.length} reminders now`,
        sendAction: `/tprm/clients/${actor.ws.id}/third-parties/bulk-remind`,
        fields: { back: backOf(req, actor), ids: ready.map(x => x.id) },
        recipients: ready.map(x => ({ thirdPartyName: x.thirdParty.name, to: handEmail.recipientLine(x.preview.to) })),
        notSent: why,
      })),
    });
  }, { permission: 'tp.manage' }));

  app.post('/tprm/clients/:wsId/third-parties/bulk-remind', requireAuth, handler(async (req, res, actor) => {
    const ids = bulkIds(req);
    if (!ids.length) return res.redirect(withToast(backOf(req, actor), 'Tick at least one third party first.', 'error'));
    let sent = 0;
    const why = [];
    const went = [];
    for (const id of ids) {
      try {
        const tp = await register.getThirdParty(db, actor, id);
        const open = await openAssessmentOf(actor, tp.id);
        if (!open) { why.push(`${tp.name}: no review open`); continue; }
        const r = await require('../lib/tprm/messages').manualReminder(db, { workspaceId: actor.ws.id, assessmentId: Number(open.id), actorId: req.user.id, actorName: req.user.name });
        if (r.sent) { sent += 1; went.push(`${tp.name} to ${r.recipient || 'the third party'}`); } else why.push(`${tp.name}: ${r.recipientEmail ? String(r.reason).split(r.recipientEmail).join(r.recipient || 'the recipient') : r.reason}`);
      } catch (err) {
        if (!(err instanceof TprmError)) throw err;
        why.push('one that was not found');
      }
    }
    if (sent) {
      await logAction(req.user.id, actor.ws.id, 'tprm_bulk_reminders_sent', 'workspace', actor.ws.id, { sent, asked: ids.length }, auditCtx(req));
      await require('../lib/tprm/signatures').maybeFlagMissing(db, req);
    }
    return res.redirect(withFlash(req, backOf(req, actor), `${sent} reminder${sent === 1 ? '' : 's'} sent` + (went.length ? `: ${went.join('; ')}` : '') + (why.length ? `. Not sent: ${why.join('; ')}` : ''), sent ? undefined : 'error'));
  }, { permission: 'tp.manage' }));

  app.post('/tprm/clients/:wsId/third-parties/bulk-lead', requireAuth, handler(async (req, res, actor) => {
    const ids = bulkIds(req);
    if (!ids.length) return res.redirect(withToast(backOf(req, actor), 'Tick at least one third party first.', 'error'));
    if (!req.body.lead) return res.redirect(withToast(backOf(req, actor), 'Choose the new lead first.', 'error'));
    let changed = 0;
    const why = [];
    for (const id of ids) {
      try {
        const tp = await register.getThirdParty(db, actor, id);
        const open = await openAssessmentOf(actor, tp.id);
        if (!open) { why.push(`${tp.name}: no review open`); continue; }
        const r = await assessments.setLead(db, actor, Number(open.id), req.body.lead);
        if (r.changed) changed += 1;
      } catch (err) {
        if (!(err instanceof TprmError)) throw err;
        if (err.status === 400) return res.redirect(withToast(backOf(req, actor), err.message, 'error'));
        why.push(err.status === 404 ? 'one that was not found' : err.message.replace(/\.$/, ''));
      }
    }
    if (changed) await logAction(req.user.id, actor.ws.id, 'tprm_bulk_lead_changed', 'workspace', actor.ws.id, { changed, lead: Number(req.body.lead) }, auditCtx(req));
    return res.redirect(withToast(backOf(req, actor), `Lead changed on ${changed} review${changed === 1 ? '' : 's'}` + (why.length ? `. Not changed: ${why.join('; ')}` : '')));
  }, { permission: 'tp.manage' }));

  const clientRequests = require('../lib/tprm/client-requests');
  async function renderRequest(req, res, actor, extra = {}, status = 200) {
    const request = await clientRequests.withAnswerLabels(db, actor.ws, await clientRequests.getForFirm(db, actor, req.params.rid));
    return renderPage(req, res, 'tprm_client_request', actor, { request, labels: request.kind === 'reassessment' ? clientRequests.REASSESS_FIRM_STATUS_LABELS : clientRequests.FIRM_STATUS_LABELS,
      errors: [], duplicates: [], canManage: access.can(actor.user, actor.perms, 'tp.manage'), ...extra }, status);
  }

  app.get('/tprm/clients/:wsId/requests/:rid', requireAuth, handler(async (req, res, actor) => renderRequest(req, res, actor)));

  app.post('/tprm/clients/:wsId/requests/:rid/accept', requireAuth, handler(async (req, res, actor) => {
    try {
      const r = await clientRequests.accept(db, actor, req.params.rid, req.body);
      if (r.needsConfirmation) return renderRequest(req, res, actor, { duplicates: r.duplicates });
      await logAction(req.user.id, actor.ws.id, 'tprm_client_request_accepted', 'tp_client_request', Number(req.params.rid) || 0,
        { third_party_id: r.thirdPartyId, ...(r.assessmentId ? { assessment_id: r.assessmentId, kind: r.kind } : {}) }, auditCtx(req));
      if (r.kind === 'reassessment') {
        return res.redirect(withToast(`${base(actor)}/third-parties/${r.thirdPartyId}/assessments/${r.assessmentId}`, `${r.typeLabel || 'Reassessment'} started from the client's request`));
      }
      return res.redirect(withToast(`${base(actor)}/third-parties/${r.thirdPartyId}`, 'Added from the client\'s request. Start the assessment: the scoping starts from the client\'s answers.'));
    } catch (err) {
      if (err instanceof TprmError && (err.status === 400 || err.status === 409)) return renderRequest(req, res, actor, { errors: err.errors || [err.message] }, err.status);
      throw err;
    }
  }, { permission: 'tp.manage' }));

  app.post('/tprm/clients/:wsId/requests/:rid/decline', requireAuth, handler(async (req, res, actor) => {
    try {
      await clientRequests.decline(db, actor, req.params.rid, req.body);
      await logAction(req.user.id, actor.ws.id, 'tprm_client_request_declined', 'tp_client_request', Number(req.params.rid) || 0, {}, auditCtx(req));
      return res.redirect(withToast(base(actor), 'Request declined. The client sees your reason.'));
    } catch (err) {
      if (err instanceof TprmError && (err.status === 400 || err.status === 409)) return renderRequest(req, res, actor, { errors: err.errors || [err.message], declineValue: req.body.reason }, err.status);
      throw err;
    }
  }, { permission: 'tp.manage' }));

  app.get('/tprm/clients/:wsId/third-parties/:tpId', requireAuth, handler(async (req, res, actor) => {
    const thirdParty = await register.getThirdParty(db, actor, req.params.tpId);
    return renderThirdParty(req, res, actor, thirdParty);
  }));

  const ownPage = require('../lib/tprm/own-email-page');
  const ownSend = require('../lib/tprm/own-email-send');
  const sendBase = (actor, thirdParty) => `${base(actor)}/third-parties/${thirdParty.id}/emails`;

  app.get('/tprm/clients/:wsId/third-parties/:tpId/emails', requireAuth, handler(async (req, res, actor) => {
    const thirdParty = await register.getThirdParty(db, actor, req.params.tpId);
    const chosen = /^\d{1,12}$/.test(String(req.query.email || '')) ? Number(req.query.email) : null;
    const model = await ownPage.handModel(db, req.user, actor.ws, thirdParty.id, { chosen });
    return res.render('tprm_party_send_email', { user: req.user, active: 'tprm-portfolio', ...model, tpHref: `${base(actor)}/third-parties/${thirdParty.id}`,
      sendHref: sendBase(actor, thirdParty), tpClient: { id: actor.ws.id, name: actor.ws.brand_display_name || actor.ws.client_name }, chosen });
  }, { permission: 'tp.manage' }));

  app.get('/tprm/clients/:wsId/third-parties/:tpId/emails/:eid/preview', requireAuth, handler(async (req, res, actor) => {
    const thirdParty = await register.getThirdParty(db, actor, req.params.tpId);
    const m = /^\d{1,12}$/.test(String(req.params.eid)) ? await ownPage.handPreview(db, req.user, actor.ws, thirdParty.id, Number(req.params.eid)) : null;
    if (!m) return res.status(404).end();
    res.set('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:");
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Cache-Control', 'no-store');
    return res.type('text/html; charset=utf-8').end(Buffer.from(m.html, 'utf8'));
  }, { permission: 'tp.manage' }));

  app.post('/tprm/clients/:wsId/third-parties/:tpId/emails/:eid/send', requireAuth, handler(async (req, res, actor) => {
    const thirdParty = await register.getThirdParty(db, actor, req.params.tpId);
    const back = sendBase(actor, thirdParty);
    if (!/^\d{1,12}$/.test(String(req.params.eid))) return res.redirect(withToast(back, 'This email does not exist.', 'error'));
    const r = await ownSend.handSend(db, { user: req.user, workspaceId: actor.ws.id, thirdPartyId: thirdParty.id, ownId: Number(req.params.eid) });
    await logAction(req.user.id, actor.ws.id, 'tprm_own_email_sent_by_hand', 'tp_third_party', thirdParty.id, { email: Number(req.params.eid), sent: !!r.sent }, auditCtx(req));
    if (!r.sent) return res.redirect(withToast(`${back}?email=${Number(req.params.eid)}`, `Not sent: ${r.reason}.`, 'error'));
    await require('../lib/tprm/signatures').maybeFlagMissing(db, req);
    return res.redirect(withToast(`${base(actor)}/third-parties/${thirdParty.id}?tab=history`, `Sent to ${r.to.join(', ')}, and recorded in the history`));
  }, { permission: 'tp.manage' }));

  const peopleBack = (actor, thirdParty) => `${base(actor)}/third-parties/${thirdParty.id}?tab=people#people`;

  app.post('/tprm/clients/:wsId/third-parties/:tpId/people', requireAuth, handler(async (req, res, actor) => {
    const thirdParty = await register.getThirdParty(db, actor, req.params.tpId);
    try {
      const person = await vendorPeople.firmAdd(db, actor, thirdParty.id, req.body);
      return res.redirect(withFlash(req, peopleBack(actor, thirdParty), `${person.name} added${person.role === 'main' ? ' as the main contact' : ''}`));
    } catch (err) {
      if (err instanceof TprmError && (err.status === 400 || err.status === 409)) {
        return renderThirdParty(req, res, actor, thirdParty, { tab: 'people', peoplePanel: { errors: err.errors || [err.message], values: req.body } }, 400);
      }
      throw err;
    }
  }, { permission: 'tp.manage' }));

  app.post('/tprm/clients/:wsId/third-parties/:tpId/people/:pid', requireAuth, handler(async (req, res, actor) => {
    const thirdParty = await register.getThirdParty(db, actor, req.params.tpId);
    try {
      const person = await vendorPeople.firmUpdate(db, actor, thirdParty.id, req.params.pid, req.body);
      return res.redirect(withFlash(req, peopleBack(actor, thirdParty), `${person.name} updated${person.emailChanged ? '. Links sent to their old address no longer open.' : ''}`));
    } catch (err) {
      if (err instanceof TprmError && err.status === 400) {
        return renderThirdParty(req, res, actor, thirdParty, { tab: 'people', peoplePanel: { editErrors: { [String(req.params.pid)]: { errors: err.errors || [err.message], values: req.body } } } }, 400);
      }
      if (err instanceof TprmError && err.status === 409) return res.redirect(withToast(peopleBack(actor, thirdParty), err.message, 'error'));
      throw err;
    }
  }, { permission: 'tp.manage' }));

  for (const [verb, fn, done] of [['remove', 'firmRemove', p => `${p.name} removed. Links sent to them no longer open, and they can no longer sign in.`], ['main', 'firmMakeMain', p => `${p.name} is now the main contact`]]) {
    app.post(`/tprm/clients/:wsId/third-parties/:tpId/people/:pid/${verb}`, requireAuth, handler(async (req, res, actor) => {
      const thirdParty = await register.getThirdParty(db, actor, req.params.tpId);
      try {
        const person = await vendorPeople[fn](db, actor, thirdParty.id, req.params.pid);
        return res.redirect(withFlash(req, peopleBack(actor, thirdParty), done(person)));
      } catch (err) {
        if (err instanceof TprmError && (err.status === 409 || err.status === 404)) return res.redirect(withToast(peopleBack(actor, thirdParty), err.message, 'error'));
        throw err;
      }
    }, { permission: 'tp.manage' }));
  }

  app.get('/tprm/clients/:wsId/third-parties/:tpId/edit', requireAuth, handler(async (req, res, actor) => {
    const thirdParty = await register.getThirdParty(db, actor, req.params.tpId);
    return renderThirdPartyForm(req, res, actor, { thirdParty, values: thirdParty });
  }, { permission: 'tp.manage' }));

  app.post('/tprm/clients/:wsId/third-parties/:tpId', requireAuth, handler(async (req, res, actor) => {
    const thirdParty = await register.getThirdParty(db, actor, req.params.tpId);
    return saveThirdParty(req, res, actor, thirdParty);
  }, { permission: 'tp.manage' }));

  app.post('/tprm/clients/:wsId/third-parties/:tpId/services', requireAuth, handler(async (req, res, actor) => {
    const thirdParty = await register.getThirdParty(db, actor, req.params.tpId);
    try {
      await register.addService(db, actor, thirdParty.id, req.body);
    } catch (err) {
      if (!(err instanceof TprmError) || err.status !== 400) throw err;
      return renderThirdParty(req, res, actor, thirdParty, { serviceErrors: err.errors || [err.message], serviceValues: req.body }, 400);
    }
    return res.redirect(withToast(`${base(actor)}/third-parties/${thirdParty.id}#services`, 'Service added'));
  }, { permission: 'tp.manage' }));

  async function renderServiceForm(req, res, actor, thirdParty, service, values, errors = [], status = 200) {
    return renderPage(req, res, 'tprm_service_form', actor, { thirdParty, service, values, errors }, status);
  }

  app.get('/tprm/clients/:wsId/third-parties/:tpId/services/:sid/edit', requireAuth, handler(async (req, res, actor) => {
    const thirdParty = await register.getThirdParty(db, actor, req.params.tpId);
    const service = await register.getService(db, actor, thirdParty.id, req.params.sid);
    return renderServiceForm(req, res, actor, thirdParty, service, service);
  }, { permission: 'tp.manage' }));

  app.post('/tprm/clients/:wsId/third-parties/:tpId/services/:sid', requireAuth, handler(async (req, res, actor) => {
    const thirdParty = await register.getThirdParty(db, actor, req.params.tpId);
    const service = await register.getService(db, actor, thirdParty.id, req.params.sid);
    try {
      await register.updateService(db, actor, thirdParty.id, service.id, req.body);
    } catch (err) {
      if (!(err instanceof TprmError) || err.status !== 400) throw err;
      return renderServiceForm(req, res, actor, thirdParty, service, req.body, err.errors || [err.message], 400);
    }
    return res.redirect(withToast(`${base(actor)}/third-parties/${thirdParty.id}#services`, 'Service updated'));
  }, { permission: 'tp.manage' }));

  app.post('/tprm/clients/:wsId/third-parties/:tpId/services/:sid/remove', requireAuth, handler(async (req, res, actor) => {
    const thirdParty = await register.getThirdParty(db, actor, req.params.tpId);
    await register.removeService(db, actor, thirdParty.id, req.params.sid, req.body);
    return res.redirect(withToast(`${base(actor)}/third-parties/${thirdParty.id}#services`, 'Service removed'));
  }, { permission: 'tp.manage' }));

  async function logoView(actor) {
    const current = await clientBrand.currentLogo(db, actor.ws.id);
    if (!current) return null;
    const tone = require('../lib/tprm/logo-tone').toneOn(current.bytes, current.mime, '#ffffff');
    return { source: current.source, name: current.name, size: current.size, uri: current.uri, updatedAt: current.updatedAt, updatedBy: current.updatedBy,
      hardOnWhite: tone.verdict === 'poor' };
  }

  async function renderSettings(req, res, actor, { values = null, errors = [], status = 200, logoErrors = [], welcomeInput = null, welcomeErrors = [] } = {}) {
    const settings = await clientSettings.get(db, actor.ws.id);
    const welcome = await welcomeMessage.forClient(db, actor.ws);
    const welcomeValues = { client: actor.ws.brand_display_name || actor.ws.client_name, firm: (await vendorPortal.firmBrand(db, actor.ws.firm_id)).name };
    const labels = values
      ? (Array.isArray(values.label) ? values.label : [values.label || '']).map((label, i) => ({
        label, tier: (Array.isArray(values.tier) ? values.tier : [values.tier || ''])[i] || '' }))
      : Object.entries(settings.label_tier_map).map(([label, tier]) => ({ label, tier }));
    return renderPage(req, res, 'tprm_settings', actor, {
      clientHead: await headOf(actor), tab: 'settings',
      rulebooksTicked: await require('../lib/tprm/rulebooks').currentForClient(db, actor.ws.id),
      settings, labels, errors,
      intervalValues: values || settings,
      rowVersion: values ? values.row_version : settings.row_version,
      defaults: (await clientSettings.intervals(db, actor.ws, settings)).firm,
      thirdPartyCount: await tpSettings.thirdPartyCount(db, actor.ws.id),
      hasIsoProgramme: await tpSettings.hasIsoProgramme(db, actor.ws.id),
      clientLogo: await logoView(actor),
      clientName: actor.ws.brand_display_name || actor.ws.client_name,
      logoErrors,
      welcome,
      welcomeMax: welcomeMessage.MAX,
      welcomeValues,
      welcomeMode: welcomeInput ? (welcomeInput.welcome_mode === 'own' ? 'own' : 'default') : (welcome.own.text ? 'own' : 'default'),
      welcomeText: welcomeInput ? String(welcomeInput.supplier_welcome || '') : (welcome.own.text || ''),
      welcomeErrors,
      welcomePreview: welcomeMessage.render(welcome.text, welcomeValues),
      firmWelcomePreview: welcomeMessage.render(welcome.firm.text, welcomeValues),
    }, status);
  }

  const clientLogoField = logoUpload ? logoUpload.single('logo') : (req, res, next) => next();
  function acceptClientLogo(req, res, next) {
    clientLogoField(req, res, err => {
      if (!err) return next();
      if (typeof err.code === 'string' && err.code.startsWith('LIMIT_')) {
        req.logoUploadError = err.code === 'LIMIT_FILE_SIZE' ? 'The logo must be 1 MB or smaller.' : 'The upload could not be read. Choose the file again.';
        return next();
      }
      return next(err);
    });
  }

  app.post('/tprm/clients/:wsId/settings/logo', requireAuth, acceptClientLogo, handler(async (req, res, actor) => {
    if (req.logoUploadError) return renderSettings(req, res, actor, { status: 400, logoErrors: [req.logoUploadError] });
    const remove = ['1', 'on', 'true'].includes(String((req.body && req.body.remove_logo) || '').toLowerCase());
    let result;
    try {
      result = await clientBrand.saveLogo(db, { workspaceId: actor.ws.id, userId: req.user.id, file: req.file || null, remove: !req.file && remove });
    } catch (err) {
      if (err instanceof TprmError && err.status === 400) return renderSettings(req, res, actor, { status: 400, logoErrors: err.errors || [err.message] });
      throw err;
    }
    if (result.changed) {
      await logAction(req.user.id, actor.ws.id, 'tprm_client_logo_changed', 'workspace', actor.ws.id,
        { action: result.action, name: result.name || null, sha256: result.sha256 || null, before_sha256: result.before || null }, auditCtx(req));
    }
    const message = !result.changed ? 'No changes to the logo' : result.action === 'removed' ? 'Logo removed' : 'Logo saved';
    return res.redirect(withToast(`${base(actor)}/settings`, message));
  }, { permission: 'tp.settings' }));

  app.post('/tprm/clients/:wsId/settings/welcome', requireAuth, handler(async (req, res, actor) => {
    let result;
    try {
      result = await welcomeMessage.saveClient(db, actor, req.body || {});
    } catch (err) {
      if (err instanceof TprmError && (err.status === 400 || err.status === 409)) {
        return renderSettings(req, res, actor, { status: err.status, welcomeInput: req.body || {}, welcomeErrors: err.errors || [err.message] });
      }
      throw err;
    }
    if (result.changed) {
      await logAction(req.user.id, actor.ws.id, 'tprm_client_welcome_changed', 'workspace', actor.ws.id,
        { action: result.text ? (result.before ? 'changed' : 'own_message') : 'firm_default', length: result.text ? result.text.length : 0 }, auditCtx(req));
    }
    const message = !result.changed ? 'No changes to the welcome message' : result.text ? 'Welcome message saved for this client' : 'This client now uses the firm\'s welcome message';
    return res.redirect(withToast(`${base(actor)}/settings#welcome`, message));
  }, { permission: 'tp.settings' }));

  app.get('/tprm/clients/:wsId/settings', requireAuth, handler(async (req, res, actor) =>
    renderSettings(req, res, actor), { permission: 'tp.settings' }));

  app.post('/tprm/clients/:wsId/settings', requireAuth, handler(async (req, res, actor) => {
    let result;
    try {
      result = await clientSettings.update(db, actor, req.body);
    } catch (err) {
      if (err instanceof TprmError && err.status === 400) {
        return renderSettings(req, res, actor, { values: req.body, errors: err.errors || [err.message], status: 400 });
      }
      throw err;
    }
    if (result.changed) {
      await logAction(req.user.id, actor.ws.id, 'tprm_client_settings_updated', 'workspace', actor.ws.id,
        { before: result.before, after: result.after, recalculated: result.recalculated }, auditCtx(req));
    }
    const n = result.recalculated || 0;
    const message = !result.changed ? 'No changes to save'
      : `Settings saved · ${n} third part${n === 1 ? 'y' : 'ies'} not yet assessed ${n === 1 ? 'has' : 'have'} a new criticality or due date`;
    return res.redirect(withToast(`${base(actor)}/settings`, message));
  }, { permission: 'tp.settings' }));

  app.get('/tprm/clients/:wsId/import', requireAuth, handler(async (req, res, actor) =>
    renderPage(req, res, 'tprm_import', actor, { mode: 'upload', columns: tpImport.COLUMNS, groups: tpImport.COLUMN_GROUPS, maxRows: tpImport.MAX_ROWS, clientHead: await headOf(actor), tab: 'import' }),
  { permission: 'tp.manage' }));

  app.get('/tprm/clients/:wsId/import/template', requireAuth, handler(async (req, res) => {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="third_parties_template.csv"');
    return res.send(tpImport.template());
  }, { permission: 'tp.manage' }));

  app.post('/tprm/clients/:wsId/import/preview', requireAuth, acceptImportFile, handler(async (req, res, actor) => {
    const hasFile = !!(req.file && req.file.buffer);
    const hasEncoded = !hasFile && typeof (req.body && req.body.csv_b64) === 'string' && req.body.csv_b64.length > 0;
    if (!hasFile && !hasEncoded) {
      return renderPage(req, res, 'tprm_import', actor, {
        mode: 'upload', columns: tpImport.COLUMNS, groups: tpImport.COLUMN_GROUPS, maxRows: tpImport.MAX_ROWS, uploadError: 'Choose a CSV or Excel (.xlsx) file to preview.',
        clientHead: await headOf(actor), tab: 'import',
      }, 400);
    }
    const filename = hasFile ? (req.file.originalname || 'upload.csv') : String((req.body && req.body.filename) || 'upload.csv').slice(0, 200);
    const rawInput = hasFile ? req.file.buffer : tpImport.decodeText(req.body.csv_b64);
    try {
      const result = await tpImport.preview(db, actor, rawInput, filename, req.body || {});
      return renderPage(req, res, 'tprm_import', actor, {
        mode: 'preview', columns: tpImport.COLUMNS, groups: tpImport.COLUMN_GROUPS, maxRows: tpImport.MAX_ROWS, filename, ...result,
        clientHead: await headOf(actor), tab: 'import',
      }, result.analysis.ok || result.alreadyImported ? 200 : 422);
    } catch (err) {
      if (err instanceof TprmError && err.status === 400) {
        return renderPage(req, res, 'tprm_import', actor, {
          mode: 'upload', columns: tpImport.COLUMNS, groups: tpImport.COLUMN_GROUPS, maxRows: tpImport.MAX_ROWS, uploadError: err.message,
          clientHead: await headOf(actor), tab: 'import',
        }, 400);
      }
      throw err;
    }
  }, { permission: 'tp.manage' }));

  app.post('/tprm/clients/:wsId/import/commit', requireAuth, handler(async (req, res, actor) => {
    const csv = req.body.csv_b64 != null ? tpImport.decodeText(req.body.csv_b64) : req.body.csv;
    const result = await tpImport.commit(db, actor, req.body.batch_id, csv);
    if (result.alreadyImported) {
      return res.redirect(withToast(base(actor), 'This file was already imported; nothing more was added', 'warn'));
    }
    await logAction(req.user.id, actor.ws.id, 'tprm_third_parties_imported', 'workspace', actor.ws.id,
      { batch_id: result.batchId, count: result.imported, updated: result.updated || 0, services: result.services || 0 }, auditCtx(req));
    const parts = [];
    if (result.imported) parts.push(`Imported ${result.imported} third part${result.imported === 1 ? 'y' : 'ies'}`);
    if (result.updated) parts.push(`updated ${result.updated} existing`);
    const withServices = result.services ? `, ${result.services} with a first service` : '';
    const msg = (parts.length ? parts.join(' and ') : 'Nothing imported') + withServices;
    return res.redirect(withToast(base(actor), msg));
  }, { permission: 'tp.manage' }));
}

module.exports = { register: registerRoutes };
