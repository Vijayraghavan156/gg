'use strict';

const { takeFlash, withFlash } = require('../lib/flash');
const fs = require('fs');
const { withToast, auditCtx } = require('../lib/http-helpers');
const access = require('../lib/tprm/access');
const tpSettings = require('../lib/tprm/settings');
const tpRegister = require('../lib/tprm/register');
const tpPlacement = require('../lib/tprm/placement');

const { TprmError } = require('../lib/tprm/errors');

const SWITCH_PERMISSION = tpSettings.SWITCH_PERMISSION;

function notFound(req, res) {
  return res.status(404).render('error', {
    user: req.user,
    ws: req.workspace || null,
    message: 'This third-party risk client does not exist, or it is not available to your account.',
  });
}

function switchForbidden(req, res) {
  return res.status(403).render('error', {
    user: req.user,
    message: 'Only a manager can switch third-party risk on or off for a client.',
  });
}

function register(app, deps) {
  const { db, requireAuth, requireWorkspace, getWorkspace, permissionsFor, listWorkspaces, logAction, resolveUploadPath } = deps;
  const lookup = { db, getWorkspace, permissionsFor, listWorkspaces };

  const format = require('../lib/tprm/format');
  const { ymdInZone } = require('../lib/dates');
  async function pageLocals(req, res) {
    try {
      const wsMatch = req.originalUrl.match(/^\/(?:tprm\/clients|workspaces)\/(\d+)(?:[/?#]|$)/);
      let zone = null;
      if (wsMatch) {
        zone = await db.prepare(`SELECT w.timezone, w.firm_id, f.timezone AS firm_timezone FROM workspaces w
          LEFT JOIN firms f ON f.id = w.firm_id WHERE w.id = ?`).get(Number(wsMatch[1]));
        if (zone && req.user && access.isClientUser(req.user)
          && !(await db.prepare('SELECT 1 FROM workspace_members WHERE workspace_id = ? AND user_id = ?').get(Number(wsMatch[1]), req.user.id))) zone = null;
        if (zone && req.user && access.isFirmUser(req.user) && Number(zone.firm_id) !== Number(req.user.firm_id)) zone = null;
      }
      if (!zone && req.user && access.isClientUser(req.user) && res.locals.clientHomeZone) zone = { timezone: res.locals.clientHomeZone, firm_id: null };
      if (!zone && req.user && req.user.firm_id) {
        zone = { timezone: null, firm_id: req.user.firm_id, firm_timezone: (await db.prepare('SELECT timezone FROM firms WHERE id = ?').get(req.user.firm_id) || {}).timezone };
      }
      res.locals.tpf = format.forZone(format.zoneOf(zone || {}, null), { ymdInZone });
      res.locals.isTprmPage = /^\/tprm(?:[/?#]|$)/.test(req.originalUrl)
        || /^\/workspaces\/\d+\/client-portal\/third-party-risk(?:[/?#]|$)/.test(req.originalUrl);
      if (req.session && req.session.tpNoSigBanner) {
        delete req.session.tpNoSigBanner;
        res.locals.tpNoSignatureNotice = true;
      }
      if (wsMatch && zone && req.user && access.isFirmUser(req.user) && Number(zone.firm_id) === Number(req.user.firm_id)) {
        res.locals.tpHelpClientTpOnly = !(await require('../lib/tprm/settings').hasIsoProgramme(db, Number(wsMatch[1])));
      }
      res.locals.tpAccent = zone && zone.firm_id ? await require('../lib/tprm/letterhead').brandColour(db, zone.firm_id) : null;
      res.locals.tpCurrency = zone && zone.firm_id ? await require('../lib/tprm/register').defaultCurrency(db, zone.firm_id) : null;
      if (req.workspace && req.user && access.isClientUser(req.user) && res.locals.tpPortalEnabled === true
        && /^\/workspaces\/\d+\/client-portal\/third-party-risk(?:[/?#]|$)/.test(req.originalUrl)) {
        res.locals.cvFrame = await require('../lib/tprm/client-portal').shell(db, req.workspace, req.user, { counts: res.locals.cvCounts || null })
          .catch(() => null);
      }
    } catch (_) {
      res.locals.tpf = format.forZone('UTC', { ymdInZone });
    }
  }
  app.use(['/tprm', '/workspaces/:wsId/client-portal/third-party-risk'], (req, res, next) => {
    res.locals.tpLabels = require('../lib/tprm/labels');
    res.locals.canEditGuides = !!(req.user && access.isFirmUser(req.user) && access.firmCan(req.user, 'tp.settings'));
    res.locals.tpf = format.forZone('UTC', { ymdInZone });
    const render = res.render.bind(res);
    res.render = (view, options, callback) => {
      pageLocals(req, res).then(() => render(view, options, callback), err => next(err));
    };
    next();
  });

  const unconfirmed = req => req.body && typeof req.body._tp_confirm_title === 'string' && req.body._tp_confirmed !== '1';
  app.post('/workspaces/:wsId/client-portal/third-party-risk/recommendations/:rid/decision', (req, res, next) => (unconfirmed(req) ? next() : next('route')),
    requireAuth, requireWorkspace, async (req, res, next) => {
      try {
        if (!access.isClientUser(req.user) || res.locals.tpPortalEnabled !== true) return next();
        const page = await decisions.portalRecommendation(db, req.workspace, req.params.rid, req.user);
        if (!page || !page.canDecide) return next();
        const { values, errors } = decisions.validate(req.body, { recommendation: page.recommendation, today: require('../lib/dates').todayFor(req.workspace) });
        if (errors.length) return renderRecommendation(req, res, { errors, values: req.body, status: 400 });
        req.body._tp_confirm_title = `Record "${page.labels[values.outcome]}" as your decision?`;
        return next();
      } catch (err) { return next(err); }
    });

  const scope = require('../lib/tprm/scope');
  const hidden = res => res.status(404).render('error', { user: res.req.user, message: 'This third party does not exist, or it is not available to your account.' });
  app.use('/tprm/clients/:wsId/third-parties/:tpId', requireAuth, async (req, res, next) => {
    try {
      if (!req.user || !/^\d{1,12}$/.test(String(req.params.tpId)) || !/^\d{1,12}$/.test(String(req.params.wsId))) return next();
      if (await scope.canSee(db, req.user, req.params.wsId, req.params.tpId)) return next();
      return hidden(res);
    } catch (err) { return next(err); }
  });
  app.use('/tprm/clients/:wsId/questionnaires-out/:aid', requireAuth, async (req, res, next) => {
    try {
      if (!req.user || !(await scope.restricted(db, req.user))) return next();
      const a = /^\d{1,12}$/.test(String(req.params.aid)) && /^\d{1,12}$/.test(String(req.params.wsId))
        ? await db.prepare('SELECT third_party_id FROM tp_assessments WHERE workspace_id = ? AND id = ?').get(Number(req.params.wsId), Number(req.params.aid)) : null;
      if (a && await scope.canSee(db, req.user, req.params.wsId, a.third_party_id)) return next();
      return hidden(res);
    } catch (err) { return next(err); }
  });

  const confirmFirst = (path, wordsFor) => app.post(path, (req, res, next) => (req.body && req.body._tp_confirmed === '1' ? next('route') : next()),
    requireAuth, async (req, res, next) => {
      try {
        const loaded = await access.loadFirmWorkspace(lookup, req.user, req.params.wsId, { permission: 'tp.manage' });
        if (!loaded) return next();
        const words = await wordsFor({ user: req.user, perms: loaded.perms, ws: loaded.ws }, req);
        if (!words) return next();
        if (!req.body || typeof req.body !== 'object') req.body = {};
        req.body._tp_confirm_title = words.title;
        req.body._tp_confirm_body = words.body;
        req.body._tp_confirm_action = words.action;
        req.body._tp_confirm_tone = 'problem';
        return next();
      } catch (err) {
        if (err instanceof TprmError) return next();
        return next(err);
      }
    });
  confirmFirst('/tprm/clients/:wsId/third-parties/:tpId/merge', (actor, req) => tpRegister.mergeConfirmation(db, actor, req.params.tpId, req.body && req.body.target_id));
  confirmFirst('/tprm/clients/:wsId/third-parties/:tpId/delete', (actor, req) => tpRegister.deleteConfirmation(db, actor, req.params.tpId));
  confirmFirst('/tprm/clients/:wsId/third-parties/:tpId/end-exit', (actor, req) => tpRegister.exitConfirmation(db, actor, req.params.tpId));

  app.use(['/tprm/review', '/tprm/due', '/tprm/settings/rulebooks'], (req, res, next) => {
    if (req.method === 'GET') res.locals.lq = require('../lib/tprm/list-query').from(req.query, req.baseUrl + req.path.replace(/\/$/, ''));
    next();
  });

  app.use(['/tprm', '/workspaces/:wsId/client-portal/third-party-risk'], (req, res, next) => {
    if (req.method !== 'POST' || !req.body || typeof req.body !== 'object') return next();
    if (typeof req.body._tp_confirm_title !== 'string') { delete req.body._tp_confirmed; return next(); }
    const b = req.body;
    if (/-preview$/.test(req.path)) {
      for (const k of Object.keys(b)) if (k.startsWith('_tp_confirm')) delete b[k];
      return next();
    }
    const text = (v, max) => String(v == null ? '' : v).slice(0, max);
    const confirm = {
      title: text(b._tp_confirm_title, 200), body: text(b._tp_confirm_body, 600), action: text(b._tp_confirm_action, 80) || 'Confirm',
      tone: b._tp_confirm_tone === 'problem' ? 'problem' : null,
    };
    const confirmed = b._tp_confirmed === '1';
    for (const k of Object.keys(b)) if (k.startsWith('_tp_confirm')) delete b[k];
    delete b._tp_confirmed;
    if (confirmed) return next();
    const fields = [];
    for (const [name, value] of Object.entries(b)) {
      if (Array.isArray(value)) value.forEach(v => { if (typeof v === 'string') fields.push([name, v]); });
      else if (typeof value === 'string') fields.push([name, value]);
    }
    const ref = String(req.get('Referer') || '');
    let back = req.originalUrl.replace(/\/[^/?#]+(?:\?.*)?$/, '') || '/tprm';
    try { const u = new URL(ref); if (u.host === req.get('host')) back = u.pathname + u.search; } catch (_) {}
    const show = ws => res.status(200).render('tprm_confirm', { user: req.user, ws, confirm: { ...confirm, url: req.originalUrl, fields, back } });
    return requireAuth(req, res, () => {
      if (!access.isClientUser(req.user) || !req.params.wsId) return show(null);
      return Promise.resolve(getWorkspace(req.params.wsId, req.user)).then(ws => show(ws || null), next);
    });
  });

  app.get('/tprm', requireAuth, async (req, res) => {
    if (!access.isFirmUser(req.user) || !access.firmCan(req.user, 'tp.view')) {
      return res.status(403).render('error', {
        user: req.user,
        message: 'Third-party risk is available to consulting-team accounts.',
      });
    }
    const clients = await access.listFirmClients(lookup, req.user);
    res.render('tprm_home', {
      home: await require('../lib/tprm/firm-home').build(lookup, req.user, req.query || {}),
      user: req.user,
      active: 'tprm-portfolio',
      clients: clients.enabled,
      availableClients: access.firmCan(req.user, SWITCH_PERMISSION) ? clients.available : [],
      canSettings: access.firmCan(req.user, 'tp.view'),
    });
  });

  const linksAsked = req => {
    const firmHome = require('../lib/tprm/firm-home');
    const clientId = /^\d{1,12}$/.test(String(req.body.client || '')) ? Number(req.body.client) : null;
    const pageBack = String(req.body.back || '');
    const back = /^\/tprm\/clients\/\d{1,12}\/third-parties\/\d{1,12}(\/assessments\/\d{1,12})?(\?[A-Za-z0-9_=&%.+-]*)?$/.test(pageBack) ? pageBack : firmHome.homeUrl({ clientId }, {});
    const raw = req.body.one ? [req.body.one] : Array.isArray(req.body.links) ? req.body.links : req.body.links ? [req.body.links] : [];
    const picked = [...new Set(raw.map(String).filter(v => /^\d{1,12}:\d{1,12}$/.test(v)))].slice(0, 50).map(v => v.split(':').map(Number));
    return { firmHome, clientId, back, extend: req.body.intent === 'extend', picked };
  };

  app.post('/tprm/links-preview', requireAuth, async (req, res, next) => {
    try {
      if (!access.isFirmUser(req.user) || !access.firmCan(req.user, 'tp.view')) return res.status(403).render('error', { user: req.user, message: 'Third-party risk is available to consulting-team accounts.' });
      const { firmHome, clientId, back, extend, picked } = linksAsked(req);
      if (!picked.length) return res.redirect(withFlash(req, back, 'Tick at least one supplier first.', 'error'));
      const ready = [];
      const why = [];
      const quiet = [];
      for (const [wsId, linkId] of picked) {
        const loaded = await access.loadFirmWorkspace(lookup, req.user, wsId);
        const target = loaded ? await firmHome.linkTarget(db, wsId, linkId) : null;
        if (!target || !(await scope.canSee(db, req.user, wsId, target.third_party_id))) { why.push('one that was not found'); continue; }
        if (!access.can(req.user, loaded.perms, 'tp.manage')) { why.push(`${target.third_party_name}: your role does not allow this`); continue; }
        const actor = { user: req.user, perms: loaded.perms, ws: loaded.ws };
        const name = target.third_party_name;
        if (extend) {
          try {
            const r = await require('../lib/tprm/questionnaires').previewExtend(db, actor, linkId);
            const until = format.forZone(format.zoneOf(loaded.ws)).day(r.expiresAt);
            const item = { key: `${wsId}:${linkId}`, actor, name, until, preview: r.preview };
            if (r.preview) ready.push(item);
            else quiet.push({ ...item, reason: require('../lib/tprm/hand-email').noEmailReason(r.skipped) });
          } catch (err) {
            if (!(err instanceof TprmError)) throw err;
            why.push(`${name}: ${err.message.replace(/\.$/, '')}`);
          }
          continue;
        }
        const r = await require('../lib/tprm/messages').manualReminder(db, { workspaceId: wsId, assessmentId: Number(target.assessment_id),
          questionnaireId: target.q_kind === 'extra' ? Number(target.questionnaire_id) : null, actorId: req.user.id, actorName: req.user.name, preview: true });
        if (r.preview) ready.push({ key: `${wsId}:${linkId}`, actor, name, preview: r.preview });
        else why.push(`${name}: ${r.recipientEmail ? String(r.reason).split(r.recipientEmail).join(r.recipient || 'the recipient') : r.reason}`);
      }
      const all = [...ready, ...quiet];
      if (!all.length) {
        return res.redirect(withFlash(req, back, extend ? `0 links extended by ${require('../lib/tprm/questionnaires').EXTEND_DAYS} days. Not extended: ${why.join('; ')}` : `0 reminders sent. Not sent: ${why.join('; ')}`, 'error'));
      }
      const handEmail = require('../lib/tprm/hand-email');
      const days = require('../lib/tprm/questionnaires').EXTEND_DAYS;
      const n = all.length;
      const fields = { intent: extend ? 'extend' : 'remind', links: all.map(x => x.key), back: String(req.body.back || '') };
      if (clientId) fields.client = String(clientId);
      const notSent = extend
        ? [...(ready.length ? quiet.map(x => `${x.name}: extended to ${x.until}, but ${x.reason}`) : []), ...why.map(w => `Not extended: ${w}`)]
        : why;
      return res.render('tprm_hand_email_preview', {
        user: req.user,
        ...(await handEmail.viewModel(db, (ready[0] || all[0]).actor, {
          preview: ready.length ? ready[0].preview : null, kind: extend ? 'vendor_link_extended' : 'vendor_reminder_7',
          noEmail: [...new Set(quiet.map(x => x.reason))].join('; ') || null,
          thirdParty: null, backHref: back,
          note: extend ? (n === 1 ? `Going ahead extends the link for ${all[0].name} by ${days} days, to ${all[0].until}.`
            : `Going ahead extends ${n} links by ${days} days: ${all.map(x => `${x.name} to ${x.until}`).join('; ')}.`) : null,
          sendLabel: extend
            ? (ready.length ? (n === 1 ? 'Extend link and send email' : `Extend ${n} links and send ${ready.length === 1 ? 'the email' : 'emails'}`) : (n === 1 ? 'Extend link' : `Extend ${n} links`))
            : (n === 1 ? 'Send reminder now' : `Send ${n} reminders now`),
          sendAction: '/tprm/links', fields,
          recipients: ready.map(x => ({ thirdPartyName: x.name, to: handEmail.recipientLine(x.preview.to) })),
          notSent, notSentLabel: extend ? 'Left out' : null,
        })),
      });
    } catch (err) { return next(err); }
  });

  app.post('/tprm/links', requireAuth, async (req, res, next) => {
    try {
      if (!access.isFirmUser(req.user) || !access.firmCan(req.user, 'tp.view')) return res.status(403).render('error', { user: req.user, message: 'Third-party risk is available to consulting-team accounts.' });
      const { firmHome, back, extend, picked } = linksAsked(req);
      if (!picked.length) return res.redirect(withFlash(req, back, 'Tick at least one supplier first.', 'error'));
      const done = [];
      const why = [];
      const counts = new Map();
      for (const [wsId, linkId] of picked) {
        const loaded = await access.loadFirmWorkspace(lookup, req.user, wsId);
        const target = loaded ? await firmHome.linkTarget(db, wsId, linkId) : null;
        if (!target || !(await scope.canSee(db, req.user, wsId, target.third_party_id))) { why.push('one that was not found'); continue; }
        if (!access.can(req.user, loaded.perms, 'tp.manage')) { why.push(`${target.third_party_name}: your role does not allow this`); continue; }
        const actor = { user: req.user, perms: loaded.perms, ws: loaded.ws };
        if (extend) {
          try {
            const r = await require('../lib/tprm/questionnaires').extendLink(db, actor, linkId);
            const until = format.forZone(format.zoneOf(loaded.ws)).day(r.expiresAt);
            done.push(`${target.third_party_name} to ${until}`);
            await logAction(req.user.id, wsId, 'tprm_questionnaire_link_extended', 'tp_vendor_request', linkId,
              { assessment_id: Number(target.assessment_id), days: require('../lib/tprm/questionnaires').EXTEND_DAYS, before: new Date(r.before).toISOString(), after: new Date(r.expiresAt).toISOString() }, auditCtx(req));
          } catch (err) {
            if (!(err instanceof TprmError)) throw err;
            why.push(`${target.third_party_name}: ${err.message.replace(/\.$/, '')}`);
          }
          continue;
        }
        const r = await require('../lib/tprm/messages').manualReminder(db, { workspaceId: wsId, assessmentId: Number(target.assessment_id),
          questionnaireId: target.q_kind === 'extra' ? Number(target.questionnaire_id) : null, actorId: req.user.id, actorName: req.user.name });
        if (r.sent) {
          done.push(`${target.third_party_name} to ${r.recipient || 'the supplier'}`);
          counts.set(wsId, (counts.get(wsId) || 0) + 1);
        } else {
          why.push(`${target.third_party_name}: ${r.recipientEmail ? String(r.reason).split(r.recipientEmail).join(r.recipient || 'the recipient') : r.reason}`);
        }
      }
      for (const [wsId, sent] of counts) {
        await logAction(req.user.id, wsId, 'tprm_bulk_reminders_sent', 'workspace', wsId, { sent, asked: picked.length, source: 'tprm_home' }, auditCtx(req));
      }
      const n = done.length;
      if (!extend && n > 0) await require('../lib/tprm/signatures').maybeFlagMissing(db, req);
      const head = extend ? `${n} link${n === 1 ? '' : 's'} extended by ${require('../lib/tprm/questionnaires').EXTEND_DAYS} days` : `${n} reminder${n === 1 ? '' : 's'} sent`;
      return res.redirect(withFlash(req, back, head + (n ? `: ${done.join('; ')}` : '') + (why.length ? `. Not ${extend ? 'extended' : 'sent'}: ${why.join('; ')}` : ''), n ? undefined : 'error'));
    } catch (err) { return next(err); }
  });

  app.post('/tprm/clients/:wsId/enable', requireAuth, async (req, res) => {
    const loaded = await access.loadFirmWorkspace(lookup, req.user, req.params.wsId, { requireEnabled: false });
    if (!loaded) return notFound(req, res);
    if (!access.can(req.user, loaded.perms, SWITCH_PERMISSION)) return switchForbidden(req, res);
    const { changed } = await tpSettings.switchOn(db, { user: req.user, perms: loaded.perms, ws: loaded.ws });
    if (changed) {
      await logAction(req.user.id, loaded.ws.id, 'tprm_service_enabled', 'workspace', loaded.ws.id,
        { service: 'third_party_risk', enabled: true, source: 'tprm_area' }, auditCtx(req));
    }
    res.redirect(withToast(changed ? `/tprm/clients/${loaded.ws.id}/settings#rulebooks` : `/tprm/clients/${loaded.ws.id}`, changed
      ? 'Third-party risk switched on for this client. Next, tick the rulebooks it is regulated under, below.'
      : 'Third-party risk switched on for this client'));
  });

  app.post('/tprm/clients/:wsId/disable', requireAuth, async (req, res) => {
    const loaded = await access.loadFirmWorkspace(lookup, req.user, req.params.wsId);
    if (!loaded) return notFound(req, res);
    if (!access.can(req.user, loaded.perms, SWITCH_PERMISSION)) return switchForbidden(req, res);
    let result;
    try {
      result = await tpSettings.switchOff(db, { user: req.user, perms: loaded.perms, ws: loaded.ws });
    } catch (err) {
      if (err instanceof TprmError && err.status === 409) {
        return res.redirect(withToast(`/tprm/clients/${loaded.ws.id}/settings`, err.message, 'error'));
      }
      throw err;
    }
    if (result.changed) {
      await logAction(req.user.id, loaded.ws.id, 'tprm_service_disabled', 'workspace', loaded.ws.id,
        { service: 'third_party_risk', enabled: false, source: 'tprm_area' }, auditCtx(req));
    }
    res.redirect(withToast('/tprm', 'Third-party risk switched off for this client'));
  });

  const clientPage = require('../lib/tprm/client-page');
  const clientTab = (view, build) => async (req, res, next) => {
    try {
      const loaded = await access.loadFirmWorkspace(lookup, req.user, req.params.wsId);
      if (!loaded) return notFound(req, res);
      const actor = { user: req.user, perms: loaded.perms, ws: loaded.ws };
      const page = await build(req, actor);
      if (page && page.redirect) return res.redirect(page.redirect);
      return res.render(view, {
        user: req.user, active: 'tprm-portfolio',
        tpClient: { id: loaded.ws.id, name: loaded.ws.brand_display_name || loaded.ws.client_name, sector: loaded.ws.sector || null },
        clientHead: await clientPage.head(lookup, actor, page.base),
        canManage: access.can(req.user, loaded.perms, 'tp.manage'),
        canSettings: access.can(req.user, loaded.perms, 'tp.settings'),
        ...page,
      });
    } catch (err) { return next(err); }
  };

  app.get('/tprm/clients/:wsId', requireAuth, clientTab('tprm_client_home', async (req, actor) => {
    if (String(req.query.view) === 'due' || ['due', 'upcoming', 'not_due'].includes(String(req.query.due))) return { redirect: `/tprm/clients/${actor.ws.id}/reassessments` };
    const reg = await clientPage.register(lookup, actor, req.query);
    const canManage = access.can(req.user, actor.perms, 'tp.manage');
    const requests = require('../lib/tprm/client-requests');
    return {
      base: reg.model, reg, tab: 'parties', exportHref: clientPage.exportUrl(actor.ws.id, reg.filters),
      clientRequestsOpen: await requests.visibleTo(db, req.user, await requests.list(db, actor.ws.id, { open: true })),
      leads: canManage ? await require('../lib/tprm/assessments').leadCandidates(db, actor.ws) : [],
    };
  }));

  app.post('/tprm/clients/:wsId/client-lead', requireAuth, async (req, res, next) => {
    try {
      const loaded = await access.loadFirmWorkspace(lookup, req.user, req.params.wsId);
      if (!loaded) return notFound(req, res);
      if (!access.can(req.user, loaded.perms, 'tp.manage')) return res.status(403).render('error', { user: req.user, message: 'You cannot change the client lead for this client.' });
      const raw = String(req.body.lead_consultant_id || '').trim();
      let leadId = null;
      let leadName = null;
      if (raw) {
        if (!/^\d{1,12}$/.test(raw)) return res.redirect(withToast(`/tprm/clients/${loaded.ws.id}`, 'Choose a valid consultant for the client lead.', 'error'));
        const candidates = await require('../lib/tprm/assessments').leadCandidates(db, loaded.ws);
        const match = candidates.find(c => Number(c.id) === Number(raw));
        if (!match) return res.redirect(withToast(`/tprm/clients/${loaded.ws.id}`, 'That person cannot be set as the client lead for this client.', 'error'));
        leadId = Number(match.id);
        leadName = match.name;
      }
      await clientPage.setClientLead(db, loaded.ws.id, leadId);
      await logAction(req.user.id, loaded.ws.id, 'tprm_client_lead_updated', 'workspace', loaded.ws.id, { lead_consultant_id: leadId, lead_name: leadName }, auditCtx(req));
      return res.redirect(withToast(`/tprm/clients/${loaded.ws.id}`, leadName ? `Client lead set to ${leadName}` : 'Client lead cleared'));
    } catch (err) { return next(err); }
  });

  app.get('/tprm/clients/:wsId/reassessments', requireAuth, clientTab('tprm_client_reassessments', async (req, actor) => {
    const re = await clientPage.reassessments(lookup, actor);
    return { base: re.model, re, tab: 'reassessments' };
  }));

  app.get('/tprm/clients/:wsId/reports', requireAuth, clientTab('tprm_client_reports', async (req, actor) => {
    const rp = await clientPage.reports(lookup, actor);
    return { base: rp.model, rp, tab: 'reports' };
  }));

  const registerExport = require('../lib/tprm/register-export');
  const sendCsv = (res, name, table) => {
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="${name}"`);
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    return res.send(registerExport.csv(table.header, table.rows));
  };

  app.get('/tprm/clients/:wsId/register.csv', requireAuth, async (req, res, next) => {
    try {
      const loaded = await access.loadFirmWorkspace(lookup, req.user, req.params.wsId);
      if (!loaded) return notFound(req, res);
      const actor = { user: req.user, perms: loaded.perms, ws: loaded.ws };
      const table = await registerExport.firmRegister(db, actor, req.query || {}, lookup);
      await logAction(req.user.id, loaded.ws.id, 'tprm_register_exported', 'workspace', loaded.ws.id, { rows: table.rows.length }, auditCtx(req));
      return sendCsv(res, registerExport.fileName('third-parties', loaded.ws.brand_display_name || loaded.ws.client_name, table.today), table);
    } catch (err) { return next(err); }
  });

  const PORTAL = '/workspaces/:wsId/client-portal/third-party-risk';
  const decisions = require('../lib/tprm/decisions');
  const clientView = require('../lib/tprm/client-view');
  app.use(PORTAL, (req, res, next) => {
    const q = req.query || {};
    const key = ['error', 'toast', 'notice'].find(k => typeof q[k] === 'string' && q[k]);
    const flash = !key && req.method === 'GET' ? takeFlash(req, res) : null;
    res.locals.cvNotice = key ? { text: String(q[key]).slice(0, 300), kind: key === 'error' || q.toastKind === 'error' ? 'error' : 'ok' }
      : flash ? { text: flash.message.slice(0, 300), kind: flash.kind === 'error' ? 'error' : 'ok' } : null;
    next();
  });
  const portalNotFound = (req, res) => res.status(404).render('error', {
    user: req.user, ws: req.workspace,
    message: 'This page does not exist, or it is not available to your account.',
  });
  const portalReady = (req, res) => access.isClientUser(req.user) && res.locals.tpPortalEnabled === true;
  const recUrl = (ws, rid) => `/workspaces/${ws.id}/client-portal/third-party-risk/recommendations/${Number(rid)}`;

  const clientPortal = require('../lib/tprm/client-portal');
  const clientCharts = require('../lib/tprm/client-charts');
  const LIST_KEYS = ['tier', 'stage', 'q', 'service', 'owner', 'page', 'use', 'risk'];
  const portalLocals = async (req, extra) => ({
    user: req.user, ws: req.workspace, charts: clientCharts, tp: tpPlacement,
    canRequest: await clientView.canEditDetails(db, req.workspace, req.user),
    requestLabels: require('../lib/tprm/client-requests').STATUS_LABELS,
    requestLabel: require('../lib/tprm/client-requests').statusLabel,
    decisionLabel: decisions.outcomeLabel, cv: clientView, ...extra,
  });

  async function renderOverview(req, res) {
    const ov = await clientPortal.overview(db, req.workspace, { tpf: res.locals.tpf, base: `/workspaces/${req.workspace.id}/client-portal/third-party-risk` });
    res.locals.cvCounts = ov.counts;
    return res.render('tprm_portal_home', await portalLocals(req, { ov, types: clientPortal.TYPES, days: clientPortal.OVERVIEW_DAYS }));
  }
  async function renderThirdParties(req, res) {
    const page = await clientPortal.thirdPartiesPage(db, req.workspace, req.query || {}, req.user);
    res.locals.cvCounts = page.counts;
    const base = `/workspaces/${req.workspace.id}/client-portal/third-party-risk/third-parties`;
    return res.render('tprm_portal_parties', await portalLocals(req, { page, home: page.home, chartsData: clientPortal.thirdPartiesCharts(page.m, base) }));
  }
  async function renderNeedsYou(req, res) {
    const ny = await clientPortal.needsYou(db, req.workspace, req.user);
    res.locals.cvCounts = ny.counts;
    return res.render('tprm_portal_needs', await portalLocals(req, { ny }));
  }
  async function renderComingUp(req, res) {
    const cu = await clientPortal.comingUp(db, req.workspace, req.query || {}, { tpf: res.locals.tpf, self: `/workspaces/${req.workspace.id}/client-portal/third-party-risk/coming-up` });
    res.locals.cvCounts = cu.counts;
    return res.render('tprm_portal_coming', await portalLocals(req, { cu }));
  }
  async function renderFindings(req, res) {
    const base = `/workspaces/${req.workspace.id}/client-portal/third-party-risk`;
    const fp = await clientPortal.findingsPage(db, req.workspace, req.query || {}, { self: `${base}/findings`, base });
    res.locals.cvCounts = fp.counts;
    return res.render('tprm_portal_findings', await portalLocals(req, { fp }));
  }
  async function renderRequests(req, res) {
    const rq = await clientPortal.requestsPage(db, req.workspace, req.query || {});
    res.locals.cvCounts = rq.counts;
    return res.render('tprm_portal_requests', await portalLocals(req, { rq }));
  }

  app.get(PORTAL, requireAuth, requireWorkspace, async (req, res, next) => {
    try {
      if (!portalReady(req, res)) return notFound(req, res);
      const q = req.query || {};
      const tab = String(q.tab || '');
      if (tab === 'waiting') return await renderNeedsYou(req, res);
      if (tab === 'requests') return await renderRequests(req, res);
      if (tab === 'renewals') return await renderComingUp(req, res);
      if (tab === 'all' || tab === 'ended' || LIST_KEYS.some(k => q[k] != null && q[k] !== '')) return await renderThirdParties(req, res);
      return await renderOverview(req, res);
    } catch (err) { return next(err); }
  });

  app.get(`${PORTAL}/third-parties`, requireAuth, requireWorkspace, async (req, res, next) => {
    try {
      if (!portalReady(req, res)) return notFound(req, res);
      return await renderThirdParties(req, res);
    } catch (err) { return next(err); }
  });

  app.get(`${PORTAL}/needs-you`, requireAuth, requireWorkspace, async (req, res, next) => {
    try {
      if (!portalReady(req, res)) return notFound(req, res);
      return await renderNeedsYou(req, res);
    } catch (err) { return next(err); }
  });

  app.get(`${PORTAL}/coming-up`, requireAuth, requireWorkspace, async (req, res, next) => {
    try {
      if (!portalReady(req, res)) return notFound(req, res);
      return await renderComingUp(req, res);
    } catch (err) { return next(err); }
  });

  app.get(`${PORTAL}/findings`, requireAuth, requireWorkspace, async (req, res, next) => {
    try {
      if (!portalReady(req, res)) return notFound(req, res);
      return await renderFindings(req, res);
    } catch (err) { return next(err); }
  });

  app.get(`${PORTAL}/requests`, requireAuth, requireWorkspace, async (req, res, next) => {
    try {
      if (!portalReady(req, res)) return notFound(req, res);
      return await renderRequests(req, res);
    } catch (err) { return next(err); }
  });

  app.get(`${PORTAL}/reports`, requireAuth, requireWorkspace, async (req, res, next) => {
    try {
      if (!portalReady(req, res)) return notFound(req, res);
      const rp = await clientPortal.reports(db, req.workspace, { tpf: res.locals.tpf });
      res.locals.cvCounts = rp.counts;
      return res.render('tprm_portal_reports', await portalLocals(req, { rp }));
    } catch (err) { return next(err); }
  });

  app.get(`${PORTAL}/register.csv`, requireAuth, requireWorkspace, async (req, res, next) => {
    try {
      if (!portalReady(req, res)) return notFound(req, res);
      const table = await registerExport.clientRegister(db, req.workspace, req.query || {}, req.user);
      await logAction(req.user.id, req.workspace.id, 'tprm_client_register_exported', 'workspace', req.workspace.id, { rows: table.rows.length }, auditCtx(req));
      return sendCsv(res, registerExport.fileName('third-parties', req.workspace.brand_display_name || req.workspace.client_name, table.today), table);
    } catch (err) { return next(err); }
  });

  app.get(`${PORTAL}/account`, requireAuth, requireWorkspace, async (req, res, next) => {
    try {
      if (!portalReady(req, res)) return notFound(req, res);
      const clientTeam = require('../lib/client-team');
      const look = await clientPortal.lookAfter(db, req.workspace, req.user);
      res.locals.cvCounts = look.counts;
      res.render('tprm_portal_account', {
        user: req.user, ws: req.workspace,
        team: await clientTeam.team(db, req.workspace),
        isOwner: clientTeam.isOwner(req.user, req.workspace),
        myRole: clientTeam.roleLabel(req.workspace.role),
        inviteRoles: clientTeam.INVITE_ROLES.map(r => ({ value: r, label: clientTeam.roleLabel(r) })),
        activity: await require('../lib/tprm/client-activity').recent(db, req.workspace, req.user),
        lookAfter: look, charts: clientCharts, timeZone: require('../lib/dates').workspaceTimeZone(req.workspace),
      });
    } catch (err) { return next(err); }
  });

  app.post(`${PORTAL}/findings/:fid/comments`, requireAuth, requireWorkspace, async (req, res, next) => {
    try {
      if (!portalReady(req, res)) return notFound(req, res);
      const base = `/workspaces/${req.workspace.id}/client-portal/third-party-risk`;
      let result;
      try {
        result = await require('../lib/tprm/finding-comments').clientAdd(db, req.workspace, req.user, req.params.fid, req.body || {});
      } catch (err) {
        if (err instanceof TprmError && err.status === 404) return portalNotFound(req, res);
        if (err instanceof TprmError && (err.status === 400 || err.status === 409)) {
          const tp = Number(req.body && req.body.third_party_id);
          return res.redirect(withToast(Number.isSafeInteger(tp) && tp > 0 ? `${base}/third-parties/${tp}?tab=issues` : base, err.message, 'error'));
        }
        throw err;
      }
      await logAction(req.user.id, req.workspace.id, 'tprm_finding_client_comment', 'tp_finding', result.findingId, {}, auditCtx(req));
      await require('../lib/tprm/messages').clientFindingComment(db, { workspaceId: req.workspace.id, assessmentId: result.assessmentId, commentId: result.id });
      return res.redirect(withToast(`${base}/third-parties/${result.thirdPartyId}?tab=issues#issue-${result.findingId}`, 'Comment added'));
    } catch (err) { return next(err); }
  });

  app.post(`${PORTAL}/issues/:iid/comments`, requireAuth, requireWorkspace, async (req, res, next) => {
    try {
      if (!portalReady(req, res)) return notFound(req, res);
      const base = `/workspaces/${req.workspace.id}/client-portal/third-party-risk`;
      let result;
      try {
        result = await require('../lib/tprm/issues').clientComment(db, req.workspace, req.user, req.params.iid, req.body || {});
      } catch (err) {
        if (err instanceof TprmError && err.status === 404) return portalNotFound(req, res);
        if (err instanceof TprmError && (err.status === 400 || err.status === 409)) {
          const tp = Number(req.body && req.body.third_party_id);
          const back = Number.isSafeInteger(tp) && tp > 0 ? `${base}/third-parties/${tp}?tab=issues` : base;
          return res.redirect(withToast(back, err.message, 'error'));
        }
        throw err;
      }
      await logAction(req.user.id, req.workspace.id, 'tprm_issue_client_comment', 'tp_issue', result.issueId, {}, auditCtx(req));
      await require('../lib/tprm/messages').clientCommented(db, { workspaceId: req.workspace.id, assessmentId: result.assessmentId, issueId: result.issueId });
      return res.redirect(withToast(`${base}/third-parties/${result.thirdPartyId}?tab=issues#issue-${result.findingId}`, 'Comment added'));
    } catch (err) { return next(err); }
  });

  const PARTY_TABS = Object.freeze(['overview', 'scoping', 'reviews', 'issues', 'conditions', 'questionnaires', 'documents', 'contracts']);
  const PARTY_ALIASES = Object.freeze({ findings: 'issues', history: 'reviews' });
  async function renderPortalParty(req, res, party, { tab = 'overview', reassessForm = null, status = 200 } = {}) {
    const canEdit = await clientView.canEditDetails(db, req.workspace, req.user);
    const reassess = await require('../lib/tprm/client-requests').reassessmentState(db, req.workspace, party.thirdParty);
    const extras = await clientPortal.partyExtras(db, req.workspace, party);
    const tracking = tab === 'conditions' && party.latest
      ? await require('../lib/tprm/conditions').portalTracking(db, req.workspace, party.latest.recommendation_id, req.user) : null;
    const team = await require('../lib/client-team').team(db, req.workspace);
    const q = req.query || {};
    const cfilter = { owner: ['client', 'vendor'].includes(String(q.cowner)) ? String(q.cowner) : '',
      status: clientPortal.CONDITION_STATES.some(x => x.key === String(q.cstatus)) ? String(q.cstatus) : '' };
    return res.status(status).render('tprm_portal_party', { user: req.user, ws: req.workspace, party, tab, tp: tpPlacement, canEdit, reassess, reassessForm,
      clientPeople: canEdit ? await tpRegister.clientPeople(db, req.workspace.id) : [], editing: q.edit === 'details' && canEdit,
      extras, tracking, consultants: team.consultants, charts: clientCharts, cp: clientPortal, cfilter,
      conditionSummary: clientPortal.conditionsSummary(party.liveConditions, party.today, cfilter) });
  }

  app.get(`${PORTAL}/third-parties/:tid/history.csv`, requireAuth, requireWorkspace, async (req, res, next) => {
    try {
      if (!portalReady(req, res)) return notFound(req, res);
      const ref = await clientView.thirdPartyRef(db, req.workspace, req.params.tid);
      if (!ref) return portalNotFound(req, res);
      const historyLib = require('../lib/tprm/history');
      const rows = await historyLib.clientHistory(db, req.workspace, ref.id, { limit: 2000 });
      const fmt = format.forZone(format.zoneOf(req.workspace), { ymdInZone });
      await logAction(req.user.id, req.workspace.id, 'tprm_client_history_exported', 'tp_third_party', ref.id, { rows: rows.length }, auditCtx(req));
      const slug = String(ref.name || 'third-party').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'third-party';
      res.set('Content-Type', 'text/csv; charset=utf-8');
      res.set('Content-Disposition', `attachment; filename="${slug}-history-${fmt.today}.csv"`);
      res.set('Cache-Control', 'no-store');
      res.set('X-Content-Type-Options', 'nosniff');
      return res.send(historyLib.clientHistoryCsv(rows, fmt));
    } catch (err) { return next(err); }
  });

  app.get(`${PORTAL}/third-parties/:tid`, requireAuth, requireWorkspace, async (req, res, next) => {
    try {
      if (!portalReady(req, res)) return notFound(req, res);
      const party = await clientView.thirdParty(db, req.workspace, req.params.tid);
      if (!party) return portalNotFound(req, res);
      const asked = PARTY_ALIASES[String(req.query.tab)] || String(req.query.tab);
      const tab = PARTY_TABS.includes(asked) ? asked : 'overview';
      return await renderPortalParty(req, res, party, { tab });
    } catch (err) { return next(err); }
  });

  app.get(`${PORTAL}/third-parties/:tid/documents/:did/download`, requireAuth, requireWorkspace, async (req, res, next) => {
    try {
      if (!portalReady(req, res)) return notFound(req, res);
      const party = await clientView.thirdPartyRef(db, req.workspace, req.params.tid);
      if (!party) return portalNotFound(req, res);
      const file = await require('../lib/tprm/party-documents').clientFile(db, req.workspace, party.id, req.params.did);
      if (!file) return portalNotFound(req, res);
      const target = await resolveUploadPath(file.stored_path, req.workspace.firm_id, req.workspace.id);
      if (!target || !fs.existsSync(target)) return portalNotFound(req, res);
      await logAction(req.user.id, req.workspace.id, 'tprm_client_download_party_document', 'tp_party_document', Number(file.id),
        { third_party_id: Number(party.id) }, auditCtx(req));
      res.set('X-Content-Type-Options', 'nosniff');
      return res.download(target, file.original_name);
    } catch (err) { return next(err); }
  });

  const clientRequests = require('../lib/tprm/client-requests');
  async function renderRequestForm(req, res, { values = {}, errors = [], status = 200, check = false } = {}) {
    const model = await clientRequests.modelFor(db, req.workspace);
    return res.status(status).render('tprm_portal_request', {
      user: req.user, ws: req.workspace, values, errors, charts: clientCharts,
      likely: check ? clientPortal.likelyCriticality(model, values.answers) : null,
      questions: clientRequests.questionsOf(model).map(require('../lib/tprm/client-wording').question), people: await tpRegister.clientPeople(db, req.workspace.id),
    });
  }

  app.get(`${PORTAL}/requests/new`, requireAuth, requireWorkspace, async (req, res, next) => {
    try {
      if (!portalReady(req, res)) return notFound(req, res);
      if (!(await clientView.canEditDetails(db, req.workspace, req.user))) {
        return res.redirect(withToast(`/workspaces/${req.workspace.id}/client-portal/third-party-risk/requests`, 'Your role does not allow requesting a new third party.', 'error'));
      }
      return await renderRequestForm(req, res, { values: { owner_user_id: String(req.user.id) } });
    } catch (err) { return next(err); }
  });

  app.post(`${PORTAL}/requests/check`, requireAuth, requireWorkspace, async (req, res, next) => {
    try {
      if (!portalReady(req, res)) return notFound(req, res);
      if (!(await clientView.canEditDetails(db, req.workspace, req.user))) {
        return res.redirect(withToast(`/workspaces/${req.workspace.id}/client-portal/third-party-risk/requests`, 'Your role does not allow requesting a new third party.', 'error'));
      }
      return await renderRequestForm(req, res, { values: req.body || {}, check: true });
    } catch (err) { return next(err); }
  });

  app.post(`${PORTAL}/requests`, requireAuth, requireWorkspace, async (req, res, next) => {
    try {
      if (!portalReady(req, res)) return notFound(req, res);
      const back = `/workspaces/${req.workspace.id}/client-portal/third-party-risk/requests`;
      if (!(await clientView.canEditDetails(db, req.workspace, req.user))) return res.redirect(withToast(back, 'Your role does not allow requesting a new third party.', 'error'));
      try {
        const r = await clientRequests.submit(db, req.workspace, req.user, req.body || {});
        await logAction(req.user.id, req.workspace.id, 'tprm_client_request_submitted', 'tp_client_request', r.id, {}, auditCtx(req));
        await require('../lib/tprm/messages').clientRequested(db, { workspaceId: req.workspace.id, requestId: r.id });
        return res.redirect(withToast(back, `Request for ${r.name} sent to your consultants`));
      } catch (err) {
        if (err instanceof TprmError && (err.status === 400 || err.status === 409)) return await renderRequestForm(req, res, { values: req.body || {}, errors: err.errors || [err.message], status: err.status });
        throw err;
      }
    } catch (err) { return next(err); }
  });

  app.post(`${PORTAL}/third-parties/:tid/reassessment-requests`, requireAuth, requireWorkspace, async (req, res, next) => {
    try {
      if (!portalReady(req, res)) return notFound(req, res);
      const base = `/workspaces/${req.workspace.id}/client-portal/third-party-risk`;
      const party = await clientView.thirdPartyRef(db, req.workspace, req.params.tid);
      if (!party) return portalNotFound(req, res);
      const back = `${base}/third-parties/${party.id}#reassess`;
      if (!(await clientView.canEditDetails(db, req.workspace, req.user))) {
        return res.status(403).render('error', { user: req.user, ws: req.workspace, message: 'Your role does not allow asking for a reassessment.' });
      }
      try {
        const r = await clientRequests.requestReassessment(db, req.workspace, req.user, party.id, req.body || {});
        await logAction(req.user.id, req.workspace.id, 'tprm_client_reassessment_requested', 'tp_client_request', r.id, { third_party_id: r.thirdPartyId }, auditCtx(req));
        await require('../lib/tprm/messages').clientRequested(db, { workspaceId: req.workspace.id, requestId: r.id });
        return res.redirect(withToast(`${base}/requests/${r.id}`, `Your consultants have been asked to ${r.firstAssessment ? 'assess' : 'reassess'} ${r.name}`));
      } catch (err) {
        if (err instanceof TprmError && err.status === 404) return portalNotFound(req, res);
        if (err instanceof TprmError && err.status === 409 && err.requestId) return res.redirect(withToast(`${base}/requests/${err.requestId}`, err.message, 'error'));
        if (err instanceof TprmError && err.status === 400) {
          const full = await clientView.thirdParty(db, req.workspace, party.id);
          if (!full) return portalNotFound(req, res);
          const body = req.body || {};
          const values = { reason: String(body.reason == null ? '' : body.reason).slice(0, 2000), preferred_date: String(body.preferred_date == null ? '' : body.preferred_date).slice(0, 10) };
          return renderPortalParty(req, res, full, { reassessForm: { values, errors: err.errors || [err.message] }, status: 400 });
        }
        if (err instanceof TprmError && err.status === 409) return res.redirect(withToast(back, err.message, 'error'));
        throw err;
      }
    } catch (err) { return next(err); }
  });

  app.get(`${PORTAL}/requests/:rid`, requireAuth, requireWorkspace, async (req, res, next) => {
    try {
      if (!portalReady(req, res)) return notFound(req, res);
      let request;
      try {
        request = await clientRequests.forClient(db, req.workspace, req.params.rid);
      } catch (err) {
        if (err instanceof TprmError && err.status === 404) return portalNotFound(req, res);
        throw err;
      }
      return res.render('tprm_portal_request_view', {
        user: req.user, ws: req.workspace, request, requestLabels: clientRequests.STATUS_LABELS, requestLabel: clientRequests.statusLabel,
        canWithdraw: request.status === 'submitted' && await clientView.canEditDetails(db, req.workspace, req.user),
      });
    } catch (err) { return next(err); }
  });

  app.post(`${PORTAL}/requests/:rid/withdraw`, requireAuth, requireWorkspace, async (req, res, next) => {
    try {
      if (!portalReady(req, res)) return notFound(req, res);
      const back = `/workspaces/${req.workspace.id}/client-portal/third-party-risk/requests`;
      if (!(await clientView.canEditDetails(db, req.workspace, req.user))) return res.redirect(withToast(back, 'Your role does not allow this.', 'error'));
      try {
        await clientRequests.withdraw(db, req.workspace, req.user, req.params.rid, req.body || {});
        await logAction(req.user.id, req.workspace.id, 'tprm_client_request_withdrawn', 'tp_client_request', Number(req.params.rid) || 0, {}, auditCtx(req));
        return res.redirect(withToast(back, 'Request withdrawn'));
      } catch (err) {
        if (err instanceof TprmError && err.status === 404) return portalNotFound(req, res);
        if (err instanceof TprmError && err.status === 409) return res.redirect(withToast(back, err.message, 'error'));
        throw err;
      }
    } catch (err) { return next(err); }
  });

  app.post(`${PORTAL}/third-parties/:tid/details`, requireAuth, requireWorkspace, async (req, res, next) => {
    try {
      if (!portalReady(req, res)) return notFound(req, res);
      const base = `/workspaces/${req.workspace.id}/client-portal/third-party-risk/third-parties/${Number(req.params.tid) || 0}`;
      if (!(await clientView.canEditDetails(db, req.workspace, req.user))) {
        return res.redirect(withToast(base, 'Your role does not allow changing these details.', 'error'));
      }
      try {
        const r = await tpRegister.setClientDetails(db, req.workspace, req.user, req.params.tid, req.body || {});
        if (!r.unchanged) await logAction(req.user.id, req.workspace.id, 'tprm_client_details_changed', 'tp_third_party', r.thirdPartyId, {}, auditCtx(req));
        return res.redirect(withToast(base, r.unchanged ? 'No changes to save' : 'Details saved'));
      } catch (err) {
        if (err instanceof TprmError && err.status === 404) return portalNotFound(req, res);
        if (err instanceof TprmError && (err.status === 400 || err.status === 409)) return res.redirect(withToast(`${base}?edit=details`, err.message, 'error'));
        throw err;
      }
    } catch (err) { return next(err); }
  });

  app.get(`${PORTAL}/concentration`, requireAuth, requireWorkspace, async (req, res) => {
    if (!portalReady(req, res)) return notFound(req, res);
    const concentration = require('../lib/tprm/concentration');
    const summary = await concentration.forPortal(db, { user: req.user, perms: res.locals.userPerms, ws: req.workspace });
    if (!summary) return portalNotFound(req, res);
    res.render('tprm_portal_concentration', {
      user: req.user, ws: req.workspace, active: 'client-portal', portalView: 'third-party-risk', summary, C: concentration,
    });
  });

  async function renderRecommendation(req, res, { errors = [], values = {}, status = 200 } = {}) {
    const page = await decisions.portalRecommendation(db, req.workspace, req.params.rid, req.user);
    if (!page) return portalNotFound(req, res);
    return res.status(status).render('tprm_portal_recommendation', {
      user: req.user,
      ws: req.workspace,
      charts: clientCharts,
      menu: await clientPortal.partyMenu(db, req.workspace, page.thirdParty.id, `/workspaces/${req.workspace.id}/client-portal/third-party-risk`),
      active: 'client-portal',
      portalView: 'third-party-risk',
      page, errors, values,
      tp: tpPlacement,
      rec: require('../lib/tprm/recommendations'),
      at: require('../lib/tprm/assessments'),
      fd: require('../lib/tprm/findings'),
      D: decisions,
    });
  }

  app.get(`${PORTAL}/recommendations/:rid`, requireAuth, requireWorkspace, async (req, res) => {
    if (!portalReady(req, res)) return notFound(req, res);
    return renderRecommendation(req, res);
  });

  app.post(`${PORTAL}/recommendations/:rid/decision`, requireAuth, requireWorkspace, async (req, res, next) => {
    if (!access.isClientUser(req.user)) {
      return res.status(403).render('error', {
        user: req.user,
        message: 'Firm users, managers included, cannot record a client decision. Only the client decision owner named on the assessment records it, in the client portal.',
      });
    }
    if (!portalReady(req, res)) return notFound(req, res);
    const actor = { user: req.user, perms: res.locals.userPerms, ws: req.workspace };
    try {
      const result = await decisions.recordDecision(db, actor, req.params.rid, req.body);
      await require('../lib/tprm/messages').clientDecided(db, { workspaceId: req.workspace.id, assessmentId: Number(result.decision.assessment_id), decisionId: result.decision.id });
      await require('../lib/tprm/own-email-send').onEvent(db, 'client_decided', { workspaceId: req.workspace.id, assessmentId: Number(result.decision.assessment_id), itemId: result.decision.id });
      await logAction(req.user.id, req.workspace.id, 'tprm_client_decision_recorded', 'tp_recommendation', Number(req.params.rid),
        { outcome: result.decision.outcome, diverges: result.decision.diverges }, auditCtx(req));
      const message = result.decision.outcome === decisions.MORE_INFORMATION
        ? 'Your request for more information has been sent to your consultants'
        : 'Your decision has been recorded';
      return res.redirect(withToast(recUrl(req.workspace, req.params.rid), message));
    } catch (err) {
      if (err instanceof TprmError && err.status === 400) {
        return renderRecommendation(req, res, { errors: err.errors || [err.message], values: req.body, status: 400 });
      }
      if (err instanceof TprmError) {
        return res.status(err.status).render('error', { user: req.user, ws: req.workspace, message: err.message });
      }
      return next(err);
    }
  });

  app.get(`${PORTAL}/recommendations/:rid/evidence/:eid/download`, requireAuth, requireWorkspace, async (req, res) => {
    if (!portalReady(req, res)) return notFound(req, res);
    const file = await decisions.portalEvidenceFile(db, req.workspace, req.params.rid, req.params.eid);
    if (!file) return portalNotFound(req, res);
    const target = await resolveUploadPath(file.stored_path, req.workspace.firm_id, req.workspace.id);
    if (!target || !fs.existsSync(target)) return portalNotFound(req, res);
    await logAction(req.user.id, req.workspace.id, 'tprm_client_download_released_evidence', 'tp_evidence', Number(file.id),
      { recommendation_id: Number(req.params.rid) }, auditCtx(req));
    res.set('X-Content-Type-Options', 'nosniff');
    return res.download(target, file.original_name);
  });
}

module.exports = { register, SWITCH_PERMISSION };
