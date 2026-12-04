'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const std = require('../lib/tprm/email-standard');
const render = require('../lib/tprm/email-render');
const { base, CASES, INVITATION, LINK } = require('./fixtures/email-cases');

const snapshot = kind => require(path.join(__dirname, 'fixtures', 'email-snapshots', `${kind}.json`));
const same = (kind, name, got, want) => {
  for (const part of ['subject', 'html', 'text']) assert.equal(got[part], want[part], `${kind} / ${name}: ${part} matches the standard email`);
};

test('each standard email written out as data renders exactly what the code sends, across its branches', () => {
  let n = 0;
  for (const [kind, cases] of Object.entries(CASES)) {
    const def = std.defFor(kind);
    if (!def) continue;
    const snap = snapshot(kind);
    for (const [name, c] of Object.entries(cases)) { same(kind, name, render.render(def, def.wording, { ...base, ...c }), snap[name]); n += 1; }
  }
  const def = std.defFor('vendor_invitation');
  const snap = snapshot('vendor_invitation');
  for (const [name, c] of Object.entries(INVITATION)) {
    if (c.list || c.override) continue;
    const d = { ...base, ...c };
    same('vendor_invitation', name, render.render(def, def.wording, { toName: d.toName, clientName: d.clientName, thirdPartyName: d.thirdPartyName,
      firmName: d.firmName, until: '28 Dec 2026', contact: d.contact, facts: d.facts, questionnaireTitle: d.title || '', url: LINK }), snap[name]);
    n += 1;
  }
  assert.ok(n > 100, `${n} cases compared`);
});

test('every editable standard email has a definition, and the sign-in emails have none', () => {
  for (const kind of require('../lib/tprm/email-templates').kinds()) assert.ok(std.defFor(kind), `${kind} is defined`);
  assert.equal(std.defFor('vendor_sign_in_code'), null);
  assert.equal(std.defFor('vendor_sign_in_links'), null);
});

test('wording a firm saved in the earlier editor, opened in the new one, renders the same email', () => {
  const rules = require('../lib/tprm/email-rules');
  const { OVERRIDES } = require('./fixtures/email-cases');
  for (const [kind, cases] of Object.entries(OVERRIDES)) {
    const snap = snapshot(kind);
    for (const [name, c] of Object.entries(cases)) same(kind, `override_${name}`, render.render(std.defFor(kind), rules.legacyWording(kind, c.override), { ...base, ...c.data }), snap[`override_${name}`]);
  }
  const snap = snapshot('vendor_invitation');
  for (const name of ['firm_one_override', 'legacy_plain', 'legacy_rich_titled']) {
    const c = INVITATION[name];
    const d = { ...base, ...c };
    same('vendor_invitation', name, render.render(std.defFor('vendor_invitation'), rules.legacyWording('vendor_invitation', c.override), { toName: d.toName, clientName: d.clientName,
      thirdPartyName: d.thirdPartyName, firmName: d.firmName, until: '28 Dec 2026', contact: d.contact, facts: d.facts, questionnaireTitle: d.title || '', url: LINK }), snap[name]);
  }
});

test('a copy is rendered without the link, the button or the personal-link note, for every email that carries one', () => {
  const rules = require('../lib/tprm/email-rules');
  assert.ok(std.PERSONAL_LINK_KINDS.includes('vendor_link_extended'));
  for (const kind of std.PERSONAL_LINK_KINDS) {
    const item = rules.fromRow(kind, null);
    const d = { ...base, url: LINK, until: '28 Dec 2026', sentDay: '1 Dec 2026', conditions: [{ text: 'Encrypt', due: '' }], facts: { total: 3, sections: 1 }, body: 'Why?', count: 1, issueTitle: 'T', issueBody: 'B' };
    const main = rules.renderWith(item, d);
    assert.ok(main.html.includes(LINK), `${kind}: the main email carries the link`);
    assert.match(main.text, /personal to you/, `${kind}: the main email carries the note`);
    const copy = rules.renderWith(item, rules.copyData(item, d), { copy: true, copyNote: rules.copyNoteFor({ name: 'Anita Rao', email: 'anita@vault.example' }) });
    assert.ok(!copy.html.includes('TOKEN-abc123') && !copy.text.includes('TOKEN-abc123'), `${kind}: no link in the copy`);
    assert.doesNotMatch(copy.text, /personal to you/, `${kind}: no note in the copy`);
    assert.match(copy.text, /This is a copy of the email sent to Anita Rao/);
  }
});

test('with a personal signature, the email written out as data still renders exactly what the code sends, for every case and saved earlier wording', async () => {
  const email = require('../lib/email');
  const rules = require('../lib/tprm/email-rules');
  const { SIGNATURE, OVERRIDES, invitationArgs } = require('./fixtures/email-cases');
  let n = 0;
  for (const [kind, cases] of Object.entries(CASES)) {
    const def = std.defFor(kind);
    if (!def || !email.TPRM_TEMPLATES[kind]) continue;
    for (const [name, c] of Object.entries(cases)) {
      const d = { ...base, ...c, signature: SIGNATURE };
      same(kind, `${name} signed`, render.render(def, def.wording, d), email.renderTprmEmail(kind, d));
      n += 1;
    }
  }
  for (const [kind, cases] of Object.entries(OVERRIDES)) {
    for (const [name, c] of Object.entries(cases)) {
      const d = { ...base, ...c.data, signature: SIGNATURE };
      same(kind, `override_${name} signed`, render.render(std.defFor(kind), rules.legacyWording(kind, c.override), d), email.renderTprmEmail(kind, d, c.override));
    }
  }
  for (const [name, c] of Object.entries(INVITATION)) {
    if (c.list || c.override) continue;
    const d = { ...base, ...c };
    const coded = await email.sendVendorQuestionnaireEmail(invitationArgs({ ...c, signature: SIGNATURE }));
    same('vendor_invitation', `${name} signed`, render.render(std.defFor('vendor_invitation'), std.defFor('vendor_invitation').wording, { toName: d.toName, clientName: d.clientName,
      thirdPartyName: d.thirdPartyName, firmName: d.firmName, until: '28 Dec 2026', contact: d.contact, facts: d.facts, questionnaireTitle: d.title || '', url: LINK, signature: SIGNATURE }), coded);
    n += 1;
  }
  assert.ok(n > 100, `${n} cases compared`);
});
