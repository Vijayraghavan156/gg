'use strict';

const crypto = require('node:crypto');
const own = require('./own-emails');
const sendTime = require('./send-time');

const msg = () => require('./messages');
const rules = () => require('./email-rules');

const DAY = 24 * 3600 * 1000;
const LATE_DAYS = 2;
const EXAMPLE_LINK = '/vendor/q/example-link-for-preview';
const PORTAL = ws => `/workspaces/${Number(ws)}/client-portal/third-party-risk`;
const toKey = email => crypto.createHash('sha256').update(String(email || '').toLowerCase()).digest('hex').slice(0, 16);
const ymdPlus = (ymd, n) => new Date(Date.parse(`${String(ymd).slice(0, 10)}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(`${String(b).slice(0, 10)}T00:00:00Z`) - Date.parse(`${String(a).slice(0, 10)}T00:00:00Z`)) / DAY);

const ZONE = 'w.timezone AS ws_tz, (SELECT f.timezone FROM firms f WHERE f.id = w.firm_id) AS firm_tz';
const tpIdOf = b => Number(b.a ? b.a.third_party_id : b.tp.id);

async function subjectBase(db, workspaceId, thirdPartyId, assessmentId = null) {
  const M = msg();
  let aid = assessmentId ? Number(assessmentId) : null;
  if (!aid && thirdPartyId) {
    const a = await db.prepare(`SELECT id FROM tp_assessments WHERE workspace_id = ? AND third_party_id = ? AND status <> 'cancelled' ORDER BY id DESC LIMIT 1`).get(workspaceId, thirdPartyId);
    aid = a ? Number(a.id) : null;
  }
  const b = aid ? await M.base(db, workspaceId, aid) : thirdPartyId ? await M.partyBase(db, workspaceId, thirdPartyId) : null;
  if (!b) return null;
  if (thirdPartyId && tpIdOf(b) !== Number(thirdPartyId)) return null;
  return b;
}

async function linkFor(db, b, linkId = null, questionnaireId = null) {
  if (!b || !b.a) return null;
  const where = linkId ? 'v.id = ?' : questionnaireId ? 'v.questionnaire_id = ?' : "v.status = 'active' AND v.expires_at > now()";
  return await db.prepare(`SELECT v.*, q.vendor_question_count, q.kind AS q_kind, q.template AS q_template, q.status AS q_status FROM tp_vendor_requests v
    JOIN tp_questionnaires q ON q.workspace_id = v.workspace_id AND q.id = v.questionnaire_id
    WHERE v.workspace_id = ? AND v.assessment_id = ? AND ${where}
    ORDER BY (v.status = 'active') DESC, (q.kind = 'primary') DESC, v.created_at DESC, v.id DESC LIMIT 1`).get(b.ws.id, b.a.id, ...(linkId ? [Number(linkId)] : questionnaireId ? [Number(questionnaireId)] : []));
}

async function settingsOf(db, workspaceId) {
  return await db.prepare('SELECT enabled, vendor_reminders FROM tp_client_settings WHERE workspace_id = ?').get(workspaceId) || null;
}

async function clientLinks(db, b) {
  const M = msg();
  const out = { todo: M.abs(`${PORTAL(b.ws.id)}/needs-you`), supplier_page: M.abs(`${PORTAL(b.ws.id)}/third-parties/${tpIdOf(b)}`) };
  if (b.a) {
    const rec = await db.prepare(`SELECT id FROM tp_recommendations WHERE workspace_id = ? AND assessment_id = ? AND status = 'issued' ORDER BY version DESC LIMIT 1`).get(b.ws.id, b.a.id);
    if (rec) {
      out.recommendation = M.abs(M.portalRecPath(b, rec.id));
      out.report = M.abs(`${M.portalRecPath(b, rec.id)}/report.pdf`);
    }
  }
  return out;
}

async function recipients(db, b, cfg, { link = null, preview = false, now = new Date() } = {}) {
  const M = msg();
  const R = rules();
  const out = [];
  const notes = [];
  const seen = new Set();
  const add = r => {
    const k = String(r.to.email).toLowerCase();
    if (seen.has(k)) return;
    seen.add(k);
    out.push(r);
  };
  const exampleUrl = M.abs(EXAMPLE_LINK);
  const portal = M.signInUrl();
  const openLink = link && link.status === 'active' && new Date(link.expires_at) > now ? link : null;
  if (cfg.to.contact) {
    const who = link ? await M.addressee(db, b, link, now, { fallback: cfg.fallback }) : null;
    if (who && who.to && who.to.email) {
      const personal = !who.signIn && !!who.url;
      add({ key: 'contact', role: 'third_party', group: 'supplier', label: who.signIn ? 'The supplier\'s main contact, standing in for the questionnaire contact' : own.TO_LABELS.contact,
        to: who.to, signIn: who.signIn, sealed: preview ? null : who.sealed, personal,
        links: { questionnaire: who.url ? (preview && personal ? exampleUrl : who.url) : null, portal } });
    } else notes.push(link ? 'The questionnaire contact was removed and the supplier has no main contact, so they are skipped.' : 'There is no questionnaire link for this third party, so the questionnaire contact is skipped.');
  }
  if (cfg.to.main) {
    const m = await M.mainContact(db, b.ws.id, tpIdOf(b));
    if (m && m.email) add({ key: 'main', role: 'third_party', group: 'supplier', label: own.TO_LABELS.main, to: { name: m.name || '', email: m.email }, signIn: true, sealed: null, personal: false, links: { questionnaire: openLink ? portal : null, portal } });
    else notes.push('The supplier has no main contact, so that part is skipped.');
  }
  const client = (cfg.to.owner || cfg.to.sponsor) ? await clientLinks(db, b) : null;
  if (cfg.to.owner) {
    const u = b.a ? await M.userRow(db, b.a.client_decision_owner_id) : null;
    if (M.reachable(u)) add({ key: `u${u.id}`, role: 'client', group: 'client', label: own.TO_LABELS.owner, to: u, signIn: false, personal: false, links: client });
    else notes.push(b.a && b.a.client_decision_owner_id ? 'The client\'s decision owner turned emails off or cannot be emailed, so they are skipped.' : 'No decision owner is named, so that part is skipped.');
  }
  if (cfg.to.sponsor) {
    const t = await db.prepare('SELECT client_owner_user_id FROM tp_third_parties WHERE workspace_id = ? AND id = ?').get(b.ws.id, tpIdOf(b));
    const u = t ? await M.userRow(db, t.client_owner_user_id) : null;
    if (M.reachable(u)) add({ key: `u${u.id}`, role: 'client', group: 'client', label: own.TO_LABELS.sponsor, to: u, signIn: false, personal: false, links: client });
    else notes.push('No one at the client owns this third party who can be emailed, so that part is skipped.');
  }
  if (cfg.to.lead === 'to') {
    const u = await R.leadOf(db, b);
    if (M.reachable(u)) add({ key: `u${u.id}`, role: 'consultant', group: 'team', label: own.TO_LABELS.lead, to: u, signIn: false, personal: false, links: { firm_page: M.abs(`/tprm/clients/${b.ws.id}/third-parties/${tpIdOf(b)}`) } });
    else notes.push('There is no review lead who can be emailed, so that part is skipped.');
  }
  return { list: out, notes };
}

const ITEM_DATA_KEYS = ['triggerDay', 'position', 'conditionText', 'dueDay', 'ownerLabel', 'documentTitle', 'documentKind', 'expiresDay', 'serviceName', 'contractEndDay', 'outcomeLabel'];

async function commonData(db, b, cfg, { link = null, data = {} } = {}) {
  const M = msg();
  const R = rules();
  const lead = await R.leadOf(db, b);
  const tp = await db.prepare('SELECT current_tier, next_due_date::text AS next_due_date FROM tp_third_parties WHERE workspace_id = ? AND id = ?').get(b.ws.id, tpIdOf(b)) || {};
  const tier = (b.a && b.a.final_tier) || tp.current_tier || '';
  const d = {
    firmName: b.firmName, clientName: b.clientName, thirdPartyName: b.a ? b.a.third_party_name : b.tp.name,
    contact: lead ? { name: lead.name || '', email: lead.email } : null, leadName: lead ? lead.name || '' : '',
    criticalityLabel: R.TIERS[tier] && tier !== 'none' ? R.TIERS[tier] : '', reviewDay: tp.next_due_date ? b.f.day(tp.next_due_date) : '',
  };
  for (const k of ITEM_DATA_KEYS) if (data[k] != null) d[k] = data[k];
  if (link) {
    d.until = b.f.day(link.expires_at);
    d.sentDay = b.f.day(link.emailed_at || link.created_at);
    d.questionnaireId = link.questionnaire_id;
    Object.assign(d, M.titleData(link));
    if (own.fieldNames(cfg).includes('progress')) Object.assign(d, await M.answeredCount(db, b.ws.id, link.questionnaire_id, link.vendor_question_count));
  }
  return d;
}

function buttonUrl(cfg, links) {
  const w = cfg.wording || {};
  if (!w.buttonOn) return null;
  if (w.buttonLink === 'url') return w.buttonUrl || null;
  return (links || {})[w.buttonLink] || null;
}

function recipientData(item, common, r) {
  const used = own.linksUsed(item.cfg);
  const links = r.links || {};
  return {
    ...common, toName: r.to.name || '', links, signIn: !!r.signIn, url: buttonUrl(item.cfg, links),
    personalUsed: !!(r.personal && used.has('questionnaire') && links.questionnaire),
  };
}

function perItem(item, r) {
  return { ...item, rule: { ...item.rule, group: r.group }, cfg: { ...item.cfg, copies: { lead: false, owner: false, sponsor: false, addresses: [] } } };
}

async function sentRecently(db, b, kind, itemKey, key, now) {
  const chain = b.a ? ['assessment', b.a.id] : ['third_party', b.tp.id];
  return !!(await db.prepare(`SELECT 1 FROM tp_events WHERE workspace_id = ? AND chain_type = ? AND chain_id = ? AND action = 'message.sent'
    AND after_state->>'kind' = ? AND after_state->>'own_item' = ? AND after_state->>'to_key' = ? AND created_at > ?::timestamptz LIMIT 1`)
    .get(b.ws.id, chain[0], chain[1], kind, itemKey, key, new Date(now.getTime() - DAY).toISOString()));
}

async function blocked(db, item, b) {
  const M = msg();
  if (!item.cfg.enabled) return 'it is turned off';
  const cs = await settingsOf(db, b.ws.id);
  if (!cs || !cs.enabled) return 'third-party risk is switched off for this client';
  if (await M.supplierExited(db, b)) return M.EXITED_REASON;
  const fail = await rules().failing(db, b, item.cfg.conditions);
  if (fail) return `this third party does not meet "${rules().conditionText(fail, await rules().conditionOptions(db, b.ws.firm_id))}"`;
  return null;
}

async function sendFor(db, given, b, { prefix, itemKey, link = null, data = {}, now = new Date(), dated = false, hand = false, senderId = null, actorId = null }) {
  const M = msg();
  const item = rules().withClient(given, b.ws.id);
  const why = await blocked(db, item, b);
  if (why) return { sent: 0, reason: why };
  const cs = await settingsOf(db, b.ws.id);
  const { list, notes } = await recipients(db, b, item.cfg, { link, now });
  const people = list.filter(r => hand || r.group !== 'supplier' || cs.vendor_reminders);
  if (!people.length) return { sent: 0, reason: list.length ? 'the client has switched emails to its suppliers off' : 'nobody can be reached', notes };
  const common = await commonData(db, b, item.cfg, { link, data });
  let sent = 0;
  let first = null;
  const done = [];
  for (const r of people) {
    const key = toKey(r.to.email);
    if (dated && await sentRecently(db, b, item.kind, itemKey, key, now)) { done.push({ to: r.to, skipped: 'today' }); continue; }
    const res = await M.deliver(db, b, {
      kind: item.kind, key: `${prefix}:${r.key === 'contact' || r.key === 'main' ? `${r.key}:${key}` : r.key}`, role: r.role, to: r.to,
      data: recipientData(item, common, r), redactions: M.redactionsOf(r.sealed), item: perItem(item, r), senderId, actorId, retryFailed: hand,
      extra: { email_name: item.cfg.name, own_item: itemKey, to_key: key },
    });
    done.push({ to: r.to, result: res });
    if (res && res.ok) { sent += 1; if (!first) first = { r, data: recipientData(item, common, r) }; }
  }
  if (first && (item.cfg.copies.lead || (item.cfg.copies.addresses || []).length)) {
    const mains = new Set(list.map(r => String(r.to.email).toLowerCase()));
    const lead = item.cfg.copies.lead ? await rules().leadOf(db, b) : null;
    const copies = { ...item.cfg.copies, lead: !!(lead && !mains.has(String(lead.email).toLowerCase())), addresses: (item.cfg.copies.addresses || []).filter(a => !mains.has(String(a).toLowerCase())) };
    const copyKey = dated ? `${item.kind}:${itemKey}:copies:${await todayOf(db, now)}` : prefix;
    await M.sendCopies(db, b, { ...item, cfg: { ...item.cfg, copies } }, { kind: item.kind, key: copyKey, to: first.r.to, data: first.data, redactions: [] }).catch(err => console.error('[tprm.own.copies]', err && err.message));
  }
  return { sent, done, notes };
}

async function todayOf(db, now) {
  return (await db.prepare('SELECT (?::timestamptz)::date::text AS d').get(now.toISOString())).d;
}

const DATE_SQL = {
  link_sent: { expr: 'COALESCE(v.emailed_at, v.created_at)::date', open: true },
  link_ends: { expr: 'v.expires_at::date', open: false },
};

async function itemsFor(db, item, lo, hi, nowIso) {
  const t = item.cfg.trigger;
  const firmId = Number(item.meta.firm_id);
  if (t.date === 'link_sent' || t.date === 'link_ends') {
    const s = DATE_SQL[t.date];
    const mustBeOpen = s.open || t.when === 'before';
    return (await db.prepare(`SELECT v.id AS item_id, v.workspace_id, a.third_party_id, v.assessment_id, ${s.expr}::text AS item_date, v.last_opened_at, ${ZONE}
      FROM tp_vendor_requests v JOIN tp_questionnaires q ON q.workspace_id = v.workspace_id AND q.id = v.questionnaire_id
      JOIN tp_assessments a ON a.workspace_id = v.workspace_id AND a.id = v.assessment_id
      JOIN tp_third_parties t ON t.workspace_id = a.workspace_id AND t.id = a.third_party_id AND t.status <> 'exited'
      JOIN workspaces w ON w.id = v.workspace_id JOIN tp_client_settings cs ON cs.workspace_id = v.workspace_id AND cs.enabled
      WHERE w.firm_id = ? AND v.status = 'active' AND q.status IN ('sent', 'in_progress')
        AND (a.status NOT IN ('completed', 'cancelled') OR (q.kind = 'extra' AND a.status <> 'cancelled'))
        AND (NOT ?::boolean OR v.expires_at > ?::timestamptz)
        AND ${s.expr} BETWEEN ?::date AND ?::date ORDER BY v.id`).all(firmId, mustBeOpen, nowIso, lo, hi)).map(r => ({ ...r, key: `link:${r.item_id}`, linkId: r.item_id }));
  }
  if (t.date === 'condition_due') {
    return (await db.prepare(`SELECT c.id AS item_id, c.workspace_id, a.third_party_id, a.id AS assessment_id, c.due_date::text AS item_date, c.position, c.description, c.owner, ${ZONE}
      FROM tp_conditions c JOIN tp_recommendations r ON r.workspace_id = c.workspace_id AND r.id = c.recommendation_id
      JOIN tp_assessments a ON a.workspace_id = r.workspace_id AND a.id = r.assessment_id
      JOIN tp_third_parties t ON t.workspace_id = a.workspace_id AND t.id = a.third_party_id AND t.status <> 'exited'
      JOIN workspaces w ON w.id = c.workspace_id JOIN tp_client_settings cs ON cs.workspace_id = c.workspace_id AND cs.enabled
      WHERE w.firm_id = ? AND c.status IN ('open', 'changes_requested') AND r.status = 'issued' AND a.status = 'completed' AND c.due_date IS NOT NULL
        AND c.due_date BETWEEN ?::date AND ?::date ORDER BY c.id`).all(firmId, lo, hi)).map(r => ({ ...r, key: `condition:${r.item_id}` }));
  }
  if (t.date === 'document_expires') {
    return (await db.prepare(`SELECT d.id AS item_id, d.workspace_id, d.third_party_id, NULL::bigint AS assessment_id, d.expires_on::text AS item_date, d.title, d.kind, ${ZONE}
      FROM tp_party_documents d JOIN tp_third_parties t ON t.workspace_id = d.workspace_id AND t.id = d.third_party_id AND t.status <> 'exited'
      JOIN workspaces w ON w.id = d.workspace_id JOIN tp_client_settings cs ON cs.workspace_id = d.workspace_id AND cs.enabled
      WHERE w.firm_id = ? AND d.deleted_at IS NULL AND d.expires_on IS NOT NULL AND d.expires_on BETWEEN ?::date AND ?::date
        AND NOT (d.kind IN ('iso27001_certificate', 'soc2_report') AND EXISTS (SELECT 1 FROM tp_party_documents n WHERE n.workspace_id = d.workspace_id
          AND n.third_party_id = d.third_party_id AND n.kind = d.kind AND n.deleted_at IS NULL AND n.id <> d.id AND n.expires_on > d.expires_on))
      ORDER BY d.id`).all(firmId, lo, hi)).map(r => ({ ...r, key: `document:${r.item_id}` }));
  }
  if (t.date === 'contract_end') {
    return (await db.prepare(`SELECT s.id AS item_id, s.workspace_id, s.third_party_id, NULL::bigint AS assessment_id, s.contract_end::text AS item_date, s.description, ${ZONE}
      FROM tp_services s JOIN tp_third_parties t ON t.workspace_id = s.workspace_id AND t.id = s.third_party_id AND t.status <> 'exited'
      JOIN workspaces w ON w.id = s.workspace_id JOIN tp_client_settings cs ON cs.workspace_id = s.workspace_id AND cs.enabled
      WHERE w.firm_id = ? AND s.contract_end IS NOT NULL AND s.contract_end BETWEEN ?::date AND ?::date ORDER BY s.id`).all(firmId, lo, hi)).map(r => ({ ...r, key: `service:${r.item_id}` }));
  }
  if (t.date === 'review_due') {
    return (await db.prepare(`SELECT t.id AS item_id, t.workspace_id, t.id AS third_party_id, NULL::bigint AS assessment_id, t.next_due_date::text AS item_date, ${ZONE}
      FROM tp_third_parties t JOIN workspaces w ON w.id = t.workspace_id JOIN tp_client_settings cs ON cs.workspace_id = t.workspace_id AND cs.enabled
      WHERE w.firm_id = ? AND t.status <> 'exited' AND t.next_due_date IS NOT NULL AND t.next_due_date BETWEEN ?::date AND ?::date ORDER BY t.id`).all(firmId, lo, hi))
      .map(r => ({ ...r, key: `party:${r.item_id}` }));
  }
  return [];
}

function itemData(b, cfg, row) {
  const day = x => (x ? b.f.day(x) : '');
  const out = { triggerDay: day(row.item_date) };
  if (cfg.trigger.date === 'condition_due') {
    Object.assign(out, { position: row.position, conditionText: row.description, dueDay: day(row.item_date), ownerLabel: row.owner === 'vendor' ? 'The supplier' : row.owner === 'client' ? b.clientName : 'Your firm' });
  }
  if (cfg.trigger.date === 'document_expires') Object.assign(out, { documentTitle: row.title, documentKind: require('./party-documents').KIND_LABELS[row.kind] || 'document', expiresDay: day(row.item_date) });
  if (cfg.trigger.date === 'contract_end') Object.assign(out, { serviceName: row.description || '', contractEndDay: day(row.item_date) });
  return out;
}

function occurrenceOn(cfg, triggerDay, today) {
  const since = daysBetween(triggerDay, today);
  if (since < 0) return null;
  const every = cfg.repeat.times > 1 ? cfg.repeat.every : 0;
  const n = every ? Math.min(cfg.repeat.times, 1 + Math.floor(since / every)) : 1;
  const late = since - (n - 1) * every;
  return late > LATE_DAYS ? null : n;
}

function occurrenceAt(cfg, triggerDay, today, now, zone) {
  const since = daysBetween(triggerDay, today);
  if (since < 0) return null;
  const every = cfg.repeat.times > 1 ? cfg.repeat.every : 0;
  const n = every ? Math.min(cfg.repeat.times, 1 + Math.floor(since / every)) : 1;
  const nominal = ymdPlus(triggerDay, (n - 1) * every);
  if (daysBetween(sendTime.goDay(nominal, cfg.sendAt.workdays), today) > LATE_DAYS) return null;
  return sendTime.ready(cfg.sendAt, nominal, now, zone) ? n : null;
}

async function dated(db, { now = new Date() } = {}) {
  let sent = 0;
  const today = await todayOf(db, now);
  for (const item of await own.enabledWith(db, { type: 'date' })) {
    const cfg = item.cfg;
    const t = cfg.trigger;
    if (!item.startsOn) continue;
    const offset = t.when === 'before' ? -t.days : t.days;
    const timed = !!cfg.sendAt;
    const span = (cfg.repeat.times > 1 ? (cfg.repeat.times - 1) * cfg.repeat.every : 0) + LATE_DAYS + (timed ? sendTime.slack(cfg.sendAt) + 1 : 0);
    const hi = ymdPlus(today, -offset + (timed ? 1 : 0));
    const lo = ymdPlus(hi, -span);
    const rows = await itemsFor(db, item, lo, hi, now.toISOString());
    for (const row of rows) {
      const trig = ymdPlus(row.item_date, offset);
      if (trig < item.startsOn) continue;
      const zone = timed ? sendTime.zoneOfRow(row) : null;
      const n = timed ? occurrenceAt(cfg, trig, sendTime.localToday(now, zone), now, zone) : occurrenceOn(cfg, trig, today);
      if (!n) continue;
      if (cfg.stop === 'opened' && row.last_opened_at) continue;
      const r = await msg().safely('own.dated', async () => {
        const b = await subjectBase(db, row.workspace_id, row.third_party_id, row.assessment_id);
        if (!b) return null;
        const link = row.linkId ? await linkFor(db, b, row.linkId) : await linkFor(db, b);
        return await sendFor(db, item, b, { prefix: `${item.kind}:${row.key}:${row.item_date}:${n}`, itemKey: row.key, link, data: itemData(b, cfg, row), now, dated: true });
      });
      if (r && r.sent) sent += r.sent;
    }
  }
  return sent;
}

async function eventContext(db, b, event, itemId) {
  const data = {};
  let link = null;
  const day = x => (x ? b.f.day(x) : '');
  if (['evidence_sent', 'condition_met', 'condition_waived'].includes(event)) {
    const c = await db.prepare('SELECT id, position, description, owner, due_date::text AS due_date FROM tp_conditions WHERE workspace_id = ? AND id = ?').get(b.ws.id, Number(itemId) || 0);
    if (c) Object.assign(data, { position: c.position, conditionText: c.description, dueDay: day(c.due_date), ownerLabel: c.owner === 'vendor' ? 'The supplier' : c.owner === 'client' ? b.clientName : 'Your firm' });
  }
  if (['recommendation_issued', 'client_decided'].includes(event) && b.a) {
    const r = event === 'client_decided'
      ? await db.prepare(`SELECT d.outcome FROM tp_client_decisions d WHERE d.workspace_id = ? AND d.id = ?`).get(b.ws.id, Number(itemId) || 0)
      : await db.prepare('SELECT outcome FROM tp_recommendations WHERE workspace_id = ? AND id = ?').get(b.ws.id, Number(itemId) || 0);
    if (r) data.outcomeLabel = require('./decisions').outcomeLabel(b.a.type, r.outcome) || '';
  }
  if (event === 'submitted') link = await linkFor(db, b, null, itemId);
  if (!link) link = await linkFor(db, b);
  return { data, link };
}

async function onEvent(db, event, { workspaceId, assessmentId = null, thirdPartyId = null, itemId = null }) {
  return await msg().safely(`own.${event}`, async () => {
    if (!own.EVENTS[event]) return 0;
    if (itemId == null && own.EVENTS[event].item !== 'party') return 0;
    const ws = await db.prepare('SELECT firm_id FROM workspaces WHERE id = ?').get(Number(workspaceId));
    if (!ws || !ws.firm_id) return 0;
    const items = await own.enabledWith(db, { type: 'event', event, firmId: Number(ws.firm_id) });
    if (!items.length) return 0;
    let tpId = thirdPartyId ? Number(thirdPartyId) : null;
    if (!tpId && assessmentId) {
      const a = await db.prepare('SELECT third_party_id FROM tp_assessments WHERE workspace_id = ? AND id = ?').get(Number(workspaceId), Number(assessmentId));
      tpId = a ? Number(a.third_party_id) : null;
    }
    const b = await subjectBase(db, Number(workspaceId), tpId, assessmentId);
    if (!b) return 0;
    const ctx = await eventContext(db, b, event, itemId);
    let sent = 0;
    const id = itemId == null ? tpIdOf(b) : Number(itemId);
    for (const item of items) {
      const r = await sendFor(db, item, b, { prefix: `${item.kind}:${event}:${id}`, itemKey: `${event}:${id}`, link: ctx.link, data: ctx.data });
      sent += (r && r.sent) || 0;
    }
    return sent;
  });
}

async function handChoices(db, firmId, b) {
  const out = [];
  for (const item of await own.enabledWith(db, { type: 'hand', firmId: Number(firmId) })) {
    const fail = await rules().failing(db, b, item.cfg.conditions);
    out.push({ item, id: item.id, name: item.cfg.name, who: own.whoText(item.cfg), blocked: fail ? `Not for this third party: it does not meet "${rules().conditionText(fail, await rules().conditionOptions(db, firmId))}".` : null });
  }
  return out;
}

async function handSend(db, { user, workspaceId, thirdPartyId, ownId, now = new Date() }) {
  const item = await own.load(db, user.firm_id, own.kindOf(ownId));
  if (!item || item.archived || item.cfg.trigger.type !== 'hand') return { sent: false, reason: 'this email is not one your firm sends by hand' };
  const b = await subjectBase(db, Number(workspaceId), Number(thirdPartyId));
  if (!b || Number(b.ws.firm_id) !== Number(user.firm_id)) return { sent: false, reason: 'the third party was not found' };
  const link = await linkFor(db, b);
  const day = await todayOf(db, now);
  const r = await sendFor(db, item, b, { prefix: `${item.kind}:hand:${tpIdOf(b)}:${day}`, itemKey: `hand:${tpIdOf(b)}`, link, hand: true, senderId: user.id, actorId: user.id });
  if (r.reason) return { sent: false, reason: r.reason };
  const okTo = (r.done || []).filter(x => x.result && x.result.ok).map(x => x.to.name || x.to.email);
  const already = (r.done || []).filter(x => x.result && x.result.skipped === 'already_sent').length;
  if (okTo.length) return { sent: true, to: okTo };
  if (already) return { sent: false, reason: 'it already went to them today' };
  const failed = (r.done || []).find(x => x.result && x.result.ok === false);
  return { sent: false, reason: failed ? 'the email could not be sent. Nothing was recorded as sent: try again' : 'nobody can be reached' };
}

async function exampleContext(db, b, cfg) {
  if (!b) return { data: {}, link: null };
  const t = cfg.trigger;
  const day = x => (x ? b.f.day(x) : '');
  if (t.type === 'event') return await eventContext(db, b, t.event, null);
  const link = await linkFor(db, b);
  if (t.type !== 'date') return { data: {}, link };
  const data = {};
  if (t.date === 'link_sent' && link) data.triggerDay = day(link.emailed_at || link.created_at);
  if (t.date === 'link_ends' && link) data.triggerDay = day(link.expires_at);
  if (t.date === 'condition_due' && b.a) {
    const c = await db.prepare(`SELECT c.position, c.description, c.owner, c.due_date::text AS due_date FROM tp_conditions c JOIN tp_recommendations r ON r.workspace_id = c.workspace_id AND r.id = c.recommendation_id
      WHERE c.workspace_id = ? AND r.assessment_id = ? AND c.due_date IS NOT NULL ORDER BY (c.status IN ('open', 'changes_requested')) DESC, c.due_date LIMIT 1`).get(b.ws.id, b.a.id);
    if (c) Object.assign(data, itemData(b, cfg, { ...c, item_date: c.due_date }));
  }
  if (t.date === 'document_expires') {
    const d = await db.prepare(`SELECT title, kind, expires_on::text AS item_date FROM tp_party_documents WHERE workspace_id = ? AND third_party_id = ? AND deleted_at IS NULL AND expires_on IS NOT NULL ORDER BY expires_on LIMIT 1`).get(b.ws.id, tpIdOf(b));
    if (d) Object.assign(data, itemData(b, cfg, d));
  }
  if (t.date === 'contract_end') {
    const s = await db.prepare(`SELECT description, contract_end::text AS item_date FROM tp_services WHERE workspace_id = ? AND third_party_id = ? AND contract_end IS NOT NULL ORDER BY contract_end LIMIT 1`).get(b.ws.id, tpIdOf(b));
    if (s) Object.assign(data, itemData(b, cfg, s));
  }
  if (t.date === 'review_due') {
    const r = await db.prepare('SELECT next_due_date::text AS d FROM tp_third_parties WHERE workspace_id = ? AND id = ?').get(b.ws.id, tpIdOf(b));
    if (r && r.d) data.triggerDay = day(r.d);
  }
  return { data, link };
}

module.exports = {
  EXAMPLE_LINK, LATE_DAYS, subjectBase, linkFor, recipients, commonData, recipientData, perItem, buttonUrl, sendFor, dated, onEvent, handChoices, handSend,
  exampleContext, clientLinks, itemsFor, occurrenceOn, occurrenceAt, blocked, toKey, settingsOf,
};
