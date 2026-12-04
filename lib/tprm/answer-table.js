'use strict';

const PAGE = 50;
const CONCLUSIONS = Object.freeze(['satisfactory', 'partially_satisfactory', 'unsatisfactory']);
const WORDS = Object.freeze({ satisfactory: 'Satisfactory', partially_satisfactory: 'Partly satisfactory', unsatisfactory: 'Unsatisfactory', not_reviewed: 'No conclusion yet' });
const COLOURS = Object.freeze({ satisfactory: '#2e9d4e', partially_satisfactory: '#f2b200', unsatisfactory: '#c62828', not_reviewed: '#c9ced3' });
const CONCL_OPTIONS = Object.freeze([['', 'Any conclusion'], ['not_reviewed', 'No conclusion yet'], ['satisfactory', 'Satisfactory'], ['partially_satisfactory', 'Partly satisfactory'], ['unsatisfactory', 'Unsatisfactory']]);
const BREVIS_OPTIONS = Object.freeze([['', 'Any Brevis suggestion'], ['to_decide', 'Brevis suggestion to decide'], ['agrees', 'Brevis agrees with the conclusion'], ['disagrees', 'Brevis disagrees with the conclusion'], ['finding', 'With a finding suggested'], ['none', 'No Brevis suggestion']]);
const EV_OPTIONS = Object.freeze([['', 'Any evidence'], ['with', 'With evidence'], ['without', 'Without evidence']]);
const OLD_FILTERS = Object.freeze({ not_reviewed: { concl: 'not_reviewed' }, ai: { brevis: 'to_decide' } });
const KEYS = Object.freeze(['sec', 'concl', 'brevis', 'ev', 'find', 'more']);
const WITH_EVIDENCE = Object.freeze(['provided', 'provided_in_clarification', 'waived_iso', 'waived_soc2', 'waived_both']);

const one = v => (Array.isArray(v) ? v[0] : v);
const text = v => (one(v) == null ? '' : String(one(v)));
const clip = (s, max) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t; };
const plural = (n, a, b) => `${n} ${n === 1 ? a : (b || `${a}s`)}`;
const pick = (v, options) => (options.some(o => o[0] === v) ? v : '');

function readQuery(query = {}) {
  const base = OLD_FILTERS[text(query.answers)] || {};
  const sec = text(query.sec);
  const more = Number(text(query.more));
  const open = Number(text(query.open) || text(query.raise));
  return {
    sec: /^\d{1,4}$/.test(sec) ? sec : '',
    concl: pick(text(query.concl) || base.concl || '', CONCL_OPTIONS),
    brevis: pick(text(query.brevis) || base.brevis || '', BREVIS_OPTIONS),
    ev: pick(text(query.ev), EV_OPTIONS),
    find: clip(text(query.find), 100),
    more: Number.isSafeInteger(more) && more > 1 && more <= 100 ? more : 1,
    open: Number.isSafeInteger(open) && open > 0 ? open : null,
  };
}

function queryString(f, { more = f.more, open = null } = {}) {
  const out = [];
  for (const k of KEYS) {
    const v = k === 'more' ? (more > 1 ? String(more) : '') : f[k];
    if (v) out.push(`${k}=${encodeURIComponent(v)}`);
  }
  if (open) out.push(`open=${Number(open)}`);
  return out.join('&');
}

function carry(body, answerId = null) {
  const raw = text(body && body.table);
  const params = Object.fromEntries(new URLSearchParams(raw.length > 600 ? '' : raw));
  const qs = queryString(readQuery(params), { open: Number(answerId) > 0 ? Number(answerId) : null });
  return qs ? `&${qs}` : '';
}

function evidenceOf(r) {
  const n = (r.files || []).length;
  const key = r.evidenceState ? r.evidenceState.key : null;
  const namedOnly = !n && !!(r.evidence_ref || (r.evidenceState && r.evidenceState.namedOnly));
  if (n) return { has: true, words: plural(n, 'evidence file'), namedOnly: false };
  if (namedOnly) {
    return {
      has: false,
      namedOnly: true,
      words: 'Evidence named, no file',
      missing: key === 'missing' || key === 'requested',
    };
  }
  const words = ({
    not_needed: 'No evidence needed', provided_in_clarification: 'Evidence in a clarification', waived_iso: 'Covered by the ISO 27001 certificate',
    waived_soc2: 'Covered by the SOC 2 report', waived_both: 'Covered by the ISO 27001 certificate and SOC 2 report', requested: 'Evidence asked for again',
    missing: 'Evidence missing', provided: 'Evidence given',
  })[key] || 'No evidence file';
  return { has: WITH_EVIDENCE.includes(key), namedOnly: false, words, missing: key === 'missing' || key === 'requested' };
}

function shortAnswer(r, responseLabels) {
  if (r.answerText) return clip(r.answerText, 170);
  const label = responseLabels[r.response] || 'No answer';
  return clip(r.detail ? `${label}. ${r.detail}` : label, 170);
}

function rowOf(r, { responseLabels, canDecide }) {
  const pending = r.aiSuggestion || null;
  const markKey = pending ? pending.conclusion : (r.aiMark ? r.aiMark.conclusion : null);
  const findings = (r.aiList || []).filter(x => x.kind !== 'conclusion' && ['pending', 'accepted', 'edited_accepted'].includes(x.status))
    .map(x => ({ title: x.title, decided: x.status !== 'pending' }));
  const concluded = r.review_conclusion && r.review_conclusion !== 'not_reviewed';
  const ev = evidenceOf(r);
  return {
    id: Number(r.id), code: r.question_id, title: r.theme || r.question_id, section: r.sectionTitle, sectionIndex: r.sectionIndex,
    answer: shortAnswer(r, responseLabels), evidence: ev,
    brevis: markKey ? { key: markKey, word: WORDS[markKey], colour: COLOURS[markKey], pending: !!pending } : null,
    findings, pendingFindings: findings.filter(x => !x.decided).length,
    conclusion: { key: concluded ? r.review_conclusion : 'not_reviewed', word: WORDS[concluded ? r.review_conclusion : 'not_reviewed'], colour: COLOURS[concluded ? r.review_conclusion : 'not_reviewed'] },
    agrees: concluded && markKey ? markKey === r.review_conclusion : null,
    acceptable: !!(canDecide && pending && !concluded),
    suggestionId: pending ? Number(pending.id) : null,
    search: [r.question_id, r.theme, r.question, r.sectionTitle, r.answerText, r.detail, r.evidence_ref].filter(Boolean).join(' ').toLowerCase(),
    raw: r,
  };
}

const TESTS = {
  concl: (row, v) => row.conclusion.key === v,
  brevis: (row, v) => (v === 'to_decide' ? !!(row.brevis && row.brevis.pending) || row.pendingFindings > 0
    : v === 'agrees' ? row.agrees === true : v === 'disagrees' ? row.agrees === false
      : v === 'finding' ? row.findings.length > 0 : !row.brevis && !row.findings.length),
  ev: (row, v) => (v === 'with' ? row.evidence.has : !row.evidence.has),
  sec: (row, v) => String(row.sectionIndex) === v,
  find: (row, v) => row.search.includes(v.toLowerCase()),
};

function build(rv, { query = {}, canDecide = false } = {}) {
  if (!rv || !rv.submitted || !Array.isArray(rv.all)) return null;
  const f = readQuery(query);
  const all = rv.all.map(r => rowOf(r, { responseLabels: rv.responseLabels || {}, canDecide: canDecide && !!rv.canReview }))
    .map((row, i) => ({ row, i }))
    .sort((x, y) => Number(x.row.conclusion.key !== 'not_reviewed') - Number(y.row.conclusion.key !== 'not_reviewed') || x.i - y.i)
    .map(x => x.row);
  const keep = (row, except = null) => Object.keys(TESTS).every(k => k === except || !f[k] || TESTS[k](row, f[k]));
  const matching = all.filter(row => keep(row));
  const countFor = (key, options) => options.map(([v, label]) => {
    if (!v) return { value: v, label, n: null };
    return { value: v, label, n: all.filter(row => keep(row, key) && TESTS[key](row, v)).length };
  });
  let shownCount = Math.min(matching.length, PAGE * f.more);
  let more = f.more;
  const openAt = f.open ? matching.findIndex(row => row.id === f.open) : -1;
  if (openAt >= shownCount) { more = Math.min(100, Math.floor(openAt / PAGE) + 1); shownCount = Math.min(matching.length, PAGE * more); }
  const shown = matching.slice(0, shownCount);
  const eligible = shown.filter(row => row.acceptable);
  const bySug = { satisfactory: 0, partially_satisfactory: 0, unsatisfactory: 0 };
  for (const row of eligible) bySug[row.brevis.key] += 1;
  const sections = [];
  for (const row of all) if (!sections.some(s => s.value === String(row.sectionIndex))) sections.push({ value: String(row.sectionIndex), label: row.section });
  sections.sort((a, b) => Number(a.value) - Number(b.value));
  const filtered = Object.keys(TESTS).some(k => f[k]);
  const notReviewed = all.filter(row => row.conclusion.key === 'not_reviewed').length;
  return {
    filters: f, filtered,
    options: {
      sec: [{ value: '', label: 'Any section', n: null }, ...sections.map(s => ({ ...s, n: all.filter(row => keep(row, 'sec') && String(row.sectionIndex) === s.value).length }))],
      concl: countFor('concl', CONCL_OPTIONS), brevis: countFor('brevis', BREVIS_OPTIONS), ev: countFor('ev', EV_OPTIONS),
    },
    total: all.length, matching: matching.length, notReviewed, rows: shown, open: f.open,
    carry: queryString({ ...f, more }), moreHref: matching.length > shownCount ? queryString({ ...f, more: more + 1 }) : null,
    left: matching.length - shownCount, page: PAGE,
    eligible: eligible.map(row => row.id),
    eligibleWords: CONCLUSIONS.filter(k => bySug[k]).map(k => `${bySug[k]} ${k === 'partially_satisfactory' ? 'partly' : k === 'satisfactory' ? 'satisfactory' : 'unsatisfactory'}`),
    showingWords: `Showing ${shownCount} of ${all.length}${!filtered && notReviewed && notReviewed < all.length ? `, the ${notReviewed} without a conclusion first` : ''}`,
    words: WORDS, colours: COLOURS,
  };
}

module.exports = { PAGE, WORDS, COLOURS, KEYS, readQuery, queryString, carry, build };
