'use strict';

const rules = require('./email-rules');

const recipientLine = to => [to && to.name, to && to.email ? `<${to.email}>` : ''].filter(Boolean).join(' ') || 'Current recipient on file';

function hiddenFields(fields) {
  const out = [];
  for (const [name, value] of Object.entries(fields || {})) {
    for (const v of Array.isArray(value) ? value : [value]) {
      if (v != null && v !== '') out.push({ name, value: String(v) });
    }
  }
  return out;
}

function noEmailReason(skipped) {
  const messages = require('./messages');
  if (skipped === 'off') return messages.OFF_REASON;
  if (skipped === 'conditions') return messages.CONDITIONS_REASON;
  if (skipped === 'exited') return messages.EXITED_REASON;
  if (skipped === 'already_sent') return 'the same email already went';
  return 'there is no one to send it to: the person the link was sent to has left and the third party has no main contact';
}

function keep(body, names) {
  const out = {};
  for (const k of names) {
    if (body && body[k] != null && body[k] !== '') out[k] = String(body[k]);
  }
  return out;
}

async function viewModel(db, actor, { preview, kind = null, noEmail = null, note = null, sendAction, sendLabel, fields = {}, backHref, thirdParty = null, recipients = null, notSent = null, notSentLabel = null }) {
  const k = preview ? preview.kind : kind;
  const item = k ? rules.withClient(await rules.load(db, actor.ws.firm_id, k), actor.ws.id) : null;
  return {
    tpClient: { id: actor.ws.id, name: actor.ws.brand_display_name || actor.ws.client_name },
    thirdParty,
    kind: k,
    differsFromStandard: !!preview && !!item && (!rules.isStandard(k, item.cfg) || !!item.override),
    recipientDisplay: preview ? recipientLine(preview.to) : '',
    rendered: preview || null,
    noEmail: preview ? null : noEmail || 'there is no one to send it to',
    note,
    notSentLabel: notSentLabel || 'Will not be sent',
    sendAction,
    sendLabel,
    fields: hiddenFields(fields),
    backHref,
    recipients,
    notSent,
  };
}

async function thirdPartyOfAssessment(db, actor, assessmentId) {
  const b = await require('./messages').base(db, actor.ws.id, Number(assessmentId) || 0);
  if (!b) return null;
  return await require('./register').getThirdParty(db, actor, b.a.third_party_id);
}

module.exports = { viewModel, hiddenFields, keep, recipientLine, thirdPartyOfAssessment, noEmailReason };
