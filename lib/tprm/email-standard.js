'use strict';

const r = require('./email-render');

const e = r.esc;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const clip = (v, max = 400) => {
  const t = String(v == null ? '' : v).trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  const head = space > Math.floor(max * 0.4) ? cut.slice(0, space).trimEnd() : cut.trimEnd();
  return `${head}...`;
};
const plainOutcome = v => ({
  request_more_information: 'Need more information',
  approve: 'Approve',
  approve_with_conditions: 'Approve with conditions',
  reject: 'Reject',
})[String(v || '').trim()] || String(v || '');
const mailto = p => `<a href="mailto:${e(p.email)}" style="color:#1f3a5f;">${e(p.email)}</a>`;
const person = p => (p && p.email ? { html: `${p.name ? `${e(p.name)} at ` : ''}${mailto(p)}`, text: p.name ? `${p.name} at ${p.email}` : p.email } : null);
const commentsOf = d => (Array.isArray(d.comments) && d.comments.length ? d.comments : d.questionId ? [{ questionId: d.questionId, ref: d.questionRef, body: d.body }] : []);
const refOf = c => (c.ref ? `q${String(c.ref).slice(1)}` : c.questionId);
const facts = d => d.facts || {};
const tpList = items => `<ul style="${r.LIST}">${items.map(i => `<li style="margin:0 0 6px;">${i}</li>`).join('')}</ul>`;
const tpPara = html => `<p style="${r.PARA}">${html}</p>`;
const tpQuote = text => `<p style="${r.QUOTE}">${e(text)}</p>`;
const grey = t => ` <span style="color:#6b6f76;">(${e(t)})</span>`;

const FIELDS = {
  name: ['The name of the person it goes to', d => d.toName],
  firm: ['Your firm', d => d.firmName],
  client: ['The client', d => d.clientName],
  supplier: ['The third party', d => d.thirdPartyName],
  due: ['The due date', d => d.until || d.dueDay],
  'link end date': ['The day the link stops working', d => d.until],
  'date sent': ['The day the link was sent', d => d.sentDay],
  'questionnaire title': ['The questionnaire\'s own title (extra questionnaires only)', d => d.questionnaireTitle],
  contact: ['The reviewer to write to, with their email', d => person(d.contact)],
  'firm on behalf of client': ['Your firm, on behalf of the client', d => (d.firmName
    ? { html: `${e(d.firmName)}, on behalf of <strong>${e(d.clientName)}</strong>,`, text: `${d.firmName}, on behalf of ${d.clientName},` }
    : { html: `<strong>${e(d.clientName)}</strong>`, text: String(d.clientName || '') })],
  'firm or client': ['Your firm, or the client when your firm has no name set', d => d.firmName || d.clientName],
  'you or your company': ['"you", or "your company" when it goes to the main contact', d => (d.signIn ? 'your company' : 'you')],
  progress: ['How many questions are answered so far, when known', d => (d.total ? `${d.answered || 0} of ${plural(d.total, 'question')} ${d.answered === 1 ? 'is' : 'are'} answered so far.` : ''), { joins: true }],
  'submitted date': ['The day the answers were submitted', d => d.submittedDay],
  'questions and documents': ['The number of questions and documents', d => `${plural(d.total || 0, 'question')}${d.files ? ` and ${plural(d.files, 'document')}` : ''}`],
  'questions asked': ['"A question" or "3 questions"', d => (Number(d.count) > 1 ? `${Number(d.count)} questions` : 'A question')],
  'question summary': ['a question about question 4 ("Is access reviewed?"), or 3 questions', d => (Number(d.count) > 1 ? `${Number(d.count)} questions` : `a question${d.questionLabel || d.questionId ? ` about ${d.questionLabel || d.questionId}` : ''}`)],
  question: ['The question asked', d => clip(d.body, 1000)],
  'question id': ['The question\'s reference', d => d.questionId],
  'comment summary': ['a comment on question 4 (IAM-01), or 3 comments', d => { const l = commentsOf(d); return l.length === 1 ? `a comment on ${refOf(l[0])}` : `${l.length} comments`; }],
  commenter: ['Who at the third party left the comments', d => (d.authorName ? `${d.authorName} at ${d.thirdPartyName}` : d.thirdPartyName)],
  'reply to': ['The supplier person to reply to, with their email', d => person(d.replyTo)],
  answer: ['The supplier\'s answer', d => clip(d.response, 600)],
  outcome: ['The outcome', d => plainOutcome(d.outcomeLabel || '')],
  'recommended outcome': ['The recommended outcome', d => plainOutcome(d.recommendedLabel || '')],
  decider: ['Who recorded the decision', d => d.deciderName],
  version: ['The recommendation\'s version', d => String(d.version || 1)],
  'new version': ['The new version\'s number', d => String(d.version)],
  'risk accepted until': ['The day the accepted risk runs to', d => d.riskUntil],
  rationale: ['The client\'s reason', d => clip(d.rationale, 600)],
  'condition number': ['The condition\'s number', d => String(d.position)],
  condition: ['The condition', d => clip(d.conditionText, 400)],
  'file count': ['The number of files', d => plural(d.files, 'file')],
  note: ['Their note', d => clip(d.note, 400)],
  'remaining conditions': ['"1 condition still needs" or "3 conditions still need"', d => `${plural(d.remaining, 'condition')} still ${d.remaining === 1 ? 'needs' : 'need'}`],
  'issue count': ['The number of findings still open for them', d => plural(d.issuesWaiting, 'issue')],
  'issued date': ['The day the recommendation was issued', d => d.issuedDay],
  'issue title': ['The finding\'s title', d => d.issueTitle],
  issue: ['The finding as shared', d => clip(d.issueBody, 1200)],
  reply: ['The reviewers\' reply', d => clip(d.body, 1200)],
  'agreed fix': ['The agreed fix, with its date', d => `${clip(d.agreedFix, 600)}${d.agreedDay ? ` (by ${d.agreedDay})` : ''}`],
  inviter: ['Who added them', d => d.inviterName],
  'proposed fix': ['The fix they proposed, with its date', d => `${clip(d.proposedFix, 600)}${d.proposedDay ? ` (by ${d.proposedDay})` : ''}`],
  'their reply': ['Their reply', d => clip(d.body, 600)],
  'comment author': ['Who commented', d => d.authorName || d.clientName],
  'requested supplier': ['The supplier asked about', d => d.supplierName],
  requester: ['Who asked', d => d.authorName || d.clientName],
  'preferred date': ['The date they asked for', d => d.preferredDay],
  reason: ['The reason or service they gave', d => clip(d.service, 600)],
  'issued by': ['Who issued it', d => d.byName],
  'due date': ['The condition\'s due date', d => d.dueDay],
  finding: ['The finding', d => clip(d.findingTitle || '', 300)],
  'question total': ['The number of questions', d => plural(facts(d).total, 'question')],
  'section total': ['The number of sections', d => plural(facts(d).sections, 'section')],
  'document requests': ['"1 answer asks" or "4 answers ask"', d => plural(facts(d).documentRequests, 'answer asks', 'answers ask')],
  'changes asked': ['What needs to change, as your team wrote it', d => clip(d.comment, 600)],
  'evidence link end date': ['The day their evidence link stops working', d => d.linkUntil],
  'waived until': ['The day the waiver ends', d => d.waivedUntil],
  'condition owner': ['Who owns the condition: the supplier or the client', d => d.ownerLabel],
  'days late': ['How many days late it is', d => (d.daysLate ? plural(Number(d.daysLate), 'day') : '')],
  'requested date': ['The day they sent the request', d => d.requestedDay],
  'decline reason': ['The reason your team gave for declining', d => clip(d.declineReason, 1000)],
  'previous end date': ['The day the link was going to stop working', d => d.beforeDay],
  document: ['The document\'s title', d => clip(d.documentTitle, 200)],
  'document kind': ['What the document is, for example "ISO 27001 certificate"', d => d.documentKind],
  'expiry date': ['The day the document expires', d => d.expiresDay],
};

const CONDS = {
  name: ['the person has a name on record', d => !!d.toName],
  firm: ['your firm has a name set', d => !!d.firmName],
  title: ['it is an extra questionnaire with its own title', d => !!d.questionnaireTitle],
  'title and firm': ['it has its own title and your firm has a name set', d => !!(d.questionnaireTitle && d.firmName)],
  contact: ['a reviewer can be named', d => !!(d.contact && d.contact.email)],
  link: ['their link is available', d => !!d.url],
  'personal link': ['their personal link is available', d => !!(d.url && !d.signIn)],
  'sign-in': ['the contact was replaced by the main contact, who signs in', d => !!d.signIn],
  'contact and link': ['a reviewer can be named and their link is available', d => !!(d.contact && d.contact.email && d.url)],
  progress: ['the question count is known', d => !!d.total],
  'several questions': ['there is more than one question', d => Number(d.count) > 1],
  'sign-in, several questions': ['the main contact signs in and there is more than one question', d => !!(d.signIn && Number(d.count) > 1)],
  'link, several questions': ['their link is available and there is more than one question', d => !!(d.url && Number(d.count) > 1)],
  'question id': ['the question has a reference', d => !!d.questionId],
  'one condition': ['there is one condition', d => (d.conditions || []).length === 1],
  'one comment': ['there is one comment', d => commentsOf(d).length === 1],
  'reply to': ['the supplier person has an email', d => !!(d.replyTo && d.replyTo.email)],
  'with file': ['they attached a document', d => !!d.withFile],
  'differs, risk accepted': ['the decision differs and a risk is accepted until a date', d => !!(d.diverges && d.riskUntil)],
  differs: ['the decision differs from the recommendation', d => !!d.diverges],
  rationale: ['the client gave a reason', d => !!d.rationale],
  files: ['files were sent', d => !!d.files],
  note: ['they wrote a note', d => !!d.note],
  'by the firm, more to come': ['your team sent it and conditions are still open', d => !!(d.fromFirm && d.remaining)],
  'by the firm': ['your team sent the evidence for them', d => !!d.fromFirm],
  'more to come': ['conditions are still open', d => !!d.remaining],
  'one issue open': ['one finding is still open for them', d => d.issuesWaiting === 1],
  'issues open': ['findings are still open for them', d => !!d.issuesWaiting],
  'has conditions': ['conditions apply for the supplier', d => (d.conditions || []).length > 0],
  'no issues or conditions': ['no open issues or conditions remain', d => !d.issuesWaiting && !((d.conditions || []).length > 0)],
  'after decision': ['it is sent after the client decides and conditions apply', d => !!d.afterDecision],
  'not returned': ['the questionnaire was closed without their answers', d => !!d.notReturned],
  'not returned, nothing open': ['the questionnaire was closed without their answers and nothing is open for them', d => !!d.notReturned && !d.issuesWaiting && !((d.conditions || []).length > 0)],
  agreed: ['the fix was agreed', d => !!d.agreed],
  'one section': ['one section was assigned', d => (d.sections || []).length === 1],
  proposed: ['they proposed a fix', d => !!d.proposed],
  'proposed fix': ['a fix is written out', d => !!d.proposedFix],
  'reply written': ['there is a reply', d => !!d.body],
  private: ['the finding was not shared with the third party', d => !!d.private],
  'reassessment by a date': ['it asks for a reassessment by a date', d => !!(d.reassessment && d.preferredDay)],
  reassessment: ['it asks for a reassessment', d => !!d.reassessment],
  reason: ['they gave a reason', d => !!d.service],
  'question count known': ['the question count is known', d => !!facts(d).total],
  'documents listed': ['the documents to have to hand are known', d => !!(facts(d).total && (facts(d).documentGroups || []).length)],
  'document requests': ['some answers ask for a document', d => !!(facts(d).total && !(facts(d).documentGroups || []).length && facts(d).documentRequests)],
  'open findings': ['the third party has open findings', d => (d.openFindings || []).length > 0],
  'open conditions': ['conditions are still open', d => (d.openConditions || []).length > 0],
  'unanswered questions': ['questions are still unanswered', d => (d.unansweredQuestions || []).length > 0],
  'changes asked': ['your team wrote what needs to change', d => !!d.comment],
  'evidence link open': ['their evidence link still opens', d => !!d.linkUntil],
  'contact and evidence link': ['a reviewer can be named and their evidence link still opens', d => !!(d.contact && d.contact.email && d.linkUntil)],
  'waived until': ['the waiver has an end date', d => !!d.waivedUntil],
  'supplier owns it': ['the supplier owns the condition', d => d.owner === 'vendor'],
  added: ['the third party was added', d => d.outcome === 'added'],
  'reassessment started': ['the reassessment was started', d => d.outcome === 'reassessment'],
  'decline reason': ['your team gave a reason for declining', d => d.outcome === 'declined' && !!d.declineReason],
  'requested date': ['the day of the request is known', d => !!d.requestedDay],
  shared: ['the document is shared with the client', d => !!d.shared],
};

const AUTOS = {
  'questions list': ['The questions asked', d => tpList(String(d.body || '').split(/\n{2,}/).filter(Boolean).map(x => e(clip(x, 1000))))],
  'conditions list': ['The conditions, with their due dates', d => tpList((d.conditions || []).map(c => `${e(c.text)}${c.due ? ` <span style="color:#6b6f76;">(by ${e(c.due)})</span>` : ''}`))],
  comments: ['The comments, each with its question', d => commentsOf(d).slice(0, 10).map(c => `${tpPara(`<strong>${e(c.ref || c.questionId)}</strong>`)}${tpQuote(clip(c.body, 600))}`)],
  'sections list': ['The sections assigned', d => tpList((d.sections || []).map(s => e(s)))],
  'document list': ['The documents to have to hand', d => `<ul style="${r.LIST}">${(facts(d).documentGroups || []).map(g => `<li style="margin:0 0 4px;">${e(g.group)} (${g.count})</li>`).join('')}</ul>`],
  'open findings': ['Open findings, with their severity (to a supplier, only findings shared with them)', d => ((d.openFindings || []).length ? tpList(d.openFindings.map(f => `${e(f.title)}${f.severity ? grey(f.severity) : ''}`)) : '')],
  'open conditions': ['Open conditions, with who owns each and its due date', d => ((d.openConditions || []).length ? tpList(d.openConditions.map(c => `${e(c.text)}${grey([c.owner, c.due ? `due ${c.due}` : ''].filter(Boolean).join(', '))}`)) : '')],
  'unanswered questions': ['Questions not yet answered', d => ((d.unansweredQuestions || []).length ? tpList(d.unansweredQuestions.slice(0, 50).map(q => `${e(q.id)}${q.text ? `: ${e(clip(q.text, 200))}` : ''}`)) : '')],
};
const LOADED_AUTOS = Object.freeze(['open findings', 'open conditions', 'unanswered questions']);

const NOTES = {
  linkFoot: 'It is personal to you and stops working on **{link end date}**. Please don\'t forward it: anyone who has it can answer on your behalf.',
  personalLink: 'This link is personal to you and stops working on **{link end date}**. Please don\'t forward it: anyone who has it can answer on your behalf.',
  conditionsLink: 'This link is personal to you and stops working on **{link end date}**. Please don\'t forward it.',
};
const NOTE_REASON = 'Always included: protects the personal link';

const SIGN_IN_FOOT = 'Sign in with this email address. We will email you a code: there is no password.';
const USER_FOOT = 'You are getting this because email notifications are on for your account. To stop them, ask your firm administrator.';
const CLIENT_FOOT = 'You are getting this because supplier assurance emails are on for your account. You can turn them off on your Account page in Supplier assurance.';

const v = (text, when = null, otherwise = false) => ({ text, when, otherwise });
const p = (text, when = null, otherwise = false) => ({ type: 'para', text, when, otherwise });
const q = (text, when = null, otherwise = false) => ({ type: 'quote', text, when, otherwise });
const auto = (name, when = null, otherwise = false) => ({ type: 'auto', auto: name, when, otherwise });
const dear = [p('Dear {name},', 'name'), p('Hello,', null, true)];
const hi = [p('Hi {name},', 'name'), p('Hi,', null, true)];
const qt = "{questionnaire title, or 'security questionnaire'}";
const contactFor = lead => p(`${lead} {contact}.`, 'contact');
const moreTime = [p('If you need more time, write to {contact}.', 'contact and link'), p('If you cannot find the link or need more time, write to {contact}.', 'contact', true)];
const linkFoot = [v(SIGN_IN_FOOT, 'sign-in'), { ...v('This is the same link you were sent on {date sent}.', 'link', true), note: 'linkFoot' }, v('This reminder does not include the link: use the one you were sent.', null, true)];
const issueFoot = [v(SIGN_IN_FOOT, 'sign-in'), { ...v('This is the same link you were sent on {date sent}.', 'link', true), note: 'linkFoot' }, v('This email does not include the link: use the one you were sent.', null, true)];
const COMMON_FIELDS = ['name', 'firm', 'client', 'supplier'];
const LINKED = ['link', 'personal link', 'sign-in'];
const evidenceLink = lead => [
  p(`${lead} with the evidence link you were emailed. It works until {evidence link end date}.`, 'evidence link open'),
  p('To send it, ask {contact} for an evidence link.', 'contact', true),
  p('To send it, ask the person who wrote to you about the review for an evidence link.', null, true),
  p('If anything is unclear, write to {contact}.', 'contact and evidence link')];
const evidenceFoot = [v('This email does not include the link: use the one you were sent.', 'evidence link open')];
const CONDITION_FIELDS = [...COMMON_FIELDS, 'condition number', 'condition', 'due date'];
const SUPPLIER_CONDITION_FIELDS = [...CONDITION_FIELDS, 'contact', 'evidence link end date'];
const SUPPLIER_CONDITION_CONDS = ['name', 'contact', 'evidence link open', 'contact and evidence link'];
const W = (subject, heading, blocks, button, smallPrint) => ({ subject, heading, blocks, button: button || [], buttonOn: true, smallPrint: smallPrint || [], letterhead: true });


const WORDING = {
  vendor_invitation: {
    fields: [...COMMON_FIELDS, 'due', 'link end date', 'questionnaire title', 'contact', 'question total', 'section total', 'document requests'],
    conds: ['name', 'firm', 'title', 'title and firm', 'contact', 'link', 'question count known', 'documents listed', 'document requests'],
    autos: ['document list'],
    wording: W(
      [v('{questionnaire title} from {firm} for {client}', 'title and firm'), v('[{client}] {questionnaire title} for you to answer', 'title', true),
        v('Security questionnaire from {firm} for {client}', 'firm', true), v('[{client}] Security questionnaire for you to answer', null, true)],
      [v('{questionnaire title} for {client}', 'title'), v('Security questionnaire for {client}', null, true)],
      [...dear,
        p('{firm} is reviewing, on behalf of **{client}**, the security of the services you provide to them, and asks you to answer a questionnaire, **{questionnaire title}**.', 'title and firm'),
        p('{firm} is reviewing, on behalf of **{client}**, the security of the services you provide to them, and asks you to answer a security questionnaire.', 'firm', true),
        p('**{client}** asks you to answer a questionnaire, **{questionnaire title}** about the services you provide to them.', 'title', true),
        p('**{client}** asks you to answer a security questionnaire about the services you provide to them.', null, true),
        p('Please submit your answers by **{link end date}**, when the link stops working.'),
        p('There are {question total} in {section total}. You can stop and return at any time: what you save stays there until you submit. You don\'t need an account.', 'question count known'),
        p('It will help to have these documents to hand:', 'documents listed'),
        auto('document list', 'documents listed'),
        p('{document requests} for a supporting document, often the same policy or report for several. The first page of the questionnaire lists them.', 'document requests'),
        contactFor('If anything is unclear, write to')],
      [v('Open the questionnaire')],
      [{ ...v('', 'link'), note: 'personalLink', locked: true }]),
  },
  vendor_reminder_7: {
    fields: [...COMMON_FIELDS, 'due', 'link end date', 'date sent', 'questionnaire title', 'contact', 'firm on behalf of client', 'you or your company', 'progress'],
    conds: ['name', 'firm', 'title', 'contact', 'contact and link', ...LINKED, 'progress'],
    wording: W(
      [v(`Reminder: ${qt} for {client}, due {link end date}`)],
      [v(`Your ${qt} for {client} is due on {link end date}`)],
      [...dear,
        p(`This is a reminder about the ${qt} {firm on behalf of client} sent {you or your company} on {date sent}. Please submit your answers by **{link end date}**, when the link stops working. {progress}`),
        p('Sign in with the button below to open it. What was saved is still there.', 'sign-in'),
        p('Open it with the button below. What you saved is still there, and you do not need an account.', 'link', true),
        p('Open it with the same link. What you saved is still there, and you do not need an account.', null, true),
        ...moreTime],
      [v('Sign in to open the questionnaire', 'sign-in'), v('Open the questionnaire', null, true)],
      linkFoot),
  },
  vendor_reminder_1: {
    fields: [...COMMON_FIELDS, 'due', 'link end date', 'date sent', 'questionnaire title', 'contact', 'firm on behalf of client', 'you or your company', 'progress'],
    conds: ['name', 'firm', 'title', 'contact', 'contact and link', ...LINKED, 'progress'],
    wording: W(
      [v(`Due tomorrow: ${qt} for {client}`)],
      [v(`Your ${qt} for {client} is due tomorrow`)],
      [...dear,
        p(`The link to the ${qt} {firm on behalf of client} sent {you or your company} on {date sent} stops working on **{link end date}**. {progress}`),
        p('Sign in with the button below to open it, and submit the answers before then.', 'sign-in'),
        p('Open it with the button below and submit your answers before then.', 'link', true),
        p('Open it with the same link and submit your answers before then.', null, true),
        ...moreTime],
      [v('Sign in to open the questionnaire', 'sign-in'), v('Open the questionnaire', null, true)],
      linkFoot),
  },
  vendor_overdue: {
    fields: [...COMMON_FIELDS, 'due', 'link end date', 'date sent', 'questionnaire title', 'contact', 'firm on behalf of client', 'progress'],
    conds: ['name', 'firm', 'title', 'contact', 'progress'],
    wording: W(
      [v("{questionnaire title, or 'Security questionnaire'} for {client}: the link has stopped working")],
      [v('The questionnaire link has stopped working')],
      [...dear,
        p(`The link to the ${qt} {firm on behalf of client} sent you on {date sent} stopped working on **{link end date}** before your answers were submitted. {progress} What you saved is kept.`),
        p('To finish it, write to {contact}.', 'contact'),
        p('To finish it, ask the person who sent it for a new link.', null, true)],
      [],
      [v('A new link, when you get one, opens the answers you saved.')]),
  },
  vendor_receipt: {
    fields: [...COMMON_FIELDS, 'questionnaire title', 'contact', 'submitted date', 'questions and documents', 'firm or client'],
    conds: ['name', 'firm', 'title', 'contact'],
    wording: W(
      [v(`Received: your ${qt} for {client}`)],
      [v('Thank you: your answers were received')],
      [...dear,
        p(`Your answers to the ${qt} for **{client}** were received on {submitted date}: {questions and documents}.`),
        p('{firm or client} will review them and write to you if anything needs clarifying.'),
        contactFor('If you have a question meanwhile, write to')],
      [],
      [v('You do not need to do anything else.')]),
  },
  vendor_clarification: {
    fields: [...COMMON_FIELDS, 'due', 'link end date', 'date sent', 'questionnaire title', 'contact', 'firm or client', 'questions asked', 'question summary', 'question', 'question id'],
    conds: ['name', 'firm', 'title', 'contact', ...LINKED, 'several questions', 'sign-in, several questions', 'link, several questions', 'question id'],
    autos: ['questions list'],
    wording: W(
      [v('{questions asked} about your answers to {questionnaire title} for {client}', 'title'), v('{questions asked} about your answers for {client}', null, true)],
      [v('{questions asked} about your answers to {questionnaire title} for {client}', 'title'), v('{questions asked} about your answers for {client}', null, true)],
      [...dear,
        p(`While reviewing your ${qt}, {firm or client} has {question summary}:`),
        auto('questions list', 'several questions'),
        q('{question}', null, true),
        p('Sign in with the button below to answer them. Only these questions are open: your other answers stay as you submitted them.', 'sign-in, several questions'),
        p('Sign in with the button below to answer it. Only the question is open: your other answers stay as you submitted them.', 'sign-in', true),
        p('Answer them with the button below. Only these questions are open: your other answers stay as you submitted them.', 'link, several questions', true),
        p('Answer it with the button below. Only the question is open: your other answers stay as you submitted them.', 'link', true),
        p('Answer them with the link you were sent on {date sent}, which works until {link end date}. Only these questions are open: your other answers stay as you submitted them.', 'several questions', true),
        p('Answer it with the link you were sent on {date sent}, which works until {link end date}. Only the question is open: your other answers stay as you submitted them.', null, true),
        contactFor('If anything is unclear, write to')],
      [v('Sign in to answer', 'sign-in'), v('Answer the questions', 'several questions', true), v('Answer the question', null, true)],
      [v(SIGN_IN_FOOT, 'sign-in'), { ...v('', 'link', true), note: 'personalLink', locked: true }, v('This email does not include the link: use the one you were sent.', null, true)]),
  },
  conditions_link: {
    fields: [...COMMON_FIELDS, 'due', 'link end date', 'contact', 'firm on behalf of client'],
    conds: ['name', 'firm', 'contact', 'link', 'one condition'],
    autos: ['conditions list'],
    wording: W(
      [v('Conditions agreed for {client}: please send your evidence')],
      [v('Conditions to meet for {client}')],
      [...dear,
        p('{firm on behalf of client} asks you for evidence that this condition is met:', 'one condition'),
        p('{firm on behalf of client} asks you for evidence that these conditions are met:', null, true),
        auto('conditions list'),
        p('Open the page with the button below and attach a document or write a note for each. You do not need an account.', 'link'),
        contactFor('If anything is unclear, write to')],
      [v('Send evidence')],
      [{ ...v('', 'link'), note: 'conditionsLink', locked: true }]),
  },
  consultant_submitted: {
    fields: [...COMMON_FIELDS, 'questionnaire title', 'submitted date', 'questions and documents'],
    conds: ['name', 'title'],
    wording: W(
      [v("[{client}] {supplier} submitted {questionnaire title, or 'the questionnaire'}")],
      [v("{supplier} submitted {questionnaire title, or 'the questionnaire'}")],
      [...hi, p("{supplier} submitted {questionnaire title, or 'the questionnaire'} for {client} on {submitted date}: {questions and documents}. The answers are ready to review.")],
      [v('Review the answers')], [v(USER_FOOT)]),
  },
  consultant_vendor_comment: {
    fields: [...COMMON_FIELDS, 'comment summary', 'commenter', 'reply to'],
    conds: ['name', 'one comment', 'reply to'],
    autos: ['comments'],
    wording: W(
      [v('[{client}] {supplier} left {comment summary} in the questionnaire')],
      [v('{supplier} left a comment for the reviewers', 'one comment'), v('{supplier} left comments for the reviewers', null, true)],
      [...hi,
        p('{commenter} left a comment while answering the questionnaire for {client}. The questionnaire is not submitted yet.', 'one comment'),
        p('{commenter} left these comments while answering the questionnaire for {client}. The questionnaire is not submitted yet.', null, true),
        auto('comments'),
        p('The supplier was told that replies come from you. To reply, write to {reply to}.', 'reply to'),
        p('The supplier was told that replies come from you by email.', null, true)],
      [v('Open the assessment')], [v(USER_FOOT)]),
  },
  consultant_clarification_answered: {
    fields: [...COMMON_FIELDS, 'question id', 'answer'],
    conds: ['name', 'question id', 'with file'],
    wording: W(
      [v('[{client}] {supplier} answered a clarification')],
      [v('{supplier} answered a clarification')],
      [...hi, p('{supplier} answered your question on {question id}:', 'question id'), p('{supplier} answered your question:', null, true),
        q('{answer}'), p('They attached a document.', 'with file')],
      [v('Open the answer')], [v(USER_FOOT)]),
  },
  consultant_client_decided: {
    fields: [...COMMON_FIELDS, 'outcome', 'recommended outcome', 'decider', 'version', 'risk accepted until', 'rationale'],
    conds: ['name', 'differs, risk accepted', 'differs', 'rationale'],
    wording: W(
      [v('[{client}] Decision on {supplier}: {outcome}')],
      [v('{client} decided on {supplier}')],
      [...hi,
        p("{decider, or 'The client'} recorded the decision **{outcome}** on version {version} of the recommendation, which differs from the recommendation ({recommended outcome}). The risk is accepted until {risk accepted until}.", 'differs, risk accepted'),
        p("{decider, or 'The client'} recorded the decision **{outcome}** on version {version} of the recommendation, which differs from the recommendation ({recommended outcome}).", 'differs', true),
        p("{decider, or 'The client'} recorded the decision **{outcome}** on version {version} of the recommendation.", null, true),
        q('{rationale}', 'rationale')],
      [v('Open the assessment')], [v(USER_FOOT)]),
  },
  consultant_proof_uploaded: {
    fields: [...COMMON_FIELDS, 'condition number', 'condition', 'file count', 'note'],
    conds: ['name', 'files', 'note'],
    wording: W(
      [v('[{client}] {supplier} sent evidence for condition {condition number}')],
      [v('Evidence to check from {supplier}')],
      [...hi, p('{supplier} sent evidence for condition {condition number} ({file count}):', 'files'), p('{supplier} sent evidence for condition {condition number}:', null, true),
        q('{condition}'), p('Their note: {note}', 'note')],
      [v('Check the evidence')], [v(USER_FOOT)]),
  },
  vendor_proof_accepted: {
    fields: [...COMMON_FIELDS, 'contact', 'condition number', 'condition', 'remaining conditions'],
    conds: ['name', 'contact', 'by the firm, more to come', 'by the firm', 'more to come'],
    wording: W(
      [v('Evidence accepted: condition {condition number} for {client}')],
      [v('Condition {condition number} is now met', 'by the firm, more to come'), v('Every condition is met: nothing more is needed', 'by the firm', true),
        v('Your evidence for condition {condition number} was accepted', 'more to come', true), v('Your evidence was accepted: nothing more is needed', null, true)],
      [...dear,
        p('The reviewers checked and accepted the evidence they received for condition {condition number} of the security review for **{client}**:', 'by the firm'),
        p('The reviewers checked and accepted your evidence for condition {condition number} of the security review for **{client}**:', null, true),
        q('{condition}'),
        p('{remaining conditions} evidence. Send it with the evidence link you were emailed.', 'more to come'),
        p('Every condition for you is now met, so nothing more is needed.', null, true),
        contactFor('If you have a question, write to')],
      [], [v('You do not need to reply to this email.')]),
  },
  vendor_review_complete: {
    fields: [...COMMON_FIELDS, 'due', 'link end date', 'date sent', 'contact', 'issue count'],
    conds: ['name', 'contact', ...LINKED, 'after decision', 'not returned', 'one issue open', 'issues open', 'has conditions', 'no issues or conditions', 'not returned, nothing open'],
    autos: ['conditions list'],
    wording: W(
      [v('Conditions from your security review for {client}', 'after decision'), v('Your security review for {client} is complete', null, true)],
      [v('Conditions from your security review', 'after decision'), v('Your security review is complete', null, true)],
      [...dear,
        p('**{client}** has made its decision after your security review.', 'after decision'),
        p('The security review for **{client}** is complete. The questionnaire was closed before you sent your answers, so the review went ahead without them.', 'not returned', true),
        p('The security review of your answers for **{client}** is complete. Thank you for your time.', null, true),
        p('{issue count} from the review still needs your reply or a fix. You can see it in the portal.', 'one issue open'),
        p('{issue count} from the review still need your reply or a fix. You can see them in the portal.', 'issues open', true),
        p('Conditions apply to you from this review. You can see them and how to send evidence in the portal:', 'has conditions'),
        auto('conditions list', 'has conditions'),
        p('Nothing more is needed from you now.', 'not returned, nothing open'),
        p('Nothing more is needed from you now. You can still see your answers and files in the portal.', 'no issues or conditions', true),
        p('If {client} needs anything else, for example evidence that an agreed fix is done, we will email you separately.'),
        contactFor('If you have a question, write to')],
      [v('Sign in to the portal', 'sign-in'), v('Open the portal', null, true)],
      [v(SIGN_IN_FOOT, 'sign-in'), { ...v('This is the same link you were sent on {date sent}.', 'link', true), note: 'linkFoot' }]),
  },
  client_decision_needed: {
    fields: [...COMMON_FIELDS, 'outcome'],
    conds: ['name', 'firm'],
    wording: W(
      [v('Decision needed: {supplier}')],
      [v('Your decision is needed on {supplier}')],
      [...hi, p("{firm, or 'Your consultants'} issued the recommendation on {supplier}: **{outcome}**."),
        p('As the decision owner, please read it and record your decision. The page explains what was found and what each choice means.')],
      [v('Read and decide')], [v(CLIENT_FOOT)]),
  },
  client_decision_reminder: {
    fields: [...COMMON_FIELDS, 'outcome', 'issued date'],
    conds: ['name'],
    wording: W(
      [v('Reminder: decision needed on {supplier}')],
      [v('{supplier} is waiting for your decision')],
      [...hi, p('The recommendation on {supplier} (**{outcome}**) was issued on {issued date} and is waiting for your decision.')],
      [v('Read and decide')], [v(CLIENT_FOOT)]),
  },
  vendor_issue_shared: {
    fields: [...COMMON_FIELDS, 'due', 'link end date', 'date sent', 'contact', 'firm or client', 'issue title', 'issue'],
    conds: ['name', 'firm', 'contact', ...LINKED],
    wording: W(
      [v('An issue from your security review for {client}')],
      [v('{firm or client} has shared an issue with you')],
      [...dear,
        p('While reviewing your security questionnaire for **{client}**, the reviewers found something they would like you to look at:'),
        p('**{issue title}**'),
        q('{issue}'),
        p('Sign in with the button below to respond, or to propose a fix and the date it will be done.', 'sign-in'),
        p('Open the issue with the button below to respond, or to propose a fix and the date it will be done.', 'link', true),
        p('Open the issue with the link you were sent on {date sent} to respond, or to propose a fix and the date it will be done.', null, true),
        contactFor('If anything is unclear, write to')],
      [v('Sign in to open the issue', 'sign-in'), v('Open the issue', null, true)],
      issueFoot),
  },
  vendor_issue_update: {
    fields: [...COMMON_FIELDS, 'due', 'link end date', 'date sent', 'contact', 'firm or client', 'issue title', 'reply', 'agreed fix'],
    conds: ['name', 'firm', 'contact', ...LINKED, 'agreed'],
    wording: W(
      [v('Fix agreed: {issue title}', 'agreed'), v('A reply on an issue from your security review for {client}', null, true)],
      [v('Your proposed fix was agreed', 'agreed'), v('{firm or client} replied on an issue', null, true)],
      [...dear,
        p('The reviewers agreed your proposed fix for **{issue title}**:', 'agreed'),
        p('The reviewers replied on the issue **{issue title}**:', null, true),
        q('{agreed fix}', 'agreed'),
        q('{reply}', null, true),
        p('It will be tracked as a condition of the review. You will be asked for evidence when it is done.', 'agreed'),
        p('Sign in with the button below to respond.', 'sign-in', true),
        p('Open the issue with the button below to respond.', 'link', true),
        p('Open the issue with the link you were sent on {date sent} to respond.', null, true),
        contactFor('If anything is unclear, write to')],
      [v('Sign in to open the issue', 'sign-in'), v('Open the issue', null, true)],
      issueFoot),
  },
  vendor_invited: {
    fields: [...COMMON_FIELDS, 'contact', 'inviter'],
    conds: ['name', 'firm', 'contact'],
    wording: W(
      [v('{inviter} added you to the third-party portal of {firm}', 'firm'), v('{inviter} added you to the third-party portal', null, true)],
      [v('You can now help {supplier} answer security reviews')],
      [...dear,
        p('{inviter} added you as a colleague at **{supplier}** for the security reviews {firm} runs for {client}.', 'firm'),
        p('{inviter} added you as a colleague at **{supplier}** for the security reviews for {client}.', null, true),
        p('Sign in with this email address. We will email you a code each time: there is no password to remember.'),
        contactFor('If you were not expecting this, write to')],
      [v('Sign in')], [v('You were added by a person at your own company. Ask them if you are not sure why.')]),
  },
  vendor_sections_assigned: {
    fields: [...COMMON_FIELDS, 'inviter'],
    conds: ['name', 'one section'],
    autos: ['sections list'],
    wording: W(
      [v('{inviter} asked you to answer a section of a security questionnaire', 'one section'), v('{inviter} asked you to answer sections of a security questionnaire', null, true)],
      [v('Sections for you to answer for {client}')],
      [...dear, p('{inviter} asked you to answer these sections of the security questionnaire for **{client}**:'), auto('sections list'),
        p('Sign in to answer them. {inviter} submits the questionnaire when everything is answered.')],
      [v('Sign in')], [v('Sign in with this email address. We will email you a code.')]),
  },
  consultant_issue_reply: {
    fields: [...COMMON_FIELDS, 'issue title', 'proposed fix', 'their reply'],
    conds: ['name', 'proposed', 'proposed fix', 'reply written'],
    wording: W(
      [v('[{client}] {supplier} proposed a fix: {issue title}', 'proposed'), v('[{client}] {supplier} replied: {issue title}', null, true)],
      [v('{supplier} proposed a fix', 'proposed'), v('{supplier} replied on an issue', null, true)],
      [...hi, p('{supplier} proposed a fix for the issue **{issue title}**:', 'proposed'), p('{supplier} replied on the issue **{issue title}**:', null, true),
        q('{proposed fix}', 'proposed fix'), q('{their reply}', 'reply written')],
      [v('Open the issue')], [v(USER_FOOT)]),
  },
  consultant_client_comment: {
    fields: [...COMMON_FIELDS, 'issue title', 'their reply', 'comment author'],
    conds: ['name', 'reply written', 'private'],
    wording: W(
      [v('[{client}] Client comment on {supplier}: {issue title}')],
      [v('{client} commented on an issue')],
      [...hi, p('{comment author} at {client} commented on the issue **{issue title}** for {supplier}:'), q('{their reply}', 'reply written'),
        p('This finding was not shared with the third party: only your firm and the client see this conversation.', 'private'),
        p('The third party sees this comment too.', null, true)],
      [v('Open the issue')], [v(USER_FOOT)]),
  },
  consultant_client_request: {
    fields: [...COMMON_FIELDS, 'requested supplier', 'requester', 'preferred date', 'reason'],
    conds: ['name', 'reassessment by a date', 'reassessment', 'reason'],
    wording: W(
      [v("[{client}] Request to reassess {requested supplier, or 'a supplier'}", 'reassessment'), v("[{client}] Request to add {requested supplier, or 'a new supplier'}", null, true)],
      [v('{client} asked you to reassess a supplier', 'reassessment'), v('{client} asked you to review a new supplier', null, true)],
      [...hi,
        p("{requester} at {client} asked for **{requested supplier, or 'a supplier'}** to be reassessed, ideally by {preferred date}. Their reason:", 'reassessment by a date'),
        p("{requester} at {client} asked for **{requested supplier, or 'a supplier'}** to be reassessed. Their reason:", 'reassessment', true),
        p("{requester} at {client} asked for **{requested supplier, or 'a new supplier'}** to be added as a third party.", null, true),
        q('{reason}', 'reason'),
        p('Start the reassessment, or decline with a reason the client sees.', 'reassessment'),
        p('Add it as a proposed third party, or decline with a reason the client sees.', null, true)],
      [v('Open the request')], [v(USER_FOOT)]),
  },
  consultant_recommendation_issued: {
    fields: [...COMMON_FIELDS, 'issued by', 'version', 'outcome'],
    conds: ['name'],
    wording: W(
      [v('[{client}] Recommendation issued: {supplier}')],
      [v('The recommendation for {supplier} is issued')],
      [...hi, p("{issued by, or 'A colleague'} issued version {version} of the recommendation for {supplier}: **{outcome}**. {client} can now see it and record a decision.")],
      [v('Open the recommendation')], [v(USER_FOOT)]),
  },
  client_condition_due: {
    fields: [...COMMON_FIELDS, 'due', 'due date', 'condition number', 'condition'],
    conds: ['name'],
    wording: W(
      [v('Condition due {due date}: {supplier}')],
      [v('A condition you own is due on {due date}')],
      [...hi, p('Condition {condition number} on {supplier}, which your organisation agreed to meet, is due on **{due date}**:'), q('{condition}'),
        p('When it is done, tell your consultants so they can verify it.')],
      [v('Open the recommendation')], [v(CLIENT_FOOT)]),
  },
  client_finding_after_recommendation: {
    fields: [...COMMON_FIELDS, 'finding'],
    conds: ['name', 'firm'],
    wording: W(
      [v('New finding after the recommendation: {supplier}')],
      [v('A new finding on {supplier}')],
      [...hi, p("{firm, or 'Your consultants'} recorded a new finding on {supplier} after the recommendation was issued, from the answers to a further questionnaire:"), q('{finding}'),
        p('The issued recommendation has not changed. Your consultants will tell you if they issue a new version.')],
      [v('Open the recommendation')], [v(CLIENT_FOOT)]),
  },
  client_recommendation_revised: {
    fields: [...COMMON_FIELDS, 'new version', 'outcome'],
    conds: ['name', 'firm'],
    wording: W(
      [v('The recommendation changed: {supplier}')],
      [v('Please decide again on {supplier}')],
      [...hi, p("{firm, or 'Your consultants'} revised the recommendation on {supplier} after your decision. Version {new version} now recommends: **{outcome}**."),
        p('Your earlier decision stays in the history. As the decision owner, please read the new version and record your decision again.')],
      [v('Read and decide')], [v(CLIENT_FOOT)]),
  },
  vendor_evidence_returned: {
    fields: [...SUPPLIER_CONDITION_FIELDS, 'changes asked'],
    conds: [...SUPPLIER_CONDITION_CONDS, 'changes asked'],
    wording: W(
      [v('Changes asked for: condition {condition number} for {client}')],
      [v('Your evidence for condition {condition number} needs changes')],
      [...dear,
        p('The reviewers checked the evidence you sent for condition {condition number} of the security review for **{client}**, and ask for changes:'),
        q('{condition}'),
        p('What needs to change:', 'changes asked'),
        q('{changes asked}', 'changes asked'),
        ...evidenceLink('Send the updated evidence')],
      [], evidenceFoot),
  },
  client_evidence_returned: {
    fields: [...CONDITION_FIELDS, 'changes asked'],
    conds: ['name', 'firm', 'changes asked'],
    wording: W(
      [v('Changes asked for: condition {condition number} on {supplier}')],
      [v('Your evidence for a condition needs changes')],
      [...hi,
        p("{firm, or 'Your consultants'} checked the evidence your organisation sent for condition {condition number} on {supplier}. Changes are needed:"),
        q('{condition}'),
        p('What needs to change:', 'changes asked'),
        q('{changes asked}', 'changes asked'),
        p('Send the updated evidence from the recommendation page.')],
      [v('Open the recommendation')], [v(CLIENT_FOOT)]),
  },
  vendor_condition_waived: {
    fields: [...SUPPLIER_CONDITION_FIELDS, 'waived until', 'remaining conditions'],
    conds: ['name', 'contact', 'waived until', 'more to come'],
    wording: W(
      [v('Condition {condition number} for {client} is waived')],
      [v('Condition {condition number} is waived')],
      [...dear,
        p('The reviewers waived condition {condition number} of the security review for **{client}**, so you do not need to send evidence for it:'),
        q('{condition}'),
        p('It is waived until {waived until}. After that it applies again, unless the reviewers tell you otherwise.', 'waived until'),
        p('{remaining conditions} evidence. Send it with the evidence link you were emailed.', 'more to come'),
        p('No other condition needs evidence from you now.', null, true),
        contactFor('If you have a question, write to')],
      [], [v('You do not need to reply to this email.')]),
  },
  client_condition_waived: {
    fields: [...CONDITION_FIELDS, 'waived until'],
    conds: ['name', 'firm', 'waived until'],
    wording: W(
      [v('Condition waived: {supplier}')],
      [v('A condition you own is waived')],
      [...hi,
        p("{firm, or 'Your consultants'} waived condition {condition number} on {supplier}, which your organisation agreed to meet:"),
        q('{condition}'),
        p('Nothing more is needed from you for it until {waived until}, when it applies again. Until then the recommendation page shows it as met.', 'waived until'),
        p('Nothing more is needed from you for it. The recommendation page shows it as met.', null, true)],
      [v('Open the recommendation')], [v(CLIENT_FOOT)]),
  },
  vendor_condition_due: {
    fields: SUPPLIER_CONDITION_FIELDS,
    conds: SUPPLIER_CONDITION_CONDS,
    wording: W(
      [v('Reminder: evidence for condition {condition number} for {client} is due {due date}')],
      [v('Evidence for a condition is due on {due date}')],
      [...dear,
        p('This is a reminder that the evidence for condition {condition number} of the security review for **{client}** is due on **{due date}**:'),
        q('{condition}'),
        ...evidenceLink('Send it')],
      [], evidenceFoot),
  },
  vendor_condition_overdue: {
    fields: [...SUPPLIER_CONDITION_FIELDS, 'days late'],
    conds: SUPPLIER_CONDITION_CONDS,
    wording: W(
      [v('Overdue: evidence for condition {condition number} for {client}')],
      [v('Evidence for a condition is overdue')],
      [...dear,
        p('The evidence for condition {condition number} of the security review for **{client}** was due on **{due date}**, and the condition is not met yet:'),
        q('{condition}'),
        ...evidenceLink('Please send it as soon as you can')],
      [], evidenceFoot),
  },
  client_condition_overdue: {
    fields: [...CONDITION_FIELDS, 'days late'],
    conds: ['name'],
    wording: W(
      [v('Condition overdue: {supplier}')],
      [v('A condition you own is overdue')],
      [...hi, p('Condition {condition number} on {supplier}, which your organisation agreed to meet, was due on **{due date}** and is not met yet:'), q('{condition}'),
        p('When it is done, send the evidence from the recommendation page so your consultants can check it.')],
      [v('Open the recommendation')], [v(CLIENT_FOOT)]),
  },
  consultant_condition_overdue: {
    fields: [...CONDITION_FIELDS, 'days late', 'condition owner'],
    conds: ['name', 'supplier owns it'],
    wording: W(
      [v('[{client}] Condition overdue: {supplier}')],
      [v('A condition on {supplier} is overdue')],
      [...hi, p('Condition {condition number} on {supplier} was due on **{due date}** and is not met yet. {condition owner} owns it:'), q('{condition}'),
        p('The supplier gets its own overdue email when someone there can be reached, and your team can remind them from the conditions page.', 'supplier owns it'),
        p('The client\'s decision owner gets its own overdue email, and your team can remind them from the conditions page.', null, true)],
      [v('Open the condition')], [v(USER_FOOT)]),
  },
  client_request_outcome: {
    fields: [...COMMON_FIELDS, 'requested supplier', 'requested date', 'decline reason'],
    conds: ['name', 'firm', 'added', 'reassessment started', 'decline reason', 'requested date'],
    wording: W(
      [v('Added as a third party: {requested supplier}', 'added'), v('Reassessment started: {requested supplier}', 'reassessment started', true),
        v('Your request about {requested supplier} was declined', null, true)],
      [v('{requested supplier} is added', 'added'), v('The reassessment of {requested supplier} has started', 'reassessment started', true), v('Your request was declined', null, true)],
      [...hi,
        p("{firm, or 'Your consultants'} added **{requested supplier}** as a third party, as you asked. It is on your list of third parties, marked not in use yet.", 'added'),
        p("{firm, or 'Your consultants'} started a reassessment of **{requested supplier}**, as you asked.", 'reassessment started', true),
        p("{firm, or 'Your consultants'} declined your request about **{requested supplier}**.", null, true),
        p('You sent the request on {requested date}.', 'requested date'),
        p('Their reason:', 'decline reason'),
        q('{decline reason}', 'decline reason')],
      [v('Open the request')], [v(CLIENT_FOOT)]),
  },
  vendor_link_extended: {
    fields: [...COMMON_FIELDS, 'due', 'link end date', 'previous end date', 'date sent', 'questionnaire title', 'contact', 'firm on behalf of client', 'you or your company', 'progress'],
    conds: ['name', 'firm', 'title', 'contact', ...LINKED, 'progress'],
    wording: W(
      [v(`More time for your ${qt} for {client}`)],
      [v('Your link now works until {link end date}')],
      [...dear,
        p(`The link to the ${qt} {firm on behalf of client} sent {you or your company} on {date sent} now works until **{link end date}**, so there is more time to submit the answers. {progress}`),
        p('Sign in with the button below to open it. What was saved is still there.', 'sign-in'),
        p('Open it with the button below. What you saved is still there, and you do not need an account.', 'link', true),
        p('Open it with the same link. What you saved is still there, and you do not need an account.', null, true),
        contactFor('If anything is unclear, write to')],
      [v('Sign in to open the questionnaire', 'sign-in'), v('Open the questionnaire', null, true)],
      issueFoot),
  },
  consultant_document_expiring: {
    fields: [...COMMON_FIELDS, 'document', 'document kind', 'expiry date'],
    conds: ['name', 'shared'],
    wording: W(
      [v('[{client}] {document kind} for {supplier} expires on {expiry date}')],
      [v('A document on file expires on {expiry date}')],
      [...hi,
        p('The {document kind} on file for {supplier}, **{document}**, expires on **{expiry date}**.'),
        p('{client} can see it in their portal, where it shows as expiring soon.', 'shared'),
        p('Ask {supplier} for the new one and add it to the documents on its page.')],
      [v('Open the documents')], [v(USER_FOOT)]),
  },
};

const ASSESSMENT_AUTOS = ['open findings', 'open conditions'];
const PORTAL_KINDS = Object.freeze(['vendor_invited', 'vendor_sections_assigned', 'consultant_client_request', 'client_request_outcome', 'consultant_document_expiring']);
const REPORT_LINK_KINDS = Object.freeze(['client_decision_needed', 'client_decision_reminder', 'client_condition_due', 'client_recommendation_revised',
  'client_finding_after_recommendation', 'client_evidence_returned', 'client_condition_waived', 'client_condition_overdue']);
const REPORT_LINK = Object.freeze({ key: 'report', href: '{link:report}', label: 'The recommendation report (PDF)', note: 'In the client\'s Supplier assurance portal: they sign in to open it' });
const PERSONAL_LINK_KINDS = Object.freeze(['vendor_invitation', 'vendor_reminder_7', 'vendor_reminder_1', 'vendor_clarification', 'conditions_link', 'vendor_review_complete', 'vendor_issue_shared', 'vendor_issue_update', 'vendor_link_extended']);

function defFor(kind) {
  const w = WORDING[kind];
  if (!w) return null;
  const fields = {};
  for (const k of w.fields) fields[k] = { label: FIELDS[k][0], value: FIELDS[k][1], ...(FIELDS[k][2] || {}) };
  const conds = {};
  for (const k of [...w.conds, ...(PORTAL_KINDS.includes(kind) ? [] : ASSESSMENT_AUTOS)]) conds[k] = { label: CONDS[k][0], test: CONDS[k][1] };
  if (['vendor_reminder_7', 'vendor_reminder_1'].includes(kind)) conds['unanswered questions'] = { label: CONDS['unanswered questions'][0], test: CONDS['unanswered questions'][1] };
  const autoNames = [...(w.autos || []), ...(PORTAL_KINDS.includes(kind) ? [] : ASSESSMENT_AUTOS), ...(['vendor_reminder_7', 'vendor_reminder_1'].includes(kind) ? ['unanswered questions'] : [])];
  const autos = {};
  for (const k of autoNames) autos[k] = { label: AUTOS[k][0], html: AUTOS[k][1] };
  const personal = PERSONAL_LINK_KINDS.includes(kind);
  const noteKey = kind === 'conditions_link' ? 'conditionsLink' : ['vendor_invitation', 'vendor_clarification'].includes(kind) ? 'personalLink' : 'linkFoot';
  return {
    kind, fields, conds, autos, notes: NOTES, wording: w.wording,
    ownLink: !!(w.wording.button || []).length,
    carriesPersonalLink: personal ? d => !!(d.url && !d.signIn) : null,
    personalNote: personal ? () => noteKey : null,
    noteKey: personal ? noteKey : null,
    namedLinks: REPORT_LINK_KINDS.includes(kind) ? ['report'] : [],
  };
}

function standardWording(kind) {
  const w = WORDING[kind];
  return w ? JSON.parse(JSON.stringify(w.wording)) : null;
}

module.exports = { FIELDS, CONDS, AUTOS, LOADED_AUTOS, NOTES, NOTE_REASON, WORDING, PORTAL_KINDS, PERSONAL_LINK_KINDS, REPORT_LINK_KINDS, REPORT_LINK, defFor, standardWording, plural, clip };
