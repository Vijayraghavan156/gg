'use strict';

const criticality = require('./criticality');
const questionnaires = require('./questionnaires');
const emailPage = require('./email-page');
const format = require('./format');

const count = (n, one, many = `${one}s`) => `${n} ${Number(n) === 1 ? one : many}`;

async function facts(db, firmId) {
  const model = await criticality.getActiveModel(db, firmId);
  const scoping = model && Array.isArray(model.questions) ? model.questions.filter(q => q && q.kind === 'criticality').length : 0;
  const latest = await questionnaires.latestBankVersion(db);
  const bankQuestions = latest ? ((await questionnaires.bankContent(db, latest.id)).questions || []) : [];
  const live = bankQuestions.filter(x => x && x.status !== 'Retired').length;
  const list = await emailPage.listModel(db, firmId, {});
  const by = Object.fromEntries(list.groups.map(g => [g.key, g.items.length]));
  const parts = [['supplier', 'to suppliers'], ['client', 'to clients'], ['team', 'to your team']].filter(([k]) => by[k]).map(([k, l]) => `${by[k]} ${l}`);
  return {
    bankQuestions,
    criticality: scoping
      ? `The ${count(scoping, 'scoping question')} that set${scoping === 1 ? 's' : ''} a third party's criticality, and how often each criticality is reassessed`
      : 'The scoping questions that set a third party\'s criticality, and how often each criticality is reassessed',
    questionBank: latest
      ? `${count(live, 'question')}, version ${latest.version}, published ${format.day(latest.published_at)}`
      : 'The questions third parties are asked',
    emails: list.total ? `${count(list.total, 'email')}${parts.length ? `: ${parts.join(', ')}` : ''}` : 'Every email the module sends',
  };
}

module.exports = { facts };
