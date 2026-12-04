'use strict';

function questionOrder(questionnaire) {
  const order = new Map();
  const sections = (questionnaire && questionnaire.sections) || [];
  const listOf = sec => (Array.isArray(sec && sec.followups) ? sec.followups : []).filter(f => f && f.id);
  const followups = sections.flatMap(listOf);
  let pos = 0;
  const put = id => {
    if (order.has(id)) return;
    pos += 1;
    order.set(id, pos);
    for (const f of followups) if (f.parent != null && String(f.parent) === String(id)) put(String(f.id));
  };
  for (const sec of sections) {
    for (const id of sec.ids || []) put(id);
    for (const f of listOf(sec)) put(String(f.id));
  }
  return order;
}

function clip(text, max) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!max || t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const sp = cut.lastIndexOf(' ');
  return `${(sp > Math.floor(max * 0.5) ? cut.slice(0, sp) : cut).replace(/[\s,;:.!?-]+$/, '')}...`;
}

const clientNameOf = ws => (ws && (ws.brand_display_name || ws.client_name)) || 'the client';

async function questionLabels(db, ws, questionnaireIds) {
  const qLib = require('./questionnaires');
  const ids = [...new Set((questionnaireIds || []).map(Number).filter(n => Number.isSafeInteger(n) && n > 0))];
  const meta = new Map();
  for (const qid of ids) {
    const row = await qLib.getById(db, ws.id, qid);
    if (!row) continue;
    const bank = await qLib.bankFor(db, row).catch(() => null);
    meta.set(qid, { byId: bank ? new Map(bank.questions.map(x => [x.id, x])) : new Map(), order: questionOrder(row) });
  }
  const clientName = clientNameOf(ws);
  const of = (questionnaireId, questionId) => {
    const m = meta.get(Number(questionnaireId));
    const q = m ? m.byId.get(questionId) : null;
    const text = q && q.question ? String(q.question).replace(/<Client>/g, clientName).trim() : '';
    return { number: m && m.order.has(questionId) ? m.order.get(questionId) : null, text: text || null };
  };
  const label = (questionnaireId, questionId, max = 0) => {
    const { number, text } = of(questionnaireId, questionId);
    if (number) return `Question ${number}${text ? `: ${clip(text, max)}` : ''}`;
    return text ? clip(text, max) : String(questionId || 'a question');
  };
  const phrase = (questionnaireId, questionId, max = 0) => {
    const { number, text } = of(questionnaireId, questionId);
    const quoted = text ? `"${clip(text, max)}"` : '';
    if (number) return `Question ${number}${quoted ? ` (${quoted})` : ''}`;
    return quoted || String(questionId || 'a question');
  };
  const ref = (questionnaireId, questionId) => {
    const { number } = of(questionnaireId, questionId);
    return number ? `Question ${number} (${questionId})` : null;
  };
  return { of, label, phrase, ref };
}

const CODE = /\b([A-Z]{2,6}-\d{1,4}[a-z]?)\b( \([^()]*\))?/g;

function withNumbers(text, of) {
  if (text == null) return text;
  return String(text).replace(CODE, (m, id, aside) => {
    const { number, text: words } = of(id);
    if (!number) return m;
    return `question ${number}${words ? ` ("${words}")` : aside || ''}`;
  });
}

async function historyRefs(db, ws, events) {
  const list = (events || []).filter(e => e && e.after_state && (e.after_state.question_id || e.action === 'questionnaire.module_kept'));
  if (!list.length) return () => null;
  const byClarification = new Map();
  const clarIds = [...new Set(list.filter(e => !e.after_state.questionnaire_id && e.after_state.clarification_id).map(e => Number(e.after_state.clarification_id)))];
  if (clarIds.length) {
    const rows = await db.prepare(`SELECT id, questionnaire_id FROM tp_clarifications WHERE workspace_id = ? AND id IN (${clarIds.map(() => '?').join(',')})`).all(ws.id, ...clarIds);
    for (const r of rows) byClarification.set(Number(r.id), Number(r.questionnaire_id));
  }
  const aids = [...new Set(list.map(e => Number(e.assessment_id || (e.chain_type === 'assessment' ? e.chain_id : 0))).filter(n => n > 0))];
  const primary = new Map();
  if (aids.length) {
    const rows = await db.prepare(`SELECT assessment_id, id FROM tp_questionnaires WHERE workspace_id = ? AND kind = 'primary' AND assessment_id IN (${aids.map(() => '?').join(',')})
      ORDER BY id`).all(ws.id, ...aids);
    for (const r of rows) primary.set(Number(r.assessment_id), Number(r.id));
  }
  const questionnaireOf = e => {
    const a = e.after_state || {};
    return Number(a.questionnaire_id) || byClarification.get(Number(a.clarification_id)) || primary.get(Number(e.assessment_id || (e.chain_type === 'assessment' ? e.chain_id : 0))) || null;
  };
  const labels = await questionLabels(db, ws, list.map(questionnaireOf).filter(Boolean));
  return (questionId, e) => {
    const qid = questionnaireOf(e);
    if (!qid) return null;
    const { number } = labels.of(qid, questionId);
    return number ? `Question ${number} (${questionId})` : null;
  };
}

const EMAIL_QUESTION_CHARS = 120;
const lowerFirst = s => (/^Question \d/.test(s) ? `q${s.slice(1)}` : s);

async function clarificationEmailData(db, ws, open) {
  const list = open || [];
  if (!list.length) return { questionLabel: '', body: '' };
  const labels = await questionLabels(db, ws, list.map(c => c.questionnaire_id));
  const named = c => labels.phrase(c.questionnaire_id, c.question_id, EMAIL_QUESTION_CHARS);
  return list.length === 1
    ? { questionLabel: lowerFirst(named(list[0])), body: list[0].body }
    : { questionLabel: '', body: list.map(c => `${named(c)}: ${c.body}`).join('\n\n') };
}

module.exports = { questionOrder, questionLabels, clarificationEmailData, historyRefs, withNumbers, clip };
