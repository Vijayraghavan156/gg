'use strict';

const GUIDANCE_LEAD = /^A good answer includes:?\s+/;

const GUIDANCE_EACH = /^A good answer includes,\s*(for each [^:]+):\s*/i;

function guidance(text) {
  const s = String(text == null ? '' : text);
  const each = GUIDANCE_EACH.exec(s);
  if (each) return `F${each[1].slice(1)}, include details on ${s.slice(each[0].length)}`;
  return GUIDANCE_LEAD.test(s) ? s.replace(GUIDANCE_LEAD, 'Include details on ') : s;
}

function evidenceNoun(text) {
  const s = String(text == null ? '' : text).trim().replace(/\.+$/, '');
  return /^[A-Z][a-z]/.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s;
}

function evidenceAsk(text) {
  const s = String(text == null ? '' : text).trim();
  if (!s) return null;
  const noun = evidenceNoun(s);
  const end = /[!?]$/.test(noun) ? '' : '.';
  return { required: `Upload the ${noun}${end}`, optional: `If you have it, upload the ${noun}${end}` };
}

module.exports = { guidance, evidenceNoun, evidenceAsk };
