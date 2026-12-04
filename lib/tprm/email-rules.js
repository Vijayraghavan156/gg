'use strict';

const std = require('./email-standard');
const render = require('./email-render');
const sendTime = require('./send-time');

const DAY = 24 * 3600 * 1000;
const LIMITS = Object.freeze({ block: 2000, line: 200, addresses: 5, conditions: 12, blocks: 40, days: 365, times: 10 });
const ADDRESS = /^[^\s@<>,;"'()\\]{1,64}@[^\s@<>,;"'()\\]{1,190}\.[a-z]{2,24}$/i;

const STAGES = Object.freeze({ scoping: 'Scoping', supplier: 'With the supplier', firm_review: 'With your team', decision: 'Client decision', decided: 'Decided' });
const TIERS = Object.freeze({ critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low', none: 'Not set' });
const FIELD_LABELS = Object.freeze({
  criticality: 'Criticality', client: 'Client', stage: 'Stage', category: 'Service category', lead: 'Review lead', findings: 'Open findings',
  designated: 'Marked critical by the client',
});
const OPS = Object.freeze({ is: 'is', is_not: 'is not' });
const ASSESSMENT_FIELDS = Object.freeze(['criticality', 'client', 'stage', 'category', 'lead', 'findings', 'designated']);
const CLIENT_ONLY = Object.freeze(['client']);

const G = {
  qSent: ['Questionnaire', 'is', 'Sent or in progress', 'Nothing is left to remind about once the answers are in.'],
  linkOpen: ['Questionnaire link', 'is', 'Open', 'A link that was withdrawn or has ended cannot be used.'],
  linkWasOpen: ['Questionnaire link', 'was', 'Open until it ended unsubmitted', 'Only a link that ran out is reported as ended.'],
  reviewOpen: ['Review', 'is not', 'Complete or cancelled', 'A closed review needs no answers; an extra questionnaire sent after completion is still reminded.'],
  reminders: ['Client setting', 'is', 'Supplier reminders on', 'The client can switch reminders to its suppliers off.'],
  clientOn: ['Client setting', 'is', 'Third-party risk on', 'Nothing is sent for a client that is switched off.'],
  notExited: ['Third party', 'is not', 'Exited', 'An exited third party\'s links no longer open and nothing is emailed to it.'],
  reachable: ['Someone to send to', 'is', 'Reachable', 'An email with no one to send it to is skipped.'],
  userOn: ['Recipient\'s email notifications', 'are', 'On', 'People who turned notifications off are not emailed.'],
  issued: ['Recommendation', 'is', 'Issued and not decided', 'Stops as soon as the client decides.'],
  ownerNamed: ['Decision owner', 'is', 'Named', 'Someone must be named to decide.'],
  condOpen: ['Condition', 'is', 'Open or changes asked for, owned by the client', 'A met or waived condition needs no reminder.'],
  reviewDone: ['Review', 'is', 'Complete', 'Conditions apply once the review is complete.'],
  supplierCond: ['Condition', 'is', 'Owned by the supplier and accepted', 'Only evidence the supplier owes is confirmed to it.'],
  notWithdrawn: ['Finding', 'is not', 'Withdrawn', 'A withdrawn finding is not shared.'],
  supplierOwns: ['Condition', 'is', 'Owned by the supplier', 'Only conditions the supplier owns are emailed to it.'],
  clientOwns: ['Condition', 'is', 'Owned by the client', 'Only conditions the client owns are emailed to it.'],
  fromSupplier: ['Evidence', 'was', 'Sent by the supplier', 'When your team sent the evidence for them, the request for changes stays with your team.'],
  supplierCondOpen: ['Condition', 'is', 'Open or changes asked for, owned by the supplier', 'A met or waived condition needs no reminder.'],
  anyCondOpen: ['Condition', 'is', 'Open or changes asked for', 'A met or waived condition needs no reminder.'],
  leadNamed: ['Review lead', 'is', 'Named', 'Without a lead there is no one to tell.'],
  notExitedAbout: ['Third party', 'is not', 'Exited', 'Nothing is sent about an exited third party.'],
  docOnFile: ['Document', 'is', 'On file with an expiry date', 'A deleted document, or one with no expiry date, is not emailed about.'],
  notReplaced: ['Document', 'is not', 'Replaced by a newer one of the same kind', 'For an ISO 27001 certificate or SOC 2 report, a newer one on file takes its place.'],
  started: ['Date', 'is', 'On or after the day this email was added', 'Items that fell due before this email was added are not emailed about, so turning it on does not send a backlog.'],
};

const SUPPLIER_COPIES = Object.freeze(['lead', 'owner', 'sponsor', 'address']);
const CLIENT_COPIES = Object.freeze(['lead', 'address']);
const TEAM_COPIES = Object.freeze(['lead', 'address']);
const ADDRESS_ONLY = Object.freeze(['address']);
const COPY_LABELS = Object.freeze({ lead: 'The review lead', owner: 'The client\'s decision owner', sponsor: 'The client\'s owner of this third party', address: 'Any email address' });

const QUESTIONNAIRE_CONTACT = 'The questionnaire contact';
const CONTACT_NOTE = 'the person the link was sent to';
const FALLBACK = { label: 'If the questionnaire contact has been removed, send to the supplier\'s main contact instead', note: 'They get a sign-in link rather than the personal link' };
const TEAM = 'The review lead, or, without one, the recommendation\'s author or whoever sent the link';
const LEAD_AND_AUTHOR = 'The review lead and the recommendation\'s author';

const vendorTimed = (days, minOpen) => ({ kind: 'before', days, minOpen, date: 'the questionnaire link ends', short: 'the link ends' });
const EVIDENCE_CONTACT = 'The evidence-link contact';
const EVIDENCE_NOTE = 'or the supplier\'s main contact if that person was removed';
const CLIENT_OWNER = 'The client\'s decision owner';
const WAIVE_NOTE = 'The reason for the waiver stays with your team: it is not in the email.';
const overdueTimed = date => ({ kind: 'after', window: 3, date, per: 'condition and due date', fixed: 'The day after the due date, if not met',
  event: 'The day after the condition was due, if it is not met yet', windowAfter: 'the due date', windowNote: 'So a condition that went overdue long ago does not set it off.' });

const RULES = {
  vendor_invitation: { group: 'supplier', name: () => 'Questionnaire sent', event: 'When you send a questionnaire', byHand: true, to: QUESTIONNAIRE_CONTACT, toNote: 'the person you send the link to',
    copies: SUPPLIER_COPIES, guards: [G.notExited, G.linkOpen], once: 'Once each time you send it',
    notes: ['A send of several questionnaires together keeps the standard wording and goes without copies.'] },
  vendor_reminder_7: { group: 'supplier', name: c => `Reminder, ${plural(c.timing.days, 'day')} before the link ends`, timed: vendorTimed(7, 8), repeatable: true,
    to: QUESTIONNAIRE_CONTACT, toNote: CONTACT_NOTE, fallback: FALLBACK, copies: SUPPLIER_COPIES, stop: ['submitted', 'opened'],
    guards: [G.qSent, G.linkOpen, G.reviewOpen, G.reminders, G.notExited], also: ['vendor_reminder_1', 'vendor_overdue'],
    notes: ['Sending a reminder by hand from a supplier page uses this wording and goes at once, whatever the timing here.'] },
  vendor_reminder_1: { group: 'supplier', name: c => `Reminder, ${plural(c.timing.days, 'day')} before the link ends`, timed: vendorTimed(1, 2), repeatable: true,
    to: QUESTIONNAIRE_CONTACT, toNote: CONTACT_NOTE, fallback: FALLBACK, copies: SUPPLIER_COPIES, stop: ['submitted', 'opened'],
    guards: [G.qSent, G.linkOpen, G.reviewOpen, G.reminders, G.notExited], also: ['vendor_reminder_7', 'vendor_overdue'] },
  vendor_overdue: { group: 'supplier', name: () => 'The link has ended', timed: { kind: 'after', window: 3, date: 'the questionnaire link ends', fixed: 'When the link ends unsubmitted',
    event: 'When the questionnaire link ends before the answers are submitted', windowAfter: 'the link ended', windowNote: 'So a link that ended long ago does not set it off.' },
    to: QUESTIONNAIRE_CONTACT, toNote: CONTACT_NOTE, fallback: FALLBACK, copies: SUPPLIER_COPIES, stop: ['submitted'],
    guards: [G.qSent, G.linkWasOpen, G.reviewOpen, G.reminders, G.notExited], also: ['vendor_reminder_7', 'vendor_reminder_1'] },
  vendor_receipt: { group: 'supplier', name: () => 'Answers received', event: 'When they submit', to: QUESTIONNAIRE_CONTACT, toNote: CONTACT_NOTE,
    copies: SUPPLIER_COPIES, guards: [G.notExited], once: 'Once per questionnaire' },
  vendor_clarification: { group: 'supplier', name: () => 'Clarification asked', event: 'When you send clarification questions', to: QUESTIONNAIRE_CONTACT, toNote: CONTACT_NOTE,
    fallback: FALLBACK, copies: SUPPLIER_COPIES, guards: [G.linkOpen, G.notExited], once: 'Once per set of questions' },
  vendor_issue_shared: { group: 'supplier', name: () => 'Finding shared with them', event: 'When you share a finding', to: QUESTIONNAIRE_CONTACT,
    toNote: 'the person the open link was sent to, the main questionnaire\'s first', fallback: FALLBACK, copies: SUPPLIER_COPIES, guards: [G.notWithdrawn, G.notExited], once: 'Once each time the finding is shared' },
  vendor_issue_update: { group: 'supplier', name: () => 'Finding updated', event: 'When you reply on or agree a fix for a finding', to: QUESTIONNAIRE_CONTACT,
    toNote: 'the person the open link was sent to, the main questionnaire\'s first', fallback: FALLBACK, copies: SUPPLIER_COPIES, guards: [G.notWithdrawn, G.notExited], once: 'Once per reply or agreement' },
  vendor_proof_accepted: { group: 'supplier', name: () => 'Evidence accepted', event: 'When you accept their evidence for a condition', to: 'The evidence-link contact',
    toNote: 'or the supplier\'s main contact if that person was removed', copies: SUPPLIER_COPIES, guards: [G.supplierCond, G.notExited], once: 'Once per accepted evidence' },
  vendor_review_complete: { group: 'supplier', name: () => 'Review complete', event: 'When the recommendation is issued', to: QUESTIONNAIRE_CONTACT,
    toNote: 'the person the open link was sent to', fallback: FALLBACK, copies: SUPPLIER_COPIES, guards: [G.notExited], once: 'Once per review' },
  conditions_link: { group: 'supplier', evidence: true, name: () => 'Evidence link for conditions', event: 'By hand, from the supplier page', byHand: true, to: 'The supplier contact you pick',
    toNote: 'the person you send the evidence link to', copies: SUPPLIER_COPIES, guards: [G.notExited], once: 'Once each time you send it' },
  vendor_invited: { group: 'supplier', name: () => 'Added to the supplier portal', event: 'When a supplier adds a colleague to its portal team', to: 'The colleague who was added',
    copies: ADDRESS_ONLY, guards: [], portal: true, once: 'Once per colleague added' },
  vendor_sections_assigned: { group: 'supplier', name: () => 'Sections to answer', event: 'When a supplier asks a colleague to answer sections', to: 'The colleague asked',
    copies: ADDRESS_ONLY, guards: [], portal: true, once: 'Once each time sections are assigned' },
  client_decision_needed: { group: 'client', name: () => 'Decision needed', event: 'When a recommendation is issued', to: 'The client\'s decision owner',
    copies: CLIENT_COPIES, guards: [G.ownerNamed, G.userOn], once: 'Once per recommendation',
    notes: ['When the recommendation replaces one the client already decided on, "Recommendation revised" goes instead.'] },
  client_decision_reminder: { group: 'client', name: () => 'Decision still waiting', timed: { kind: 'after', days: 7, window: 14, date: 'the recommendation is issued', short: 'issue' },
    repeatable: true, to: 'The client\'s decision owner', copies: CLIENT_COPIES, stop: ['decided'], guards: [G.issued, G.ownerNamed, G.clientOn, G.userOn] },
  client_condition_due: { group: 'client', name: () => 'Your condition is due', timed: { kind: 'before', days: 7, date: 'a client condition is due', per: 'condition and due date' },
    repeatable: true, to: 'The client\'s decision owner', copies: CLIENT_COPIES, stop: ['met'], guards: [G.condOpen, G.reviewDone, G.ownerNamed, G.clientOn, G.userOn],
    notes: ['Remind on the conditions page sends this wording at once, whatever the timing here.'] },
  client_recommendation_revised: { group: 'client', name: () => 'Recommendation revised', event: 'When a decided recommendation is replaced by a new version', to: 'The client\'s decision owner',
    copies: CLIENT_COPIES, guards: [G.ownerNamed, G.userOn], once: 'Once per new version' },
  client_finding_after_recommendation: { group: 'client', name: () => 'New finding after the recommendation', event: 'When a finding is recorded after the recommendation', to: 'The client\'s decision owner',
    copies: CLIENT_COPIES, guards: [G.ownerNamed, G.userOn], once: 'Once per finding' },
  consultant_submitted: { group: 'team', name: () => 'Supplier submitted answers', event: 'When the supplier submits', to: TEAM, copies: TEAM_COPIES, guards: [G.userOn], once: 'Once per questionnaire' },
  consultant_vendor_comment: { group: 'team', name: () => 'Supplier comments before submitting', event: 'When the supplier leaves comments on questions', to: TEAM, copies: TEAM_COPIES, guards: [G.userOn], once: 'Once per set of comments' },
  consultant_clarification_answered: { group: 'team', name: () => 'Clarification answered', event: 'When the supplier answers a clarification', to: 'The review lead, or, without one, whoever asked',
    copies: TEAM_COPIES, guards: [G.userOn], once: 'Once per answer' },
  consultant_client_decided: { group: 'team', name: () => 'Client decided', event: 'When the client records a decision', to: LEAD_AND_AUTHOR, copies: TEAM_COPIES, guards: [G.userOn], once: 'Once per decision' },
  consultant_proof_uploaded: { group: 'team', name: () => 'Evidence sent for a condition', event: 'When the supplier sends evidence', to: LEAD_AND_AUTHOR, copies: TEAM_COPIES, guards: [G.userOn], once: 'Once per evidence sent' },
  consultant_issue_reply: { group: 'team', name: () => 'Supplier replied on a finding', event: 'When the supplier replies or proposes a fix', to: LEAD_AND_AUTHOR, copies: TEAM_COPIES, guards: [G.userOn], once: 'Once per reply' },
  consultant_client_comment: { group: 'team', name: () => 'Client commented on a finding', event: 'When the client comments on a finding', to: LEAD_AND_AUTHOR, copies: TEAM_COPIES, guards: [G.userOn], once: 'Once per comment' },
  consultant_client_request: { group: 'team', name: () => 'Client request received', event: 'When a client asks to add or reassess a supplier', to: 'The client\'s review lead, or, without one, everyone on the client team who can see it',
    copies: ADDRESS_ONLY, guards: [G.userOn], portal: true, once: 'Once per request and person' },
  consultant_recommendation_issued: { group: 'team', name: () => 'Recommendation issued', event: 'When a recommendation is issued', to: 'The recommendation\'s author and the review lead, except whoever issued it',
    copies: TEAM_COPIES, guards: [G.userOn], once: 'Once per issue' },
  vendor_evidence_returned: { group: 'supplier', evidence: true, name: () => 'Evidence sent back for changes', event: 'When your team sends their evidence back for changes', to: EVIDENCE_CONTACT,
    toNote: EVIDENCE_NOTE, copies: SUPPLIER_COPIES, guards: [G.supplierOwns, G.fromSupplier, G.notExited], once: 'Once each time evidence is sent back' },
  client_evidence_returned: { group: 'client', name: () => 'Evidence sent back for changes', event: 'When your team sends the client\'s evidence back for changes', to: CLIENT_OWNER,
    copies: CLIENT_COPIES, guards: [G.clientOwns, G.ownerNamed, G.clientOn, G.userOn], once: 'Once each time evidence is sent back' },
  vendor_condition_waived: { group: 'supplier', evidence: true, name: () => 'Condition waived', event: 'When a manager waives a condition the supplier owns', to: EVIDENCE_CONTACT,
    toNote: EVIDENCE_NOTE, copies: SUPPLIER_COPIES, guards: [G.supplierOwns, G.notExited], once: 'Once each time a condition is waived', notes: [WAIVE_NOTE] },
  client_condition_waived: { group: 'client', name: () => 'Condition waived', event: 'When a manager waives a condition the client owns', to: CLIENT_OWNER,
    copies: CLIENT_COPIES, guards: [G.clientOwns, G.ownerNamed, G.clientOn, G.userOn], once: 'Once each time a condition is waived', notes: [WAIVE_NOTE] },
  vendor_condition_due: { group: 'supplier', evidence: true, name: () => 'Evidence for a condition is due', timed: { kind: 'before', days: 7, date: 'a supplier condition is due', per: 'condition and due date' },
    repeatable: true, to: EVIDENCE_CONTACT, toNote: EVIDENCE_NOTE, copies: SUPPLIER_COPIES, stop: ['met'],
    guards: [G.supplierCondOpen, G.reviewDone, G.reminders, G.clientOn, G.notExited, G.started],
    notes: ['Remind on the conditions page sends this wording at once, whatever the timing here.'] },
  vendor_condition_overdue: { group: 'supplier', evidence: true, name: () => 'Evidence for a condition is overdue', timed: overdueTimed('a supplier condition is due'),
    to: EVIDENCE_CONTACT, toNote: EVIDENCE_NOTE, copies: SUPPLIER_COPIES, stop: ['met'],
    guards: [G.supplierCondOpen, G.reviewDone, G.reminders, G.clientOn, G.notExited, G.started],
    notes: ['Remind on the conditions page sends this wording at once for a condition past its due date.'] },
  client_condition_overdue: { group: 'client', name: () => 'Your condition is overdue', timed: overdueTimed('a client condition is due'),
    to: CLIENT_OWNER, copies: CLIENT_COPIES, stop: ['met'], guards: [G.condOpen, G.reviewDone, G.ownerNamed, G.clientOn, G.userOn, G.started],
    notes: ['Remind on the conditions page sends this wording at once for a condition past its due date.'] },
  consultant_condition_overdue: { group: 'team', name: () => 'A condition is overdue', timed: overdueTimed('a condition is due'),
    to: 'The review lead', copies: TEAM_COPIES, stop: ['met'], guards: [G.anyCondOpen, G.reviewDone, G.leadNamed, G.clientOn, G.notExitedAbout, G.userOn, G.started],
    notes: ['The supplier or the client gets its own overdue email; this one tells the lead, without any personal link.'] },
  client_request_outcome: { group: 'client', portal: true, name: () => 'Request added or declined', event: 'When your team adds the third party they asked for, starts the reassessment they asked for, or declines their request',
    to: 'The person at the client who sent the request', copies: CLIENT_COPIES, guards: [G.clientOn, G.userOn], once: 'Once per request' },
  vendor_link_extended: { group: 'supplier', name: () => 'Questionnaire link extended', event: 'When your team extends their questionnaire link', to: QUESTIONNAIRE_CONTACT, toNote: CONTACT_NOTE,
    fallback: FALLBACK, copies: SUPPLIER_COPIES, guards: [G.linkOpen, G.notExited], once: 'Once each time the link is extended' },
  consultant_document_expiring: { group: 'team', party: true, name: () => 'Document on file expiring',
    timed: { kind: 'before', days: require('./party-documents').SOON_DAYS, date: 'a document on file expires', short: 'it expires', per: 'document and expiry date' },
    to: 'The review lead', toNote: 'of the third party\'s latest review, or the client\'s review lead', copies: TEAM_COPIES,
    guards: [G.docOnFile, G.notReplaced, G.clientOn, G.notExitedAbout, G.userOn, G.started] },
};

const STOP_LABELS = Object.freeze({ submitted: 'they submit the answers', opened: 'they open the questionnaire', decided: 'the client decides', met: 'the condition is met or waived' });
const GROUP_LABELS = Object.freeze({ supplier: 'To suppliers', client: 'To clients', team: 'To your team' });
const KINDS = Object.freeze(Object.keys(RULES));

function plural(n, one, many = `${one}s`) { return `${n} ${Number(n) === 1 ? one : many}`; }
const signatures = () => require('./signatures');
const signedIn = (kind, cfg) => signatures().signs(kind) && !(cfg && cfg.signature === false);
const clone = x => JSON.parse(JSON.stringify(x));

function standardConfig(kind) {
  const rule = RULES[kind];
  if (!rule) return null;
  const t = rule.timed || {};
  return {
    enabled: true,
    fallback: !!rule.fallback,
    copies: { lead: false, owner: false, sponsor: false, addresses: [] },
    replyTo: { to: 'firm', address: '' },
    timing: rule.timed ? { days: t.days == null ? null : t.days, minOpen: t.minOpen == null ? null : t.minOpen, window: t.window == null ? null : t.window } : null,
    repeat: { every: 0, times: 1 },
    stop: rule.stop ? rule.stop[0] : null,
    conditions: [],
    wording: null,
    signature: true,
  };
}

function effective(kind, saved) {
  const base = standardConfig(kind);
  if (!base) return null;
  const c = saved && typeof saved === 'object' ? saved : {};
  const out = clone(base);
  if (typeof c.enabled === 'boolean' && !RULES[kind].byHand) out.enabled = c.enabled;
  if (typeof c.fallback === 'boolean' && RULES[kind].fallback) out.fallback = c.fallback;
  if (c.copies && typeof c.copies === 'object') {
    for (const k of ['lead', 'owner', 'sponsor']) if (RULES[kind].copies.includes(k)) out.copies[k] = !!c.copies[k];
    if (RULES[kind].copies.includes('address') && Array.isArray(c.copies.addresses)) out.copies.addresses = c.copies.addresses.filter(a => ADDRESS.test(String(a))).slice(0, LIMITS.addresses);
  }
  if (c.replyTo && ['firm', 'lead', 'address'].includes(c.replyTo.to)) out.replyTo = { to: c.replyTo.to, address: c.replyTo.to === 'address' && ADDRESS.test(String(c.replyTo.address || '')) ? String(c.replyTo.address) : '' };
  if (out.replyTo.to === 'address' && !out.replyTo.address) out.replyTo = { to: 'firm', address: '' };
  if (out.timing && c.timing) for (const k of ['days', 'minOpen', 'window']) if (out.timing[k] != null && Number.isInteger(c.timing[k]) && c.timing[k] >= 0) out.timing[k] = c.timing[k];
  if (RULES[kind].repeatable && c.repeat && Number.isInteger(c.repeat.every) && Number.isInteger(c.repeat.times)) out.repeat = { every: c.repeat.every, times: c.repeat.times };
  if (out.repeat.every < 1 || out.repeat.times < 2) out.repeat = { every: 0, times: 1 };
  if (RULES[kind].stop && RULES[kind].stop.includes(c.stop)) out.stop = c.stop;
  if (Array.isArray(c.conditions)) out.conditions = c.conditions.filter(x => x && fieldsFor(kind).includes(x.field) && OPS[x.op] && typeof x.value === 'string').slice(0, LIMITS.conditions);
  if (c.wording && typeof c.wording === 'object') out.wording = c.wording;
  if (typeof c.signature === 'boolean' && signatures().signs(kind)) out.signature = c.signature;
  const at = RULES[kind].timed ? sendTime.clean(c.sendAt) : null;
  if (at) out.sendAt = at;
  const clients = clientsIn(c.clients);
  if (clients) out.clients = clients;
  const files = require('./email-files').idsIn(c.files);
  if (files) out.files = files;
  return out;
}

const CLIENT_LIMIT = 50;
function clientsIn(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const list = Object.entries(raw).filter(([k, w]) => /^\d{1,12}$/.test(k) && w && typeof w === 'object' && Array.isArray(w.subject) && Array.isArray(w.blocks)).slice(0, CLIENT_LIMIT);
  return list.length ? Object.fromEntries(list.map(([k, w]) => [k, clone(w)])) : null;
}

function withClient(item, workspaceId) {
  if (!item || !item.cfg || !item.cfg.clients || workspaceId == null) return item;
  const w = item.cfg.clients[String(Number(workspaceId))];
  if (!w || item.clientVersion) return item;
  return { ...item, cfg: { ...item.cfg, wording: clone(w) }, override: null, clientVersion: Number(workspaceId) };
}

function clientName(options, id) {
  const o = ((options || {}).client || []).find(x => String(x.value) === String(id));
  return o ? o.label : 'A client no longer listed';
}

function fieldsFor(kind) {
  const rule = RULES[kind];
  return rule && (rule.portal || rule.party) ? CLIENT_ONLY : ASSESSMENT_FIELDS;
}

function legacyBlocks(text, format) {
  if (!text) return [];
  const src = format === 'rich' ? String(text) : require('./email-markup').fromPlain(String(text).replace(/\{(client|supplier|firm|name|due)\}/gi, m => m.toLowerCase()));
  return [{ type: 'para', text: src, when: null, otherwise: false }];
}

function legacyWording(kind, o) {
  if (!o || !['subject', 'headline', 'opening', 'closing'].some(f => o[f])) return null;
  const w = std.standardWording(kind);
  if (!w) return null;
  const line = s => String(s).replace(/[\r\n]+/g, ' ');
  if (kind === 'vendor_invitation') {
    if (o.subject) w.subject = [...w.subject.slice(0, 2), { text: line(o.subject), when: null, otherwise: true }];
    if (o.headline) w.heading = [w.heading[0], { text: line(o.headline), when: null, otherwise: true }];
    const at = w.blocks.findIndex(b => b.text && b.text.startsWith('If anything is unclear'));
    if (o.closing) w.blocks.splice(at, 0, ...legacyBlocks(o.closing, o.format));
  } else {
    if (o.subject) w.subject = [{ text: line(o.subject), when: null, otherwise: false }];
    if (o.headline) w.heading = [{ text: line(o.headline), when: null, otherwise: false }];
    if (o.closing) w.blocks.push(...legacyBlocks(o.closing, o.format));
  }
  if (o.opening) {
    const greet = w.blocks.findIndex(b => b.otherwise && /^(Hello,|Hi,)$/.test(b.text || ''));
    w.blocks.splice(greet + 1, 0, ...legacyBlocks(o.opening, o.format));
  }
  return w;
}

function wordingIn(kind, cfg, override) {
  return (cfg && cfg.wording) || legacyWording(kind, override) || std.standardWording(kind);
}

const ownEmails = () => require('./own-emails');

async function load(db, firmId, kind) {
  if (ownEmails().isOwn(kind)) return await ownEmails().load(db, firmId, kind);
  const row = firmId ? await db.prepare(`SELECT t.id, t.kind, t.subject, t.headline, t.opening, t.closing, t.format, t.config, t.row_version, t.updated_at, u.name AS updated_by_name
    FROM tp_email_templates t LEFT JOIN users u ON u.id = t.updated_by WHERE t.firm_id = ? AND t.kind = ?`).get(Number(firmId), String(kind)) : null;
  return fromRow(kind, row);
}

function fromRow(kind, row) {
  const override = row && ['subject', 'headline', 'opening', 'closing'].some(f => row[f])
    ? { subject: row.subject, headline: row.headline, opening: row.opening, closing: row.closing, format: row.format || 'plain' } : null;
  const cfg = effective(kind, row && row.config);
  return { kind, row: row || null, override, cfg, def: std.defFor(kind), rule: RULES[kind] };
}

async function loadAll(db, kinds) {
  const rows = await db.prepare(`SELECT firm_id, kind, config FROM tp_email_templates WHERE kind IN (${kinds.map(() => '?').join(', ')}) AND config IS NOT NULL`).all(...kinds);
  const out = new Map();
  for (const r of rows) {
    if (!out.has(Number(r.firm_id))) out.set(Number(r.firm_id), {});
    out.get(Number(r.firm_id))[r.kind] = effective(r.kind, r.config);
  }
  return { get: (firmId, kind) => (out.get(Number(firmId)) || {})[kind] || standardConfig(kind) };
}

function renderWith(item, data, { copy = false, copyNote = '' } = {}) {
  const email = require('../email');
  const { kind, cfg, def, override } = item;
  const d = data && data.signature && !signedIn(kind, cfg) ? { ...data, signature: null } : data;
  if (!copy && !(cfg && cfg.wording) && kind !== 'vendor_invitation' && !(d && d.files && d.files.length)) return email.renderTprmEmail(kind, d, override);
  return render.render(def, wordingIn(kind, cfg, override), d, { copy, copyNote });
}

function copyData(item, d) {
  if (item.own) return { ...d, url: null, signIn: false, links: {}, personalUsed: false };
  if (item.rule.group === 'supplier') return { ...d, url: null, signIn: false };
  if (d && d.links && d.links.report) { const { report, ...links } = d.links; return { ...d, links }; }
  return { ...d };
}

function usesLink(item, name) {
  const w = item && item.cfg && item.cfg.wording;
  return !!w && JSON.stringify(w).includes(`{link:${name}}`);
}

function copyNoteFor(to) {
  const who = to && to.name ? `${to.name} (${to.email})` : (to && to.email) || 'the recipient';
  return `This is a copy of the email sent to ${who}. Any personal link in it is left out.`;
}

async function userById(db, id) {
  if (!id) return null;
  const u = await db.prepare('SELECT id, name, email, active, email_notify, tprm_email_notify FROM users WHERE id = ?').get(Number(id));
  return u && Number(u.active) !== 0 && u.email ? u : null;
}

async function leadOf(db, b) {
  if (!b) return null;
  return await userById(db, (b.a && b.a.lead_consultant_id) || (b.tp && b.tp.lead_consultant_id) || (b.ws && b.ws.lead_consultant_id));
}

async function copiesFor(db, b, cfg, rule, mainEmail) {
  const out = [];
  const seen = new Set([String(mainEmail || '').toLowerCase()]);
  const add = (who, label) => {
    if (!who || !who.email) return;
    if (who.id && (who.email_notify === 'off' || who.tprm_email_notify === 'off')) return;
    const key = String(who.email).toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ name: who.name || '', email: who.email, label });
  };
  if (cfg.copies.lead && rule.copies.includes('lead')) add(await leadOf(db, b), COPY_LABELS.lead);
  if (cfg.copies.owner && rule.copies.includes('owner') && b && b.a) add(await userById(db, b.a.client_decision_owner_id), COPY_LABELS.owner);
  if (cfg.copies.sponsor && rule.copies.includes('sponsor') && b && b.a) {
    const t = await db.prepare('SELECT client_owner_user_id FROM tp_third_parties WHERE workspace_id = ? AND id = ?').get(b.ws.id, b.a.third_party_id);
    add(await userById(db, t && t.client_owner_user_id), COPY_LABELS.sponsor);
  }
  if (rule.copies.includes('address')) for (const a of cfg.copies.addresses || []) add({ name: '', email: a }, 'An address you added');
  return out;
}

async function replyToFor(db, b, cfg) {
  if (cfg.replyTo.to === 'address' && ADDRESS.test(cfg.replyTo.address)) return cfg.replyTo.address;
  if (cfg.replyTo.to === 'lead') {
    const lead = await leadOf(db, b);
    return lead && ADDRESS.test(lead.email) ? lead.email : null;
  }
  return null;
}

async function stageOf(db, b) {
  const s = b.a.status;
  if (s === 'scoping') return 'scoping';
  if (s === 'recommendation_issued') return 'decision';
  if (s === 'completed') return 'decided';
  if (s === 'tier_confirmed') {
    const q = await db.prepare(`SELECT 1 FROM tp_questionnaires WHERE workspace_id = ? AND assessment_id = ? AND status IN ('sent', 'in_progress') LIMIT 1`).get(b.ws.id, b.a.id);
    return q ? 'supplier' : 'firm_review';
  }
  if (['recommendation_draft', 'information_requested'].includes(s)) return 'firm_review';
  return '';
}

async function factFor(db, b, field) {
  if (field === 'client') return String(b.ws.id);
  if (!b.a) return null;
  if (field === 'lead') return String(b.a.lead_consultant_id || '');
  if (field === 'stage') return await stageOf(db, b);
  if (field === 'findings') {
    const n = (await db.prepare(`SELECT COUNT(*)::int AS n FROM tp_findings WHERE workspace_id = ? AND assessment_id = ? AND status = 'open'`).get(b.ws.id, b.a.id)).n;
    return n > 0 ? 'some' : 'none';
  }
  const t = await db.prepare('SELECT current_tier, category, client_designated_critical FROM tp_third_parties WHERE workspace_id = ? AND id = ?').get(b.ws.id, b.a.third_party_id) || {};
  if (field === 'criticality') return String(b.a.final_tier || t.current_tier || 'none');
  if (field === 'category') return String(t.category || '').trim().toLowerCase();
  if (field === 'designated') return t.client_designated_critical ? 'yes' : 'no';
  return null;
}

async function failing(db, b, conditions) {
  for (const c of conditions || []) {
    const fact = await factFor(db, b, c.field);
    if (fact == null) return c;
    const want = c.field === 'category' ? String(c.value).trim().toLowerCase() : String(c.value);
    const hit = fact === want;
    if ((c.op === 'is' && !hit) || (c.op === 'is_not' && hit)) return c;
  }
  return null;
}

async function matches(db, b, conditions) {
  return !(await failing(db, b, conditions));
}

async function conditionOptions(db, firmId) {
  const clients = await db.prepare(`SELECT id, COALESCE(brand_display_name, client_name) AS name FROM workspaces WHERE firm_id = ? ORDER BY lower(COALESCE(brand_display_name, client_name)) LIMIT 300`).all(Number(firmId));
  const people = await db.prepare(`SELECT id, name FROM users WHERE firm_id = ? AND user_type = 'firm' AND active = 1 ORDER BY lower(name) LIMIT 300`).all(Number(firmId));
  const cats = await db.prepare(`SELECT DISTINCT trim(t.category) AS category FROM tp_third_parties t JOIN workspaces w ON w.id = t.workspace_id
    WHERE w.firm_id = ? AND COALESCE(trim(t.category), '') <> '' ORDER BY 1 LIMIT 200`).all(Number(firmId));
  return {
    criticality: Object.entries(TIERS).map(([value, label]) => ({ value, label })),
    client: clients.map(c => ({ value: String(c.id), label: c.name })),
    stage: Object.entries(STAGES).map(([value, label]) => ({ value, label })),
    category: cats.map(c => ({ value: c.category, label: c.category })),
    lead: people.map(u => ({ value: String(u.id), label: u.name })),
    findings: [{ value: 'some', label: 'Some open' }, { value: 'none', label: 'None open' }],
    designated: [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }],
  };
}

function conditionText(c, options) {
  const opt = ((options || {})[c.field] || []).find(o => o.value === c.value);
  return `${FIELD_LABELS[c.field] || c.field} ${OPS[c.op] || c.op} ${opt ? opt.label : c.value}`;
}

function whenText(kind, cfg) {
  const rule = RULES[kind];
  if (!rule.timed) return rule.event;
  const t = cfg.timing;
  let s;
  if (rule.timed.fixed) s = rule.timed.fixed;
  else if (rule.timed.kind === 'after') s = `${plural(t.days, 'day')} after ${rule.timed.short || rule.timed.date}${kind === 'client_decision_reminder' ? ', if not decided' : ''}`;
  else s = `${plural(t.days, 'day')} before ${rule.timed.short || rule.timed.date}`;
  s = s.charAt(0).toUpperCase() + s.slice(1);
  return `${cfg.repeat.times > 1 ? `${s}, then every ${plural(cfg.repeat.every, 'day')} up to ${cfg.repeat.times} times` : `${s}, once`}${atText(cfg.sendAt)}`;
}

function atText(sendAt) {
  const at = sendTime.clean(sendAt);
  if (!at) return '';
  return `${at.hour == null ? '' : `, at ${sendTime.hourLabel(at.hour)}`}${at.workdays ? ', working days only' : ''}`;
}

function whoText(kind, cfg) {
  const rule = RULES[kind];
  const extra = [];
  if (cfg.copies.lead) extra.push('the lead');
  if (cfg.copies.owner) extra.push('the decision owner');
  if (cfg.copies.sponsor) extra.push('the client\'s owner');
  if ((cfg.copies.addresses || []).length) extra.push(plural(cfg.copies.addresses.length, 'other address', 'other addresses'));
  return extra.length ? `${rule.to}, copy to ${extra.join(', ')}` : rule.to;
}

function sameWording(a, b) {
  return JSON.stringify(normWording(a)) === JSON.stringify(normWording(b));
}

function normWording(w) {
  if (!w) return null;
  const vv = list => (list || []).map(x => ({ text: String(x.text || ''), when: x.when || null, otherwise: !!x.otherwise, ...(x.note ? { note: x.note } : {}) }));
  return {
    subject: vv(w.subject), heading: vv(w.heading), button: vv(w.button), buttonOn: w.buttonOn !== false, smallPrint: vv(w.smallPrint), letterhead: w.letterhead !== false,
    blocks: (w.blocks || []).map(b => ({ type: b.type, text: b.type === 'auto' ? '' : String(b.text || ''), auto: b.type === 'auto' ? b.auto : null, when: b.when || null, otherwise: !!b.otherwise })),
  };
}

function wordingDiff(kind, w, base, def = std.defFor(kind)) {
  const out = [];
  if (!w) return out;
  const a = normWording(w);
  const s = normWording(base || std.standardWording(kind));
  if (JSON.stringify(a.subject) !== JSON.stringify(s.subject)) out.push('The subject is reworded.');
  if (JSON.stringify(a.heading) !== JSON.stringify(s.heading)) out.push('The heading is reworded.');
  const key = b => JSON.stringify(b);
  const stdKeys = s.blocks.map(key);
  const newKeys = a.blocks.map(key);
  const added = a.blocks.filter(b => !stdKeys.includes(key(b)));
  const removed = s.blocks.filter(b => !newKeys.includes(key(b)));
  const label = b => (b.type === 'auto' ? `the self-filling list "${(def.autos[b.auto] || {}).label || b.auto}"` : `"${clipText(b.text, 60)}"`);
  for (const b of removed) out.push(`Left out: ${label(b)}.`);
  for (const b of added) out.push(`Added or changed: ${label(b)}${b.when ? `, shown only if ${(def.conds[b.when] || {}).label || b.when}` : ''}.`);
  if (!added.length && !removed.length && JSON.stringify(newKeys) !== JSON.stringify(stdKeys)) out.push('The paragraphs are in a different order.');
  if (!a.buttonOn && s.buttonOn) out.push('The button is left out.');
  else if (JSON.stringify(a.button) !== JSON.stringify(s.button)) out.push('The button is reworded.');
  if (JSON.stringify(a.smallPrint) !== JSON.stringify(s.smallPrint)) out.push('The small print is reworded.');
  if (!a.letterhead) out.push('Sent without the firm letterhead.');
  return out;
}

const clipText = (t, n) => {
  const s = String(t || '').replace(/\s+/g, ' ').trim();
  if (s.length <= n) return s;
  const cut = s.slice(0, n - 1);
  const space = cut.lastIndexOf(' ');
  const head = space > Math.floor(n * 0.4) ? cut.slice(0, space).trimEnd() : cut.trimEnd();
  return `${head}...`;
};

function differences(kind, cfg, override, options) {
  const rule = RULES[kind];
  const base = standardConfig(kind);
  const out = [];
  if (!cfg.enabled) out.push('Turned off: it is not sent.');
  if (rule.fallback && cfg.fallback !== base.fallback) out.push('When the questionnaire contact was removed, it is not sent to the main contact.');
  if (cfg.copies.lead) out.push('A copy goes to the review lead.');
  if (cfg.copies.owner) out.push('A copy goes to the client\'s decision owner.');
  if (cfg.copies.sponsor) out.push('A copy goes to the client\'s owner of this third party.');
  for (const a of cfg.copies.addresses || []) out.push(`A copy goes to ${a}.`);
  if (cfg.replyTo.to === 'lead') out.push('Replies go to the review lead.');
  if (cfg.replyTo.to === 'address') out.push(`Replies go to ${cfg.replyTo.address}.`);
  if (cfg.timing) {
    if (cfg.timing.days !== base.timing.days) out.push(`Sent ${plural(cfg.timing.days, 'day')} ${rule.timed.kind} ${rule.timed.date.replace(/^the /, 'the ')} (standard: ${base.timing.days}).`);
    if (cfg.timing.minOpen !== base.timing.minOpen) out.push(cfg.timing.minOpen ? `Only if the link was open at least ${plural(cfg.timing.minOpen, 'day')} (standard: ${base.timing.minOpen}).` : `Sent however long the link was open (standard: only if open at least ${base.timing.minOpen} days).`);
    if (cfg.timing.window !== base.timing.window) out.push(`Sent no later than ${plural(cfg.timing.window, 'day')} after ${rule.timed.date.replace(/^the /, 'the ')} (standard: ${base.timing.window}).`);
  }
  if (cfg.repeat.times > 1) out.push(`Repeats every ${plural(cfg.repeat.every, 'day')}, up to ${cfg.repeat.times} times (standard: once).`);
  if (rule.stop && cfg.stop !== base.stop) out.push(`Stops when ${STOP_LABELS[cfg.stop]} (standard: when ${STOP_LABELS[base.stop]}).`);
  if (rule.timed) out.push(...sendTime.differences(cfg.sendAt));
  for (const c of cfg.conditions) out.push(`Only when ${conditionText(c, options)}.`);
  if (cfg.signature === false && signatures().signs(kind)) out.push('Sent without a personal signature.');
  out.push(...require('./email-files').describe(cfg));
  if (cfg.wording) out.push(...wordingDiff(kind, cfg.wording));
  else if (override) out.push('The wording was changed in the earlier editor: subject, heading or opening and closing words.');
  for (const [id, w] of Object.entries(cfg.clients || {})) {
    const d = wordingDiff(kind, w, wordingIn(kind, { ...cfg, clients: null }, override));
    out.push(`${clientName(options, id)} has its own version of the wording${d.length ? `: ${d.map(x => x.charAt(0).toLowerCase() + x.slice(1)).join(' ')}` : ', the same as your firm\'s for now.'}`);
  }
  return out;
}

function changes(kind, before, after, options) {
  const a = differences(kind, before.cfg, before.override, options);
  const b = differences(kind, after.cfg, after.override, options);
  const gone = a.filter(x => !b.includes(x)).map(x => `No longer: ${x.charAt(0).toLowerCase()}${x.slice(1)}`);
  const added = b.filter(x => !a.includes(x));
  const out = [...added, ...gone];
  return out.length ? out.join(' ') : 'Saved with no change.';
}

const arr = v => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return [];
  const out = [];
  for (const k of Object.keys(v)) { const m = /^[a-z](\d{1,3})$/.exec(k); if (m) out[Number(m[1])] = v[k]; }
  return out;
};
const str = v => (typeof v === 'string' ? v.replace(/\r\n?/g, '\n').replace(/ /g, ' ').trim() : '');
const intIn = (v, lo, hi) => { const s = String(v == null ? '' : v).trim(); if (!/^\d{1,4}$/.test(s)) return null; const n = Number(s); return n >= lo && n <= hi ? n : null; };
const on = v => v === '1' || v === 'on' || v === true || (Array.isArray(v) && v.includes('1'));

function cleanWording(kind, body, base, errors, own = null) {
  const def = own ? own.def : std.defFor(kind);
  const fields = def.fields;
  const check = (src, where, line) => errors.push(...render.problems(src, { fields, line, where, ownLinkAllowed: def.ownLink, links: def.links || null, named: def.namedLinks || [] }));
  const lines = (list, posted, where, required) => list.map((x, i) => {
    const t = str(arr(posted)[i] == null ? x.text : arr(posted)[i]);
    if (/\n/.test(t)) errors.push(`${where} must be one line.`);
    if (t.length > LIMITS.line) errors.push(`${where} must be ${LIMITS.line} characters or fewer.`);
    if (required && !t) errors.push(`${where} cannot be empty.`);
    check(t, where, true);
    return { ...x, text: t };
  });
  const w = clone(base);
  w.subject = lines(base.subject, body.subject, 'The subject', true);
  w.heading = lines(base.heading, body.heading, 'The heading', false);
  w.button = lines(base.button || [], body.button, 'The button', false);
  w.buttonOn = (base.button || []).length ? on(body.button_on) : true;
  w.letterhead = on(body.letterhead);
  const stdSmall = own ? own.smallPrint : std.standardWording(kind).smallPrint;
  w.smallPrint = stdSmall.map((x, i) => {
    if (x.locked) return clone(x);
    const t = str(arr(body.small)[i] == null ? ((base.smallPrint || [])[i] || x).text : arr(body.small)[i]);
    if (t.length > LIMITS.block) errors.push(`The small print must be ${LIMITS.block} characters or fewer.`);
    check(t, 'The small print', false);
    return { ...clone(x), text: t };
  });
  const posted = arr(body.block).map((b, i) => ({ b: b || {}, i })).filter(Boolean);
  const blocks = [];
  for (const { b, i } of posted) {
    if (on(b.remove)) continue;
    const type = ['para', 'quote', 'auto'].includes(b.type) ? b.type : 'para';
    const when = str(b.when);
    if (when && !def.conds[when]) { errors.push('A "show only if" rule is not one this email knows.'); continue; }
    const order = intIn(b.order, 0, 999);
    const item = { type, when: when || null, otherwise: on(b.otherwise), order: order == null ? i + 1 : order, i };
    if (type === 'auto') {
      if (!def.autos[str(b.auto)]) { errors.push('A self-filling list is not one this email can fill.'); continue; }
      item.auto = str(b.auto);
    } else {
      item.text = str(b.text);
      if (!item.text) continue;
      if (item.text.length > LIMITS.block) errors.push(`Paragraph ${blocks.length + 1} must be ${LIMITS.block} characters or fewer.`);
      check(item.text, `Paragraph ${blocks.length + 1}`, false);
    }
    blocks.push(item);
  }
  const nb = body.new_block || {};
  const after = intIn(nb.after, 0, 999);
  const at = after == null ? 9999 : after + 0.5;
  if (str(nb.text)) {
    const when = str(nb.when);
    if (when && !def.conds[when]) errors.push('A "show only if" rule is not one this email knows.');
    else {
      const t = str(nb.text);
      if (t.length > LIMITS.block) errors.push(`The new paragraph must be ${LIMITS.block} characters or fewer.`);
      check(t, 'The new paragraph', false);
      blocks.push({ type: 'para', text: t, when: when || null, otherwise: false, order: at, i: 9998 });
    }
  }
  if (str(nb.auto)) {
    if (!def.autos[str(nb.auto)]) errors.push('A self-filling list is not one this email can fill.');
    else blocks.push({ type: 'auto', auto: str(nb.auto), when: null, otherwise: false, order: at + 0.1, i: 9999 });
  }
  if (blocks.length > LIMITS.blocks) errors.push(`An email can have at most ${LIMITS.blocks} paragraphs.`);
  blocks.sort((x, y) => (x.order - y.order) || (x.i - y.i));
  w.blocks = blocks.map(({ order, i, ...rest }) => rest);
  if (w.blocks.length && w.blocks[0].otherwise) w.blocks[0].otherwise = false;
  return w;
}

async function clean(db, firmId, kind, body = {}, current = null) {
  const rule = RULES[kind];
  const errors = [];
  const base = (current && current.cfg) || standardConfig(kind);
  const cfg = clone(standardConfig(kind));
  cfg.enabled = rule.byHand ? true : (body.intent === 'off' ? false : body.intent === 'on' ? true : base.enabled);
  if (rule.fallback) cfg.fallback = on(body.fallback);
  for (const k of ['lead', 'owner', 'sponsor']) cfg.copies[k] = rule.copies.includes(k) && on(body[`copy_${k}`]);
  if (rule.copies.includes('address')) {
    const list = str(body.copy_addresses).split(/[\s,;]+/).filter(Boolean);
    const bad = list.filter(a => !ADDRESS.test(a));
    if (bad.length) errors.push(`"${clipText(bad[0], 80)}" is not an email address. Put one address per line or separate them with commas.`);
    if (list.length > LIMITS.addresses) errors.push(`Add at most ${LIMITS.addresses} addresses.`);
    cfg.copies.addresses = [...new Set(list.filter(a => ADDRESS.test(a)).map(a => a.toLowerCase()))].slice(0, LIMITS.addresses);
  }
  const rt = str(body.reply_to);
  if (rt === 'lead') cfg.replyTo = { to: 'lead', address: '' };
  else if (rt === 'address') {
    const a = str(body.reply_address);
    if (!ADDRESS.test(a)) errors.push('Replies go to: give one email address.');
    cfg.replyTo = { to: 'address', address: a };
  }
  if (rule.timed) {
    const t = cfg.timing;
    if (t.days != null) {
      const n = intIn(body.days, kind === 'client_condition_due' || kind === 'client_decision_reminder' ? 1 : 1, LIMITS.days);
      if (n == null) errors.push('When it sends: give a number of days from 1 to 365.'); else t.days = n;
    }
    if (t.minOpen != null) {
      if (on(body.min_open_on)) {
        const n = intIn(body.min_open, 1, LIMITS.days);
        if (n == null) errors.push('The link must have been open for a number of days from 1 to 365.'); else t.minOpen = n;
      } else t.minOpen = 0;
    }
    if (t.window != null) {
      const n = intIn(body.window, 1, LIMITS.days);
      if (n == null) errors.push('Give the last day it can still send as a number of days from 1 to 365.'); else t.window = n;
      if (kind === 'client_decision_reminder' && n != null && t.days != null && n <= t.days) errors.push('The last day it can still send must come after the day it first sends.');
    }
  }
  if (rule.repeatable && str(body.repeat) === 'every') {
    const every = intIn(body.repeat_every, 1, LIMITS.days);
    const times = intIn(body.repeat_times, 2, LIMITS.times);
    if (every == null) errors.push('Repeat: give a number of days between sends, from 1 to 365.');
    if (times == null) errors.push(`Repeat: give how many times in all, from 2 to ${LIMITS.times}.`);
    if (every != null && times != null) cfg.repeat = { every, times };
  }
  if (rule.stop) cfg.stop = rule.stop.includes(str(body.stop)) ? str(body.stop) : rule.stop[0];
  if (rule.timed) { const at = sendTime.fromForm(body, errors); if (at) cfg.sendAt = at; }
  const opts = await conditionOptions(db, firmId);
  for (const c of rule.byHand ? [] : arr(body.cond)) {
    if (!c || on(c.remove)) continue;
    const field = str(c.field);
    if (!field) continue;
    const op = OPS[str(c.op)] ? str(c.op) : 'is';
    const raw = str(c.value);
    const value = raw.includes(':') && raw.startsWith(`${field}:`) ? raw.slice(field.length + 1) : raw;
    if (!fieldsFor(kind).includes(field)) { errors.push('A condition is not one this email can check.'); continue; }
    if (!(opts[field] || []).some(o => o.value === value)) { errors.push(`Pick a value for "${FIELD_LABELS[field]}".`); continue; }
    cfg.conditions.push({ field, op, value });
  }
  if (cfg.conditions.length > LIMITS.conditions) errors.push(`Use at most ${LIMITS.conditions} conditions.`);
  if (signatures().signs(kind)) cfg.signature = on(body.signature_shown) ? on(body.signature) : base.signature !== false;
  const stdW = std.standardWording(kind);
  const legacy = current ? legacyWording(kind, current.override) : null;
  if (base.clients) cfg.clients = clone(base.clients);
  if (base.files) cfg.files = clone(base.files);
  const w = cleanWording(kind, body, current ? wordingIn(kind, current.cfg, current.override) : stdW, errors);
  let keepLegacy = false;
  if (sameWording(w, stdW)) cfg.wording = null;
  else if (legacy && !(current.cfg && current.cfg.wording) && sameWording(w, legacy)) { cfg.wording = null; keepLegacy = true; }
  else cfg.wording = w;
  return { cfg, errors, keepLegacy };
}

function isStandard(kind, cfg) {
  return JSON.stringify(cfg) === JSON.stringify(standardConfig(kind));
}

function stored(kind, cfg) {
  if (isStandard(kind, cfg)) return null;
  const base = standardConfig(kind);
  const out = {};
  for (const k of Object.keys(cfg)) if (JSON.stringify(cfg[k]) !== JSON.stringify(base[k])) out[k] = cfg[k];
  return out;
}

function occurrence(sinceFirstMs, cfg) {
  if (sinceFirstMs < 0) return 0;
  if (!(cfg.repeat && cfg.repeat.times > 1 && cfg.repeat.every > 0)) return 1;
  return Math.min(cfg.repeat.times, 1 + Math.floor(sinceFirstMs / (cfg.repeat.every * DAY)));
}

const occurrenceKey = (key, n) => (n > 1 ? `${key}:${n}` : key);

function checks(kind, cfg, rendered) {
  const rule = RULES[kind];
  const out = [];
  const empty = (rendered && rendered.empty) || [];
  out.push(empty.length ? { ok: false, text: `For the example, these are empty: ${empty.map(f => `{${f}}`).join(', ')}` } : { ok: true, text: 'Every field has a value for the example' });
  if (rule.timed) out.push({ ok: true, text: cfg.repeat.times > 1 ? `Sent at most ${cfg.repeat.times} times, ${plural(cfg.repeat.every, 'day')} apart, each recorded once` : 'Sent at most once for each link, condition or recommendation' });
  else out.push({ ok: true, text: rule.once || 'Sent once each time it happens' });
  if (rule.group === 'supplier') out.push({ ok: null, text: 'A supplier with no one to send to is skipped' });
  if (std.defFor(kind).noteKey) out.push({ ok: true, text: 'The personal-link note is always included, and copies never carry the personal link' });
  if (!cfg.enabled) out.push({ ok: null, text: 'It is turned off, so nothing is sent' });
  return out;
}

module.exports = {
  RULES, KINDS, STAGES, TIERS, FIELD_LABELS, OPS, COPY_LABELS, STOP_LABELS, GROUP_LABELS, LIMITS, ADDRESS, DAY,
  standardConfig, effective, fieldsFor, legacyWording, wordingIn, load, fromRow, loadAll, renderWith, copyData, copyNoteFor, copiesFor, replyToFor,
  matches, failing, conditionOptions, conditionText, whenText, whoText, differences, changes, clean, isStandard, stored, occurrence, occurrenceKey,
  sameWording, checks, plural, leadOf, userById, cleanWording, factFor, ASSESSMENT_FIELDS, G, atText, withClient, usesLink, clientName, wordingDiff, CLIENT_LIMIT,
};
