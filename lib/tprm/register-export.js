'use strict';

const placement = require('./placement');
const labels = require('./labels');

const BOM = '﻿';
const RISKY_START = /^[=+\-@\t\r]/;

function cell(value) {
  let s = value == null ? '' : String(value);
  if (RISKY_START.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function csv(header, rows) {
  return BOM + [header, ...rows].map(r => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

function fileName(prefix, clientName, today) {
  const slug = String(clientName || 'client').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'client';
  return `${prefix}-${slug}-${today}.csv`;
}

const FIRM_HEADER = ['Name', 'Status', 'Criticality', 'Criticality from', 'Next review date', 'Due', 'Where it stands', 'Open findings',
  'Owner', 'Services'];
const FIRM_STATUS = Object.freeze({ in_use: 'In use', proposed: 'Not in use yet', exiting: 'Exiting', exited: 'Ended' });
const FIRM_SOURCE = Object.freeze({ assessed: 'Assessment', provisional_from_client_label: 'The client\'s label' });

async function firmRegister(db, actor, query = {}, deps = null) {
  const register = require('./register');
  const all = await register.listThirdParties(db, actor, { status: 'all' });
  const shown = await require('./client-page').register(deps || { db }, actor, query);
  const byId = new Map(all.rows.map(r => [Number(r.id), r]));
  const list = { ...all, rows: shown.allRows.map(r => byId.get(r.id)).filter(Boolean) };
  const approvals = await require('./decisions').approvals(db, actor.ws);
  const extras = await require('./register-hub').extras(db, actor.ws.id);
  const where = new Map(shown.allRows.map(r => [r.id, r.stage ? `${r.stageLabel}: ${r.step}` : r.stageLabel]));
  const ids = list.rows.map(r => Number(r.id));
  const services = ids.length ? await db.prepare(`SELECT third_party_id, description FROM tp_services
    WHERE workspace_id = ? AND third_party_id IN (${ids.map(() => '?').join(',')}) ORDER BY id`).all(actor.ws.id, ...ids) : [];
  const byParty = new Map();
  for (const s of services) {
    const k = Number(s.third_party_id);
    if (!byParty.has(k)) byParty.set(k, []);
    byParty.get(k).push(s);
  }
  const rows = list.rows.map(r => {
    const id = Number(r.id);
    const ap = approvals.get(id);
    const x = extras.get(id) || {};
    const own = byParty.get(id) || [];
    const due = r.status === 'in_use'
      ? labels.due({ nextDueDate: r.next_due_date, lastAssessmentDate: r.last_assessment_date, inProgress: !!(ap && ap.openAssessment), today: list.today })
      : null;
    return [
      r.name, r.status === 'exiting' ? labels.approval('exiting', r.exit_date) : FIRM_STATUS[r.status] || r.status,
      r.current_tier ? placement.TIER_LABELS[r.current_tier] : 'Not set',
      r.tier_source ? FIRM_SOURCE[r.tier_source] || '' : '',
      r.next_due_date || '', due ? due.label : '',
      where.get(id) || '',
      Number(x.open_findings) || 0,
      x.owner_name || '',
      own.map(s => s.description).filter(Boolean).join('; '),
    ];
  });
  return { header: FIRM_HEADER, rows, today: list.today };
}

const CLIENT_HEADER = ['Third party', 'Service type', 'Criticality', 'Where it stands', 'Decision', 'Risk that remains', 'Open findings', 'Conditions done', 'Next review', 'Owner'];

async function clientRegister(db, ws, query = {}, user = null) {
  const cv = require('./client-view');
  const home = await cv.home(db, ws, query, user);
  const stages = cv.boardLabels(home.firmName);
  const rows = home.allRows.map(r => {
    const ap = r.approval || {};
    const rec = r.recommendation;
    const due = r.status === 'in_use' ? labels.due({ nextDueDate: r.next_due_date, lastAssessmentDate: r.last_assessment_date, inProgress: !!ap.openAssessment, today: home.today }) : null;
    const exiting = r.status === 'exiting';
    const reviewing = ['scoping', 'supplier', 'firm_review', 'decision'].includes(r.board);
    const where = exiting ? r.stage.label + (reviewing ? ` · ${stages[r.board]}` : '') : r.board ? stages[r.board] : 'Ended';
    const decision = [ap.pending ? ap.pendingLabel : exiting ? null : ap.label, ap.conditions && !ap.pending && ap.conditions.state !== 'met' ? ap.conditions.label : null].filter(Boolean).join('. ');
    return [
      r.name, r.category || '',
      r.current_tier ? placement.TIER_LABELS[r.current_tier] + (r.tier_source === 'provisional_from_client_label' ? ' (provisional)' : '') : '',
      where, decision,
      rec && rec.residual_rating ? placement.TIER_LABELS[rec.residual_rating] || rec.residual_rating : '',
      rec ? Number(rec.open_findings) || 0 : '',
      rec && rec.conditions ? `${rec.conditions_done} of ${rec.conditions}` : '',
      due && due.label && !['in_progress', 'not_assessed'].includes(due.key) ? due.label : '',
      r.owner_name || '',
    ];
  });
  return { header: CLIENT_HEADER, rows, today: home.today };
}

module.exports = { cell, csv, fileName, firmRegister, clientRegister };
