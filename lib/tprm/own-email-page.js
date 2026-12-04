'use strict';

const own = require('./own-emails');
const send = require('./own-email-send');
const render = require('./email-render');
const { TprmError } = require('./errors');
const { MONTHS } = require('./format');
const dayOf = s => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || '')); return m ? `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}` : s; };

const rules = () => require('./email-rules');
const page = () => require('./email-page');
const templates = () => require('./email-templates');
const signatures = () => require('./signatures');
const msg = () => require('./messages');

const ROLE_KEYS = Object.freeze(['contact', 'main', 'owner', 'sponsor', 'lead']);
const SAMPLE_GROUP = Object.freeze({ contact: 'supplier', main: 'supplier', owner: 'client', sponsor: 'client', lead: 'team' });

function withCfg(item, cfg) {
  return { ...item, cfg, def: own.defFor(cfg, item.kind), rule: own.ruleFor(cfg) };
}

function blankItem() {
  return own.itemFrom('own_0', null);
}

function rolesOf(cfg) {
  return ROLE_KEYS.filter(k => (k === 'lead' ? cfg.to.lead === 'to' : cfg.to[k]));
}

function sampleRecipient(role, d) {
  const S = templates().SAMPLE;
  const M = msg();
  const links = {
    supplier: { questionnaire: role === 'main' ? M.signInUrl() : M.abs(send.EXAMPLE_LINK), portal: M.signInUrl() },
    client: { recommendation: M.abs('/workspaces/0/client-portal/third-party-risk/recommendations/0'), report: M.abs('/workspaces/0/client-portal/third-party-risk/recommendations/0/report.pdf'), todo: M.abs('/workspaces/0/client-portal/third-party-risk/needs-you'), supplier_page: M.abs('/workspaces/0/client-portal/third-party-risk/third-parties/0') },
    team: { firm_page: M.abs('/tprm/clients/0/third-parties/0') },
  }[SAMPLE_GROUP[role]];
  const name = role === 'lead' ? (d.contact && d.contact.name) || S.contact.name : S.toName;
  return { key: role, role: SAMPLE_GROUP[role] === 'supplier' ? 'third_party' : SAMPLE_GROUP[role] === 'client' ? 'client' : 'consultant', group: SAMPLE_GROUP[role],
    label: own.TO_LABELS[role], to: { name, email: 'example@example.invalid' }, signIn: role === 'main', personal: role === 'contact', links };
}

function matchRole(r, role) {
  if (role === 'contact' || role === 'main') return r.key === role;
  return r.label === own.TO_LABELS[role];
}

async function previewModel(db, firmId, item, { exampleId = null, role = null, viewerId = null } = {}) {
  const cfg = item.cfg;
  const P = page();
  const b = await P.exampleBase(db, firmId, exampleId);
  const fName = await P.firmName(db, firmId);
  const roles = rolesOf(cfg);
  const want = roles.includes(role) ? role : roles[0] || 'contact';
  let common;
  let r = null;
  if (b) {
    const ctx = await send.exampleContext(db, b, cfg);
    common = await send.commonData(db, b, cfg, ctx);
    const { list } = await send.recipients(db, b, cfg, { link: ctx.link, preview: true });
    r = list.find(x => matchRole(x, want)) || null;
    if (!r && want === 'contact') r = list.find(x => x.key === 'contact') || null;
  } else {
    const S = templates().SAMPLE;
    common = { firmName: fName || S.firmName, clientName: S.clientName, thirdPartyName: S.thirdPartyName, contact: S.contact, leadName: S.contact.name, criticalityLabel: 'High',
      reviewDay: S.dueDay, until: S.until, sentDay: S.sentDay, total: S.total, answered: S.answered, triggerDay: S.dueDay, position: 1, conditionText: S.conditionText,
      dueDay: S.dueDay, ownerLabel: 'The supplier', documentTitle: S.documentTitle, documentKind: S.documentKind, expiresDay: S.expiresDay, serviceName: 'Hosted service',
      contractEndDay: S.dueDay, outcomeLabel: S.outcomeLabel };
  }
  const shown = r || sampleRecipient(want, common);
  let d = send.recipientData(item, common, shown);
  if (shown.links && shown.links.questionnaire && shown.personal) d.links = { ...d.links, questionnaire: msg().abs(send.EXAMPLE_LINK) };
  d.url = send.buttonUrl(cfg, d.links);
  const who = cfg.trigger.type === 'hand' ? 'sender' : 'lead';
  let sig = null;
  const lead = who === 'lead' && b ? await rules().leadOf(db, b) : null;
  const leadSig = lead ? await signatures().forUser(db, lead.id) : null;
  if (cfg.signature !== false) {
    if (who === 'lead' && b) sig = leadSig;
    else if (viewerId) sig = await signatures().forUser(db, viewerId);
  }
  if (sig) d.signature = sig;
  if (cfg.files) d = { ...d, ...(await require('./email-files').example(db, firmId, item.kind, cfg.files)) };
  const per = send.perItem(item, shown);
  if (b) d = await msg().withLists(db, b, per, d);
  else d = { ...d, openFindings: [{ title: 'Backups are not encrypted', severity: 'High' }], openConditions: [{ text: 'Encrypt the backups', owner: 'the supplier', due: '31 Jan 2027' }], unansweredQuestions: [{ id: 'IAM-04', text: '' }] };
  const signer = who === 'lead' && b
    ? { who, has: !!leadSig, person: lead ? lead.name || lead.email : '', self: !!(lead && Number(lead.id) === Number(viewerId)), noLead: !lead }
    : { who, has: !!(viewerId && await signatures().forUser(db, viewerId)), person: '', self: true, noLead: false };
  return { b, d, per, shown, found: !!r, role: want, roles, signer };
}

async function preview(db, firmId, item, { exampleId = null, as = 'html', role = null, viewerId = null } = {}) {
  const R = rules();
  const p = await previewModel(db, firmId, item, { exampleId, role, viewerId });
  const copy = as === 'copy';
  const m = R.renderWith(p.per, copy ? R.copyData(p.per, p.d) : p.d, copy ? { copy: true, copyNote: R.copyNoteFor({ name: p.d.toName, email: 'their address' }) } : {});
  const probe = render.render(p.per.def, p.per.cfg.wording, p.d);
  return { ...m, empty: probe.empty, to: { name: p.d.toName, label: p.shown.label }, found: p.found, role: p.role, roles: p.roles, example: p.b, data: p.d, signer: p.signer };
}

async function whoWouldGet(db, firmId, item, exampleId) {
  const b = await page().exampleBase(db, firmId, exampleId);
  if (!b) return { example: null, people: [], note: 'Pick an example third party to see who would get it.' };
  const cfg = item.cfg;
  const ctx = await send.exampleContext(db, b, cfg);
  const people = [];
  const why = await send.blocked(db, { ...item, cfg: { ...cfg, enabled: true } }, b);
  const { list, notes } = await send.recipients(db, b, cfg, { link: ctx.link });
  const cs = await send.settingsOf(db, b.ws.id);
  for (const r of list) {
    if (r.group === 'supplier' && cfg.trigger.type !== 'hand' && cs && !cs.vendor_reminders) { notes.push(`${r.to.name || r.to.email} is skipped: the client has switched emails to its suppliers off.`); continue; }
    const used = own.linksUsed(cfg).has('questionnaire');
    people.push({ name: r.to.name || '', email: r.to.email, as: `${r.label}${used ? (r.personal ? ', with their own questionnaire link' : r.links.questionnaire ? ', with a sign-in link' : ', without the questionnaire link') : ''}` });
  }
  const copies = await rules().copiesFor(db, b, cfg, { copies: ['lead', 'address'] }, people[0] && people[0].email);
  for (const c of copies) people.push({ name: c.name || '', email: c.email, as: `${c.label}, a copy without any personal link` });
  let note = notes.join(' ');
  if (!cfg.enabled) note = `It is turned off, so nobody gets it now. When it is on: ${note || 'as listed.'}`;
  if (why) return { example: `${b.a ? b.a.third_party_name : b.tp.name} at ${b.clientName}`, people: [], note: `Nobody gets it for this third party: ${why}.` };
  if (!people.length) note = `${note} Nobody can be reached for this third party, so it would be skipped.`.trim();
  return { example: `${b.a ? b.a.third_party_name : b.tp.name} at ${b.clientName}`, people, note, when: ctx.data.triggerDay || '' };
}

function checks(item, p) {
  const cfg = item.cfg;
  const out = [];
  const empty = (p && p.empty) || [];
  out.push(empty.length ? { ok: false, text: `For the example, these are empty: ${empty.map(f => `{${f}}`).join(', ')}` } : { ok: true, text: 'Every field has a value for the example' });
  const used = own.linksUsed(cfg);
  if (used.has('questionnaire')) {
    const has = p && p.data && p.data.links && p.data.links.questionnaire;
    out.push(has ? { ok: true, text: 'The questionnaire link is available for the example' } : { ok: false, text: 'The example has no open questionnaire link: the link is left out and the paragraphs that need it can be hidden with Show only if' });
  }
  const groups = new Set(rolesOf(cfg).map(r => SAMPLE_GROUP[r]));
  for (const k of used) {
    const g = (own.LINKS[k] || {}).group;
    if (g && !groups.has(g)) out.push({ ok: false, text: `"${own.LINKS[k].label}" only works for ${g === 'supplier' ? 'people at the supplier' : g === 'client' ? 'people at the client' : 'the review lead'}; nobody like that gets this email, so it shows as plain words` });
  }
  if (cfg.trigger.type === 'date') {
    const once = own.ITEM_ONCE[own.itemOf(cfg.trigger)] || 'item';
    out.push({ ok: true, text: cfg.repeat.times > 1 ? `Sent at most ${cfg.repeat.times} times per ${once}, ${rules().plural(cfg.repeat.every, 'day')} apart, each recorded once` : `Sent at most once per ${once}` });
    out.push({ ok: true, text: 'Never more than once a day to the same person for the same item' });
    out.push({ ok: true, text: cfg.stop ? `Stops when ${own.STOPS[cfg.stop]}` : `${own.ITEM_STOPS[own.itemOf(cfg.trigger)] || 'Stops after the last repeat'}` });
    out.push({ ok: null, text: item.startsOn ? `Dates before ${dayOf(item.startsOn)} are skipped, so it sends no backlog` : 'When turned on, dates before that day are skipped, so it sends no backlog' });
  } else if (cfg.trigger.type === 'event') out.push({ ok: true, text: 'Sent once each time it happens' });
  else out.push({ ok: true, text: 'Sent only when someone presses Send on a supplier page, at most once a day to each person' });
  if (cfg.to.contact) out.push({ ok: null, text: 'A supplier with no one to send to is skipped' });
  out.push({ ok: true, text: 'The personal-link note is always included when the personal link is, and copies never carry it' });
  if (!cfg.enabled) out.push({ ok: null, text: 'It is turned off, so nothing is sent' });
  return out;
}

function linkMenu() {
  return Object.entries(own.LINKS).map(([key, l]) => ({ key, href: `{link:${key}}`, label: l.label, note: l.note, head: l.head || '' }));
}

async function pageModel(db, user, kind, { draft = null, exampleId = null, who = false, role = null, onlyClient = null } = {}) {
  const firmId = Number(user.firm_id);
  const P = page();
  const T = templates();
  const loaded = kind ? await own.load(db, firmId, kind) : blankItem();
  if (!loaded || loaded.archived) throw new TprmError(404, 'This email does not exist.');
  const cfg = draft ? draft.cfg : loaded.cfg;
  const item = withCfg(loaded, cfg);
  const wording = draft && draft.wording ? { ...own.blankWording(), ...draft.wording } : cfg.wording;
  const options = await rules().conditionOptions(db, firmId);
  const exampleList = (T.canEdit(user) ? await P.examples(db, firmId) : []).filter(e => !onlyClient || Number(e.workspace_id) === Number(onlyClient));
  const ex = exampleId && exampleList.some(e => Number(e.id) === Number(exampleId)) ? Number(exampleId) : (exampleList[0] ? Number(exampleList[0].id) : null);
  const p = await preview(db, firmId, item, { exampleId: ex, role, viewerId: user.id });
  const def = item.def;
  const history = kind ? await T.versions(db, firmId, kind, 30) : [];
  const isNew = !kind;
  const headingEmpty = !!cfg.wording.headingFromSubject || !(wording.heading && wording.heading[0] && wording.heading[0].text);
  return {
    own: true, isNew, kind: kind || 'new', basePath: isNew ? '/tprm/settings/emails/new' : `/tprm/settings/emails/own/${item.id}`, ownId: item.id,
    item, cfg, rule: item.rule, name: isNew ? (cfg.name || 'New email') : cfg.name, when: own.whenText(cfg), status: 'own', statusLabel: 'Your own',
    standard: { timing: {} }, groupLabel: 'your own', copyLabels: rules().COPY_LABELS, stopLabels: own.STOPS, fieldLabels: rules().FIELD_LABELS, ops: rules().OPS, options,
    conditionFields: rules().ASSESSMENT_FIELDS, conditions: cfg.conditions,
    wording: {
      subject: P.variantsView(item.kind, wording.subject, def), heading: P.variantsView(item.kind, headingEmpty ? [{ text: '', when: null, otherwise: false }] : wording.heading, def),
      button: P.variantsView(item.kind, wording.button, def), buttonOn: wording.buttonOn === true, buttonLink: wording.buttonLink || 'questionnaire', buttonUrl: wording.buttonUrl || '',
      smallPrint: [], letterhead: wording.letterhead !== false, blocks: P.blocksView(item.kind, wording, def),
    },
    signature: { shown: true, on: cfg.signature !== false, who: p.signer.who, person: p.signer.person, self: p.signer.self, noLead: p.signer.noLead, has: p.signer.has, remind: false, example: !!ex, own: true },
    notes: require('./email-standard').NOTES, noteReason: require('./email-standard').NOTE_REASON, noteHtml: key => render.editorHtml(require('./email-standard').NOTES[key]),
    fields: Object.entries(def.fields).filter(([, f]) => !f.hidden).map(([key, f]) => ({ key, label: f.label })),
    conds: Object.entries(def.conds).map(([key, c]) => ({ key, label: c.label })),
    autos: Object.entries(def.autos).map(([key, a]) => ({ key, label: a.label })),
    ownLink: false, linkMenu: linkMenu(), links: own.LINKS,
    examples: exampleList.map(e => ({ id: Number(e.id), label: `${e.supplier} at ${e.client}` })), example: ex,
    previewTo: p.to, previewRole: p.role, previewRoles: p.roles.map(k => ({ key: k, label: own.TO_LABELS[k] })), previewFound: p.found,
    clients: isNew ? null : await require('./email-clients').listFor(db, firmId, loaded),
    files: isNew ? null : await require('./email-files').listView(db, firmId, loaded.kind, loaded.cfg.files), fileLimits: require('./email-files').LIMITS,
    differences: [], checks: checks(item, p), who: who ? await whoWouldGet(db, firmId, item, ex) : null, history, also: [],
    rowVersion: loaded.row ? loaded.row.row_version : 0, canEdit: T.canEdit(user), legacyOnly: false,
    toLabels: own.TO_LABELS, toNotes: own.TO_NOTES, dates: Object.entries(own.DATES).map(([key, d]) => ({ key, label: d.label })),
    events: Object.entries(own.EVENTS).map(([key, e]) => ({ key, label: e.label })), stopsFor: Object.fromEntries(Object.entries(own.DATES).map(([k, d]) => [k, d.stops])),
    itemStops: own.ITEM_STOPS, itemOf: own.itemOf(cfg.trigger), startsOn: dayOf(loaded.startsOn),
  };
}

async function draftFromForm(db, user, kind, body) {
  const loaded = kind ? await own.load(db, user.firm_id, kind) : blankItem();
  if (!loaded || loaded.archived) throw new TprmError(404, 'This email does not exist.');
  const { cfg, errors } = await own.clean(db, user.firm_id, body, kind ? loaded : null);
  return { item: withCfg(loaded, own.effective(cfg)), cfg, errors, wording: cfg.wording };
}

async function sendTest(db, user, item, exampleId, role) {
  if (!templates().canEdit(user)) throw new TprmError(403, 'Only a manager can change the emails.');
  if (!user.email) throw new TprmError(400, 'Your account has no email address to send the test to.');
  const m = await preview(db, user.firm_id, item, { exampleId, role, viewerId: user.id });
  const r = await require('../email').sendEmail({ to: user.email, subject: `Test: ${m.subject}`, html: m.html, text: m.text, firmId: user.firm_id,
    relatedType: 'tprm_test:own', outboxRedactions: [send.EXAMPLE_LINK] });
  if (!r || !r.ok) throw new TprmError(400, `The test email could not be sent: ${String((r && r.error) || 'not sent').slice(0, 200)}`);
  if (r.provider === 'disabled') throw new TprmError(400, 'Email delivery is switched off on this server, so the test was not sent.');
  return { to: user.email };
}

async function versionPreview(db, firmId, kind, versionId, exampleId, viewerId) {
  const ver = await templates().version(db, firmId, kind, versionId);
  const loaded = await own.load(db, firmId, kind);
  if (!ver || !ver.config || !loaded) return null;
  return await preview(db, firmId, withCfg(loaded, own.effective(ver.config)), { exampleId, viewerId });
}

async function handModel(db, user, ws, tpId, { chosen = null } = {}) {
  const b = await send.subjectBase(db, Number(ws.id), Number(tpId));
  if (!b) throw new TprmError(404, 'This third party was not found.');
  const choices = await send.handChoices(db, user.firm_id, b);
  const pick = chosen ? choices.find(c => Number(c.id) === Number(chosen)) : null;
  let confirm = null;
  if (pick && !pick.blocked) {
    const why = await send.blocked(db, pick.item, b);
    const link = await send.linkFor(db, b);
    const { list, notes } = await send.recipients(db, b, pick.item.cfg, { link });
    const copies = await rules().copiesFor(db, b, pick.item.cfg, { copies: ['lead', 'address'] }, list[0] && list[0].to.email);
    confirm = {
      id: pick.id, name: pick.name, blocked: why,
      people: [...list.map(r => ({ name: r.to.name || '', email: r.to.email, as: r.label })), ...copies.map(c => ({ name: c.name || '', email: c.email, as: `${c.label}, a copy without any personal link` }))],
      notes,
    };
  }
  return { thirdParty: { id: tpIdOf(b), name: b.a ? b.a.third_party_name : b.tp.name }, clientName: b.clientName, choices: choices.map(c => ({ id: c.id, name: c.name, who: c.who, blocked: c.blocked })), confirm };
}
const tpIdOf = b => Number(b.a ? b.a.third_party_id : b.tp.id);

async function handPreview(db, user, ws, tpId, ownId, as = 'html') {
  const item = rules().withClient(await own.load(db, user.firm_id, own.kindOf(ownId)), ws.id);
  if (!item || item.archived || item.cfg.trigger.type !== 'hand' || !item.cfg.enabled) return null;
  const b = await send.subjectBase(db, Number(ws.id), Number(tpId));
  if (!b) return null;
  const link = await send.linkFor(db, b);
  const { list } = await send.recipients(db, b, item.cfg, { link, preview: true });
  const r = list[0];
  if (!r) return null;
  const common = await send.commonData(db, b, item.cfg, { link, data: {} });
  let d = send.recipientData(item, common, r);
  if (r.personal && d.links.questionnaire) { d.links = { ...d.links, questionnaire: msg().abs(send.EXAMPLE_LINK) }; d.url = send.buttonUrl(item.cfg, d.links); }
  const sig = item.cfg.signature !== false ? await signatures().forUser(db, user.id) : null;
  if (sig) d.signature = sig;
  const per = send.perItem(item, r);
  d = await msg().withLists(db, b, per, d);
  return rules().renderWith(per, d);
}

module.exports = { pageModel, preview, previewModel, whoWouldGet, draftFromForm, sendTest, versionPreview, checks, rolesOf, handModel, handPreview, withCfg, blankItem };
