'use strict';

const { withToast, auditCtx } = require('../lib/http-helpers');
const access = require('../lib/tprm/access');
const criticality = require('../lib/tprm/criticality');
const aiReview = require('../lib/tprm/ai-review');
const { TprmError } = require('../lib/tprm/errors');

const BASE = '/tprm/settings/criticality';

function register(app, deps) {
  const { db, requireAuth, logAction, xlsxUpload, upload, resolveUploadPath } = deps;

  const forbidden = (req, res) => res.status(403).render('error', {
    user: req.user,
    message: 'The criticality model can be changed by managers only.',
  });
  const notFound = (req, res) => res.status(404).render('error', {
    user: req.user,
    message: 'This criticality model version does not exist, or it is not available to your account.',
  });

  const requireSettings = (req, res, next) => {
    if (!access.isFirmUser(req.user) || !access.firmCan(req.user, criticality.SETTINGS_PERMISSION) || !req.user.firm_id) {
      return forbidden(req, res);
    }
    next();
  };

  const firmId = req => Number(req.user.firm_id);
  const versionUrl = model => `${BASE}/versions/${model.id}`;
  const audit = (req, action, model, details = {}) => logAction(req.user.id, null, action, 'criticality_model', model.id,
    { version: model.version, ...details }, auditCtx(req));

  function handleDomainError(req, res, err) {
    if (!(err instanceof criticality.CriticalityError)) throw err;
    if (err.code === 'forbidden') { forbidden(req, res); return true; }
    if (err.code === 'not_found') { notFound(req, res); return true; }
    if (err.code === 'not_draft') { res.redirect(withToast(versionUrl(err.model), err.message, 'error')); return true; }
    return false;
  }

  async function renderVersion(req, res, model, { status = 200, form = null, errors = [], notice = null, focus = null } = {}) {
    const active = await criticality.getActiveModel(db, firmId(req));
    res.status(status).render('tprm_settings_criticality_version', {
      user: req.user,
      active: 'tprm-portfolio',
      model,
      form: form || model,
      errors,
      notice,
      focus,
      activeVersion: active,
      tiers: criticality.TIERS,
      limits: criticality.LIMITS,
      intervalRange: { min: criticality.INTERVAL_MIN, max: criticality.INTERVAL_MAX },
    });
  }

  app.get(BASE, requireAuth, async (req, res) => {
    if (!access.isFirmUser(req.user) || !req.user.firm_id || !access.firmCan(req.user, 'tp.view')) return forbidden(req, res);
    const canEdit = access.firmCan(req.user, criticality.SETTINGS_PERMISSION);
    const versions = canEdit ? await criticality.listVersions(db, firmId(req)) : [];
    res.render('tprm_settings_criticality', {
      user: req.user,
      active: 'tprm-portfolio',
      canEdit,
      activeVersion: canEdit ? (versions.find(v => v.status === 'active') || null) : await criticality.getActiveModel(db, firmId(req)),
      draft: canEdit ? (versions.find(v => v.status === 'draft') || null) : null,
      versions,
      tiers: criticality.TIERS,
    });
  });

  app.post(`${BASE}/drafts`, requireAuth, requireSettings, async (req, res) => {
    try {
      const { model, created, basedOn } = await criticality.createDraft(db, req.user);
      if (created) await audit(req, 'tprm_criticality_draft_created', model, { based_on_version: basedOn });
      res.redirect(withToast(versionUrl(model), created
        ? `Draft version ${model.version} created from the active version`
        : `Version ${model.version} is already in draft`));
    } catch (err) {
      if (!handleDomainError(req, res, err)) throw err;
    }
  });

  app.get(`${BASE}/versions/:id`, requireAuth, requireSettings, async (req, res) => {
    const model = await criticality.getVersion(db, firmId(req), req.params.id);
    if (!model) return notFound(req, res);
    await renderVersion(req, res, model);
  });

  app.post(`${BASE}/versions/:id`, requireAuth, requireSettings, async (req, res) => {
    const model = await criticality.getVersion(db, firmId(req), req.params.id);
    if (!model) return notFound(req, res);
    if (model.status !== 'draft') {
      return res.redirect(withToast(versionUrl(model), `Version ${model.version} is ${model.status}; only a draft can be changed.`, 'error'));
    }
    const posted = criticality.modelFromForm(req.body);
    const op = typeof req.body.op === 'string' ? req.body.op : 'save';
    const edit = criticality.applyEdit(posted, op);
    const form = { ...model, questions: edit.model.questions, intervals: edit.model.intervals };
    if (edit.error) return renderVersion(req, res, model, { status: 400, form, errors: [edit.error], focus: edit.focus });
    try {
      const saved = await criticality.saveDraft(db, req.user, model.id, { ...edit.model, rowVersion: req.body.row_version });
      await audit(req, 'tprm_criticality_draft_saved', saved, { op: op.split(':')[0] });
      if (op === 'review') return res.redirect(withToast(`${versionUrl(saved)}/activate`, 'Draft saved'));
      const anchor = Number.isInteger(edit.focus) ? `#question-${edit.focus + 1}` : '';
      res.redirect(withToast(versionUrl(saved) + anchor, 'Draft saved'));
    } catch (err) {
      if (handleDomainError(req, res, err)) return;
      if (err.code === 'invalid') return renderVersion(req, res, model, { status: 400, form, errors: err.errors, focus: edit.focus });
      if (err.code === 'stale') return renderVersion(req, res, err.model, { status: 409, errors: [err.message] });
      throw err;
    }
  });

  app.get(`${BASE}/versions/:id/activate`, requireAuth, requireSettings, async (req, res) => {
    const model = await criticality.getVersion(db, firmId(req), req.params.id);
    if (!model) return notFound(req, res);
    if (model.status !== 'draft') return res.redirect(versionUrl(model));
    const activeVersion = await criticality.getActiveModel(db, firmId(req));
    res.render('tprm_settings_criticality_activate', {
      user: req.user,
      active: 'tprm-portfolio',
      model,
      activeVersion,
      errors: criticality.validateModel(model),
      changes: criticality.describeChanges(activeVersion, model),
      tiers: criticality.TIERS,
    });
  });

  app.post(`${BASE}/versions/:id/activate`, requireAuth, requireSettings, async (req, res) => {
    try {
      const { model, retired } = await criticality.activateDraft(db, req.user, req.params.id, { rowVersion: req.body.row_version });
      await audit(req, 'tprm_criticality_version_activated', model, { retired_version: retired ? retired.version : null });
      res.redirect(withToast(BASE, `Version ${model.version} is now active${retired ? `; version ${retired.version} is retired` : ''}`));
    } catch (err) {
      if (handleDomainError(req, res, err)) return;
      if (err.code === 'invalid' || err.code === 'stale') {
        return res.redirect(withToast(`${versionUrl(err.model)}/activate`, err.code === 'stale' ? err.message : 'Fix the problems listed before activating', 'error'));
      }
      throw err;
    }
  });

  app.post(`${BASE}/versions/:id/discard`, requireAuth, requireSettings, async (req, res) => {
    try {
      const draft = await criticality.discardDraft(db, req.user, req.params.id, { rowVersion: req.body.row_version });
      await audit(req, 'tprm_criticality_draft_discarded', draft);
      res.redirect(withToast(BASE, `Draft version ${draft.version} discarded`));
    } catch (err) {
      if (handleDomainError(req, res, err)) return;
      if (err.code === 'stale') return res.redirect(withToast(versionUrl(err.model), err.message, 'error'));
      throw err;
    }
  });

  const AI_BASE = '/tprm/settings/ai-review';
  const aiForbidden = (req, res) => res.status(403).render('error', {
    user: req.user,
    message: 'The firm\'s Brevis setting can be changed by managers only.',
  });

  app.get(AI_BASE, requireAuth, async (req, res) => {
    if (!access.isFirmUser(req.user) || !req.user.firm_id || !access.firmCan(req.user, 'tp.settings')) return aiForbidden(req, res);
    res.render('tprm_settings_ai', {
      user: req.user,
      active: 'tprm-portfolio',
      setting: await aiReview.autoReview(db, firmId(req)),
      info: aiReview.providerInfo(),
      limits: aiReview.LIMITS,
      notConfigured: aiReview.NOT_CONFIGURED,
    });
  });

  app.post(AI_BASE, requireAuth, async (req, res) => {
    if (!access.isFirmUser(req.user) || !req.user.firm_id || !access.firmCan(req.user, 'tp.settings')) return aiForbidden(req, res);
    try {
      const result = await aiReview.setAutoReview(db, req.user, req.body);
      if (result.changed) {
        await logAction(req.user.id, null, 'tprm_ai_review_setting_changed', 'firm', firmId(req), { automatic_review: result.enabled }, auditCtx(req));
      }
      res.redirect(withToast(AI_BASE, !result.changed ? 'No changes to save'
        : result.enabled ? 'Brevis will run automatically' : 'Brevis will no longer run automatically'));
    } catch (err) {
      if (err instanceof TprmError && err.status === 409) return res.redirect(withToast(AI_BASE, err.message, 'error'));
      if (err instanceof TprmError && err.status === 403) return aiForbidden(req, res);
      throw err;
    }
  });
  const guides = require('../lib/tprm/marking-guides');
  const GUIDE_BASE = '/tprm/settings/marking-guides';
  async function renderGuides(req, res, { errors = [], values = null, status = 200 } = {}) {
    const questionnaires = require('../lib/tprm/questionnaires');
    const latest = await questionnaires.latestBankVersion(db);
    const bank = latest ? await questionnaires.bankContent(db, latest.id) : { questions: [] };
    const saved = await guides.forFirm(db, firmId(req));
    const q = String(req.query.q || (values && values.question_id) || '').trim().slice(0, 100);
    const domain = String(req.query.domain || '').trim().slice(0, 100);
    const all = (bank.questions || []).map(x => ({ id: x.id, theme: x.theme, question: x.question, domain: x.set === 'Base' ? x.domain : x.pack,
      guidance: x.guidance || '', benchmark: x.benchmark || '', guide: saved.get(x.id) || null }));
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const shown = all.filter(x => (!domain || x.domain === domain) && words.every(w => `${x.id} ${x.theme} ${x.question}`.toLowerCase().includes(w)));
    const showAll = String(req.query.all || '') === '1';
    const keep = new URLSearchParams(Object.entries({ q, domain }).filter(([, v]) => v));
    keep.set('all', '1');
    return res.status(status).render('tprm_marking_guides', {
      user: req.user, active: 'tprm-portfolio', q, domain, domains: [...new Set(all.map(x => x.domain).filter(Boolean))],
      shown: shown.slice(0, 40), more: Math.max(0, shown.length - 40),
      canEdit: access.firmCan(req.user, guides.PERMISSION), errors, values, showAll,
      overview: guides.overview(bank.questions, saved, { all: showAll }), base: GUIDE_BASE, allHref: `${GUIDE_BASE}?${keep}#start`,
      firmQuestionnaires: (await require('../lib/tprm/q-templates').list(db, firmId(req))).map(t => ({ id: t.id, name: t.name, questions: t.draftQuestions, withRules: t.withRules || 0 })),
    });
  }

  app.get(GUIDE_BASE, requireAuth, async (req, res, next) => {
    try {
      if (!access.isFirmUser(req.user) || !access.firmCan(req.user, 'tp.view') || !req.user.firm_id) {
        return res.status(403).render('error', { user: req.user, message: 'Marking guides are for consulting-team accounts.' });
      }
      return await renderGuides(req, res);
    } catch (err) { return next(err); }
  });

  app.post(`${GUIDE_BASE}/:qid`, requireAuth, async (req, res, next) => {
    try {
      if (!access.isFirmUser(req.user) || !access.firmCan(req.user, guides.PERMISSION) || !req.user.firm_id) {
        return res.status(403).render('error', { user: req.user, message: 'Only a manager can change the marking guides.' });
      }
      const qid = String(req.params.qid);
      try {
        const r = await guides.save(db, req.user, qid, req.body || {});
        await logAction(req.user.id, null, 'tprm_marking_guide_saved', 'tp_marking_guide', null, { question_id: qid, cleared: !!r.cleared }, auditCtx(req));
        const toQuestion = String((req.body || {}).back || '') === 'question';
        const to = toQuestion ? `/tprm/settings/question-bank/questions/${encodeURIComponent(qid)}#reviewers` : `${GUIDE_BASE}?q=${encodeURIComponent(qid)}#guide-${qid}`;
        return res.redirect(withToast(to, r.cleared ? 'Marking rules removed' : 'Marking rules saved'));
      } catch (err) {
        if (err instanceof TprmError && err.status === 400 && String((req.body || {}).back || '') === 'question') return res.redirect(withToast(`/tprm/settings/question-bank/questions/${encodeURIComponent(qid)}#reviewers`, err.message, 'error'));
        if (err instanceof TprmError && err.status === 400) { req.query.q = qid; return await renderGuides(req, res, { errors: err.errors || [err.message], values: { ...req.body, question_id: qid }, status: 400 }); }
        if (err instanceof TprmError && (err.status === 409 || err.status === 404)) return res.redirect(withToast(`${GUIDE_BASE}?q=${encodeURIComponent(qid)}`, err.message, 'error'));
        throw err;
      }
    } catch (err) { return next(err); }
  });

  const emailTemplates = require('../lib/tprm/email-templates');
  const settingsIndex = require('../lib/tprm/settings-index');
  app.get('/tprm/settings', requireAuth, async (req, res, next) => {
    try {
      if (!access.isFirmUser(req.user) || !access.firmCan(req.user, 'tp.view') || !req.user.firm_id) {
        return res.status(403).render('error', { user: req.user, message: 'Settings are for consulting-team accounts.' });
      }
      const manage = access.firmCan(req.user, 'tp.settings');
      const facts = await settingsIndex.facts(db, firmId(req));
      const marking = guides.overview(facts.bankQuestions, await guides.forFirm(db, firmId(req)));
      const row = (href, label, about, hook, open) => ({ href, label, about, hook, open, note: !open ? 'Managers only' : manage ? '' : 'You can read' });
      const groups = [
        { title: 'How reviews are done', items: [
          row('/tprm/settings/criticality', 'Criticality model', facts.criticality, 'data-tprm-criticality-link', true),
          row('/tprm/settings/questionnaires', 'Questionnaires', 'The automatic questionnaire by criticality and service, and your own', 'data-tprm-questionnaires-link', true),
          row('/tprm/settings/question-bank', 'Question bank', facts.questionBank, 'data-tprm-question-bank-link', true),
          row(GUIDE_BASE, 'Marking rules', `What a good answer looks like, per question. ${marking.written} of ${marking.total} written so far`, 'data-tprm-marking-guides-link', true),
          row('/tprm/settings/rulebooks', 'Rulebooks', 'Regulations a client can tick (RBI, SEBI and others) that add questions', 'data-tprm-rulebooks-link', manage),
        ] },
        { title: 'Who does what', items: [
          row('/tprm/settings/access', 'Who sees what', 'Whether consultants see every third party of their clients, or only their own', 'data-tprm-access-link', manage),
          row('/tprm/settings/confirm-and-issue', 'Who confirms and issues', 'Whether only the lead or a manager confirms a criticality and issues the recommendation', 'data-tprm-deciders-link', manage),
          row('/tprm/settings/ai-review', 'Brevis', 'The AI review of answers: whether it runs on its own when a supplier submits', 'data-tprm-ai-settings-link', manage),
        ] },
        { title: 'What clients and suppliers see', items: [
          row('/tprm/settings/emails', 'Emails', facts.emails, 'data-tprm-emails-link', true),
          row('/tprm/settings/letterhead', 'Letterhead', 'The firm name, logo and colour on reports, emails and portals', 'data-tprm-letterhead-link', manage),
        ] },
        { title: 'Across clients', items: [
          row('/tprm/concentration', 'Concentration across clients', 'Third parties that many of your clients rely on', 'data-tprm-firm-concentration-link', access.isManager(req.user)),
        ] },
      ];
      return res.render('tprm_settings_index', { user: req.user, active: 'tprm-portfolio', groups, canChange: manage });
    } catch (err) { return next(err); }
  });

  const signatures = require('../lib/tprm/signatures');
  const PROFILE = '/tprm/profile';
  const profileGate = (req, res) => {
    if (access.isFirmUser(req.user) && req.user.firm_id) return true;
    res.status(403).render('error', { user: req.user, message: 'Your profile here is for consulting-team accounts.' });
    return false;
  };

  app.get('/profile', requireAuth, (req, res) => res.redirect(PROFILE));

  app.get(PROFILE, requireAuth, async (req, res, next) => {
    try {
      if (!profileGate(req, res)) return undefined;
      return res.render('tprm_profile', { user: req.user, active: 'tprm-portfolio', ...(await signatures.pageModel(db, req.user)), errors: [] });
    } catch (err) { return next(err); }
  });

  app.post(PROFILE, requireAuth, async (req, res, next) => {
    try {
      if (!profileGate(req, res)) return undefined;
      try {
        const r = await signatures.save(db, req.user, req.body || {});
        if (r.changed) await logAction(req.user.id, null, r.cleared ? 'tprm_signature_cleared' : 'tprm_signature_saved', 'user', req.user.id, {}, auditCtx(req));
        return res.redirect(withToast(PROFILE, !r.changed ? 'No changes to save' : r.cleared ? 'Signature removed' : 'Signature saved'));
      } catch (err) {
        if (!(err instanceof TprmError) || err.status !== 400) throw err;
        return res.status(400).render('tprm_profile', { user: req.user, active: 'tprm-portfolio', ...(await signatures.pageModel(db, req.user, err.values || null)), errors: err.errors || [err.message] });
      }
    } catch (err) { return next(err); }
  });

  const EMAIL_BASE = '/tprm/settings/emails';
  const emailPage = require('../lib/tprm/email-page');
  const emailGate = (req, res) => {
    if (!access.isFirmUser(req.user) || !access.firmCan(req.user, 'tp.view') || !req.user.firm_id) {
      res.status(403).render('error', { user: req.user, message: 'Emails are for consulting-team accounts.' });
      return false;
    }
    return true;
  };
  const emailKind = (req, res) => {
    const kind = String(req.params.kind);
    if (!emailTemplates.editable(kind)) {
      res.status(404).render('error', { user: req.user, message: 'This email does not exist.' });
      return null;
    }
    return kind;
  };
  const managerOnly = (req, res) => {
    if (emailTemplates.canEdit(req.user)) return true;
    res.status(403).render('error', { user: req.user, message: 'Only a manager can change the emails.' });
    return false;
  };
  const editUrl = (kind, extra = '') => `${EMAIL_BASE}/${encodeURIComponent(kind)}/edit${extra}`;
  const exampleOf = req => (!emailTemplates.canEdit(req.user) ? null : /^\d{1,12}$/.test(String((req.body && req.body.example) || req.query.example || '')) ? Number((req.body && req.body.example) || req.query.example) : null);

  const ownPage = require('../lib/tprm/own-email-page');
  const ownEmails = require('../lib/tprm/own-emails');
  const ownKindOf = req => (/^\d{1,12}$/.test(String(req.params.id)) ? ownEmails.kindOf(req.params.id) : null);
  const ownUrl = (kind, extra = '') => (kind ? `${EMAIL_BASE}/own/${ownEmails.idOf(kind)}/edit${extra}` : `${EMAIL_BASE}/new/edit${extra}`);
  const roleOf = req => String((req.body && req.body.preview_to) || req.query.preview_to || '');

  async function renderOwn(req, res, kind, { draft = null, errors = [], notice = '', status = 200 } = {}) {
    try {
      const model = await ownPage.pageModel(db, req.user, kind, { draft, exampleId: exampleOf(req), role: roleOf(req), who: String(req.query.who || (req.body && req.body.who) || '') === '1' });
      return res.status(status).render('tprm_email_rule', { user: req.user, active: 'tprm-portfolio', ...model, errors, notice, draftPosted: !!draft, toEmail: req.user.email || '' });
    } catch (err) {
      if (err instanceof TprmError && err.status === 404) return res.status(404).render('error', { user: req.user, message: err.message });
      throw err;
    }
  }

  async function postOwn(req, res, kind) {
    const body = req.body || {};
    const ex = exampleOf(req);
    if (body.intent === 'test' || body.intent === 'who') {
      const draft = await ownPage.draftFromForm(db, req.user, kind, body);
      const d = { cfg: draft.cfg, wording: draft.wording };
      if (draft.errors.length) return await renderOwn(req, res, kind, { draft: d, errors: draft.errors, status: 400 });
      if (body.intent === 'who') { req.query.who = '1'; return await renderOwn(req, res, kind, { draft: d }); }
      try {
        const r = await ownPage.sendTest(db, req.user, draft.item, ex, roleOf(req));
        await logAction(req.user.id, null, 'tprm_email_template_test_sent', 'tp_email_template', null, { kind: kind || 'new' }, auditCtx(req));
        return await renderOwn(req, res, kind, { draft: d, notice: `Test email sent to ${r.to}, with the example's details. Your changes are not saved yet.` });
      } catch (err) {
        if (err instanceof TprmError && err.status === 400) return await renderOwn(req, res, kind, { draft: d, errors: [err.message], status: 400 });
        throw err;
      }
    }
    try {
      const r = await ownEmails.save(db, req.user, kind, body);
      await logAction(req.user.id, null, r.created ? 'tprm_own_email_created' : 'tprm_email_template_saved', 'tp_email_template', r.id, { kind: r.kind, intent: String(body.intent || 'save') }, auditCtx(req));
      const toast = r.created ? (r.cfg.enabled ? 'Email created and turned on' : 'Email created. It is off until you turn it on.')
        : body.intent === 'off' ? 'Turned off. Nothing more of this email is sent.' : body.intent === 'on' ? 'Turned on' : 'Email saved';
      return res.redirect(withToast(ownUrl(r.kind, ex ? `?example=${ex}` : ''), toast));
    } catch (err) {
      if (err instanceof TprmError && err.status === 400) return await renderOwn(req, res, kind, { draft: err.draft || null, errors: err.errors || [err.message], status: 400 });
      if (err instanceof TprmError && err.status === 409) return res.redirect(withToast(ownUrl(kind), err.message, 'error'));
      if (err instanceof TprmError && err.status === 404) return res.status(404).render('error', { user: req.user, message: err.message });
      throw err;
    }
  }

  async function ownPreview(req, res, kind, draftBody) {
    if (!access.isFirmUser(req.user) || !access.firmCan(req.user, 'tp.view') || !req.user.firm_id) return res.status(403).end();
    const as = asOf((draftBody && draftBody.as) || req.query.as);
    if (!draftBody && kind && req.query.v) {
      const m = await ownPage.versionPreview(db, firmId(req), kind, req.query.v, exampleOf(req), req.user.id);
      if (!m) return res.status(404).end();
      return sendPreview(res, m, as);
    }
    let item;
    if (draftBody) {
      const draft = await ownPage.draftFromForm(db, req.user, kind, draftBody);
      if (draft.errors.length) {
        res.set('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'");
        res.set('X-Content-Type-Options', 'nosniff');
        return res.status(200).type('text/html; charset=utf-8').render('tprm_email_preview_frame', { errors: draft.errors });
      }
      item = draft.item;
    } else {
      item = kind ? await ownEmails.load(db, firmId(req), kind) : ownPage.blankItem();
      if (!item || item.archived) return res.status(404).end();
    }
    return sendPreview(res, await ownPage.preview(db, firmId(req), item, { exampleId: exampleOf(req), as, role: roleOf(req), viewerId: req.user.id }), as);
  }

  const ownRoute = fn => async (req, res, next) => {
    try {
      if (!emailGate(req, res)) return undefined;
      const kind = ownKindOf(req);
      if (!kind) return res.status(404).render('error', { user: req.user, message: 'This email does not exist.' });
      return await fn(req, res, kind);
    } catch (err) { return next(err); }
  };

  app.get(`${EMAIL_BASE}/new/edit`, requireAuth, async (req, res, next) => {
    try {
      if (!emailGate(req, res) || !managerOnly(req, res)) return undefined;
      return await renderOwn(req, res, null);
    } catch (err) { return next(err); }
  });
  app.post(`${EMAIL_BASE}/new/edit`, requireAuth, async (req, res, next) => {
    try {
      if (!emailGate(req, res) || !managerOnly(req, res)) return undefined;
      return await postOwn(req, res, null);
    } catch (err) { return next(err); }
  });
  app.get(`${EMAIL_BASE}/new/preview`, requireAuth, async (req, res, next) => {
    try { return await ownPreview(req, res, null, null); } catch (err) { return next(err); }
  });
  app.post(`${EMAIL_BASE}/new/preview`, requireAuth, async (req, res, next) => {
    try { return await ownPreview(req, res, null, req.body || {}); } catch (err) { return next(err); }
  });
  app.get(`${EMAIL_BASE}/own/:id/edit`, requireAuth, ownRoute((req, res, kind) => renderOwn(req, res, kind)));
  app.post(`${EMAIL_BASE}/own/:id/edit`, requireAuth, ownRoute((req, res, kind) => (managerOnly(req, res) ? postOwn(req, res, kind) : undefined)));
  app.get(`${EMAIL_BASE}/own/:id/preview`, requireAuth, async (req, res, next) => {
    try { const kind = ownKindOf(req); if (!kind) return res.status(404).end(); return await ownPreview(req, res, kind, null); } catch (err) { return next(err); }
  });
  app.post(`${EMAIL_BASE}/own/:id/preview`, requireAuth, async (req, res, next) => {
    try { const kind = ownKindOf(req); if (!kind) return res.status(404).end(); return await ownPreview(req, res, kind, req.body || {}); } catch (err) { return next(err); }
  });
  app.get(`${EMAIL_BASE}/own/:id/delete`, requireAuth, ownRoute(async (req, res, kind) => {
    if (!managerOnly(req, res)) return undefined;
    const item = await ownEmails.load(db, firmId(req), kind);
    if (!item || item.archived) return res.status(404).render('error', { user: req.user, message: 'This email does not exist.' });
    return res.render('tprm_email_own_delete', { user: req.user, active: 'tprm-portfolio', id: item.id, name: item.cfg.name, when: ownEmails.whenText(item.cfg),
      who: ownEmails.whoText(item.cfg), on: item.cfg.enabled, rowVersion: item.row ? item.row.row_version : 0 });
  }));
  app.post(`${EMAIL_BASE}/own/:id/delete`, requireAuth, ownRoute(async (req, res, kind) => {
    if (!managerOnly(req, res)) return undefined;
    try {
      const r = await ownEmails.archive(db, req.user, kind, (req.body || {}).row_version);
      await logAction(req.user.id, null, 'tprm_own_email_deleted', 'tp_email_template', ownEmails.idOf(kind), { kind }, auditCtx(req));
      return res.redirect(withToast(EMAIL_BASE, `Deleted "${r.name}". It is no longer sent.`));
    } catch (err) {
      if (err instanceof TprmError && err.status === 404) return res.status(404).render('error', { user: req.user, message: err.message });
      if (err instanceof TprmError && err.status === 409) return res.redirect(withToast(ownUrl(kind), err.message, 'error'));
      throw err;
    }
  }));
  app.post(`${EMAIL_BASE}/own/:id/versions/:vid/restore`, requireAuth, ownRoute(async (req, res, kind) => {
    if (!managerOnly(req, res)) return undefined;
    try {
      await ownEmails.restore(db, req.user, kind, req.params.vid, (req.body || {}).row_version);
      await logAction(req.user.id, null, 'tprm_email_template_restored', 'tp_email_template', ownEmails.idOf(kind), { kind, version: Number(req.params.vid) }, auditCtx(req));
      return res.redirect(withToast(ownUrl(kind), 'Earlier version put back'));
    } catch (err) {
      if (err instanceof TprmError && [400, 404, 409].includes(err.status)) return res.redirect(withToast(ownUrl(kind), err.message, 'error'));
      throw err;
    }
  }));

  const emailClients = require('../lib/tprm/email-clients');
  const clientId = req => (/^\d{1,12}$/.test(String(req.params.wsId)) ? Number(req.params.wsId) : null);
  const mainUrl = kind => (ownEmails.isOwn(kind) ? ownUrl(kind) : editUrl(kind));
  const clientUrl = (kind, ws, extra = '') => `${mainUrl(kind).replace(/\/edit$/, '')}/clients/${ws}/edit${extra}`;

  async function renderClient(req, res, kind, { draft = null, errors = [], notice = '', status = 200 } = {}) {
    try {
      const model = await emailClients.pageModel(db, req.user, kind, clientId(req), { draft, exampleId: exampleOf(req), role: roleOf(req) });
      return res.status(status).render('tprm_email_rule', { user: req.user, active: 'tprm-portfolio', ...model, errors, notice, draftPosted: !!draft, toEmail: req.user.email || '' });
    } catch (err) {
      if (err instanceof TprmError && err.status === 404) return res.status(404).render('error', { user: req.user, message: err.message });
      throw err;
    }
  }

  async function postClient(req, res, kind) {
    const body = req.body || {};
    const ws = clientId(req);
    if (body.intent === 'test') {
      const p = await emailClients.previewItem(db, req.user, kind, ws, body);
      if (!p) return res.status(404).render('error', { user: req.user, message: 'This client does not exist.' });
      const d = { wording: p.item.cfg.wording };
      if (p.errors.length) return await renderClient(req, res, kind, { draft: d, errors: p.errors, status: 400 });
      try {
        const r = p.item.own ? await ownPage.sendTest(db, req.user, p.item, exampleOf(req), roleOf(req)) : await emailPage.sendTest(db, req.user, kind, p.item, exampleOf(req));
        await logAction(req.user.id, null, 'tprm_email_template_test_sent', 'tp_email_template', null, { kind, client: ws }, auditCtx(req));
        return await renderClient(req, res, kind, { draft: d, notice: `Test email sent to ${r.to}, with the example's details. Your changes are not saved yet.` });
      } catch (err) {
        if (err instanceof TprmError && err.status === 400) return await renderClient(req, res, kind, { draft: d, errors: [err.message], status: 400 });
        throw err;
      }
    }
    if (body.intent === 'remove') return await removeClient(req, res, kind);
    try {
      const r = await emailClients.save(db, req.user, kind, ws, body);
      await logAction(req.user.id, null, 'tprm_email_client_version_saved', 'tp_email_template', null, { kind, client: ws, removed: !!r.removed }, auditCtx(req));
      if (r.same || r.removed) return res.redirect(withToast(mainUrl(kind), r.removed ? `The version for ${r.client.name} matched your firm's wording, so it was removed` : `Nothing saved: the wording for ${r.client.name} is the same as your firm's`));
      return res.redirect(withToast(clientUrl(kind, ws), `Version for ${r.client.name} saved`));
    } catch (err) {
      if (err instanceof TprmError && err.status === 400) return await renderClient(req, res, kind, { draft: err.draft || null, errors: err.errors || [err.message], status: 400 });
      if (err instanceof TprmError && err.status === 409) return res.redirect(withToast(clientUrl(kind, ws), err.message, 'error'));
      if (err instanceof TprmError && err.status === 404) return res.status(404).render('error', { user: req.user, message: err.message });
      throw err;
    }
  }

  async function removeClient(req, res, kind) {
    try {
      const r = await emailClients.remove(db, req.user, kind, clientId(req), (req.body || {}).row_version);
      await logAction(req.user.id, null, 'tprm_email_client_version_removed', 'tp_email_template', null, { kind, client: clientId(req) }, auditCtx(req));
      return res.redirect(withToast(mainUrl(kind), `Removed the version for ${r.name}. They get your firm's wording again.`));
    } catch (err) {
      if (err instanceof TprmError && [404, 409].includes(err.status)) return res.redirect(withToast(mainUrl(kind), err.message, 'error'));
      throw err;
    }
  }

  async function clientPreview(req, res, kind, body) {
    if (!access.isFirmUser(req.user) || !access.firmCan(req.user, 'tp.view') || !req.user.firm_id) return res.status(403).end();
    const p = await emailClients.previewItem(db, req.user, kind, clientId(req), body);
    if (!p) return res.status(404).end();
    if (p.errors.length) {
      res.set('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'");
      res.set('X-Content-Type-Options', 'nosniff');
      return res.status(200).type('text/html; charset=utf-8').render('tprm_email_preview_frame', { errors: p.errors });
    }
    const as = asOf((body && body.as) || req.query.as);
    const m = p.item.own
      ? await ownPage.preview(db, firmId(req), p.item, { exampleId: exampleOf(req), as, role: roleOf(req), viewerId: req.user.id })
      : await emailPage.preview(db, firmId(req), kind, { item: p.item, exampleId: exampleOf(req), as, viewerId: req.user.id });
    return sendPreview(res, m, as);
  }

  const clientRoute = (resolve, fn, { manager = false } = {}) => async (req, res, next) => {
    try {
      if (!emailGate(req, res)) return undefined;
      const kind = resolve(req, res);
      if (!kind) return res.headersSent ? undefined : res.status(404).render('error', { user: req.user, message: 'This email does not exist.' });
      if (!clientId(req) && req.params.wsId !== undefined) return res.status(404).render('error', { user: req.user, message: 'This client does not exist.' });
      if (manager && !managerOnly(req, res)) return undefined;
      return await fn(req, res, kind);
    } catch (err) { return next(err); }
  };
  const previewRoute = (resolve, post) => async (req, res, next) => {
    try {
      const kind = resolve(req, null);
      if (!kind || !clientId(req)) return res.status(404).end();
      return await clientPreview(req, res, kind, post ? (req.body || {}) : null);
    } catch (err) { return next(err); }
  };
  const stdKind = (req, res) => {
    const kind = String(req.params.kind);
    if (emailTemplates.editable(kind)) return kind;
    if (res) res.status(404).render('error', { user: req.user, message: 'This email does not exist.' });
    return null;
  };
  const pick = (req, res, kind) => {
    const ws = /^\d{1,12}$/.test(String(req.query.client || '')) ? Number(req.query.client) : null;
    return res.redirect(ws ? clientUrl(kind, ws) : withToast(mainUrl(kind), 'Choose a client first', 'error'));
  };
  for (const [prefix, resolve] of [[`${EMAIL_BASE}/own/:id`, req => ownKindOf(req)], [`${EMAIL_BASE}/:kind`, stdKind]]) {
    app.get(`${prefix}/clients`, requireAuth, clientRoute(resolve, pick));
    app.get(`${prefix}/clients/:wsId/edit`, requireAuth, clientRoute(resolve, (req, res, kind) => renderClient(req, res, kind)));
    app.post(`${prefix}/clients/:wsId/edit`, requireAuth, clientRoute(resolve, postClient, { manager: true }));
    app.post(`${prefix}/clients/:wsId/remove`, requireAuth, clientRoute(resolve, removeClient, { manager: true }));
    app.get(`${prefix}/clients/:wsId/preview`, requireAuth, previewRoute(resolve, false));
    app.post(`${prefix}/clients/:wsId/preview`, requireAuth, previewRoute(resolve, true));
  }

  const emailFiles = require('../lib/tprm/email-files');
  const fileLimiter = require('../lib/rate-limit').createFixedWindowLimiter({ windowMs: 15 * 60 * 1000, max: 120 });
  const acceptFile = (req, res, next) => {
    if (!upload) return res.status(503).render('error', { user: req.user, message: 'Files cannot be attached on this server.' });
    return upload.single('file')(req, res, err => {
      if (!err) return next();
      const kind = req.params.id ? ownKindOf(req) : String(req.params.kind);
      const msg = err.code === 'LIMIT_FILE_SIZE' ? `The file is too large. Each file can be at most ${emailFiles.LIMITS.fileBytes / 1048576} MB.` : 'The file could not be read. Nothing was attached: choose it again.';
      return res.redirect(withToast(`${mainUrl(kind)}#em-files`, msg, 'error'));
    });
  };
  const fileRoute = resolve => async (req, res, next) => {
    try {
      if (!emailGate(req, res)) return undefined;
      const kind = resolve(req, res);
      if (!kind) return res.headersSent ? undefined : res.status(404).render('error', { user: req.user, message: 'This email does not exist.' });
      if (!managerOnly(req, res)) return undefined;
      return next();
    } catch (err) { return next(err); }
  };
  for (const [prefix, resolve] of [[`${EMAIL_BASE}/own/:id`, req => ownKindOf(req)], [`${EMAIL_BASE}/:kind`, stdKind]]) {
    app.post(`${prefix}/files`, requireAuth, fileRoute(resolve), acceptFile, async (req, res, next) => {
      const kind = resolve(req, null);
      try {
        const r = await emailFiles.add(db, req.user, kind, req.file, (req.body || {}).row_version);
        await logAction(req.user.id, null, 'tprm_email_file_attached', 'tp_email_file', r.id, { kind }, auditCtx(req));
        return res.redirect(withToast(`${mainUrl(kind)}#em-files`, `Attached "${r.name}"`));
      } catch (err) {
        if (err instanceof TprmError && [400, 404, 409].includes(err.status)) return res.redirect(withToast(`${mainUrl(kind)}#em-files`, err.message, 'error'));
        return next(err);
      }
    });
    app.post(`${prefix}/files/:fileId/remove`, requireAuth, fileRoute(resolve), async (req, res, next) => {
      const kind = resolve(req, null);
      try {
        const r = await emailFiles.remove(db, req.user, kind, req.params.fileId, (req.body || {}).row_version);
        await logAction(req.user.id, null, 'tprm_email_file_removed', 'tp_email_file', Number(req.params.fileId) || null, { kind }, auditCtx(req));
        return res.redirect(withToast(`${mainUrl(kind)}#em-files`, `Removed "${r.name}"`));
      } catch (err) {
        if (err instanceof TprmError && [400, 404, 409].includes(err.status)) return res.redirect(withToast(`${mainUrl(kind)}#em-files`, err.message, 'error'));
        return next(err);
      }
    });
  }

  app.get(`${emailFiles.PATH}:token`, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.set('Referrer-Policy', 'no-referrer');
    res.set('X-Robots-Tag', 'noindex, nofollow');
    res.set('X-Content-Type-Options', 'nosniff');
    const gone = () => res.status(404).render('error', { user: null, message: 'This download link has ended or does not exist. Ask whoever sent you the email for a new one.' });
    try {
      const ip = String(req.ip || (req.socket && req.socket.remoteAddress) || '');
      if (!fileLimiter.hit(ip).allowed) return res.status(429).render('error', { user: null, message: 'Too many downloads in a short time. Try again in a few minutes.' });
      const f = await emailFiles.open(db, req.params.token);
      if (!f) return gone();
      const target = resolveUploadPath ? await resolveUploadPath(f.stored_path, f.firm_id, 0) : null;
      if (!target || !require('fs').existsSync(target)) return gone();
      res.set('Content-Type', f.mime_type);
      return res.download(target, f.original_name, { headers: { 'Content-Type': f.mime_type } }, err => { if (err && !res.headersSent) gone(); });
    } catch (err) {
      console.error('[tprm.email_files] a download failed:', err && err.name ? err.name : 'error');
      return res.headersSent ? undefined : gone();
    }
  });

  app.get(`${EMAIL_BASE}/:kind/reset`, requireAuth, clientRoute(stdKind, async (req, res, kind) => {
    const item = await require('../lib/tprm/email-rules').load(db, firmId(req), kind);
    const clients = (await emailClients.listFor(db, firmId(req), item)).have;
    if (!clients.length) return res.redirect(editUrl(kind));
    return res.render('tprm_email_reset', { user: req.user, active: 'tprm-portfolio', kind, name: item.rule.name(item.cfg), clients, rowVersion: item.row ? item.row.row_version : 0 });
  }, { manager: true }));

  app.get(EMAIL_BASE, requireAuth, async (req, res, next) => {
    try {
      if (!emailGate(req, res)) return undefined;
      const model = await emailPage.listModel(db, firmId(req), req.query || {});
      return res.render('tprm_email_templates', { user: req.user, active: 'tprm-portfolio', ...model, canEdit: emailTemplates.canEdit(req.user) });
    } catch (err) { return next(err); }
  });

  function sendPreview(res, m, as) {
    res.set('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:");
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Cache-Control', 'no-store');
    if (as === 'text') return res.type('text/html; charset=utf-8').render('tprm_email_preview_frame', { subject: m.subject, text: m.text || require('../lib/email').htmlToText(m.html) });
    return res.type('text/html; charset=utf-8').end(Buffer.from(m.html, 'utf8'));
  }
  const asOf = v => (['text', 'copy'].includes(String(v)) ? String(v) : 'html');

  app.get(`${EMAIL_BASE}/:kind/preview`, requireAuth, async (req, res, next) => {
    try {
      if (!access.isFirmUser(req.user) || !access.firmCan(req.user, 'tp.view') || !req.user.firm_id) return res.status(403).end();
      const kind = String(req.params.kind);
      if (!emailTemplates.editable(kind)) return res.status(404).end();
      const as = asOf(req.query.as);
      if (req.query.v) {
        const m = await emailPage.versionPreview(db, firmId(req), kind, req.query.v, exampleOf(req), req.user.id);
        if (!m) return res.status(404).end();
        return sendPreview(res, m, as);
      }
      return sendPreview(res, await emailPage.preview(db, firmId(req), kind, { exampleId: exampleOf(req), as, viewerId: req.user.id }), as);
    } catch (err) { return next(err); }
  });

  app.post(`${EMAIL_BASE}/:kind/preview`, requireAuth, async (req, res, next) => {
    try {
      if (!access.isFirmUser(req.user) || !access.firmCan(req.user, 'tp.view') || !req.user.firm_id) return res.status(403).end();
      const kind = String(req.params.kind);
      if (!emailTemplates.editable(kind)) return res.status(404).end();
      const body = req.body || {};
      const draft = await emailPage.draftFromForm(db, req.user, kind, body);
      if (draft.errors.length) {
        res.set('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'");
        res.set('X-Content-Type-Options', 'nosniff');
        return res.status(200).type('text/html; charset=utf-8').render('tprm_email_preview_frame', { errors: draft.errors });
      }
      const as = asOf(body.as);
      return sendPreview(res, await emailPage.preview(db, firmId(req), kind, { item: draft.item, exampleId: exampleOf(req), as, viewerId: req.user.id }), as);
    } catch (err) { return next(err); }
  });

  async function renderRule(req, res, kind, { draft = null, errors = [], notice = '', status = 200 } = {}) {
    const model = await emailPage.pageModel(db, req.user, kind, { draft, exampleId: exampleOf(req), who: String(req.query.who || (req.body && req.body.who) || '') === '1' });
    return res.status(status).render('tprm_email_rule', { user: req.user, active: 'tprm-portfolio', ...model, errors, notice, draftPosted: !!draft, toEmail: req.user.email || '' });
  }

  app.get(`${EMAIL_BASE}/:kind/edit`, requireAuth, async (req, res, next) => {
    try {
      if (!emailGate(req, res)) return undefined;
      const kind = emailKind(req, res);
      if (!kind) return undefined;
      return await renderRule(req, res, kind);
    } catch (err) { return next(err); }
  });

  app.post(`${EMAIL_BASE}/:kind/edit`, requireAuth, async (req, res, next) => {
    try {
      if (!emailGate(req, res)) return undefined;
      const kind = emailKind(req, res);
      if (!kind || !managerOnly(req, res)) return undefined;
      const body = req.body || {};
      const ex = exampleOf(req);
      const back = editUrl(kind, ex ? `?example=${ex}` : '');
      if (body.intent === 'test' || body.intent === 'who') {
        const draft = await emailPage.draftFromForm(db, req.user, kind, body);
        if (draft.errors.length) return await renderRule(req, res, kind, { draft: { cfg: draft.cfg, wording: draft.wording }, errors: draft.errors, status: 400 });
        if (body.intent === 'who') { req.query.who = '1'; return await renderRule(req, res, kind, { draft: { cfg: draft.cfg, wording: draft.wording } }); }
        try {
          const r = await emailPage.sendTest(db, req.user, kind, draft.item, ex);
          await logAction(req.user.id, null, 'tprm_email_template_test_sent', 'tp_email_template', null, { kind }, auditCtx(req));
          return await renderRule(req, res, kind, { draft: { cfg: draft.cfg, wording: draft.wording }, notice: `Test email sent to ${r.to}, with the example's details. Your changes are not saved yet.` });
        } catch (err) {
          if (err instanceof TprmError && err.status === 400) return await renderRule(req, res, kind, { draft: { cfg: draft.cfg, wording: draft.wording }, errors: [err.message], status: 400 });
          throw err;
        }
      }
      try {
        const r = await emailPage.saveFromForm(db, req.user, kind, body);
        if (r.confirm) return res.redirect(`${EMAIL_BASE}/${encodeURIComponent(kind)}/reset`);
        await logAction(req.user.id, null, 'tprm_email_template_saved', 'tp_email_template', null, { kind, reset: !!r.reset, intent: String(body.intent || 'save') }, auditCtx(req));
        const toast = r.reset ? 'Back to the standard email' : body.intent === 'off' ? 'Turned off. Nothing more of this email is sent.' : body.intent === 'on' ? 'Turned on' : 'Email saved';
        return res.redirect(withToast(back, toast));
      } catch (err) {
        if (err instanceof TprmError && err.status === 400) return await renderRule(req, res, kind, { draft: err.draft || null, errors: err.errors || [err.message], status: 400 });
        if (err instanceof TprmError && err.status === 409) return res.redirect(withToast(back, err.message, 'error'));
        throw err;
      }
    } catch (err) { return next(err); }
  });

  app.post(`${EMAIL_BASE}/:kind/versions/:vid/restore`, requireAuth, async (req, res, next) => {
    try {
      if (!emailGate(req, res)) return undefined;
      const kind = emailKind(req, res);
      if (!kind || !managerOnly(req, res)) return undefined;
      try {
        const r = await emailTemplates.restore(db, req.user, kind, req.params.vid, (req.body || {}).row_version);
        await logAction(req.user.id, null, 'tprm_email_template_restored', 'tp_email_template', null, { kind, version: Number(req.params.vid) }, auditCtx(req));
        return res.redirect(withToast(editUrl(kind), r.reset ? 'Back to the standard email' : 'Earlier version put back'));
      } catch (err) {
        if (err instanceof TprmError && [400, 404, 409].includes(err.status)) return res.redirect(withToast(editUrl(kind), err.message, 'error'));
        throw err;
      }
    } catch (err) { return next(err); }
  });

  app.post(`${EMAIL_BASE}/:kind`, requireAuth, async (req, res, next) => {
    try {
      if (!access.isFirmUser(req.user) || !access.firmCan(req.user, emailTemplates.PERMISSION) || !req.user.firm_id) {
        return res.status(403).render('error', { user: req.user, message: 'Only a manager can change the emails.' });
      }
      const kind = String(req.params.kind);
      try {
        const r = await emailTemplates.save(db, req.user, kind, req.body || {});
        await logAction(req.user.id, null, 'tprm_email_template_saved', 'tp_email_template', null, { kind, reset: !!r.reset }, auditCtx(req));
        return res.redirect(withToast(`${EMAIL_BASE}?kind=${encodeURIComponent(kind)}#email-${kind}`, r.reset ? 'Back to the standard wording' : 'Email saved'));
      } catch (err) {
        if (err instanceof TprmError && [400, 404, 409].includes(err.status)) return res.redirect(withToast(`${EMAIL_BASE}?kind=${encodeURIComponent(kind)}#email-${kind}`, err.message, 'error'));
        throw err;
      }
    } catch (err) { return next(err); }
  });

  const bankEditor = require('../lib/tprm/bank-editor');
  const bankSheet = require('../lib/tprm/bank-sheet');
  const QB = '/tprm/settings/question-bank';
  const canViewBank = req => access.isFirmUser(req.user) && access.firmCan(req.user, 'tp.view') && !!req.user.firm_id;
  const canEditBank = req => access.isFirmUser(req.user) && access.firmCan(req.user, bankEditor.PERMISSION) && !!req.user.firm_id;
  const bankForbidden = (req, res) => res.status(403).render('error', { user: req.user, message: 'Only a manager can change the question bank.' });
  const bankAudit = (req, action, details = {}) => logAction(req.user.id, null, action, 'tp_question_bank', null, details, auditCtx(req));
  const bankBack = (req, url, message, kind) => req.res.redirect(withToast(url, message, kind));

  async function bankAction(req, res, next, fn, { back = QB } = {}) {
    try {
      if (!canEditBank(req)) return bankForbidden(req, res);
      try {
        return await fn();
      } catch (err) {
        if (err instanceof TprmError && [400, 404, 409].includes(err.status)) return bankBack(req, typeof back === 'function' ? back() : back, err.message, 'error');
        if (err instanceof TprmError && err.status === 403) return bankForbidden(req, res);
        throw err;
      }
    } catch (err) { return next(err); }
  }

  function bankRows(content, base, filter) {
    const baseById = new Map(((base && base.questions) || []).map(q => [q.id, q]));
    const changed = new Map();
    if (base) for (const c of bankEditor.diff(base, content).changed) changed.set(c.id, c.fields);
    const term = String(filter.q || '').trim().toLowerCase().slice(0, 100);
    const set = String(filter.set || '');
    const rows = [];
    for (const q of content.questions || []) {
      if (set && q.set !== set) continue;
      if (term && !`${q.id} ${q.theme || ''} ${q.question || ''} ${q.domain || ''} ${q.pack || ''}`.toLowerCase().includes(term)) continue;
      rows.push({ q, group: q.set === 'Base' ? q.domain : q.pack, added: !!base && !baseById.has(q.id), changed: changed.get(q.id) || null });
    }
    const retired = base ? (base.questions || []).filter(q => !(content.questions || []).some(x => x.id === q.id)) : [];
    return { rows, retired, term, set };
  }

  app.get(QB, requireAuth, async (req, res, next) => {
    try {
      if (!canViewBank(req)) return res.status(403).render('error', { user: req.user, message: 'The question bank is for consulting-team accounts.' });
      const st = await bankEditor.state(db);
      if (!st.latest) return res.status(404).render('error', { user: req.user, message: 'No question bank is published yet.' });
      const content = st.draft ? st.draft.content : st.latest.content;
      const view = bankRows(content, st.draft ? st.latest.content : null, req.query || {});
      return res.render('tprm_question_bank', {
        user: req.user, active: 'tprm-portfolio', st, view, canEdit: canEditBank(req),
        history: await bankEditor.history(db), inUse: await bankEditor.inUse(db),
        protectedIds: bankEditor.protectedIds(content), rulebookSet: bankEditor.RULEBOOK_SET,
        sets: [...new Set((content.questions || []).map(q => q.set))],
        groups: (() => {
          const out = [];
          for (const q of content.questions || []) {
            if (q.set !== 'Base' && q.set !== 'Module') continue;
            const title = q.set === 'Base' ? q.domain : q.pack;
            let g = out.find(x => x.set === q.set && x.title === title);
            if (!g) { g = { set: q.set, title, count: 0, last: q.id }; out.push(g); }
            g.count += 1;
            g.last = q.id;
          }
          return out;
        })(),
      });
    } catch (err) { return next(err); }
  });

  app.get(`${QB}/export.xlsx`, requireAuth, async (req, res, next) => {
    try {
      if (!canViewBank(req)) return res.status(403).end();
      const st = await bankEditor.state(db);
      if (!st.latest) return res.status(404).end();
      const draft = !!st.draft;
      const buffer = await bankSheet.buildWorkbook(draft ? st.draft.content : st.latest.content,
        draft ? `Question bank draft, based on version ${st.latest.version}` : `Question bank, ${st.latest.label}`, await guides.forFirm(db, firmId(req)));
      res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.set('Content-Disposition', `attachment; filename="question-bank-${draft ? 'draft' : `version-${st.latest.version}`}.xlsx"`);
      res.set('X-Content-Type-Options', 'nosniff');
      return res.status(200).send(buffer);
    } catch (err) { return next(err); }
  });

  app.post(`${QB}/draft`, requireAuth, (req, res, next) => bankAction(req, res, next, async () => {
    await bankEditor.startDraft(db, req.user);
    await bankAudit(req, 'tprm_question_bank_draft_started');
    return bankBack(req, QB, 'Draft started. Nothing changes for anyone until you publish it.');
  }));

  app.post(`${QB}/draft/discard`, requireAuth, (req, res, next) => bankAction(req, res, next, async () => {
    const r = await bankEditor.discard(db, req.user);
    if (r.discarded) await bankAudit(req, 'tprm_question_bank_draft_discarded');
    return bankBack(req, QB, r.discarded ? 'Draft discarded' : 'There was no draft to discard');
  }));

  app.post(`${QB}/import`, requireAuth, xlsxUpload.single('sheet'), (req, res, next) => bankAction(req, res, next, async () => {
    if (!req.file || !/\.xlsx$/i.test(String(req.file.originalname || ''))) return bankBack(req, QB, 'Choose the question bank Excel file (.xlsx) to upload.', 'error');
    const rows = await bankSheet.parseUpload(req.file.buffer);
    const sheet = require('../lib/tprm/question-sheet');
    const current = await guides.forFirm(db, firmId(req), rows.map(r => r.id));
    const ruleRows = rows.filter(r => !r.retire && sheet.rulesChanged(k => (r.cells[k] === undefined ? null : r.cells[k]), current.get(r.id)))
      .map(r => ({ id: r.id, rules: sheet.rulesFromCells(k => (r.cells[k] === undefined ? null : r.cells[k]), current.get(r.id)) }));
    if (ruleRows.length && !access.firmCan(req.user, guides.PERMISSION)) return bankForbidden(req, res);
    const r = await bankEditor.importRows(db, req.user, rows);
    const g = ruleRows.length ? await guides.saveMany(db, req.user, ruleRows) : { saved: 0 };
    await bankAudit(req, 'tprm_question_bank_imported', { changed: r.changed, retired: r.retired, rows: r.rows, marking_rules: g.saved });
    const parts = [];
    if (r.changed || r.retired) parts.push(`${r.changed} question${r.changed === 1 ? '' : 's'} changed and ${r.retired} retired in the draft`);
    if (g.saved) parts.push(`marking rules saved for ${g.saved} question${g.saved === 1 ? '' : 's'}`);
    if (!parts.length) return bankBack(req, QB, 'File read: nothing in it differs from the bank.');
    const msg = `File read: ${parts.join(', and ')}.`;
    return bankBack(req, r.changed || r.retired ? `${QB}/publish` : QB, r.changed || r.retired ? `${msg} Check the changes below.` : msg);
  }));

  async function renderQuestion(req, res, { id = null, like = null, values = null, errors = [], status = 200, newSection = false }) {
    const st = await bankEditor.state(db);
    if (!st.latest) return res.status(404).render('error', { user: req.user, message: 'No question bank is published yet.' });
    if (!id && !st.draft) return res.redirect(withToast(QB, 'Start a draft first.', 'error'));
    const content = st.draft ? st.draft.content : st.latest.content;
    const q = id ? (content.questions || []).find(x => x.id === id) : null;
    const likeQ = like ? (content.questions || []).find(x => x.id === like) : null;
    if ((id && !q) || (!id && !likeQ)) return res.status(404).render('error', { user: req.user, message: 'This question is not in the question bank.' });
    const baseQ = id && st.draft ? (st.latest.content.questions || []).find(x => x.id === id) || null : null;
    return res.status(status).render('tprm_question_bank_question', {
      user: req.user, active: 'tprm-portfolio', st, q, like: likeQ, baseQ, values: values || q || { min_tier: likeQ && likeQ.min_tier, theme: newSection ? '' : likeQ && likeQ.theme },
      errors, canEdit: canEditBank(req) && !!st.draft, tiers: bankEditor.TIERS, limits: bankEditor.LIMITS,
      guide: q && req.user.firm_id ? (await guides.forFirm(db, firmId(req), [q.id])).get(q.id) || null : null,
      canEditGuide: access.isFirmUser(req.user) && access.firmCan(req.user, guides.PERMISSION) && !!req.user.firm_id,
      isProtected: q ? bankEditor.protectedIds(content).has(q.id) || q.set === bankEditor.RULEBOOK_SET : false,
      nextId: likeQ && st.draft ? bankEditor.nextId(content, likeQ.id.split('-')[0]) : null,
      candidates: (() => {
        const me = q || likeQ;
        if (!me || me.set === bankEditor.RULEBOOK_SET || newSection) return [];
        const all = content.questions || [];
        const limit = q ? all.indexOf(q) : all.length;
        return all.slice(0, limit).filter(x => x.set === me.set && (x.pack || null) === (me.pack || null) && (me.set !== 'Base' || x.domain === me.domain))
          .map(x => ({ id: x.id, theme: x.theme, options: x.options || [] }));
      })(),
      newSection, newTypes: bankEditor.NEW_ANSWER_TYPES, typeLabels: require('../lib/tprm/answer-rules').ANSWER_TYPE_LABELS,
      ops: require('../lib/tprm/questionnaire-assembly').RULE_OPS, opLabels: require('../lib/tprm/questionnaire-assembly').RULE_OP_LABELS,
    });
  }

  app.get(`${QB}/add`, requireAuth, async (req, res, next) => {
    try {
      if (!canEditBank(req)) return bankForbidden(req, res);
      const st = await bankEditor.state(db);
      const content = st.draft ? st.draft.content : (st.latest ? st.latest.content : { questions: [] });
      const lastBase = [...(content.questions || [])].reverse().find(x => x.set === 'Base');
      if (req.query.new === '1' && lastBase) return await renderQuestion(req, res, { like: lastBase.id, newSection: true });
      return await renderQuestion(req, res, { like: String(req.query.like || '') });
    } catch (err) { return next(err); }
  });

  app.post(`${QB}/add`, requireAuth, (req, res, next) => bankAction(req, res, next, async () => {
    try {
      const r = await bankEditor.addQuestion(db, req.user, req.body || {});
      await bankAudit(req, 'tprm_question_bank_question_added', { question: r.id, beside: String(req.body.like || '') });
      return bankBack(req, `${QB}?q=${encodeURIComponent(r.id)}`, `${r.id} added to the draft`);
    } catch (err) {
      if (err instanceof TprmError && err.status === 400 && err.errors) return await renderQuestion(req, res, { like: String(req.body.like || ''), values: req.body, errors: err.errors, status: 400, newSection: !!req.body.new_section_shown });
      throw err;
    }
  }));

  app.post(`${QB}/sections/rename`, requireAuth, (req, res, next) => bankAction(req, res, next, async () => {
    const r = await bankEditor.renameSection(db, req.user, req.body || {});
    await bankAudit(req, 'tprm_question_bank_section_renamed', { from: String(req.body.section || '').slice(0, 80), to: r.section });
    return bankBack(req, `${QB}#sections`, `Section renamed to ${r.section}`);
  }, { back: `${QB}#sections` }));

  app.post(`${QB}/sections/move`, requireAuth, (req, res, next) => bankAction(req, res, next, async () => {
    const r = await bankEditor.moveSection(db, req.user, req.body || {});
    await bankAudit(req, 'tprm_question_bank_section_moved', { section: r.section, dir: req.body.dir === 'up' ? 'up' : 'down' });
    return bankBack(req, `${QB}#sections`, `${r.section} moved`);
  }, { back: `${QB}#sections` }));

  app.get(`${QB}/questions/:id`, requireAuth, async (req, res, next) => {
    try {
      if (!canViewBank(req)) return res.status(403).render('error', { user: req.user, message: 'The question bank is for consulting-team accounts.' });
      return await renderQuestion(req, res, { id: String(req.params.id) });
    } catch (err) { return next(err); }
  });

  app.post(`${QB}/questions/:id`, requireAuth, (req, res, next) => bankAction(req, res, next, async () => {
    const id = String(req.params.id);
    try {
      await bankEditor.updateQuestion(db, req.user, id, req.body || {});
      await bankAudit(req, 'tprm_question_bank_question_changed', { question: id });
      return bankBack(req, `${QB}/questions/${encodeURIComponent(id)}`, `${id} saved in the draft`);
    } catch (err) {
      if (err instanceof TprmError && err.status === 400 && err.errors) return await renderQuestion(req, res, { id, values: req.body, errors: err.errors, status: 400 });
      throw err;
    }
  }, { back: () => `${QB}/questions/${encodeURIComponent(String(req.params.id))}` }));

  app.post(`${QB}/questions/:id/retire`, requireAuth, (req, res, next) => bankAction(req, res, next, async () => {
    const id = String(req.params.id);
    await bankEditor.retireQuestion(db, req.user, id, req.body || {});
    await bankAudit(req, 'tprm_question_bank_question_retired', { question: id });
    return bankBack(req, QB, `${id} retired in the draft. Its number will not be used again.`);
  }, { back: () => `${QB}/questions/${encodeURIComponent(String(req.params.id))}` }));

  app.post(`${QB}/questions/:id/restore`, requireAuth, (req, res, next) => bankAction(req, res, next, async () => {
    const id = String(req.params.id);
    await bankEditor.restoreQuestion(db, req.user, id, req.body || {});
    await bankAudit(req, 'tprm_question_bank_question_restored', { question: id });
    return bankBack(req, `${QB}?q=${encodeURIComponent(id)}`, `${id} brought back`);
  }));

  app.get(`${QB}/publish`, requireAuth, async (req, res, next) => {
    try {
      if (!canEditBank(req)) return bankForbidden(req, res);
      const st = await bankEditor.state(db);
      if (!st.draft) return res.redirect(withToast(QB, 'Start a draft first.', 'error'));
      const base = st.latest.content;
      const byId = new Map((base.questions || []).map(q => [q.id, q]));
      const draftById = new Map((st.draft.content.questions || []).map(q => [q.id, q]));
      const errors = st.stale ? [] : bankEditor.validate(base, st.draft.content, await bankEditor.everUsedIds(db));
      return res.render('tprm_question_bank_publish', {
        user: req.user, active: 'tprm-portfolio', st, d: st.diff, byId, draftById, errors, fields: bankEditor.EDITABLE,
        nextVersion: Number(st.latest.version) + 1, fieldNames: require('../lib/tprm/question-sheet').FIELD_NAMES, fieldText: require('../lib/tprm/question-sheet').fieldText,
      });
    } catch (err) { return next(err); }
  });

  app.post(`${QB}/publish`, requireAuth, (req, res, next) => bankAction(req, res, next, async () => {
    const r = await bankEditor.publish(db, req.user, req.body || {});
    await bankAudit(req, 'tprm_question_bank_published', { version: r.version, added: r.diff.added, retired: r.diff.retired, changed: r.diff.changed.map(c => c.id) });
    return bankBack(req, QB, `Version ${r.version} published. New questionnaires use it from now on; ones already prepared keep their version.`);
  }, { back: `${QB}/publish` }));

  const scope = require('../lib/tprm/scope');
  const canAccessSettings = req => access.isFirmUser(req.user) && !!req.user.firm_id && access.firmCan(req.user, scope.SETTINGS_PERMISSION);
  const accessForbidden = (req, res) => res.status(403).render('error', { user: req.user, message: 'Only a manager can change who sees which third parties.' });
  app.get('/tprm/settings/access', requireAuth, async (req, res) => {
    if (!canAccessSettings(req)) return accessForbidden(req, res);
    res.render('tprm_settings_access', { user: req.user, active: 'tprm-portfolio', ownOnly: await scope.ownOnly(db, firmId(req)) });
  });
  app.post('/tprm/settings/access', requireAuth, async (req, res) => {
    if (!canAccessSettings(req)) return accessForbidden(req, res);
    const result = await scope.setOwnOnly(db, req.user, req.body);
    if (result.changed) {
      await logAction(req.user.id, null, 'tprm_consultant_scope_changed', 'firm', firmId(req), { consultants_own_only: result.value }, auditCtx(req));
    }
    res.redirect(withToast('/tprm/settings/access', result.changed ? 'Saved' : 'No changes to save'));
  });

  const deciders = require('../lib/tprm/deciders');
  const DECIDERS_BASE = '/tprm/settings/confirm-and-issue';
  const canDecidersSettings = req => access.isFirmUser(req.user) && !!req.user.firm_id && deciders.isManager(req.user);
  const decidersForbidden = (req, res) => res.status(403).render('error', { user: req.user, message: deciders.FORBIDDEN });
  app.get(DECIDERS_BASE, requireAuth, async (req, res) => {
    if (!canDecidersSettings(req)) return decidersForbidden(req, res);
    res.render('tprm_settings_deciders', { user: req.user, active: 'tprm-portfolio', setting: await deciders.setting(db, firmId(req)), label: deciders.LABEL });
  });
  app.post(DECIDERS_BASE, requireAuth, async (req, res) => {
    if (!canDecidersSettings(req)) return decidersForbidden(req, res);
    try {
      const result = await deciders.set(db, req.user, req.body);
      if (result.changed) {
        await logAction(req.user.id, null, 'tprm_decider_setting_changed', 'firm', firmId(req), { lead_or_manager_decides: result.enabled }, auditCtx(req));
      }
      res.redirect(withToast(DECIDERS_BASE, !result.changed ? 'No changes to save'
        : result.enabled ? 'Saved: only the review lead or a manager confirms criticality and issues recommendations' : 'Saved: anyone who manages third parties confirms criticality, and the author issues'));
    } catch (err) {
      if (err instanceof TprmError && err.status === 409) return res.redirect(withToast(DECIDERS_BASE, err.message, 'error'));
      if (err instanceof TprmError && err.status === 403) return decidersForbidden(req, res);
      throw err;
    }
  });
}

module.exports = { register, BASE };
