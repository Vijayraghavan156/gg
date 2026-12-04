'use strict';

const questionnaires = require('./questionnaires');
const conditionLinks = require('./condition-links');
const vendorPeople = require('./vendor-people');

const TYPE_LABELS = Object.freeze({ onboarding: 'Onboarding review', reassessment: 'Periodic review' });
const FIRST_REVIEW = 'First review';

async function reviewLabels(db, rows, idKey = 'id') {
  const list = (rows || []).map(r => ({ id: Number(r[idKey]), type: r.type }));
  const previous = new Set();
  for (const r of list) if (r.type === 'reassessment' && await require('./assessments').isReassessment(db, r)) previous.add(r.id);
  return r => {
    const id = Number(r[idKey]);
    if (r.type === 'reassessment' && !previous.has(id)) return FIRST_REVIEW;
    return TYPE_LABELS[r.type] || 'Review';
  };
}

async function assessmentFor(db, session, assessmentId) {
  const id = Number(assessmentId);
  if (!session || !Number.isSafeInteger(id) || id < 1) return null;
  const row = await db.prepare(`SELECT a.id, a.workspace_id, a.third_party_id, a.status FROM tp_assessments a WHERE a.id = ? AND a.status <> 'cancelled'`).get(id);
  if (!row) return null;
  const person = session.people.find(p => p.workspace_id === Number(row.workspace_id) && p.third_party_id === Number(row.third_party_id));
  if (!person) return null;
  return { assessmentId: id, workspaceId: Number(row.workspace_id), thirdPartyId: Number(row.third_party_id), person };
}

const questionnaireKey = (db, a) => questionnaires.questionnaireKeyFor(db, a.workspaceId, a.assessmentId);

async function questionnaireFor(db, questionnaireId) {
  const id = questionnaires.questionnaireIdOf(questionnaireId);
  if (!id) return null;
  const row = await db.prepare('SELECT id, assessment_id FROM tp_questionnaires WHERE id = ?').get(id);
  return row ? { questionnaireId: Number(row.id), assessmentId: Number(row.assessment_id) } : null;
}
const conditionsKey = (db, a) => conditionLinks.conditionsKeyFor(db, a.workspaceId, a.assessmentId);
async function conditionsDoneKey(db, a) {
  const key = await conditionLinks.doneKeyFor(db, a.workspaceId, a.assessmentId);
  return key && await conditionLinks.doneContext(db, key) ? key : null;
}

function canSubmit(person, linkRecipientEmail) {
  if (!person) return true;
  return person.role === 'main' || (!!linkRecipientEmail && person.email === String(linkRecipientEmail).trim().toLowerCase());
}

async function firmBrand(db, firmId) {
  const letterhead = require('./letterhead');
  const lh = await letterhead.getLetterhead(db, firmId).catch(() => null);
  const chip = await letterhead.chipFields(db, firmId);
  return {
    name: (lh && lh.displayName) || '',
    logo: chip.logo,
    logoOnDark: chip.logoOnDark,
    colour: lh && /^#[0-9a-f]{6}$/.test(String(lh.accent || '')) ? lh.accent : null,
  };
}

async function assessmentsOf(db, person) {
  const rows = await db.prepare(`SELECT a.id, a.type, a.status, a.created_at,
      q.id AS questionnaire_id, q.status AS q_status, q.not_returned AS q_not_returned, q.vendor_question_count, q.submitted_at, q.template->>'name' AS q_title,
      lr.created_at AS sent_at, lr.recipient_name AS sent_to, lr.expires_at AS sent_until, lr.by_name AS sent_by, lr.mine AS sent_to_me,
      (SELECT r.expires_at FROM tp_vendor_requests r WHERE r.workspace_id = a.workspace_id AND r.questionnaire_id = q.id AND r.status IN ('active', 'submitted')
        AND r.expires_at > now() ORDER BY r.created_at DESC LIMIT 1) AS link_until,
      (SELECT r.status FROM tp_vendor_requests r WHERE r.workspace_id = a.workspace_id AND r.questionnaire_id = q.id AND r.status IN ('active', 'submitted')
        AND r.expires_at > now() ORDER BY r.created_at DESC LIMIT 1) AS link_status,
      (SELECT COUNT(*)::int FROM tp_issues i WHERE i.workspace_id = a.workspace_id AND i.assessment_id = a.id AND i.status <> 'withdrawn') AS issues,
      (SELECT COUNT(*)::int FROM tp_issues i LEFT JOIN tp_findings f ON f.workspace_id = i.workspace_id AND f.id = i.finding_id
        WHERE i.workspace_id = a.workspace_id AND i.assessment_id = a.id AND i.status = 'open' AND COALESCE(f.status, 'open') = 'open') AS issues_waiting,
      (SELECT l.expires_at FROM tp_condition_links l WHERE l.workspace_id = a.workspace_id AND l.assessment_id = a.id AND l.status = 'active'
        AND l.expires_at > now() ORDER BY l.created_at DESC LIMIT 1) AS conditions_until,
      (SELECT COUNT(*)::int FROM tp_clarifications c WHERE c.workspace_id = a.workspace_id AND c.questionnaire_id = q.id AND c.status = 'open') AS followups,
      (SELECT COUNT(*)::int FROM tp_condition_links l JOIN tp_conditions c ON c.workspace_id = l.workspace_id AND c.recommendation_id = l.recommendation_id
        WHERE l.workspace_id = a.workspace_id AND l.assessment_id = a.id AND l.status = 'active' AND l.expires_at > now()
          AND c.owner = 'vendor' AND c.status IN ('open', 'changes_requested')
          AND NOT EXISTS (SELECT 1 FROM tp_condition_proofs p WHERE p.workspace_id = c.workspace_id AND p.condition_id = c.id AND p.review_status = 'pending')) AS conditions_needing_proof,
      (SELECT COUNT(*)::int FROM tp_conditions c JOIN tp_recommendations r ON r.workspace_id = c.workspace_id AND r.id = c.recommendation_id
        WHERE c.workspace_id = a.workspace_id AND r.assessment_id = a.id AND c.owner = 'vendor'
          AND tp_condition_trackable(c.workspace_id, c.recommendation_id)
          AND c.status NOT IN ('verified', 'waived')) AS open_vendor_conditions
    FROM tp_assessments a
    LEFT JOIN tp_questionnaires q ON q.workspace_id = a.workspace_id AND q.assessment_id = a.id AND q.kind = 'primary'
    LEFT JOIN LATERAL (SELECT r.created_at, r.recipient_name, r.expires_at, COALESCE(NULLIF(u.name, ''), u.email) AS by_name,
        EXISTS (SELECT 1 FROM tp_vendor_requests m WHERE m.workspace_id = a.workspace_id AND m.questionnaire_id = q.id AND m.status <> 'revoked'
          AND lower(trim(m.recipient_email)) = ?) AS mine
      FROM tp_vendor_requests r LEFT JOIN users u ON u.id = r.created_by
      WHERE r.workspace_id = a.workspace_id AND r.questionnaire_id = q.id
      ORDER BY (r.status <> 'revoked' AND lower(trim(r.recipient_email)) = ?) DESC, (r.status IN ('active', 'submitted') AND r.expires_at > now()) DESC,
        (r.status <> 'revoked') DESC, r.created_at DESC, r.id DESC LIMIT 1) lr ON true
    WHERE a.workspace_id = ? AND a.third_party_id = ? AND a.status <> 'cancelled'
    ORDER BY a.created_at DESC LIMIT 20`).all(String(person.email || '').toLowerCase(), String(person.email || '').toLowerCase(), person.workspace_id, person.third_party_id);
  const files = rows.length ? await db.prepare(`SELECT e.assessment_id, e.original_name, e.size_bytes, e.uploaded_at FROM tp_evidence e
    JOIN tp_vendor_requests r ON r.workspace_id = e.workspace_id AND r.id = e.vendor_request_id
    JOIN tp_questionnaires q ON q.workspace_id = r.workspace_id AND q.id = r.questionnaire_id AND q.assessment_id = e.assessment_id AND q.status <> 'draft'
    WHERE e.workspace_id = ? AND e.source = 'vendor' AND e.assessment_id IN (${rows.map(() => '?').join(',')}) ORDER BY e.uploaded_at DESC`)
    .all(person.workspace_id, ...rows.map(r => r.id)) : [];
  const labelOf = await reviewLabels(db, rows);
  const extras = await extrasOf(db, person, rows.map(r => Number(r.id)));
  const progress = new Map();
  for (const r of rows) {
    if (!r.q_status || r.q_status === 'draft') continue;
    try {
      const detail = await require('./vendor-answers').progressDetail(db, { workspaceId: person.workspace_id, questionnaireId: Number(r.questionnaire_id) });
      progress.set(Number(r.id), detail.counts);
    } catch (err) {
      console.error('[tprm.vendor-portal.progress]', err && err.message);
      const raw = await db.prepare('SELECT COUNT(*)::int AS n FROM tp_answers WHERE workspace_id = ? AND questionnaire_id = ? AND response IS NOT NULL')
        .get(person.workspace_id, Number(r.questionnaire_id));
      progress.set(Number(r.id), { answered: raw.n, total: Number(r.vendor_question_count) || 0 });
    }
  }
  return rows.map(r => {
    const counts = progress.get(Number(r.id)) || null;
    const answering = r.link_status === 'active' && ['sent', 'in_progress'].includes(r.q_status);
    return {
      id: Number(r.id),
      typeLabel: labelOf(r),
      questionnaireId: r.questionnaire_id ? Number(r.questionnaire_id) : null,
      name: `${labelOf(r)} ${new Date(r.created_at).getUTCFullYear()}`,
      status: reviewStatus(r.status, r.q_status, answering),
      startedAt: r.created_at,
      followups: r.followups || 0,
      conditionsNeedingProof: r.conditions_needing_proof || 0,
      openVendorConditions: r.open_vendor_conditions || 0,
      closed: CLOSED_FOR_VENDOR.includes(r.status),
      title: String(r.q_title || '').trim() || 'Security questionnaire',
      sent: r.sent_at ? { at: r.sent_at, to: r.sent_to || '', mine: !!r.sent_to_me, until: r.sent_until, by: r.sent_by || '' } : null,
      questionnaire: !r.q_status || r.q_status === 'draft' ? null : {
        state: answering ? 'answering' : r.submitted_at ? 'submitted' : 'closed',
        open: !!r.link_status,
        until: r.link_until,
        answered: counts ? counts.answered : 0,
        total: counts ? counts.total : r.vendor_question_count || 0,
        submittedAt: r.submitted_at,
        notReturned: !answering && r.q_status === 'closed' && !!r.q_not_returned,
      },
      issues: { total: r.issues, waiting: r.issues_waiting },
      extras: extras.filter(x => x.assessmentId === Number(r.id)),
      conditionsUntil: r.conditions_until,
      files: files.filter(f => Number(f.assessment_id) === Number(r.id)).map(f => ({ name: f.original_name, size: Number(f.size_bytes), at: f.uploaded_at })),
    };
  });
}

const CLOSED_FOR_VENDOR = Object.freeze(['recommendation_issued', 'completed']);

async function extrasOf(db, person, assessmentIds) {
  if (!assessmentIds.length) return [];
  const email = String(person.email || '').toLowerCase();
  const rows = await db.prepare(`SELECT q.id, q.assessment_id, q.status, q.not_returned, q.submitted_at, q.vendor_question_count, q.template->>'name' AS title,
      lr.created_at AS sent_at, lr.recipient_name AS sent_to, lr.expires_at AS sent_until, lr.by_name AS sent_by,
      (SELECT r.expires_at FROM tp_vendor_requests r WHERE r.workspace_id = q.workspace_id AND r.questionnaire_id = q.id AND r.status IN ('active', 'submitted')
        AND r.expires_at > now() ORDER BY r.created_at DESC LIMIT 1) AS link_until,
      (SELECT r.status FROM tp_vendor_requests r WHERE r.workspace_id = q.workspace_id AND r.questionnaire_id = q.id AND r.status IN ('active', 'submitted')
        AND r.expires_at > now() ORDER BY r.created_at DESC LIMIT 1) AS link_status,
      (SELECT COUNT(*)::int FROM tp_clarifications c WHERE c.workspace_id = q.workspace_id AND c.questionnaire_id = q.id AND c.status = 'open') AS followups
    FROM tp_questionnaires q
    LEFT JOIN LATERAL (SELECT r.created_at, r.recipient_name, r.expires_at, COALESCE(NULLIF(u.name, ''), u.email) AS by_name
      FROM tp_vendor_requests r LEFT JOIN users u ON u.id = r.created_by
      WHERE r.workspace_id = q.workspace_id AND r.questionnaire_id = q.id
      ORDER BY (r.status <> 'revoked' AND lower(trim(r.recipient_email)) = ?) DESC, (r.status IN ('active', 'submitted') AND r.expires_at > now()) DESC,
        (r.status <> 'revoked') DESC, r.created_at DESC, r.id DESC LIMIT 1) lr ON true
    WHERE q.workspace_id = ? AND q.kind = 'extra' AND q.status <> 'draft' AND q.assessment_id IN (${assessmentIds.map(() => '?').join(',')})
    ORDER BY q.id`).all(email, person.workspace_id, ...assessmentIds);
  const out = [];
  for (const r of rows) {
    let counts = null;
    try {
      counts = (await require('./vendor-answers').progressDetail(db, { workspaceId: person.workspace_id, questionnaireId: Number(r.id) })).counts;
    } catch (err) {
      console.error('[tprm.vendor-portal.progress]', err && err.message);
    }
    const answering = r.link_status === 'active' && ['sent', 'in_progress'].includes(r.status);
    out.push({
      questionnaireId: Number(r.id), assessmentId: Number(r.assessment_id), title: String(r.title || '').trim() || 'Questionnaire',
      followups: r.followups || 0, closed: r.status === 'closed' && !answering,
      sent: r.sent_at ? { at: r.sent_at, to: r.sent_to || '', until: r.sent_until, by: r.sent_by || '' } : null,
      questionnaire: {
        state: answering ? 'answering' : r.submitted_at ? 'submitted' : 'closed',
        open: !!r.link_status, until: r.link_until,
        answered: counts ? counts.answered : 0, total: counts ? counts.total : Number(r.vendor_question_count) || 0, submittedAt: r.submitted_at,
        notReturned: !answering && r.status === 'closed' && !!r.not_returned,
      },
    });
  }
  return out;
}

function reviewStatus(assessmentStatus, questionnaireStatus, answering) {
  if (CLOSED_FOR_VENDOR.includes(assessmentStatus)) return 'Closed';
  if (answering) return 'In progress';
  if (!questionnaireStatus || questionnaireStatus === 'draft') return 'Not started';
  if (questionnaireStatus === 'sent' || questionnaireStatus === 'in_progress') return 'In progress';
  return 'Under review';
}

async function issuesOf(db, person) {
  const issues = require('./issues');
  const rows = await db.prepare(`SELECT i.id, i.title, i.status, to_char(i.agreed_date, 'YYYY-MM-DD') AS agreed_date, i.shared_at, a.id AS assessment_id, a.type, a.created_at,
      (COALESCE(f.status, 'open') <> 'open') AS finding_closed
    FROM tp_issues i JOIN tp_assessments a ON a.workspace_id = i.workspace_id AND a.id = i.assessment_id
    LEFT JOIN tp_findings f ON f.workspace_id = i.workspace_id AND f.id = i.finding_id
    WHERE i.workspace_id = ? AND a.third_party_id = ? AND i.status <> 'withdrawn' AND a.status <> 'cancelled'
    ORDER BY (i.status = 'open' AND COALESCE(f.status, 'open') = 'open') DESC, i.shared_at DESC`).all(person.workspace_id, person.third_party_id);
  const labelOf = await reviewLabels(db, rows, 'assessment_id');
  return rows.map(r => ({
    id: Number(r.id), title: r.title, status: r.finding_closed ? 'closed' : r.status, label: r.finding_closed ? issues.VENDOR_CLOSED_LABEL : issues.VENDOR_STATUS_LABELS[r.status] || '', agreedDate: r.agreed_date, sharedAt: r.shared_at,
    review: `${labelOf(r)} ${new Date(r.created_at).getUTCFullYear()}`, assessmentId: Number(r.assessment_id),
    clientName: person.client_name, thirdPartyName: person.third_party_name,
  }));
}

async function conditionsOf(db, person) {
  const condLib = require('./conditions');
  const rows = await db.prepare(`SELECT c.id, c.description, to_char(c.due_date, 'YYYY-MM-DD') AS due_date, c.status,
      to_char(c.waive_until, 'YYYY-MM-DD') AS waive_until, a.id AS assessment_id, a.type, a.created_at,
      (SELECT l.expires_at FROM tp_condition_links l WHERE l.workspace_id = c.workspace_id AND l.recommendation_id = c.recommendation_id
        AND l.status = 'active' AND l.expires_at > now() ORDER BY l.created_at DESC LIMIT 1) AS link_until
    FROM tp_conditions c
    JOIN tp_recommendations r ON r.workspace_id = c.workspace_id AND r.id = c.recommendation_id
    JOIN tp_assessments a ON a.workspace_id = r.workspace_id AND a.id = r.assessment_id
    WHERE c.workspace_id = ? AND a.third_party_id = ? AND c.owner = 'vendor' AND a.status <> 'cancelled'
      AND tp_condition_trackable(c.workspace_id, c.recommendation_id)
    ORDER BY (c.status IN ('open', 'changes_requested')) DESC, c.due_date ASC NULLS LAST, c.position, c.id`)
    .all(person.workspace_id, person.third_party_id);
  const labelOf = await reviewLabels(db, rows, 'assessment_id');
  const ws = await db.prepare('SELECT id, timezone FROM workspaces WHERE id = ?').get(person.workspace_id);
  const today = require('../dates').todayFor(ws || {});
  const statusText = s => ({
    open: 'Open',
    proof_submitted: 'Evidence sent, being checked',
    changes_requested: 'More evidence requested',
    verified: 'Met',
    waived: 'Waived',
    waiver_expired: 'Open',
  })[s] || 'Open';
  return rows.map(r => {
    const state = condLib.stateOf(r, today);
    return {
      id: Number(r.id),
      description: r.description,
      dueDate: r.due_date,
      status: state.status,
      statusLabel: statusText(state.status),
      met: state.met,
      overdue: state.overdue,
      canSubmit: state.canSubmit,
      hasLink: !!r.link_until,
      linkUntil: r.link_until || null,
      linkHref: r.link_until ? `/vendor/p/a/${Number(r.assessment_id)}/c` : null,
      assessmentId: Number(r.assessment_id),
      review: `${labelOf(r)} ${new Date(r.created_at).getUTCFullYear()}`,
      clientName: person.client_name,
      thirdPartyName: person.third_party_name,
    };
  });
}

const NOT_RETURNED_STATUS = 'Closed without your answers';

function listEntry(r) {
  const q = r.questionnaire;
  const asked = r.followups > 0 && q.open;
  let status;
  let action = null;
  if (r.closed && r.extra) status = q.submittedAt ? 'Review complete' : q.notReturned ? NOT_RETURNED_STATUS : 'Review complete, not submitted';
  else if (r.closed) {
    const openConds = Number(r.openVendorConditions || r.conditionsNeedingProof || 0);
    status = openConds ? `Review complete, ${openConds} ${openConds === 1 ? 'condition' : 'conditions'} open` : 'Review complete';
  }
  else if (q.state === 'answering') status = q.answered ? 'In progress' : 'Not started';
  else if (asked) status = 'The reviewer has questions for you';
  else if (q.state === 'submitted') status = 'Submitted, being reviewed';
  else if (q.notReturned) status = NOT_RETURNED_STATUS;
  else status = 'Waiting for a new link';
  if (!r.closed && q.state === 'answering') action = q.answered ? 'Continue' : 'Start';
  else if (!r.closed && asked) action = 'Answer';
  else if (q.open) action = 'View';
  return {
    id: r.id, questionnaireId: r.questionnaireId || null, extra: !!r.extra, title: r.title, review: r.name, status, action,
    href: r.extra ? `/vendor/p/q/${r.questionnaireId}` : `/vendor/p/a/${r.id}`,
    answered: q.answered, total: q.total, due: q.notReturned ? null : q.until || (r.sent ? r.sent.until : null),
    sentAt: r.sent ? r.sent.at : null, sentBy: r.sent ? r.sent.by : '', sentTo: r.sent ? r.sent.to : '',
    open: !r.closed && !q.notReturned, thirdPartyName: r.thirdPartyName,
  };
}

async function homeData(db, session, { open = false } = {}) {
  const groups = [];
  for (const person of session.people) {
    groups.push({
      person,
      clientName: person.client_name,
      thirdPartyName: person.third_party_name,
      people: await vendorPeople.list(db, person.workspace_id, person.third_party_id),
      assessments: await assessmentsOf(db, person),
    });
  }
  const firm = await firmBrand(db, session.firmId);
  const companies = [...new Set(groups.map(g => g.thirdPartyName))];
  const reviews = [];
  const issueRows = [];
  const conditionRows = [];
  const notes = [];
  for (const g of groups) {
    for (const a of g.assessments) {
      reviews.push({ ...a, clientName: g.clientName, thirdPartyName: g.thirdPartyName });
      if (a.conditionsUntil && a.conditionsNeedingProof) notes.push({ kind: 'proof', review: a.name, href: `/vendor/p/a/${a.id}/c`, count: a.conditionsNeedingProof, until: a.conditionsUntil });
    }
    const rows = await issuesOf(db, g.person);
    for (const i of rows) {
      issueRows.push(i);
      if (i.status === 'open') notes.push({ kind: 'issue', review: i.review, href: `/vendor/p/a/${i.assessmentId}/issues#issue-${i.id}`, title: i.title, sharedAt: i.sharedAt });
    }
    for (const c of await conditionsOf(db, g.person)) conditionRows.push(c);
  }
  const list = reviews.flatMap(r => [
    ...(r.questionnaire ? [listEntry(r)] : []),
    ...(r.extras || []).map(x => listEntry({ ...r, ...x, extra: true })),
  ]);
  const shown = list.filter(x => !open || x.open);
  return {
    email: session.email, firm, groups, reviews, issues: issueRows, conditions: conditionRows, list, shown, notes, filters: { open: !!open },
    clientName: groups.length ? groups[0].clientName : '', companies,
    counts: {
      questionnaires: list.length,
      issues: issueRows.length,
      issuesWaiting: issueRows.filter(i => i.status === 'open').length,
      conditions: conditionRows.length,
      conditionsOpen: conditionRows.filter(c => !c.met).length,
      files: reviews.reduce((n, r) => n + r.files.length, 0),
      people: new Set(groups.flatMap(g => g.people.map(p => String(p.email).toLowerCase()))).size,
    },
    manyOrgs: companies.length > 1, roleLabels: vendorPeople.ROLE_LABELS, scoped: !!session.scopedTo,
  };
}

const LIST_COLUMNS = Object.freeze([
  { key: 'title', label: 'Questionnaire', width: 28 }, { key: 'review', label: 'Review', width: 20 }, { key: 'status', label: 'Status', width: 30 },
  { key: 'completion', label: 'Completion', width: 14 }, { key: 'due', label: 'Due date', width: 14 }, { key: 'sentAt', label: 'Sent on', width: 14 },
  { key: 'sentBy', label: 'Sent by', width: 22 }, { key: 'sentTo', label: 'Sent to', width: 22 },
]);

async function listWorkbook(h, tpf) {
  const rows = h.shown.map(x => ({
    title: x.title, review: x.review, status: x.status, completion: `${x.answered} of ${x.total}`,
    due: x.due ? tpf.day(x.due) : '', sentAt: x.sentAt ? tpf.day(x.sentAt) : '', sentBy: x.sentBy ? `${x.sentBy}${h.firm.name ? `, ${h.firm.name}` : ''}` : '', sentTo: x.sentTo,
  }));
  const filters = h.filters.open ? 'open only' : '';
  return require('./sheet-writer').buildWorkbook({
    sheet: 'Questionnaires', title: `Questionnaires for ${h.clientName}`,
    note: `${h.companies.join(' and ')}. ${rows.length} ${rows.length === 1 ? 'questionnaire' : 'questionnaires'}${filters ? `, ${filters}` : ''}.`,
    columns: LIST_COLUMNS.map(c => ({ ...c, edit: false })), rows,
  });
}

const DEFAULT_COLOUR = '#1f4e5f';

function darker(hex, f = 0.28) {
  const n = parseInt(hex.slice(1), 16);
  return '#' + [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(v => Math.round(v * (1 - f)).toString(16).padStart(2, '0')).join('');
}

const INK = '#1d1d1b';
const WHITE = '#ffffff';

function lum(hex) {
  const n = parseInt(hex.slice(1), 16);
  return require('./logo-tone').luminance((n >> 16) & 255, (n >> 8) & 255, n & 255);
}

function contrast(a, b) {
  const x = lum(a);
  const y = lum(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

function mix(hex, target, f) {
  const a = parseInt(hex.slice(1), 16);
  const b = parseInt(target.slice(1), 16);
  return '#' + [16, 8, 0].map(s => {
    const v = (a >> s) & 255;
    const w = (b >> s) & 255;
    return Math.round(v + (w - v) * f).toString(16).padStart(2, '0');
  }).join('');
}

function untilContrast(hex, against, toward, min = 4.6) {
  let out = hex;
  for (let f = 0.04; contrast(out, against) < min && f <= 1; f += 0.04) out = mix(hex, toward, f);
  return out;
}

function brandShades(colour) {
  const base = /^#[0-9a-f]{6}$/i.test(String(colour || '')) ? String(colour).toLowerCase() : DEFAULT_COLOUR;
  return {
    base,
    deep: darker(base),
    text: untilContrast(base, '#f3f2ef', '#000000'),
    onDark: untilContrast(base, INK, WHITE),
    ink: contrast(base, INK) >= contrast(base, WHITE) ? INK : WHITE,
    tint: mix(base, WHITE, 0.9),
  };
}

async function topBrand(db, { session = null, workspaceId = null } = {}) {
  const id = workspaceId || (session && session.workspaceId) || null;
  if (!id) return null;
  const c = await require('./client-brand').forWorkspace(db, id);
  return c && c.name ? { kind: 'client', name: c.name, logo: c.logo } : null;
}

async function frameFor(db, { firm, session = null, person = null, workspaceId = null, thirdPartyId = null, reviewer = null, active = null,
  linkHome = null, review = null, portal = null } = {}) {
  const tp = workspaceId && thirdPartyId ? await db.prepare('SELECT name FROM tp_third_parties WHERE workspace_id = ? AND id = ?').get(workspaceId, thirdPartyId) : null;
  const orgs = session ? [...new Set(session.people.map(p => p.third_party_name))] : [];
  const items = [];
  if (session) {
    const waiting = session.people.length ? (await db.prepare(`SELECT COUNT(*)::int AS n FROM tp_issues i
      JOIN tp_assessments a ON a.workspace_id = i.workspace_id AND a.id = i.assessment_id
      WHERE i.status = 'open' AND (${session.people.map(() => '(a.workspace_id = ? AND a.third_party_id = ?)').join(' OR ')})`)
      .get(...session.people.flatMap(p => [p.workspace_id, p.third_party_id]))).n : 0;
    items.push({ key: 'home', label: 'Questionnaires', href: '/vendor/p/home', go: 'home' });
    items.push({ key: 'issues', label: 'Issues', href: '/vendor/p/issues', go: 'pissues', count: waiting || null });
    items.push({ key: 'conditions', label: 'Conditions', href: '/vendor/p/conditions', go: 'conditions' });
    items.push({ key: 'files', label: 'Files', href: '/vendor/p/files', go: 'files' });
    items.push({ key: 'people', label: 'People', href: '/vendor/p/people', go: 'people' });
  } else {
    if (linkHome) {
      for (const [key, label, go, to] of [['home', 'Questionnaires', 'home', 'home'], ['issues', 'Issues', 'pissues', 'issues'], ['conditions', 'Conditions', 'conditions', 'conditions'], ['files', 'Files', 'files', 'files'], ['people', 'People', 'people', 'people']]) {
        items.push({ key, label, go, post: { action: linkHome.action, aft: linkHome.aft, to } });
      }
    }
    if (review && review.label) items.push({ key: 'review', label: review.label, href: review.base, go: 'start', current: true });
  }
  if (!session && review && !review.label) {
    items.push({ key: 'review', label: 'Questionnaire', href: review.base, go: 'start', sub: !!linkHome });
    if (review.issues) items.push({ key: 'rissues', label: 'Issues', href: `${review.base}/issues`, go: 'issues', count: review.issuesWaiting || null, sub: !!linkHome });
  }
  for (const it of items) it.current = it.current || it.key === active;
  if (session && portal) {
    const c = portal.counts;
    const states = { home: String(c.questionnaires), issues: c.issuesWaiting ? `${c.issuesWaiting} to answer` : c.issues ? String(c.issues) : 'None', conditions: c.conditionsOpen ? `${c.conditionsOpen} open` : c.conditions ? String(c.conditions) : 'None', files: String(c.files), people: String(c.people) };
    for (const it of items) { it.state = states[it.key]; it.count = null; }
  }
  return {
    brand: brandShades(firm && firm.colour),
    firm: { name: (firm && firm.name) || '', logo: (firm && firm.logo) || null,
      logoOnDark: firm && firm.logoOnDark !== undefined ? !!firm.logoOnDark : !!(firm && firm.logo && require('./logo-tone').dataUriReadsOnDark(firm.logo)) },
    orgName: !session ? '' : tp ? tp.name : orgs.length === 1 ? orgs[0] : orgs.length ? orgs.join(', ') : '',
    items,
    portalMenu: !!(session && portal),
    reviewer: reviewer && reviewer.email ? reviewer : null,
    me: session && person ? { name: person.name } : session ? { name: session.people[0] ? session.people[0].name : session.email } : null,
    signOutAft: session ? require('./vendor-answers').formToken(`home:${session.tokenHash}`) : null,
    linkHome,
    top: await topBrand(db, { session, workspaceId }),
    group: review && review.group ? review.group : 'This review',
  };
}

async function filesData(db, session) {
  const vendorAnswers = require('./vendor-answers');
  const out = [];
  for (const person of session.people) {
    const rows = await db.prepare(`SELECT * FROM (SELECT DISTINCT ON (a.id) a.id, a.type, a.created_at, q.id AS questionnaire_id, q.kind AS q_kind, q.status AS q_status
      FROM tp_assessments a JOIN tp_questionnaires q ON q.workspace_id = a.workspace_id AND q.assessment_id = a.id
      WHERE a.workspace_id = ? AND a.third_party_id = ? AND a.status <> 'cancelled' AND q.status <> 'draft'
      ORDER BY a.id, (q.kind = 'primary') DESC, q.id) x
      ORDER BY x.created_at DESC LIMIT 20`).all(person.workspace_id, person.third_party_id);
    const labelOf = await reviewLabels(db, rows);
    for (const r of rows) {
      const a = { assessmentId: Number(r.id), workspaceId: person.workspace_id, thirdPartyId: person.third_party_id, person };
      const key = await questionnaires.questionnaireKeyFor(db, a.workspaceId, a.assessmentId, Number(r.questionnaire_id));
      const ctx = key ? await vendorAnswers.linkContext(db, key) : null;
      const answering = !!(ctx && ctx.mode === 'answering');
      const files = await vendorAnswers.shelfRows(db, { workspaceId: person.workspace_id, assessmentId: Number(r.id), questionnaireId: Number(r.questionnaire_id) });
      out.push({
        id: Number(r.id), base: r.q_kind === 'extra' ? `/vendor/p/q/${Number(r.questionnaire_id)}` : `/vendor/p/a/${Number(r.id)}`,
        name: `${labelOf(r)} ${new Date(r.created_at).getUTCFullYear()}`, clientName: person.client_name,
        thirdPartyName: person.third_party_name, answering, tokenHash: answering ? ctx.tokenHash : null,
        files: files.map(f => ({ ...f, deletable: answering && f.deletable })),
      });
    }
  }
  return out;
}

async function reviewName(db, workspaceId, assessmentId) {
  const row = await db.prepare('SELECT id, type, created_at FROM tp_assessments WHERE workspace_id = ? AND id = ?').get(workspaceId, assessmentId);
  if (!row) return '';
  const labelOf = await reviewLabels(db, [row]);
  return `${labelOf(row)} ${new Date(row.created_at).getUTCFullYear()}`;
}

module.exports = { questionnaireFor, listWorkbook, topBrand, reviewName, contrast, reviewLabels, filesData, brandShades, frameFor, reviewStatus, assessmentFor, questionnaireKey, conditionsKey, conditionsDoneKey, canSubmit, firmBrand, homeData };
