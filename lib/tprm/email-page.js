'use strict';

const rules = require('./email-rules');
const std = require('./email-standard');
const render = require('./email-render');
const templates = require('./email-templates');
const signatures = require('./signatures');
const { TprmError } = require('./errors');

const EXAMPLE_LINK = '/vendor/q/example-link-for-preview';

async function firmName(db, firmId) {
  const lh = await require('./letterhead').getLetterhead(db, firmId).catch(() => null);
  return lh ? lh.displayName : '';
}

async function rowsFor(db, firmId) {
  const rows = await db.prepare(`SELECT t.id, t.kind, t.subject, t.headline, t.opening, t.closing, t.format, t.config, t.row_version, t.updated_at, u.name AS updated_by_name
    FROM tp_email_templates t LEFT JOIN users u ON u.id = t.updated_by WHERE t.firm_id = ?`).all(Number(firmId));
  return new Map(rows.map(r => [r.kind, r]));
}

function statusOf(item) {
  if (!item.row) return 'standard';
  return rules.isStandard(item.kind, item.cfg) && !item.override ? 'standard' : 'changed';
}

const STATUS_LABELS = Object.freeze({ standard: 'Standard', changed: 'Changed by the firm', own: 'Your own' });

async function listModel(db, firmId, query = {}) {
  const rows = await rowsFor(db, firmId);
  const search = String(query.q || '').trim().toLowerCase().slice(0, 100);
  const audience = ['supplier', 'client', 'team'].includes(query.to) ? query.to : '';
  const status = ['standard', 'changed', 'own'].includes(query.status) ? query.status : '';
  const onOff = ['on', 'off'].includes(query.state) ? query.state : '';
  const all = rules.KINDS.map(kind => {
    const item = rules.fromRow(kind, rows.get(kind) || null);
    return {
      kind, group: item.rule.group, name: item.rule.name(item.cfg), when: rules.whenText(kind, item.cfg), who: rules.whoText(kind, item.cfg),
      status: statusOf(item), statusLabel: STATUS_LABELS[statusOf(item)], on: item.cfg.enabled, byHand: !!item.rule.byHand,
    };
  });
  const own = require('./own-emails');
  for (const item of await own.listFor(db, firmId)) {
    all.push({ kind: item.kind, ownId: item.id, group: 'own', name: item.cfg.name, when: own.whenText(item.cfg), who: own.whoText(item.cfg),
      status: 'own', statusLabel: STATUS_LABELS.own, on: item.cfg.enabled, byHand: item.cfg.trigger.type === 'hand' });
  }
  const shown = all.filter(x => (!audience || x.group === audience) && (!status || x.status === status) && (!onOff || (onOff === 'on') === x.on)
    && (!search || `${x.name} ${x.when} ${x.who}`.toLowerCase().includes(search)));
  const groups = Object.entries({ ...rules.GROUP_LABELS, own: 'Your emails' }).map(([key, label]) => ({ key, label, items: shown.filter(x => x.group === key) })).filter(g => g.items.length);
  return { groups, total: all.length, shown: shown.length, filters: { q: search, to: audience, status, state: onOff } };
}

async function examples(db, firmId) {
  return await db.prepare(`SELECT a.id, a.workspace_id, t.name AS supplier, COALESCE(w.brand_display_name, w.client_name) AS client
    FROM tp_assessments a JOIN tp_third_parties t ON t.workspace_id = a.workspace_id AND t.id = a.third_party_id
    JOIN workspaces w ON w.id = a.workspace_id
    WHERE w.firm_id = ? AND a.status <> 'cancelled'
      AND a.id = (SELECT MAX(x.id) FROM tp_assessments x WHERE x.workspace_id = a.workspace_id AND x.third_party_id = a.third_party_id AND x.status <> 'cancelled')
    ORDER BY lower(t.name), lower(COALESCE(w.brand_display_name, w.client_name)) LIMIT 300`).all(Number(firmId));
}

async function exampleBase(db, firmId, exampleId) {
  const id = Number(exampleId);
  if (!Number.isSafeInteger(id) || id < 1) return null;
  const row = await db.prepare(`SELECT a.workspace_id FROM tp_assessments a JOIN workspaces w ON w.id = a.workspace_id WHERE a.id = ? AND w.firm_id = ?`).get(id, Number(firmId));
  return row ? await require('./messages').base(db, row.workspace_id, id) : null;
}

async function latestLink(db, b) {
  return await db.prepare(`SELECT r.id, r.recipient_name, r.recipient_email, r.created_at, r.emailed_at, r.expires_at, r.status, r.created_by, r.questionnaire_id, r.workspace_id
    FROM tp_vendor_requests r JOIN tp_questionnaires q ON q.workspace_id = r.workspace_id AND q.id = r.questionnaire_id
    WHERE r.workspace_id = ? AND r.assessment_id = ? ORDER BY (r.status = 'active') DESC, (q.kind = 'primary') DESC, r.created_at DESC LIMIT 1`).get(b.ws.id, b.a.id);
}

async function mainContact(db, b) {
  return await db.prepare(`SELECT name, email FROM tp_vendor_people WHERE workspace_id = ? AND third_party_id = ? AND status = 'active' AND role = 'main'`).get(b.ws.id, b.a.third_party_id);
}

async function sampleData(db, kind, b, fName, overrides = null) {
  const S = templates.SAMPLE;
  const base = { ...S, firmName: fName || S.firmName, url: `${require('../email').appBaseUrl()}${EXAMPLE_LINK}`, signIn: false, facts: { total: S.total, sections: 12 },
    conditions: S.conditions, sections: S.sections, comments: null, count: 1 };
  if (std.REPORT_LINK_KINDS.includes(kind)) base.links = { report: `${require('../email').appBaseUrl()}/workspaces/${b ? b.ws.id : 0}/client-portal/third-party-risk/recommendations/0/report.pdf` };
  if (!b) return base;
  const ov = overrides || {};
  const rule = rules.RULES[kind];
  const d = { ...base, clientName: b.clientName, thirdPartyName: b.a.third_party_name, firmName: b.firmName || base.firmName };
  const qLib = require('./questionnaires');
  const messages = require('./messages');
  let qRow = null;
  if (ov.questionnaireId) {
    qRow = await db.prepare(`SELECT id, kind, template, vendor_question_count, sections, status FROM tp_questionnaires WHERE workspace_id = ? AND assessment_id = ? AND id = ?`)
      .get(b.ws.id, b.a.id, Number(ov.questionnaireId));
  }
  const link = ov.questionnaireId
    ? await db.prepare(`SELECT r.id, r.recipient_name, r.recipient_email, r.created_at, r.emailed_at, r.expires_at, r.status, r.created_by, r.questionnaire_id, r.workspace_id
        FROM tp_vendor_requests r WHERE r.workspace_id = ? AND r.assessment_id = ? AND r.questionnaire_id = ?
        ORDER BY (r.status = 'active') DESC, r.created_at DESC LIMIT 1`).get(b.ws.id, b.a.id, Number(ov.questionnaireId))
    : await latestLink(db, b);
  if (!qRow) {
    qRow = link
      ? await db.prepare(`SELECT id, kind, template, vendor_question_count, sections, status FROM tp_questionnaires WHERE workspace_id = ? AND id = ?`).get(b.ws.id, link.questionnaire_id)
      : await db.prepare(`SELECT id, kind, template, vendor_question_count, sections, status FROM tp_questionnaires WHERE workspace_id = ? AND assessment_id = ? AND kind = 'primary' LIMIT 1`).get(b.ws.id, b.a.id);
  }
  if (qRow) {
    const secs = Array.isArray(qRow.sections) ? qRow.sections : [];
    const total = Number(qRow.vendor_question_count) || 0;
    d.facts = { total, sections: secs.length };
    try {
      d.facts = await require('./vendor-answers').invitationFacts(db, { workspaceId: b.ws.id, assessmentId: b.a.id, questionnaireId: Number(qRow.id), firmId: b.ws.firm_id, clientName: b.clientName });
    } catch (err) {
      console.error('[tprm.email-page.facts]', err && err.message);
    }
    const counts = await messages.answeredCount(db, b.ws.id, qRow.id, total);
    d.answered = counts.answered;
    d.total = counts.total;
    d.questionnaireId = Number(qRow.id);
    const QL = require('./question-labels');
    const sampleLabel = (await QL.clarificationEmailData(db, b.ws, [{ questionnaire_id: qRow.id, question_id: d.questionId, body: d.body }])).questionLabel;
    if (/^question \d/.test(sampleLabel)) d.questionLabel = sampleLabel;
    d.questionRef = (await QL.questionLabels(db, b.ws, [qRow.id])).ref(qRow.id, d.questionId);
    if (qRow.kind === 'extra') d.questionnaireTitle = qLib.titleOf(qRow);
  }
  if (link) {
    d.until = b.f.day(link.expires_at);
    d.sentDay = b.f.day(link.emailed_at || link.created_at);
    d.questionnaireId = Number(link.questionnaire_id);
  }
  if (ov.expiresInDays != null && Number(ov.expiresInDays) > 0) {
    d.until = b.f.day(new Date(Date.now() + Number(ov.expiresInDays) * 86400000));
  }
  const lead = await rules.leadOf(db, b);
  d.contact = ov.senderUser && ov.senderUser.email
    ? { name: ov.senderUser.name || '', email: ov.senderUser.email }
    : (lead ? { name: lead.name || '', email: lead.email } : null);
  let toEmail = '';
  if (rule.evidence) {
    const r = await evidenceContact(db, b);
    d.url = kind === 'conditions_link' ? base.url : null;
    if (r) { d.toName = r.to.name || ''; toEmail = r.to.email || ''; d.linkUntil = r.linkUntil ? b.f.day(r.linkUntil) : ''; }
    if (kind === 'conditions_link') {
      const condRows = await db.prepare(`SELECT c.description, c.due_date::text AS due_date FROM tp_conditions c
        JOIN tp_recommendations r ON r.workspace_id = c.workspace_id AND r.id = c.recommendation_id
        WHERE c.workspace_id = ? AND r.assessment_id = ? AND r.status = 'issued' AND c.owner = 'vendor' AND c.status IN ('open', 'changes_requested')
        ORDER BY c.position, c.id`).all(b.ws.id, b.a.id);
      if (condRows.length) d.conditions = condRows.map(c => ({ text: c.description, due: c.due_date ? b.f.day(c.due_date) : '' }));
    }
  } else if (rule.group === 'supplier') {
    const gone = link ? await require('./link-access').recipientGone(db, { ...link, workspace_id: b.ws.id }) : true;
    const main = await mainContact(db, b);
    if (link && !gone) { d.toName = link.recipient_name || ''; toEmail = link.recipient_email || ''; }
    else if (main) { d.toName = main.name || ''; toEmail = main.email || ''; if (link) d.signIn = true; }
    else d.toName = '';
  } else if (rule.group === 'client') {
    const owner = await rules.userById(db, b.a.client_decision_owner_id);
    d.toName = owner ? owner.name || '' : S.toName;
    toEmail = owner && owner.email ? owner.email : '';
  } else {
    d.toName = lead ? lead.name || '' : S.toName;
    toEmail = lead && lead.email ? lead.email : '';
  }
  if (ov.recipientName) d.toName = String(ov.recipientName).trim();
  if (ov.recipientEmail) toEmail = String(ov.recipientEmail).trim();
  if (d.signIn) d.url = `${require('../email').appBaseUrl()}${require('./vendor-session').PORTAL_PATH}sign-in`;
  d._toEmail = toEmail;
  return d;
}

async function evidenceContact(db, b) {
  const rec = await db.prepare(`SELECT id FROM tp_recommendations WHERE workspace_id = ? AND assessment_id = ? AND status = 'issued' ORDER BY version DESC LIMIT 1`).get(b.ws.id, b.a.id);
  if (rec) return await require('./messages').conditionRecipientFor(db, b, rec.id);
  const main = await mainContact(db, b);
  return main && main.email ? { to: { name: main.name, email: main.email }, linkUntil: null } : null;
}

async function previewItem(db, firmId, kind, draftCfg) {
  const item = await rules.load(db, firmId, kind);
  if (draftCfg) return { ...item, cfg: draftCfg };
  return item;
}

async function previewSigner(db, kind, b, viewerId) {
  const who = signatures.signer(kind);
  if (!who) return { who: null, person: '', self: false, has: false, sig: null };
  if (who === 'lead' && b) {
    const lead = await rules.leadOf(db, b);
    const sig = lead ? await signatures.forUser(db, lead.id) : null;
    return { who, person: lead ? lead.name || lead.email : '', self: !!(lead && Number(lead.id) === Number(viewerId)), noLead: !lead, has: !!sig, sig };
  }
  const sig = viewerId ? await signatures.forUser(db, viewerId) : null;
  return { who, person: '', self: true, has: !!sig, sig };
}

async function preview(db, firmId, kind, { cfg = null, item = null, exampleId = null, as = 'html', viewerId = null, overrides = null } = {}) {
  const it = item || await previewItem(db, firmId, kind, cfg);
  const b = await exampleBase(db, firmId, exampleId);
  const fName = await firmName(db, firmId);
  let d = await sampleData(db, kind, b, fName, overrides);
  const signer = await previewSigner(db, kind, b, viewerId);
  if (signer.sig) d.signature = signer.sig;
  if (b) d = await require('./messages').withLists(db, b, it, d);
  else if (it.cfg.wording) d = { ...d, openFindings: [{ title: 'Backups are not encrypted', severity: 'High' }], openConditions: [{ text: 'Encrypt the backups', owner: 'the supplier', due: '31 Jan 2027' }], unansweredQuestions: [{ id: 'IAM-04', text: '' }] };
  if (it.cfg.files) d = { ...d, ...(await require('./email-files').example(db, firmId, it.kind, it.cfg.files)) };
  const copy = as === 'copy';
  const view = copy ? rules.copyData(it, d) : d;
  const to = { name: d.toName || '', email: d._toEmail || '' };
  if (kind === 'vendor_invitation' && !copy && !it.cfg.wording && !d.files) {
    const m = await require('../email').sendVendorQuestionnaireEmail({ renderOnly: true, toEmail: to.email || 'x@example.invalid', toName: d.toName, clientName: d.clientName,
      thirdPartyName: d.thirdPartyName, url: d.url, expiresAt: new Date(), firmName: d.firmName, expiryDay: d.until, contact: d.contact, facts: d.facts, override: it.override,
      signature: it.cfg.signature !== false ? d.signature || null : null });
    return { ...m, empty: [], to, signer };
  }
  const m = rules.renderWith(it, view, copy ? { copy: true, copyNote: rules.copyNoteFor({ name: d.toName, email: 'their address' }) } : {});
  const probe = render.render(it.def, rules.wordingIn(kind, it.cfg, it.override), d);
  return { ...m, empty: probe.empty, to, signer };
}

async function whoWouldGet(db, firmId, kind, item, exampleId) {
  const b = await exampleBase(db, firmId, exampleId);
  const rule = item.rule;
  if (!b) return { example: null, people: [], note: 'Pick an example third party to see who would get it.' };
  const people = [];
  const add = (who, as) => { if (who && who.email) people.push({ name: who.name || '', email: who.email, as }); };
  let main = null;
  if (rule.portal) {
    main = null;
  } else if (rule.evidence) {
    const r = await evidenceContact(db, b);
    main = r ? r.to : null;
    add(main, kind === 'conditions_link' ? 'The person you send the evidence link to; this example shows the current evidence-link contact' : 'The evidence-link contact, or the main contact; condition emails carry no personal link');
  } else if (rule.group === 'supplier') {
    const link = await latestLink(db, b);
    const gone = link ? await require('./link-access').recipientGone(db, { ...link, workspace_id: b.ws.id }) : true;
    if (link && !gone) main = { name: link.recipient_name, email: link.recipient_email };
    else if (item.cfg.fallback !== false || !link) {
      const m = await mainContact(db, b);
      if (m) main = { name: m.name, email: m.email };
    }
    add(main, link && !gone ? 'Gets the email with the personal link' : 'Gets the email with a sign-in link');
  } else if (rule.group === 'client') {
    const owner = await rules.userById(db, b.a.client_decision_owner_id);
    main = owner;
    add(owner, 'The decision owner');
  } else if (!rule.portal) {
    const lead = await rules.leadOf(db, b);
    main = lead;
    add(lead, 'The review lead');
  }
  for (const c of await rules.copiesFor(db, b, item.cfg, rule, main && main.email)) add(c, `${c.label}, a copy without any personal link`);
  const fail = await rules.failing(db, b, item.cfg.conditions);
  const options = fail ? await rules.conditionOptions(db, firmId) : null;
  let note = '';
  if (!item.cfg.enabled) note = 'This email is turned off, so nobody gets it.';
  else if (fail) note = `Nobody gets it for this third party: it does not meet "${rules.conditionText(fail, options)}".`;
  else if (!people.length) note = rule.portal ? 'It goes to the person the event is about; there is no one to show for an example.' : 'Nobody can be reached for this third party, so it would be skipped.';
  return { example: `${b.a.third_party_name} at ${b.clientName}`, people: fail || !item.cfg.enabled ? [] : people, note };
}

function blocksView(kind, wording, def = std.defFor(kind)) {
  return (wording.blocks || []).map((b, i) => ({
    i, type: b.type, text: b.text || '', when: b.when || '', otherwise: !!b.otherwise, auto: b.auto || '',
    autoLabel: b.type === 'auto' ? ((def.autos[b.auto] || {}).label || b.auto) : '',
    whenLabel: b.when ? ((def.conds[b.when] || {}).label || b.when) : '',
    editorHtml: b.type === 'auto' ? '' : render.editorHtml(b.text || ''),
  }));
}

function variantsView(kind, list, def = std.defFor(kind)) {
  return (list || []).map((x, i) => ({ i, text: x.text || '', when: x.when || '', otherwise: !!x.otherwise, whenLabel: x.when ? ((def.conds[x.when] || {}).label || x.when) : '', note: x.note || null, locked: !!x.locked }));
}

async function pageModel(db, user, kind, { draft = null, exampleId = null, who = false, onlyClient = null } = {}) {
  const firmId = Number(user.firm_id);
  const item = await rules.load(db, firmId, kind);
  const cfg = draft ? draft.cfg : item.cfg;
  const shown = { ...item, cfg };
  const wording = draft && draft.wording ? draft.wording : rules.wordingIn(kind, cfg, item.override);
  const def = std.defFor(kind);
  const options = await rules.conditionOptions(db, firmId);
  const exampleList = (templates.canEdit(user) ? await examples(db, firmId) : []).filter(e => !onlyClient || Number(e.workspace_id) === Number(onlyClient));
  const ex = exampleId && exampleList.some(e => Number(e.id) === Number(exampleId)) ? Number(exampleId) : (exampleList[0] ? Number(exampleList[0].id) : null);
  const p = await preview(db, firmId, kind, { item: shown, exampleId: ex, viewerId: user.id });
  const history = await templates.versions(db, firmId, kind, 30);
  return {
    kind, item, cfg, rule: item.rule, name: item.rule.name(cfg), when: rules.whenText(kind, cfg), status: statusOf(item), statusLabel: STATUS_LABELS[statusOf(item)],
    standard: rules.standardConfig(kind), groupLabel: rules.GROUP_LABELS[item.rule.group].replace(/^To /, 'to '),
    copyLabels: rules.COPY_LABELS, stopLabels: rules.STOP_LABELS, fieldLabels: rules.FIELD_LABELS, ops: rules.OPS, options,
    conditionFields: rules.fieldsFor(kind), conditions: cfg.conditions,
    wording: { subject: variantsView(kind, wording.subject), heading: variantsView(kind, wording.heading), button: variantsView(kind, wording.button),
      buttonOn: wording.buttonOn !== false, smallPrint: variantsView(kind, wording.smallPrint), letterhead: wording.letterhead !== false, blocks: blocksView(kind, wording) },
    signature: { shown: signatures.signs(kind), on: cfg.signature !== false, who: p.signer.who, person: p.signer.person, self: p.signer.self, noLead: !!p.signer.noLead,
      has: p.signer.has, remind: signatures.REMIND_KINDS.includes(kind), example: !!ex },
    notes: std.NOTES, noteReason: std.NOTE_REASON, noteHtml: key => render.editorHtml(std.NOTES[key]),
    fields: Object.entries(def.fields).map(([key, f]) => ({ key, label: f.label })),
    conds: Object.entries(def.conds).map(([key, c]) => ({ key, label: c.label })),
    autos: Object.entries(def.autos).map(([key, a]) => ({ key, label: a.label })),
    ownLink: def.ownLink, namedLinks: (def.namedLinks || []).map(k => (k === 'report' ? std.REPORT_LINK : null)).filter(Boolean),
    examples: exampleList.map(e => ({ id: Number(e.id), label: `${e.supplier} at ${e.client}` })), example: ex,
    previewTo: p.to,
    differences: rules.differences(kind, cfg, item.override, options),
    checks: rules.checks(kind, cfg, p),
    who: who ? await whoWouldGet(db, firmId, kind, shown, ex) : null,
    history,
    clients: await require('./email-clients').listFor(db, firmId, item),
    files: await require('./email-files').listView(db, firmId, kind, item.cfg.files), fileLimits: require('./email-files').LIMITS,
    also: await Promise.all((item.rule.also || []).map(async k => ({ kind: k, name: rules.RULES[k].name((await rules.load(db, firmId, k)).cfg) }))),
    rowVersion: item.row ? item.row.row_version : 0,
    canEdit: templates.canEdit(user),
    legacyOnly: !!(item.override && !(item.cfg && item.cfg.wording)),
  };
}

async function saveFromForm(db, user, kind, body) {
  const item = await rules.load(db, user.firm_id, kind);
  const { cfg, errors, keepLegacy } = await rules.clean(db, user.firm_id, kind, body, item);
  if (body.intent === 'reset') {
    const clients = item.cfg.clients && Object.keys(item.cfg.clients).length ? item.cfg.clients : null;
    const choice = String(body.reset_clients || '');
    if (clients && !['keep', 'remove'].includes(choice)) return { confirm: true };
    if (clients && choice === 'keep') {
      await templates.saveRule(db, user, kind, { config: rules.stored(kind, { ...rules.standardConfig(kind), clients }), rowVersion: body.row_version,
        summary: 'Put back the standard email: people, timing, conditions and wording. The versions for one client are kept.' });
      return { reset: true };
    }
    await templates.saveRule(db, user, kind, { reset: true, rowVersion: body.row_version,
      summary: `Put back the standard email: people, timing, conditions and wording.${clients ? ' The versions for one client are removed too.' : ''}` });
    return { reset: true };
  }
  if (errors.length) throw new TprmError(400, errors.join(' '), { errors, draft: { cfg, wording: rules.wordingIn(kind, cfg, keepLegacy ? item.override : null) } });
  validateAcross(kind, cfg, await rules.load(db, user.firm_id, kind === 'vendor_reminder_7' ? 'vendor_reminder_1' : 'vendor_reminder_7'));
  const options = await rules.conditionOptions(db, user.firm_id);
  const after = { cfg, override: keepLegacy ? item.override : null };
  const summary = rules.changes(kind, item, after, options);
  await templates.saveRule(db, user, kind, { config: rules.stored(kind, cfg), keepLegacy, rowVersion: body.row_version, summary });
  return { saved: true, cfg };
}

function validateAcross(kind, cfg, other) {
  if (kind === 'vendor_reminder_7' && cfg.timing.days <= other.cfg.timing.days) {
    throw new TprmError(400, `This reminder must come before the other one, which goes ${rules.plural(other.cfg.timing.days, 'day')} before the link ends.`, { errors: [`This reminder must come before the other one, which goes ${rules.plural(other.cfg.timing.days, 'day')} before the link ends.`] });
  }
  if (kind === 'vendor_reminder_1' && cfg.timing.days >= other.cfg.timing.days) {
    throw new TprmError(400, `This reminder must come after the other one, which goes ${rules.plural(other.cfg.timing.days, 'day')} before the link ends.`, { errors: [`This reminder must come after the other one, which goes ${rules.plural(other.cfg.timing.days, 'day')} before the link ends.`] });
  }
}

async function draftFromForm(db, user, kind, body) {
  const item = await rules.load(db, user.firm_id, kind);
  const { cfg, errors, keepLegacy } = await rules.clean(db, user.firm_id, kind, body, item);
  return { item: { ...item, cfg, override: keepLegacy ? item.override : (cfg.wording ? null : item.override) }, cfg, errors, wording: rules.wordingIn(kind, cfg, keepLegacy ? item.override : null) };
}

async function sendTest(db, user, kind, item, exampleId) {
  if (!templates.canEdit(user)) throw new TprmError(403, 'Only a manager can change the emails.');
  if (!user.email) throw new TprmError(400, 'Your account has no email address to send the test to.');
  const m = await preview(db, user.firm_id, kind, { item, exampleId, viewerId: user.id });
  const email = require('../email');
  const r = await email.sendEmail({ to: user.email, subject: `Test: ${m.subject}`, html: m.html, text: m.text, firmId: user.firm_id,
    relatedType: `tprm_test:${kind}`, outboxRedactions: [EXAMPLE_LINK] });
  if (!r || !r.ok) throw new TprmError(400, `The test email could not be sent: ${String((r && r.error) || 'not sent').slice(0, 200)}`);
  if (r.provider === 'disabled') throw new TprmError(400, 'Email delivery is switched off on this server, so the test was not sent.');
  return { to: user.email };
}

async function versionPreview(db, firmId, kind, versionId, exampleId, viewerId = null) {
  const v = await templates.version(db, firmId, kind, versionId);
  if (!v) return null;
  const item = rules.fromRow(kind, v.is_standard ? null : { ...v, config: v.config });
  return await preview(db, firmId, kind, { item, exampleId, viewerId });
}

module.exports = { blocksView, variantsView, firmName, examples, exampleBase, listModel, pageModel, preview, previewItem, saveFromForm, draftFromForm, sendTest, versionPreview, whoWouldGet, sampleData, EXAMPLE_LINK, STATUS_LABELS };
