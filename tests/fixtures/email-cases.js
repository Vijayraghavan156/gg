'use strict';

const LINK = 'https://app.example/vendor/q/TOKEN-abc123';
const SIGN_IN = 'https://app.example/vendor/p/sign-in';
const APP = 'https://app.example/tprm/clients/7/third-parties/3/assessments/11?step=review';
const PORTAL = 'https://app.example/workspaces/7/client-portal/third-party-risk/recommendations/5';
const CONTACT = Object.freeze({ name: 'Riya Senior', email: 'riya@firm.example' });

const base = Object.freeze({ toName: 'Anita Rao', firmName: 'Nopal & Partners', clientName: 'Test <Bank>', thirdPartyName: 'CloudVault "Backup"', contact: CONTACT });

const linkCases = (extra = {}) => ({
  personal: { ...extra, url: LINK, signIn: false },
  sign_in: { ...extra, url: SIGN_IN, signIn: true },
  no_link: { ...extra, url: null, signIn: false },
});

const reminder = { sentDay: '28 Nov 2026', until: '28 Dec 2026', total: 153, answered: 41 };

const CASES = {
  vendor_reminder_7: {
    ...linkCases(reminder),
    extra_title: { ...reminder, url: LINK, questionnaireTitle: 'Cloud hosting questionnaire' },
    no_name: { ...reminder, url: LINK, toName: '' },
    no_contact: { ...reminder, url: LINK, contact: null },
    no_contact_no_link: { ...reminder, url: null, contact: null },
    no_firm: { ...reminder, url: LINK, firmName: '' },
    progress_unknown: { ...reminder, url: LINK, total: 0, answered: 0 },
    one_answered: { ...reminder, url: LINK, total: 1, answered: 1 },
  },
  vendor_reminder_1: {
    ...linkCases(reminder),
    extra_title: { ...reminder, url: SIGN_IN, signIn: true, questionnaireTitle: 'Cloud hosting questionnaire' },
    no_name: { ...reminder, url: LINK, toName: '' },
    no_contact: { ...reminder, url: null, contact: null },
    no_firm: { ...reminder, url: LINK, firmName: '' },
    progress_unknown: { ...reminder, url: LINK, total: 0 },
  },
  vendor_overdue: {
    standard: { ...reminder, url: null },
    extra_title: { ...reminder, questionnaireTitle: 'Cloud hosting questionnaire' },
    no_contact: { ...reminder, contact: null },
    no_name: { ...reminder, toName: '' },
    progress_unknown: { ...reminder, total: 0 },
    no_firm: { ...reminder, firmName: '' },
  },
  vendor_receipt: {
    standard: { total: 153, files: 4, submittedDay: '2 Dec 2026' },
    one_file: { total: 1, files: 1, submittedDay: '2 Dec 2026' },
    no_files: { total: 20, files: 0, submittedDay: '2 Dec 2026' },
    extra_title: { total: 20, files: 0, submittedDay: '2 Dec 2026', questionnaireTitle: 'Cloud hosting questionnaire' },
    no_firm_no_contact: { total: 20, submittedDay: '2 Dec 2026', firmName: '', contact: null },
  },
  vendor_clarification: {
    ...linkCases({ questionId: 'IAM-01', body: 'Who approves access?', count: 1, sentDay: '28 Nov 2026', until: '28 Dec 2026' }),
    no_question_id: { body: 'Who approves access?', count: 1, url: LINK, until: '28 Dec 2026' },
    question_label: { questionId: 'IAM-01', questionLabel: 'question 4 ("Who approves access to production?")', body: 'Who approves access?', count: 1, url: LINK, until: '28 Dec 2026' },
    many_personal: { body: 'IAM-01: Who approves?\n\nIAM-02: How often?\n\nIAM-03: <b>Logged</b>?', count: 3, url: LINK, until: '28 Dec 2026' },
    many_sign_in: { body: 'IAM-01: Who approves?\n\nIAM-02: How often?', count: 2, url: SIGN_IN, signIn: true, until: '28 Dec 2026' },
    many_no_link: { body: 'IAM-01: Who approves?\n\nIAM-02: How often?', count: 2, url: null, sentDay: '28 Nov 2026', until: '28 Dec 2026' },
    extra_title: { questionId: 'IAM-01', body: 'Who?', count: 1, url: LINK, until: '28 Dec 2026', questionnaireTitle: 'Cloud hosting questionnaire' },
    long_body: { questionId: 'IAM-01', body: 'x'.repeat(1200), count: 1, url: LINK, until: '28 Dec 2026' },
    no_contact_no_firm: { questionId: 'IAM-01', body: 'Who?', count: 1, url: LINK, until: '28 Dec 2026', contact: null, firmName: '' },
  },
  conditions_link: {
    one: { url: LINK, until: '28 Feb 2027', conditions: [{ text: 'Encrypt the backups', due: '31 Jan 2027' }] },
    many: { url: LINK, until: '28 Feb 2027', conditions: [{ text: 'Encrypt the backups', due: '31 Jan 2027' }, { text: 'Rotate <keys>', due: '' }] },
    no_contact_no_firm: { url: LINK, until: '28 Feb 2027', conditions: [{ text: 'Encrypt', due: '' }], contact: null, firmName: '' },
    no_name: { url: LINK, until: '28 Feb 2027', conditions: [{ text: 'Encrypt', due: '' }], toName: '' },
  },
  consultant_submitted: {
    standard: { submittedDay: '2 Dec 2026', total: 153, files: 4, url: APP },
    extra_title: { submittedDay: '2 Dec 2026', total: 20, files: 0, url: APP, questionnaireTitle: 'Cloud hosting questionnaire' },
    one_file_no_name: { submittedDay: '2 Dec 2026', total: 1, files: 1, url: APP, toName: '' },
  },
  consultant_vendor_comment: {
    one: { comments: [{ questionId: 'IAM-01', body: 'Not sure what you mean.' }], authorName: 'Anil', replyTo: { name: 'Anita Rao', email: 'anita@vault.example' }, url: APP },
    many: { comments: [{ questionId: 'IAM-01', body: 'One' }, { questionId: 'IAM-02', body: 'Two' }], authorName: '', replyTo: { name: '', email: 'anita@vault.example' }, url: APP },
    fallback_question: { questionId: 'IAM-09', body: 'Older call', replyTo: null, url: APP },
    none: { comments: [], url: APP },
  },
  consultant_clarification_answered: {
    standard: { questionId: 'IAM-01', response: 'The CISO approves.', withFile: true, url: APP },
    no_question: { response: 'The CISO approves.', withFile: false, url: APP, toName: '' },
  },
  consultant_client_decided: {
    agrees: { outcomeLabel: 'Approve', recommendedLabel: 'Approve', version: 2, deciderName: 'Arjun Nair', rationale: 'Fine.', url: APP },
    diverges_risk: { outcomeLabel: 'Approve', recommendedLabel: 'Approve with conditions', version: 1, deciderName: 'Arjun Nair', diverges: true, riskUntil: '31 Dec 2027', url: APP },
    diverges_plain: { outcomeLabel: 'Reject', recommendedLabel: 'Approve', diverges: true, url: APP },
    no_decider: { outcomeLabel: 'Approve', url: APP },
  },
  consultant_proof_uploaded: {
    standard: { position: 2, conditionText: 'Encrypt the backups', files: 3, note: 'Done in October.', url: APP },
    one_file_no_note: { position: 1, conditionText: 'Encrypt', files: 1, url: APP },
    no_files: { position: 1, conditionText: 'Encrypt', files: 0, url: APP },
  },
  vendor_proof_accepted: {
    remaining_none: { position: 2, conditionText: 'Encrypt the backups', remaining: 0 },
    remaining_one: { position: 2, conditionText: 'Encrypt the backups', remaining: 1 },
    remaining_many: { position: 2, conditionText: 'Encrypt the backups', remaining: 3 },
    from_firm_none: { position: 2, conditionText: 'Encrypt', remaining: 0, fromFirm: true },
    from_firm_one: { position: 2, conditionText: 'Encrypt', remaining: 1, fromFirm: true, contact: null },
  },
  vendor_review_complete: {
    personal: { url: LINK, signIn: false, issuesWaiting: 0, sentDay: '28 Nov 2026', until: '28 Dec 2026' },
    sign_in: { url: SIGN_IN, signIn: true, issuesWaiting: 1, sentDay: '', until: '' },
    many_waiting: { url: LINK, issuesWaiting: 3, sentDay: '28 Nov 2026', until: '28 Dec 2026', contact: null },
    with_conditions: { url: SIGN_IN, signIn: true, issuesWaiting: 0, sentDay: '', until: '', conditions: [{ text: 'Enable MFA for admin access', due: '31 Jul 2027' }] },
    issues_and_conditions: { url: SIGN_IN, signIn: true, issuesWaiting: 2, sentDay: '', until: '', conditions: [{ text: 'Enable MFA for admin access', due: '31 Jul 2027' }] },
    after_decision: { url: SIGN_IN, signIn: true, issuesWaiting: 0, sentDay: '', until: '', afterDecision: true,
      conditions: [{ text: 'Enable MFA for admin access', due: '31 Jul 2027' }, { text: 'Encrypt backups', due: '' }] },
    not_returned: { url: SIGN_IN, signIn: true, issuesWaiting: 0, sentDay: '', until: '', notReturned: true },
    not_returned_with_issue: { url: SIGN_IN, signIn: true, issuesWaiting: 1, sentDay: '', until: '', notReturned: true },
    not_returned_after_decision: { url: SIGN_IN, signIn: true, issuesWaiting: 0, sentDay: '', until: '', notReturned: true, afterDecision: true,
      conditions: [{ text: 'Enable MFA for admin access', due: '31 Jul 2027' }] },
  },
  client_decision_needed: {
    standard: { outcomeLabel: 'Approve with conditions', version: 1, url: PORTAL },
    no_firm: { outcomeLabel: 'Approve', url: PORTAL, firmName: '', toName: '' },
  },
  client_decision_reminder: {
    standard: { outcomeLabel: 'Approve with conditions', issuedDay: '1 Dec 2026', url: PORTAL },
    no_name: { outcomeLabel: 'Approve', issuedDay: '1 Dec 2026', url: PORTAL, toName: '' },
  },
  vendor_issue_shared: {
    ...linkCases({ issueTitle: 'Access reviews', issueBody: 'How is access reviewed?', sentDay: '28 Nov 2026', until: '28 Dec 2026' }),
    no_firm: { issueTitle: 'Access', issueBody: 'How?', url: LINK, until: '28 Dec 2026', sentDay: '28 Nov 2026', firmName: '', contact: null },
  },
  vendor_issue_update: {
    ...linkCases({ issueTitle: 'Access reviews', body: 'Please add the dates.', sentDay: '28 Nov 2026', until: '28 Dec 2026' }),
    agreed_day: { agreed: true, issueTitle: 'Access reviews', agreedFix: 'Quarterly reviews', agreedDay: '31 Mar 2027', url: LINK, until: '28 Dec 2026', sentDay: '28 Nov 2026' },
    agreed_sign_in: { agreed: true, issueTitle: 'Access reviews', agreedFix: 'Quarterly reviews', url: SIGN_IN, signIn: true },
    no_firm: { issueTitle: 'Access', body: 'Why?', url: null, sentDay: '28 Nov 2026', firmName: '' },
  },
  vendor_invited: {
    standard: { inviterName: 'Mira Das', url: SIGN_IN },
    no_firm_no_contact: { inviterName: 'Mira Das', url: SIGN_IN, firmName: '', contact: null },
  },
  vendor_sections_assigned: {
    one: { inviterName: 'Mira Das', sections: ['Access control'], url: SIGN_IN },
    many: { inviterName: 'Mira Das', sections: ['Access control', 'Backups & <recovery>'], url: SIGN_IN, toName: '' },
  },
  consultant_issue_reply: {
    proposed: { issueTitle: 'Access reviews', proposed: true, proposedFix: 'Quarterly reviews', proposedDay: '31 Mar 2027', body: 'We can do this.', url: APP },
    proposed_no_day: { issueTitle: 'Access reviews', proposed: true, proposedFix: 'Quarterly reviews', url: APP },
    reply: { issueTitle: 'Access reviews', body: 'See the attached.', url: APP },
    empty: { issueTitle: 'Access reviews', url: APP },
  },
  consultant_client_comment: {
    shared: { issueTitle: 'Access reviews', body: 'Is this urgent?', authorName: 'Arjun Nair', url: APP },
    private: { issueTitle: 'Access reviews', body: 'Is this urgent?', private: true, url: APP },
    no_body: { issueTitle: 'Access reviews', authorName: '', url: APP },
  },
  consultant_client_request: {
    add: { supplierName: 'Orbit Backup', service: 'Nightly backups', authorName: 'Arjun Nair', url: APP },
    add_bare: { url: APP },
    reassess: { reassessment: true, supplierName: 'Orbit Backup', service: 'New contract', preferredDay: '31 Jan 2027', authorName: 'Arjun Nair', url: APP },
    reassess_bare: { reassessment: true, url: APP },
  },
  consultant_recommendation_issued: {
    standard: { byName: 'Arjun Nair', version: 2, outcomeLabel: 'Approve', tierLabel: 'High', url: APP },
    bare: { url: APP },
  },
  client_condition_due: {
    standard: { position: 3, conditionText: 'Sign the data processing agreement', dueDay: '10 Dec 2026', url: PORTAL },
  },
  client_finding_after_recommendation: {
    standard: { findingTitle: 'Backups are not encrypted', url: PORTAL },
    no_firm: { findingTitle: '', url: PORTAL, firmName: '' },
  },
  client_recommendation_revised: {
    standard: { version: 3, outcomeLabel: 'Reject', url: PORTAL },
    no_firm: { version: 2, outcomeLabel: 'Approve', url: PORTAL, firmName: '' },
  },
  vendor_evidence_returned: {
    standard: { position: 2, conditionText: 'Encrypt the backups', dueDay: '31 Jan 2027', comment: 'The report is for <last> year.', linkUntil: '28 Feb 2027' },
    no_comment: { position: 2, conditionText: 'Encrypt the backups', comment: '', linkUntil: '28 Feb 2027' },
    link_closed: { position: 2, conditionText: 'Encrypt the backups', comment: 'Send the signed copy.', linkUntil: '' },
    link_closed_no_contact: { position: 2, conditionText: 'Encrypt the backups', comment: 'Send the signed copy.', linkUntil: '', contact: null, toName: '' },
  },
  client_evidence_returned: {
    standard: { position: 3, conditionText: 'Sign the data processing agreement', comment: 'This is the draft, not the signed copy.', url: PORTAL },
    no_comment_no_firm: { position: 3, conditionText: 'Sign the data processing agreement', comment: '', firmName: '', url: PORTAL },
  },
  vendor_condition_waived: {
    standard: { position: 2, conditionText: 'Encrypt the backups', waivedUntil: '30 Jun 2027', remaining: 1, linkUntil: '28 Feb 2027' },
    no_end_none_left: { position: 2, conditionText: 'Encrypt the backups', waivedUntil: '', remaining: 0 },
    many_left_no_contact: { position: 1, conditionText: 'Rotate <keys>', waivedUntil: '', remaining: 3, contact: null },
  },
  client_condition_waived: {
    standard: { position: 3, conditionText: 'Sign the data processing agreement', waivedUntil: '30 Jun 2027', url: PORTAL },
    no_end_no_firm: { position: 3, conditionText: 'Sign the data processing agreement', waivedUntil: '', firmName: '', url: PORTAL },
  },
  vendor_condition_due: {
    standard: { position: 2, conditionText: 'Encrypt the backups', dueDay: '31 Jan 2027', linkUntil: '28 Feb 2027' },
    link_closed: { position: 2, conditionText: 'Encrypt the backups', dueDay: '31 Jan 2027', linkUntil: '' },
    link_closed_no_contact: { position: 2, conditionText: 'Encrypt the backups', dueDay: '31 Jan 2027', linkUntil: '', contact: null, toName: '' },
  },
  vendor_condition_overdue: {
    standard: { position: 2, conditionText: 'Encrypt the backups', dueDay: '31 Jan 2027', daysLate: 1, linkUntil: '28 Feb 2027' },
    link_closed: { position: 2, conditionText: 'Encrypt the backups', dueDay: '31 Jan 2027', daysLate: 2, linkUntil: '' },
    no_contact_no_firm: { position: 2, conditionText: 'Encrypt the backups', dueDay: '31 Jan 2027', daysLate: 2, linkUntil: '', contact: null, firmName: '' },
  },
  client_condition_overdue: {
    standard: { position: 3, conditionText: 'Sign the data processing agreement', dueDay: '10 Dec 2026', daysLate: 1, url: PORTAL },
    no_name: { position: 3, conditionText: 'Sign the data processing agreement', dueDay: '10 Dec 2026', daysLate: 3, url: PORTAL, toName: '' },
  },
  consultant_condition_overdue: {
    supplier: { position: 2, conditionText: 'Encrypt the backups', dueDay: '31 Jan 2027', daysLate: 1, owner: 'vendor', ownerLabel: 'The supplier', url: APP },
    client: { position: 3, conditionText: 'Sign the data processing agreement', dueDay: '10 Dec 2026', daysLate: 1, owner: 'client', ownerLabel: 'Test <Bank>', url: APP },
  },
  client_request_outcome: {
    added: { outcome: 'added', supplierName: 'Orbit Backup', requestedDay: '20 Nov 2026', url: PORTAL },
    reassessment: { outcome: 'reassessment', supplierName: 'Orbit Backup', requestedDay: '20 Nov 2026', url: PORTAL },
    declined: { outcome: 'declined', supplierName: 'Orbit <Backup>', requestedDay: '20 Nov 2026', declineReason: 'It is covered by the review of its parent company.', url: PORTAL },
    declined_bare: { outcome: 'declined', supplierName: 'Orbit Backup', requestedDay: '', declineReason: '', firmName: '', url: PORTAL },
  },
  vendor_link_extended: {
    ...linkCases({ ...reminder, beforeDay: '14 Dec 2026' }),
    extra_title: { ...reminder, url: LINK, questionnaireTitle: 'Cloud hosting questionnaire' },
    no_contact_no_firm: { ...reminder, url: LINK, contact: null, firmName: '' },
    progress_unknown: { ...reminder, url: LINK, total: 0, answered: 0 },
  },
  consultant_document_expiring: {
    standard: { documentTitle: 'ISO <27001> certificate 2024', documentKind: 'ISO 27001 certificate', expiresDay: '31 Jan 2027', url: APP },
    shared: { documentTitle: 'SOC 2 report', documentKind: 'SOC 2 report', expiresDay: '31 Jan 2027', shared: true, url: APP },
    no_name: { documentTitle: 'Insurance', documentKind: 'Insurance certificate', expiresDay: '31 Jan 2027', url: APP, toName: '' },
  },
  vendor_sign_in_code: {
    standard: { code: '482913', minutes: 10 },
    no_firm: { code: '482913', firmName: '' },
  },
  vendor_sign_in_links: {
    standard: { links: [{ clientName: 'Test', url: 'https://app.example/vendor/p/in/A' }, { clientName: 'Acme', url: 'https://app.example/vendor/p/in/B' }], minutes: 10 },
  },
};

const OVERRIDES = {
  vendor_reminder_7: {
    legacy_plain: { override: { subject: 'Reminder from {firm} for {client}', headline: '', opening: 'A word for {name}.\n\nSecond.', closing: 'Thanks, {firm}.', format: 'plain' }, data: { ...reminder, url: LINK } },
    legacy_rich: { override: { subject: '', headline: 'Due {due}', opening: '**Hello** {name}, ask {contact}.\n\n- one\n- two', closing: '[Our page](https://firm.example/x)', format: 'rich' }, data: { ...reminder, url: LINK } },
  },
  consultant_submitted: {
    legacy_plain: { override: { subject: '[{client}] in', headline: 'Answers from {supplier}', opening: '', closing: 'Team note.', format: 'plain' }, data: { submittedDay: '2 Dec 2026', total: 3, url: APP } },
  },
};

const INVITATION = {
  standard: { facts: { total: 153, sections: 12 } },
  documents: { facts: { total: 153, sections: 12, documentGroups: [{ group: 'Policies', count: 3 }, { group: 'Reports & <audits>', count: 1 }] } },
  document_requests: { facts: { total: 1, sections: 1, documentRequests: 1 } },
  document_requests_many: { facts: { total: 20, sections: 2, documentRequests: 4 } },
  no_facts: { facts: null },
  extra_title: { title: 'Cloud hosting questionnaire', facts: { total: 20, sections: 2 } },
  extra_title_no_firm: { title: 'Cloud hosting questionnaire', firmName: '', facts: null },
  no_firm: { firmName: '', facts: { total: 20, sections: 2 } },
  no_name_no_contact: { toName: '', contact: null, facts: { total: 20, sections: 2 } },
  firm_one_override: { override: { subject: null, headline: 'qweqwqewqwe', opening: null, closing: null, format: 'plain' }, facts: { total: 153, sections: 12 } },
  legacy_plain: { override: { subject: 'Questionnaire for {client} from our team', headline: '', opening: 'Opening for {supplier}.', closing: 'Closing.', format: 'plain' }, facts: { total: 20, sections: 2 } },
  legacy_rich_titled: { title: 'Cloud hosting questionnaire', override: { subject: 'Ignored for titled', headline: 'Also ignored', opening: '**Bold** for {name}', closing: '', format: 'rich' }, facts: null },
  many: { list: [{ title: 'Security questionnaire', url: 'https://app.example/vendor/q/A', until: '28 Dec 2026' }, { title: 'Cloud <hosting>', url: 'https://app.example/vendor/q/B', until: '4 Jan 2027' }] },
  many_no_firm: { firmName: '', contact: null, list: [{ title: 'A', url: 'https://app.example/vendor/q/A', until: '28 Dec 2026' }, { title: 'B', url: 'https://app.example/vendor/q/B', until: '4 Jan 2027' }] },
};

function invitationArgs(c) {
  const d = { ...base, ...c };
  return { renderOnly: true, toEmail: 'x@example.invalid', toName: d.toName, clientName: d.clientName, thirdPartyName: d.thirdPartyName, url: LINK,
    expiresAt: new Date('2026-12-28T12:00:00Z'), firmName: d.firmName, expiryDay: '28 Dec 2026', contact: d.contact, facts: d.facts, override: d.override || null,
    title: d.title || '', list: d.list || null, ...(d.signature ? { signature: d.signature } : {}) };
}

const SIGNATURE = Object.freeze({ name: 'Riya Senior', title: 'Senior consultant', phone: '+91 22 4000 1234' });
const SIGNED = {
  vendor_reminder_7: { personal: { ...reminder, url: LINK, signature: SIGNATURE }, sign_in: { ...reminder, url: SIGN_IN, signIn: true, signature: SIGNATURE } },
  conditions_link: { one: { until: '28 Feb 2027', url: LINK, conditions: [{ text: 'Encrypt the backups', due: '31 Jan 2027' }], signature: SIGNATURE } },
  vendor_proof_accepted: { name_only: { position: 2, conditionText: 'Encrypt the backups', remaining: 1, signature: { name: 'Riya Senior', title: '', phone: '' } } },
  client_decision_needed: { title_and_phone: { ...CASES.client_decision_needed[Object.keys(CASES.client_decision_needed)[0]], signature: { name: 'Riya Senior', title: 'Engagement lead', phone: '' } } },
  vendor_condition_due: { phone_only: { position: 1, conditionText: 'Encrypt the backups', dueDay: '31 Jan 2027', linkUntil: '28 Feb 2027', signature: { name: 'Riya Senior', title: '', phone: '+91 22 4000 1234' } } },
  vendor_clarification: { escaped: { ...CASES.vendor_clarification[Object.keys(CASES.vendor_clarification)[0]], signature: { name: 'Riya <b>"Senior"</b> & Co', title: '{firm} **lead** \\ [x]', phone: '+91 (22) 4000-1234 ext 5' } } },
};
const SIGNED_INVITATION = {
  standard: { facts: { total: 153, sections: 12 }, signature: SIGNATURE },
  many: { ...INVITATION.many, signature: SIGNATURE },
};

module.exports = { base, CASES, OVERRIDES, INVITATION, invitationArgs, LINK, SIGN_IN, SIGNED, SIGNED_INVITATION, SIGNATURE };
