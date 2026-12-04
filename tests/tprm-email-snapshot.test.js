'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const email = require('../lib/email');
const { base, CASES, OVERRIDES, INVITATION, invitationArgs, SIGNED, SIGNED_INVITATION } = require('./fixtures/email-cases');

const DIR = path.join(__dirname, 'fixtures', 'email-snapshots');
const UPDATE = process.env.UPDATE_EMAIL_SNAPSHOTS === '1';
const ADD = process.env.ADD_EMAIL_SNAPSHOTS === '1';

function check(kind, rendered) {
  const file = path.join(DIR, `${kind}.json`);
  if (UPDATE || (ADD && !fs.existsSync(file))) {
    fs.writeFileSync(file, `${JSON.stringify(rendered, null, 1)}\n`);
    return;
  }
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(rendered).sort(), Object.keys(saved).sort(), `${kind}: the same cases`);
  for (const name of Object.keys(saved)) {
    for (const part of ['subject', 'html', 'text']) {
      assert.equal(rendered[name][part], saved[name][part], `${kind} / ${name}: ${part} is unchanged`);
    }
  }
}

test('every standard email kind has sample cases', () => {
  for (const kind of Object.keys(email.TPRM_TEMPLATES)) assert.ok(CASES[kind], `${kind} has cases`);
  for (const kind of require('../lib/tprm/email-templates').kinds()) assert.ok(kind === 'vendor_invitation' || CASES[kind], `${kind} has cases`);
});

test('every standard email renders exactly as before, across its branches', () => {
  for (const [kind, cases] of Object.entries(CASES)) {
    const out = {};
    for (const [name, c] of Object.entries(cases)) {
      const m = email.renderTprmEmail(kind, { ...base, ...c });
      out[name] = { subject: m.subject, html: m.html, text: m.text };
    }
    for (const [name, c] of Object.entries(OVERRIDES[kind] || {})) {
      const m = email.renderTprmEmail(kind, { ...base, ...c.data }, c.override);
      out[`override_${name}`] = { subject: m.subject, html: m.html, text: m.text };
    }
    check(kind, out);
  }
});

test('the questionnaire invitation renders exactly as before, including a firm\'s saved wording', async () => {
  const out = {};
  for (const [name, c] of Object.entries(INVITATION)) {
    const m = await email.sendVendorQuestionnaireEmail(invitationArgs(c));
    out[name] = { subject: m.subject, html: m.html, text: m.text };
  }
  check('vendor_invitation', out);
});

test('with a personal signature, the emails render exactly as recorded, in html and plain text', async () => {
  const out = {};
  for (const [kind, cases] of Object.entries(SIGNED)) {
    for (const [name, c] of Object.entries(cases)) {
      const m = email.renderTprmEmail(kind, { ...base, ...c });
      out[`${kind}__${name}`] = { subject: m.subject, html: m.html, text: m.text };
    }
  }
  for (const [name, c] of Object.entries(SIGNED_INVITATION)) {
    const m = await email.sendVendorQuestionnaireEmail(invitationArgs(c));
    out[`vendor_invitation__${name}`] = { subject: m.subject, html: m.html, text: m.text };
  }
  check('with_signature', out);
});

test('files, the report link and a version for one client render exactly as recorded, and copies drop the personal link and the report link', () => {
  const rules = require('../lib/tprm/email-rules');
  const { CASES: C } = require('./fixtures/email-cases');
  const out = {};
  const files = [{ name: 'Security terms.pdf', size: '120 KB', url: 'https://app.example/email-files/example-a' }, { name: 'Prices <2027>.xlsx', size: '1.2 MB', url: 'https://app.example/email-files/example-b' }];
  const r7 = rules.fromRow('vendor_reminder_7', null);
  const personal = { ...base, ...C.vendor_reminder_7.personal };
  const keep = (name, m) => { out[name] = { subject: m.subject, html: m.html, text: m.text }; };
  keep('reminder_with_files', rules.renderWith(r7, { ...personal, files, filesUntil: '2 Jan 2027' }));
  keep('reminder_with_one_file_as_copy', rules.renderWith(r7, rules.copyData(r7, { ...personal, files: files.slice(0, 1), filesUntil: '2 Jan 2027' }), { copy: true, copyNote: rules.copyNoteFor({ name: 'Anita Rao', email: 'anita@example.net' }) }));
  const dn = rules.fromRow('client_decision_needed', null);
  const w = rules.wordingIn('client_decision_needed', null, null);
  w.blocks.push({ type: 'para', text: 'The full report: [open the PDF]({link:report}).', when: null, otherwise: false });
  const withReport = { ...dn, cfg: { ...dn.cfg, wording: w } };
  const client = { ...base, ...C.client_decision_needed.standard, links: { report: 'https://app.example/workspaces/7/client-portal/third-party-risk/recommendations/3/report.pdf' } };
  keep('decision_with_report_link', rules.renderWith(withReport, client));
  keep('decision_with_report_link_as_copy', rules.renderWith(withReport, rules.copyData(withReport, client), { copy: true, copyNote: rules.copyNoteFor({ name: 'Owner', email: 'owner@example.net' }) }));
  const cw = rules.wordingIn('vendor_reminder_7', null, null);
  cw.subject = [{ text: 'For {client}: please finish by {link end date}', when: null, otherwise: false }];
  const versioned = { ...r7, cfg: { ...r7.cfg, clients: { 7: cw } } };
  keep('client_version_for_that_client', rules.renderWith(rules.withClient(versioned, 7), personal));
  keep('client_version_for_another_client', rules.renderWith(rules.withClient(versioned, 8), personal));
  check('features', out);
  assert.equal(out.client_version_for_another_client.html, email.renderTprmEmail('vendor_reminder_7', personal).html, 'another client gets exactly the standard email');
  assert.ok(!out.reminder_with_one_file_as_copy.html.includes('/vendor/q/'));
  assert.ok(!out.decision_with_report_link_as_copy.html.includes('report.pdf'));
});

test('vendor_review_complete lists supplier conditions with due dates when present and stays unchanged without conditions', () => {
  const withoutConds = email.renderTprmEmail('vendor_review_complete', { ...base, ...CASES.vendor_review_complete.no_issues });
  assert.match(withoutConds.text, /Nothing more is needed from you now/);
  const withConds = email.renderTprmEmail('vendor_review_complete', {
    ...base,
    ...CASES.vendor_review_complete.no_issues,
    conditions: [{ text: 'Enable MFA for admin access', due: '31 Jul 2099' }],
  });
  assert.match(withConds.text, /Conditions apply to you from this review/);
  assert.match(withConds.text, /Enable MFA for admin access/);
  assert.match(withConds.text, /31 Jul 2099/);
  assert.doesNotMatch(withConds.text, /Nothing more is needed from you now/);
});

test('the supplier\'s email after the client decides has its own subject, and a review closed without answers does not thank them for answers', () => {
  const C = CASES.vendor_review_complete;
  const atIssue = email.renderTprmEmail('vendor_review_complete', { ...base, ...C.with_conditions });
  const after = email.renderTprmEmail('vendor_review_complete', { ...base, ...C.after_decision });
  assert.equal(atIssue.subject, 'Your security review for Test <Bank> is complete');
  assert.equal(after.subject, 'Conditions from your security review for Test <Bank>');
  assert.notEqual(after.subject, atIssue.subject);
  assert.match(after.text, /Enable MFA for admin access[\s\S]*Encrypt backups/);
  const none = email.renderTprmEmail('vendor_review_complete', { ...base, ...C.not_returned });
  assert.doesNotMatch(none.text, /your answers for|see your answers/);
  assert.match(none.text, /closed before you sent your answers/);
});
