'use strict';

const std = require('./email-standard');
const render = require('./email-render');
const sendTime = require('./send-time');
const { TprmError } = require('./errors');

const rules = () => require('./email-rules');
const templates = () => require('./email-templates');

const OWN = /^own_(\d{1,12})$/;
const isOwn = kind => OWN.test(String(kind == null ? '' : kind));
const kindOf = id => `own_${Number(id)}`;
const idOf = kind => { const m = OWN.exec(String(kind == null ? '' : kind)); return m ? Number(m[1]) : null; };
const clone = x => JSON.parse(JSON.stringify(x));
const LIMITS = Object.freeze({ name: 120, days: 365, every: 365, times: 10 });

const DATES = Object.freeze({
  link_sent: { label: 'the questionnaire was sent', item: 'link', stops: ['submitted', 'opened'] },
  link_ends: { label: 'the questionnaire link ends', item: 'link', stops: ['submitted', 'opened'] },
  condition_due: { label: 'a condition is due', item: 'condition', stops: [] },
  document_expires: { label: 'a document on file expires', item: 'document', stops: [] },
  contract_end: { label: 'a service contract ends', item: 'service', stops: [] },
  review_due: { label: 'the next review is due', item: 'party', stops: [] },
});
const EVENTS = Object.freeze({
  submitted: { label: 'the supplier submits a questionnaire', item: 'questionnaire' },
  evidence_sent: { label: 'the supplier sends evidence for a condition', item: 'condition' },
  condition_met: { label: 'your team accepts the evidence for a condition', item: 'condition' },
  condition_waived: { label: 'a condition is waived', item: 'condition' },
  recommendation_issued: { label: 'a recommendation is issued', item: 'recommendation' },
  client_decided: { label: 'the client records a decision', item: 'recommendation' },
  third_party_added: { label: 'a third party is added', item: 'party' },
});
const STOPS = Object.freeze({ submitted: 'they submit the answers', opened: 'they open the questionnaire' });
const ITEM_STOPS = Object.freeze({
  condition: 'Stops once evidence is sent, or the condition is met or waived',
  document: 'Stops once the document is deleted or a newer one of the same kind is added',
  service: 'Stops once the service is removed',
  party: 'Stops once the review date moves or the third party exits',
});
const ITEM_ONCE = Object.freeze({ link: 'questionnaire link', condition: 'condition and due date', document: 'document and expiry date', service: 'service and contract end date', party: 'third party and review date' });

const LINKS = Object.freeze({
  questionnaire: { label: 'Their questionnaire', note: 'The questionnaire contact\'s own link; the main contact gets a sign-in link. Left out for anyone else.', group: 'supplier', head: 'Links that sign the supplier in safely' },
  portal: { label: 'Their supplier portal', note: 'The sign-in page for their team', group: 'supplier' },
  recommendation: { label: 'The recommendation', note: 'In the client\'s Supplier assurance portal', group: 'client', head: 'Links for the client' },
  report: { label: 'The recommendation report (PDF)', note: 'In the client\'s Supplier assurance portal: they sign in to open it', group: 'client' },
  todo: { label: 'The client\'s To do', note: 'In the client\'s Supplier assurance portal', group: 'client' },
  supplier_page: { label: 'The supplier\'s page in the portal', note: 'In the client\'s Supplier assurance portal', group: 'client' },
  firm_page: { label: 'The third party\'s page for your team', note: 'Only for the review lead', group: 'team', head: 'Links for your team' },
});

const F = std.FIELDS;
const FIELDS = {
  name: F.name, firm: F.firm, client: F.client, supplier: F.supplier, contact: F.contact,
  'review lead': ['The review lead\'s name', d => d.leadName],
  'lead consultant': ['The review lead\'s name', d => d.leadName, { hidden: true }],
  criticality: ['The third party\'s criticality', d => d.criticalityLabel],
  'review due date': ['The day the next review is due', d => d.reviewDay],
  'link end date': F['link end date'], 'date sent': F['date sent'], 'questionnaire title': F['questionnaire title'],
  progress: F.progress,
  date: ['The date this email is about, for example the day the contract ends', d => d.triggerDay],
  condition: F.condition, 'due date': F['due date'], 'condition owner': F['condition owner'],
  document: F.document, 'document kind': F['document kind'], 'expiry date': F['expiry date'],
  service: ['The service', d => d.serviceName], 'contract end date': ['The day the service contract ends', d => d.contractEndDay],
  outcome: F.outcome,
};
const COMMON_FIELDS = ['name', 'firm', 'client', 'supplier', 'contact', 'review lead', 'lead consultant', 'criticality', 'review due date', 'link end date', 'date sent', 'questionnaire title'];
const ITEM_FIELDS = Object.freeze({
  link: ['progress'], questionnaire: [], condition: ['condition', 'due date', 'condition owner'], document: ['document', 'document kind', 'expiry date'],
  service: ['service', 'contract end date'], recommendation: ['outcome'], party: [], hand: [],
});

const C = std.CONDS;
const CONDS = {
  name: C.name, firm: C.firm, contact: C.contact,
  'questionnaire link': ['their questionnaire link is available', d => !!(d.links && d.links.questionnaire)],
  'personal link': ['they get their own questionnaire link', d => !!(d.links && d.links.questionnaire && !d.signIn)],
  'sign-in': ['they sign in instead, as the supplier\'s main contact', d => !!(d.links && d.links.questionnaire && d.signIn)],
  progress: C.progress,
  'open findings': C['open findings'], 'open conditions': C['open conditions'], 'unanswered questions': C['unanswered questions'],
};
const LINK_ONLY = Object.freeze(['progress', 'unanswered questions']);
const AUTOS = ['open findings', 'open conditions', 'unanswered questions'];

const TO_LABELS = Object.freeze({
  contact: 'The questionnaire contact', main: 'The supplier\'s main contact', owner: 'The client\'s decision owner', sponsor: 'The client\'s owner of this third party', lead: 'The review lead',
});
const TO_NOTES = Object.freeze({
  contact: 'The person the open questionnaire link was sent to; only they get the personal link',
  main: 'Gets a sign-in link, never the personal link',
  owner: 'Named on the review',
  sponsor: 'The person at the client who owns this third party',
});

const v = (text, when = null, otherwise = false) => ({ text, when, otherwise });

function blankWording() {
  return {
    subject: [v('')], heading: [v('')], blocks: [{ type: 'para', text: 'Dear {name, or \'there\'},', when: null, otherwise: false }],
    button: [v('Open the questionnaire')], buttonOn: false, buttonLink: 'questionnaire', buttonUrl: '', smallPrint: [], letterhead: true,
  };
}

function blankConfig() {
  return {
    name: '', enabled: false,
    to: { contact: true, main: false, owner: false, sponsor: false, lead: 'no' },
    fallback: true,
    copies: { lead: false, owner: false, sponsor: false, addresses: [] },
    replyTo: { to: 'firm', address: '' },
    trigger: { type: 'date', date: 'link_sent', when: 'after', days: 5, event: 'submitted' },
    repeat: { every: 0, times: 1 },
    stop: 'submitted',
    conditions: [],
    wording: blankWording(),
    signature: true,
  };
}

const itemOf = trigger => (trigger.type === 'date' ? (DATES[trigger.date] || {}).item : trigger.type === 'event' ? (EVENTS[trigger.event] || {}).item : 'hand') || 'hand';

function fieldNames(cfg) {
  return [...COMMON_FIELDS, ...(ITEM_FIELDS[itemOf(cfg.trigger)] || []), ...(cfg.trigger.type === 'date' ? ['date'] : [])];
}

function defFor(cfg, kind = 'own_0') {
  const fields = {};
  for (const k of fieldNames(cfg)) fields[k] = { label: FIELDS[k][0], value: FIELDS[k][1], ...(FIELDS[k][2] || {}) };
  const withLink = ['link', 'questionnaire'].includes(itemOf(cfg.trigger));
  const conds = {};
  for (const k of Object.keys(CONDS)) if (!LINK_ONLY.includes(k) || withLink) conds[k] = { label: CONDS[k][0], test: CONDS[k][1] };
  const autos = {};
  for (const k of AUTOS) if (k !== 'unanswered questions' || withLink) autos[k] = { label: std.AUTOS[k][0], html: std.AUTOS[k][1] };
  return {
    kind, fields, conds, autos, notes: std.NOTES, wording: blankWording(), ownLink: false, links: Object.keys(LINKS),
    carriesPersonalLink: d => !!d.personalUsed, personalNote: () => 'linkFoot', noteKey: 'linkFoot', noteWithoutButton: true,
  };
}

function guardsFor(cfg) {
  const G = rules().G;
  const out = [G.notExited, G.clientOn];
  const item = itemOf(cfg.trigger);
  if (cfg.trigger.type === 'date' && item === 'link') out.push(cfg.trigger.date === 'link_ends' && cfg.trigger.when === 'after' ? G.linkWasOpen : G.linkOpen);
  if (cfg.trigger.type === 'date' && item === 'condition') out.push(G.anyCondOpen, G.reviewDone);
  if (cfg.trigger.type === 'date' && item === 'document') out.push(G.docOnFile, G.notReplaced);
  if (cfg.trigger.type !== 'hand') out.push(['Client setting', 'is', 'Supplier reminders on, for emails to the supplier', 'The client can switch emails to its suppliers off; the client and your team still get theirs.']);
  out.push(['Personal link', 'goes', 'Only to the person it was sent to', 'Everyone else, copies included, gets the email without it.']);
  out.push(G.reachable, G.userOn);
  if (cfg.trigger.type === 'date') out.push(['Date', 'is', 'On or after the day this email was turned on', 'Dates that fell before it was turned on, or before its timing last changed, are not emailed about, so turning it on does not send a backlog.']);
  return out;
}

const plural = (n, one, many = `${one}s`) => `${n} ${Number(n) === 1 ? one : many}`;

function whenText(cfg) {
  const t = cfg.trigger;
  if (t.type === 'hand') return 'By hand, from the supplier page';
  if (t.type === 'event') return `When ${(EVENTS[t.event] || {}).label || 'it happens'}`;
  const what = (DATES[t.date] || {}).label || 'the date';
  const s = Number(t.days) === 0 ? `On the day ${what}` : `${plural(t.days, 'day')} ${t.when} ${what}`;
  return `${cfg.repeat.times > 1 ? `${s}, then every ${plural(cfg.repeat.every, 'day')} up to ${cfg.repeat.times} times` : `${s}, once`}${rules().atText(cfg.sendAt)}`;
}

function mainLabels(cfg) {
  const out = [];
  for (const k of ['contact', 'main', 'owner', 'sponsor']) if (cfg.to[k]) out.push(TO_LABELS[k]);
  if (cfg.to.lead === 'to') out.push(TO_LABELS.lead);
  return out;
}

function whoText(cfg) {
  const main = mainLabels(cfg);
  const lower = s => s.charAt(0).toLowerCase() + s.slice(1);
  const first = main.length ? [main[0], ...main.slice(1).map(lower)].join(', ') : 'No one yet';
  const extra = [];
  if (cfg.to.lead === 'copy') extra.push('the lead');
  if ((cfg.copies.addresses || []).length) extra.push(plural(cfg.copies.addresses.length, 'other address', 'other addresses'));
  return extra.length ? `${first}, copy to ${extra.join(', ')}` : first;
}

function ruleFor(cfg) {
  return {
    group: 'own', own: true, name: () => cfg.name || 'New email', event: whenText(cfg), byHand: false, to: whoText(cfg),
    copies: ['lead', 'address'], guards: guardsFor(cfg), stop: null, timed: null, notes: [], also: [],
  };
}

const ADDRESS = () => rules().ADDRESS;
const oneOf = (v, list, dflt) => (list.includes(v) ? v : dflt);
const intIn = (v, lo, hi) => { const s = String(v == null ? '' : v).trim(); if (!/^\d{1,4}$/.test(s)) return null; const n = Number(s); return n >= lo && n <= hi ? n : null; };
const on = v => v === '1' || v === 'on' || v === true || (Array.isArray(v) && v.includes('1'));
const str = v => (typeof v === 'string' ? v.replace(/\r\n?/g, '\n').replace(/ /g, ' ').trim() : '');

const CLIENT_LIMIT = 50;

function normWording(raw) {
  const w = raw && typeof raw === 'object' ? { ...blankWording(), ...clone(raw), smallPrint: [] } : blankWording();
  if (w.headingFromSubject) w.heading = [v('')];
  w.buttonLink = oneOf(w.buttonLink, [...Object.keys(LINKS), 'url'], 'questionnaire');
  w.buttonUrl = w.buttonLink === 'url' && render.HTTPS_HREF.test(String(w.buttonUrl || '')) ? String(w.buttonUrl) : '';
  if (w.buttonLink === 'url' && !w.buttonUrl) w.buttonOn = false;
  w.headingFromSubject = !((w.heading || [])[0] && String(w.heading[0].text || '').trim());
  if (w.headingFromSubject) w.heading = clone(w.subject || [v('')]);
  return w;
}

function editableWording(w) {
  const out = { ...blankWording(), ...(w || {}), smallPrint: [] };
  if (out.headingFromSubject) out.heading = [v('')];
  delete out.headingFromSubject;
  return out;
}

function cleanWordingFor(cfg, body, base, errors) {
  const def = defFor(cfg);
  const baseWording = editableWording(base);
  const w = rules().cleanWording(kindOf(0), body, baseWording, errors, { def, smallPrint: [] });
  w.buttonLink = oneOf(str(body.button_link), [...Object.keys(LINKS), 'url'], baseWording.buttonLink || 'questionnaire');
  w.buttonUrl = '';
  if (w.buttonLink === 'url') {
    const u = str(body.button_url);
    if (w.buttonOn && !render.HTTPS_HREF.test(u)) errors.push('The button: give a web address that starts with https://.');
    w.buttonUrl = render.HTTPS_HREF.test(u) ? u : '';
  }
  if (w.buttonOn && !(w.button[0] && w.button[0].text)) errors.push('The button: give it some words, or switch it off.');
  w.smallPrint = [];
  return w;
}

function effective(saved) {
  const out = blankConfig();
  const c = saved && typeof saved === 'object' ? saved : {};
  out.name = typeof c.name === 'string' ? c.name.slice(0, LIMITS.name) : '';
  out.enabled = c.enabled === true;
  if (c.to && typeof c.to === 'object') {
    for (const k of ['contact', 'main', 'owner', 'sponsor']) out.to[k] = c.to[k] === true;
    out.to.lead = oneOf(c.to.lead, ['no', 'to', 'copy'], 'no');
  }
  out.fallback = c.fallback !== false;
  out.copies.lead = out.to.lead === 'copy';
  if (c.copies && Array.isArray(c.copies.addresses)) out.copies.addresses = c.copies.addresses.filter(a => ADDRESS().test(String(a))).slice(0, rules().LIMITS.addresses);
  if (c.replyTo && ['firm', 'lead', 'address'].includes(c.replyTo.to)) out.replyTo = { to: c.replyTo.to, address: c.replyTo.to === 'address' && ADDRESS().test(String(c.replyTo.address || '')) ? String(c.replyTo.address) : '' };
  if (out.replyTo.to === 'address' && !out.replyTo.address) out.replyTo = { to: 'firm', address: '' };
  const t = c.trigger && typeof c.trigger === 'object' ? c.trigger : {};
  out.trigger = {
    type: oneOf(t.type, ['date', 'event', 'hand'], 'date'), date: oneOf(t.date, Object.keys(DATES), 'link_sent'), when: oneOf(t.when, ['before', 'after'], 'after'),
    days: Number.isInteger(t.days) && t.days >= 0 && t.days <= LIMITS.days ? t.days : 5, event: oneOf(t.event, Object.keys(EVENTS), 'submitted'),
  };
  if (out.trigger.type === 'date' && c.repeat && Number.isInteger(c.repeat.every) && Number.isInteger(c.repeat.times) && c.repeat.every >= 1 && c.repeat.times >= 2 && c.repeat.times <= LIMITS.times) {
    out.repeat = { every: c.repeat.every, times: c.repeat.times };
  }
  const stops = out.trigger.type === 'date' ? DATES[out.trigger.date].stops : [];
  out.stop = stops.length ? oneOf(c.stop, stops, stops[0]) : null;
  if (Array.isArray(c.conditions)) out.conditions = c.conditions.filter(x => x && rules().ASSESSMENT_FIELDS.includes(x.field) && rules().OPS[x.op] && typeof x.value === 'string').slice(0, rules().LIMITS.conditions);
  out.wording = normWording(c.wording);
  out.signature = c.signature !== false;
  if (c.clients && typeof c.clients === 'object' && !Array.isArray(c.clients)) {
    const list = Object.entries(c.clients).filter(([k, w]) => /^\d{1,12}$/.test(k) && w && typeof w === 'object').slice(0, CLIENT_LIMIT);
    if (list.length) out.clients = Object.fromEntries(list.map(([k, w]) => [k, normWording(w)]));
  }
  const files = require('./email-files').idsIn(c.files);
  if (files) out.files = files;
  const at = out.trigger.type === 'date' ? sendTime.clean(c.sendAt) : null;
  if (at) out.sendAt = at;
  return out;
}

function itemFrom(kind, row) {
  const cfg = effective(row && row.config);
  if (row && row.archived_at) cfg.enabled = false;
  return {
    kind, own: true, id: idOf(kind), row: row && row.id ? row : null, meta: row || null, override: null, cfg, def: defFor(cfg, kind), rule: ruleFor(cfg),
    startsOn: row && row.starts_on ? String(row.starts_on).slice(0, 10) : null, archived: !!(row && row.archived_at),
  };
}

const SELECT = `SELECT o.id AS own_id, o.firm_id, o.starts_on::text AS starts_on, o.archived_at, o.created_at, t.id, t.kind, t.config, t.row_version, t.updated_at, u.name AS updated_by_name
  FROM tp_own_emails o LEFT JOIN tp_email_templates t ON t.firm_id = o.firm_id AND t.kind = 'own_' || o.id::text LEFT JOIN users u ON u.id = t.updated_by`;

async function load(db, firmId, kind) {
  const id = idOf(kind);
  const row = id && firmId ? await db.prepare(`${SELECT} WHERE o.firm_id = ? AND o.id = ?`).get(Number(firmId), id) : null;
  return row ? itemFrom(kind, row) : null;
}

async function listFor(db, firmId, { archived = false } = {}) {
  const rows = await db.prepare(`${SELECT} WHERE o.firm_id = ? AND (o.archived_at IS NULL) = ? ORDER BY o.id`).all(Number(firmId), !archived);
  return rows.map(r => itemFrom(kindOf(r.own_id), r));
}

async function enabledWith(db, { type, event = null, firmId = null }) {
  const rows = await db.prepare(`${SELECT} WHERE o.archived_at IS NULL AND (t.config->>'enabled')::boolean IS TRUE AND t.config->'trigger'->>'type' = ?
    AND (?::text IS NULL OR t.config->'trigger'->>'event' = ?) AND (?::bigint IS NULL OR o.firm_id = ?) ORDER BY o.id`).all(type, event, event, firmId, firmId);
  return rows.map(r => itemFrom(kindOf(r.own_id), r)).filter(it => it.cfg.enabled && it.cfg.trigger.type === type && (!event || it.cfg.trigger.event === event));
}

async function handCount(db, firmId) {
  return (await enabledWith(db, { type: 'hand', firmId: Number(firmId) })).length;
}

function addresses(raw, errors) {
  const list = str(raw).split(/[\s,;]+/).filter(Boolean);
  const bad = list.filter(a => !ADDRESS().test(a));
  if (bad.length) errors.push(`"${bad[0].slice(0, 80)}" is not an email address. Put one address per line or separate them with commas.`);
  if (list.length > rules().LIMITS.addresses) errors.push(`Add at most ${rules().LIMITS.addresses} addresses.`);
  return [...new Set(list.filter(a => ADDRESS().test(a)).map(a => a.toLowerCase()))].slice(0, rules().LIMITS.addresses);
}

const arr = v => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return [];
  const out = [];
  for (const k of Object.keys(v)) { const m = /^[a-z](\d{1,3})$/.exec(k); if (m) out[Number(m[1])] = v[k]; }
  return out;
};

async function clean(db, firmId, body = {}, current = null) {
  const R = rules();
  const errors = [];
  const base = current ? current.cfg : blankConfig();
  const cfg = blankConfig();
  cfg.name = str(body.name).replace(/\s+/g, ' ');
  if (!cfg.name) errors.push('Give the email a name. Only your firm sees it.');
  if (cfg.name.length > LIMITS.name) errors.push(`The name must be ${LIMITS.name} characters or fewer.`);
  cfg.enabled = base.enabled;
  for (const k of ['contact', 'main', 'owner', 'sponsor']) cfg.to[k] = on(body[`to_${k}`]);
  cfg.to.lead = oneOf(str(body.lead), ['no', 'to', 'copy'], 'no');
  cfg.copies.lead = cfg.to.lead === 'copy';
  cfg.fallback = on(body.fallback);
  if (!mainLabels(cfg).length) errors.push('Who gets it: choose at least one person. A copy alone is not enough.');
  cfg.copies.addresses = addresses(body.copy_addresses, errors);
  const rt = str(body.reply_to);
  if (rt === 'lead') cfg.replyTo = { to: 'lead', address: '' };
  else if (rt === 'address') {
    const a = str(body.reply_address);
    if (!ADDRESS().test(a)) errors.push('Replies go to: give one email address.');
    cfg.replyTo = { to: 'address', address: a };
  }
  const type = oneOf(str(body.trigger), ['date', 'event', 'hand'], '');
  if (!type) errors.push('When it sends: choose a date, something that happens, or by hand only.');
  cfg.trigger.type = type || 'date';
  if (cfg.trigger.type === 'date') {
    const date = str(body.date);
    if (!DATES[date]) errors.push('When it sends: choose the date it counts from.');
    else cfg.trigger.date = date;
    const days = intIn(body.days, 0, LIMITS.days);
    if (days == null) errors.push('When it sends: give a number of days from 0 to 365.'); else cfg.trigger.days = days;
    cfg.trigger.when = oneOf(str(body.when), ['before', 'after'], 'after');
    if (str(body.repeat) === 'every') {
      const every = intIn(body.repeat_every, 1, LIMITS.every);
      const times = intIn(body.repeat_times, 2, LIMITS.times);
      if (every == null) errors.push('Repeat: give a number of days between sends, from 1 to 365.');
      if (times == null) errors.push(`Repeat: give how many times in all, from 2 to ${LIMITS.times}.`);
      if (every != null && times != null) cfg.repeat = { every, times };
    }
    const stops = DATES[cfg.trigger.date].stops;
    cfg.stop = stops.length ? (stops.includes(str(body.stop)) ? str(body.stop) : stops[0]) : null;
    const at = sendTime.fromForm(body, errors);
    if (at) cfg.sendAt = at;
  } else {
    cfg.stop = null;
    if (cfg.trigger.type === 'event') {
      const ev = str(body.event);
      if (!EVENTS[ev]) errors.push('When it sends: choose what happens.'); else cfg.trigger.event = ev;
    }
    if (str(body.repeat) === 'every') errors.push('Repeat: only an email sent on a date can repeat.');
  }
  const opts = await R.conditionOptions(db, firmId);
  for (const c of arr(body.cond)) {
    if (!c || on(c.remove)) continue;
    const field = str(c.field);
    if (!field) continue;
    const op = R.OPS[str(c.op)] ? str(c.op) : 'is';
    const raw = str(c.value);
    const value = raw.startsWith(`${field}:`) ? raw.slice(field.length + 1) : raw;
    if (!R.ASSESSMENT_FIELDS.includes(field)) { errors.push('A condition is not one this email can check.'); continue; }
    if (!(opts[field] || []).some(o => o.value === value)) { errors.push(`Pick a value for "${R.FIELD_LABELS[field]}".`); continue; }
    cfg.conditions.push({ field, op, value });
  }
  if (cfg.conditions.length > R.LIMITS.conditions) errors.push(`Use at most ${R.LIMITS.conditions} conditions.`);
  cfg.signature = on(body.signature_shown) ? on(body.signature) : base.signature !== false;
  cfg.wording = cleanWordingFor(cfg, body, base.wording, errors);
  if (base.clients) cfg.clients = clone(base.clients);
  if (base.files) cfg.files = clone(base.files);
  return { cfg, errors };
}

function linksUsed(cfg) {
  const out = new Set();
  const w = cfg.wording || {};
  for (const b of w.blocks || []) for (const tk of render.usedLinks(b.text || '')) { const m = render.NAMED_LINK.exec(tk.href); if (m) out.add(m[1]); }
  if (w.buttonOn && w.buttonLink && w.buttonLink !== 'url') out.add(w.buttonLink);
  return out;
}

function describe(cfg, options) {
  const R = rules();
  const out = [`Name: ${cfg.name}.`, `Who gets it: ${whoText(cfg)}.`, `When it sends: ${whenText(cfg)}.`];
  if (cfg.stop) out.push(`Stops when ${STOPS[cfg.stop]}.`);
  if (cfg.trigger.type === 'date') out.push(...sendTime.differences(cfg.sendAt).map(x => x.replace(/ \(standard: [^)]*\)/, '')));
  if (cfg.replyTo.to === 'lead') out.push('Replies go to the review lead.');
  if (cfg.replyTo.to === 'address') out.push(`Replies go to ${cfg.replyTo.address}.`);
  for (const a of cfg.copies.addresses || []) out.push(`A copy goes to ${a}.`);
  for (const c of cfg.conditions) out.push(`Only when ${R.conditionText(c, options)}.`);
  if (cfg.signature === false) out.push('Sent without a personal signature.');
  if (cfg.wording && cfg.wording.letterhead === false) out.push('Sent without the firm letterhead.');
  out.push(...require('./email-files').describe(cfg));
  for (const id of Object.keys(cfg.clients || {})) out.push(`${clientLabel(options, id)} has its own version of the wording.`);
  return out;
}

function clientLabel(options, id) {
  const o = ((options || {}).client || []).find(x => String(x.value) === String(id));
  return o ? o.label : 'A client no longer listed';
}

function changes(before, after, options) {
  if (!before) return `Created, ${after.enabled ? 'turned on' : 'kept off'}. ${describe(after, options).join(' ')}`;
  const a = describe(before, options);
  const b = describe(after, options);
  const out = [...b.filter(x => !a.includes(x)), ...a.filter(x => !b.includes(x)).map(x => `No longer: ${x.charAt(0).toLowerCase()}${x.slice(1)}`)];
  if (JSON.stringify(effective(before).wording) !== JSON.stringify(effective(after).wording)) out.push('The wording is changed.');
  const bc = effective(before).clients || {};
  const ac = effective(after).clients || {};
  for (const id of Object.keys(ac)) if (bc[id] && JSON.stringify(bc[id]) !== JSON.stringify(ac[id])) out.push(`The wording for ${clientLabel(options, id)} is changed.`);
  if (before.enabled !== after.enabled) out.push(after.enabled ? 'Turned on.' : 'Turned off.');
  return out.length ? out.join(' ') : 'Saved with no change.';
}

const triggerKey = cfg => JSON.stringify([cfg.trigger.type, cfg.trigger.date, cfg.trigger.when, cfg.trigger.days, cfg.trigger.event, cfg.repeat]);

async function save(db, user, kind, body = {}) {
  const T = templates();
  if (!T.canEdit(user)) throw new TprmError(403, 'Only a manager can change the emails.');
  const firmId = Number(user.firm_id);
  const current = kind ? await load(db, firmId, kind) : null;
  if (kind && (!current || current.archived)) throw new TprmError(404, 'This email does not exist.');
  const { cfg, errors } = await clean(db, firmId, body, current);
  const intent = String(body.intent || 'save');
  cfg.enabled = ['on', 'save_on'].includes(intent) ? true : ['off', 'save_off'].includes(intent) ? false : current ? current.cfg.enabled : false;
  if (errors.length) throw new TprmError(400, errors.join(' '), { errors, draft: { cfg, wording: cfg.wording } });
  const options = await rules().conditionOptions(db, firmId);
  const summary = changes(current && current.cfg, cfg, options);
  const restart = cfg.enabled && (!current || !current.cfg.enabled || triggerKey(current.cfg) !== triggerKey(cfg));
  return await db.transaction(async () => {
    let id = current ? current.id : null;
    if (!id) id = Number((await db.prepare('INSERT INTO tp_own_emails (firm_id, created_by) VALUES (?, ?) RETURNING id').get(firmId, user.id)).id);
    if (restart) await db.prepare('UPDATE tp_own_emails SET starts_on = CURRENT_DATE WHERE id = ? AND firm_id = ?').run(id, firmId);
    await T.saveRule(db, user, kindOf(id), { config: cfg, rowVersion: current ? body.row_version : 0, summary, own: true });
    return { id, kind: kindOf(id), cfg, created: !current };
  })();
}

async function archive(db, user, kind, rowVersion) {
  const T = templates();
  if (!T.canEdit(user)) throw new TprmError(403, 'Only a manager can change the emails.');
  const item = await load(db, user.firm_id, kind);
  if (!item || item.archived) throw new TprmError(404, 'This email does not exist.');
  return await db.transaction(async () => {
    await T.saveRule(db, user, kind, { config: { ...item.cfg, enabled: false }, rowVersion, summary: 'Deleted: it is no longer sent and no longer listed.', own: true });
    await db.prepare('UPDATE tp_own_emails SET archived_at = now(), archived_by = ? WHERE id = ? AND firm_id = ? AND archived_at IS NULL').run(user.id, item.id, Number(user.firm_id));
    return { name: item.cfg.name };
  })();
}

async function restore(db, user, kind, versionId, rowVersion) {
  const T = templates();
  if (!T.canEdit(user)) throw new TprmError(403, 'Only a manager can change the emails.');
  const item = await load(db, user.firm_id, kind);
  if (!item || item.archived) throw new TprmError(404, 'This email does not exist.');
  const ver = await T.version(db, user.firm_id, kind, versionId);
  if (!ver || !ver.config) throw new TprmError(404, 'This earlier version does not exist.');
  const cfg = { ...effective(ver.config), enabled: item.cfg.enabled };
  return await db.transaction(async () => {
    if (cfg.enabled) await db.prepare('UPDATE tp_own_emails SET starts_on = CURRENT_DATE WHERE id = ? AND firm_id = ?').run(item.id, Number(user.firm_id));
    await T.saveRule(db, user, kind, { config: cfg, rowVersion, summary: `Put back an earlier version, still ${cfg.enabled ? 'on' : 'off'}.`, own: true });
    return { restored: true };
  })();
}

module.exports = {
  LIMITS, DATES, EVENTS, STOPS, ITEM_STOPS, ITEM_ONCE, LINKS, FIELDS, TO_LABELS, TO_NOTES,
  isOwn, kindOf, idOf, itemOf, blankConfig, blankWording, normWording, editableWording, cleanWordingFor, clientLabel, CLIENT_LIMIT, effective, itemFrom, defFor, ruleFor, guardsFor, fieldNames,
  whenText, whoText, mainLabels, load, listFor, enabledWith, handCount, clean, linksUsed, describe, changes, save, archive, restore, clone,
};
