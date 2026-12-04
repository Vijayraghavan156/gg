'use strict';

const access = require('./access');
const events = require('./events');
const placement = require('./placement');
const clientSettings = require('./client-settings');
const { todayFor } = require('../dates');

const { TprmError } = require('./errors');

const notFound = what => new TprmError(404, `This ${what} does not exist, or it is not available to your account.`);
const conflict = what => new TprmError(409,
  `Someone else changed this ${what} after you opened it. Nothing was saved: reload the page to see the latest version, then make your change again.`);

function requirePermission(actor, permission) {
  if (!actor || !actor.ws || !access.can(actor.user, actor.perms, permission)) {
    throw new TprmError(403, 'Your role does not allow this change.');
  }
}

function today(actor) {
  return todayFor(actor.ws);
}

const THIRD_PARTY_FIELDS = ['name', 'legal_name', 'registration_number', 'website', 'category', 'country',
  'primary_contact_name', 'primary_contact_email', 'status', 'client_label', 'last_assessment_date',
  'client_designated_critical', 'current_tier', 'tier_source', 'next_due_date', 'business_unit', 'service_volume', 'client_owner_user_id'];

const THIRD_PARTY_COLUMNS = `id, workspace_id, name, legal_name, registration_number, website, category, country,
  primary_contact_name, primary_contact_email, status, client_label,
  last_assessment_date::text AS last_assessment_date, current_tier, tier_source,
  next_due_date::text AS next_due_date, client_designated_critical, import_batch_id,
  business_unit, service_volume, client_owner_user_id, team_owner_id, exit_date::text AS exit_date, exit_reason,
  created_by, created_at, updated_at, row_version`;
const EXIT_REASON_MAX = 900;

const SERVICE_FIELDS = ['description', 'data_access', 'hosting_countries', 'contract_start', 'contract_end',
  'notice_period_days', 'annual_spend', 'spend_currency', 'sole_source'];

const SERVICE_COLUMNS = `id, workspace_id, third_party_id, description, data_access, hosting_countries,
  contract_start::text AS contract_start, contract_end::text AS contract_end, notice_period_days,
  annual_spend, spend_currency, sole_source, material, created_at, updated_at, row_version`;
const SPEND_SYMBOLS = Object.freeze({ '₹': 'INR', '£': 'GBP', '€': 'EUR', $: 'USD' });

async function defaultCurrency(db, firmId) {
  const row = firmId ? await db.prepare(`SELECT s.spend_currency FROM tp_services s JOIN workspaces w ON w.id = s.workspace_id
    WHERE w.firm_id = ? AND s.spend_currency IS NOT NULL ORDER BY s.updated_at DESC, s.id DESC LIMIT 1`).get(Number(firmId)) : null;
  return (row && row.spend_currency) || require('./format').DEFAULT_CURRENCY;
}

const pick = (row, fields) => Object.fromEntries(fields.map(f => [f, row[f] === undefined ? null : row[f]]));

function diff(before, after, fields) {
  const b = {};
  const a = {};
  for (const f of fields) {
    const x = before[f] === undefined ? null : before[f];
    const y = after[f] === undefined ? null : after[f];
    if (String(x) !== String(y)) { b[f] = x; a[f] = y; }
  }
  return { before: b, after: a, changed: Object.keys(a).length > 0 };
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function text(raw, { max, label, required = false }, errors) {
  const value = raw == null ? '' : String(raw).trim();
  if (!value) {
    if (required) errors.push(`${label} is required.`);
    return null;
  }
  if (value.length > max) errors.push(`${label} must be ${max} characters or fewer.`);
  return value;
}

function ymd(raw, label, errors, { notAfter } = {}) {
  const value = raw == null ? '' : String(raw).trim();
  if (!value) return null;
  if (!placement.isYmd(value)) { errors.push(`${label} must be a date written YYYY-MM-DD.`); return null; }
  if (notAfter && value > notAfter) errors.push(`${label} cannot be in the future.`);
  return value;
}

function parseStatus(raw) {
  const key = String(raw == null ? '' : raw).trim().toLowerCase().replace(/[\s-]+/g, '_');
  const alias = { not_in_use_yet: 'proposed', not_in_use: 'proposed', ended: 'exited' }[key];
  return alias || (placement.STATUSES.includes(key) ? key : null);
}

const checked = raw => raw === true || raw === '1' || raw === 'on' || raw === 'true' || raw === 'yes';

function ownerId(raw, errors) {
  const v = raw == null ? '' : String(raw).trim();
  if (!v) return null;
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 1) { errors.push('Choose the owner from the list.'); return null; }
  return n;
}

async function clientPeople(db, workspaceId) {
  return await db.prepare(`SELECT u.id, u.name, u.email, m.role FROM workspace_members m JOIN users u ON u.id = m.user_id
    WHERE m.workspace_id = ? AND u.user_type = 'client' AND COALESCE(u.active, 1) = 1 ORDER BY lower(u.name), u.id`).all(workspaceId);
}

async function assertClientOwner(db, workspaceId, userId) {
  if (userId == null) return;
  const ok = await db.prepare(`SELECT 1 FROM workspace_members m JOIN users u ON u.id = m.user_id
    WHERE m.workspace_id = ? AND m.user_id = ? AND u.user_type = 'client'`).get(workspaceId, userId);
  if (!ok) throw inputErrors(['Choose the owner from the people at the client.']);
}

function validateThirdParty(input, { today: todayYmd }) {
  const errors = [];
  const values = {
    name: text(input.name, { max: 200, label: 'Name', required: true }, errors),
    legal_name: text(input.legal_name, { max: 200, label: 'Legal name' }, errors),
    registration_number: text(input.registration_number, { max: 100, label: 'Registration number' }, errors),
    website: text(input.website, { max: 300, label: 'Website' }, errors),
    category: text(input.category, { max: 100, label: 'Category' }, errors),
    country: text(input.country, { max: 100, label: 'Country' }, errors),
    primary_contact_name: text(input.primary_contact_name, { max: 200, label: 'Primary contact' }, errors),
    primary_contact_email: text(input.primary_contact_email, { max: 200, label: 'Contact email' }, errors),
    client_label: text(input.client_label, { max: 100, label: "Client's criticality label" }, errors),
    last_assessment_date: ymd(input.last_assessment_date, 'Last assessment date', errors, { notAfter: todayYmd }),
    client_designated_critical: checked(input.client_designated_critical),
    business_unit: text(input.business_unit, { max: 100, label: 'Business unit' }, errors),
    service_volume: text(input.service_volume, { max: 200, label: 'Volume' }, errors),
    client_owner_user_id: ownerId(input.client_owner_user_id, errors),
  };
  if (values.primary_contact_email && !EMAIL.test(values.primary_contact_email)) errors.push('Contact email is not a valid email address.');
  const statusRaw = input.status == null ? '' : String(input.status).trim();
  values.status = parseStatus(statusRaw);
  if (!statusRaw) errors.push('Status is required.');
  else if (!values.status) errors.push('Status must be Proposed, In use or Exited.');
  return { values, errors };
}

function validateService(input) {
  const errors = [];
  const values = {
    description: text(input.description, { max: 2000, label: 'Service description', required: true }, errors),
    data_access: text(input.data_access, { max: 2000, label: 'Data access' }, errors),
    hosting_countries: text(input.hosting_countries, { max: 500, label: 'Hosting countries' }, errors),
    contract_start: ymd(input.contract_start, 'Contract start', errors),
    contract_end: ymd(input.contract_end, 'Contract end', errors),
    sole_source: checked(input.sole_source),
    notice_period_days: null,
    annual_spend: null,
    spend_currency: null,
  };
  if (values.contract_start && values.contract_end && values.contract_end < values.contract_start) {
    errors.push('Contract end cannot be before contract start.');
  }
  const notice = String(input.notice_period_days == null ? '' : input.notice_period_days).trim();
  if (notice) {
    if (!/^\d{1,4}$/.test(notice) || Number(notice) > 3650) errors.push('Notice period must be a whole number of days (0 to 3650).');
    else values.notice_period_days = Number(notice);
  }
  const { CURRENCIES } = require('./format');
  let spend = String(input.annual_spend == null ? '' : input.annual_spend).trim();
  let fromAmount = null;
  const code = spend.match(/^([A-Za-z]{3})\s*/);
  if (code && CURRENCIES.includes(code[1].toUpperCase())) { fromAmount = code[1].toUpperCase(); spend = spend.slice(code[0].length); }
  if (SPEND_SYMBOLS[spend.charAt(0)]) { fromAmount = SPEND_SYMBOLS[spend.charAt(0)]; spend = spend.slice(1); }
  spend = spend.replace(/[,\s]/g, '');
  const chosen = String(input.spend_currency == null ? '' : input.spend_currency).trim().toUpperCase();
  if (chosen && !CURRENCIES.includes(chosen)) errors.push('Choose the currency of the spend from the list.');
  if (spend) {
    if (!/^\d{1,14}(\.\d{1,2})?$/.test(spend)) errors.push('Annual spend must be a number (up to two decimals).');
    else {
      values.annual_spend = Number(spend);
      values.spend_currency = fromAmount || (CURRENCIES.includes(chosen) ? chosen : null);
    }
  }
  return { values, errors };
}

const FILTERS = {
  status: ['', 'all', ...placement.STATUSES],
  tier: ['', ...placement.TIERS, 'none'],
  due: ['', 'due', 'upcoming', 'not_due'],
};

function normaliseFilters(query = {}) {
  const out = {};
  for (const [key, allowed] of Object.entries(FILTERS)) {
    const value = String(query[key] == null ? '' : query[key]);
    out[key] = allowed.includes(value) ? value : '';
  }
  out.view = query.view === 'due' ? 'due' : 'all';
  out.q = String(query.q == null ? '' : query.q).replace(/\s+/g, ' ').trim().slice(0, 100);
  out.sort = SORTS[query.sort] ? String(query.sort) : '';
  out.dir = query.dir === 'desc' ? 'desc' : 'asc';
  return out;
}

const SORTS = Object.freeze({
  name: 'lower(t.name)',
  status: "CASE t.status WHEN 'proposed' THEN 1 WHEN 'in_use' THEN 2 ELSE 3 END",
  tier: "CASE t.current_tier WHEN 'critical' THEN 1 WHEN 'high' THEN 2 WHEN 'medium' THEN 3 WHEN 'low' THEN 4 ELSE 5 END",
  last_assessed: 't.last_assessment_date',
  next_due: 't.next_due_date',
  services: 'service_count',
});

const UPCOMING_DAYS = 90;
const DUE_SQL = `(t.status = 'in_use' AND (t.next_due_date IS NULL OR t.next_due_date <= ?::date)
  AND NOT EXISTS (SELECT 1 FROM tp_assessments oa WHERE oa.workspace_id = t.workspace_id AND oa.third_party_id = t.id AND oa.status NOT IN ('completed', 'cancelled')))`;

async function listThirdParties(db, actor, query = {}) {
  requirePermission(actor, 'tp.view');
  const filters = normaliseFilters(query);
  const now = today(actor);
  const where = ['t.workspace_id = ?'];
  const args = [actor.ws.id];
  const own = await require('./scope').filterFor(db, actor.user, 't');
  if (own.sql) { where.push(own.sql.replace(/^ AND /, '')); args.push(...own.params); }
  if (filters.view === 'due') { where.push(DUE_SQL); args.push(now); }
  if (!filters.status) where.push("t.status <> 'exited'");
  else if (filters.status !== 'all') { where.push('t.status = ?'); args.push(filters.status); }
  if (filters.tier === 'none') where.push('t.current_tier IS NULL');
  else if (filters.tier) { where.push('t.current_tier = ?'); args.push(filters.tier); }
  if (filters.q) {
    const { foldSql, likeFolded } = require('./text-fold');
    const like = likeFolded(filters.q);
    where.push(`(${['t.name', 't.legal_name', 't.category', 't.client_label'].map(c => `${foldSql(c)} LIKE ?`).join(' OR ')})`);
    args.push(like, like, like, like);
  }
  if (filters.due === 'due') { where.push(DUE_SQL); args.push(now); }
  else if (filters.due === 'upcoming') {
    where.push("t.status = 'in_use' AND t.next_due_date > ?::date AND t.next_due_date <= ?::date + ?::integer");
    args.push(now, now, UPCOMING_DAYS);
  } else if (filters.due === 'not_due') {
    where.push(`NOT ${DUE_SQL}`); args.push(now);
  }
  const order = filters.sort
    ? `${SORTS[filters.sort]} ${filters.dir === 'desc' ? 'DESC NULLS LAST' : 'ASC NULLS FIRST'}, lower(t.name), t.id`
    : filters.view === 'due'
      ? 't.next_due_date ASC NULLS FIRST, lower(t.name), t.id'
      : 'lower(t.name), t.id';
  const rows = await db.prepare(`SELECT ${THIRD_PARTY_COLUMNS},
      (SELECT COUNT(*) FROM tp_services s WHERE s.workspace_id = t.workspace_id AND s.third_party_id = t.id)::integer AS service_count
    FROM tp_third_parties t WHERE ${where.join(' AND ')} ORDER BY ${order}`).all(...args);
  const counts = await db.prepare(`SELECT COUNT(*)::integer AS total,
      COUNT(*) FILTER (WHERE ${DUE_SQL})::integer AS due,
      COUNT(*) FILTER (WHERE t.status = 'exited')::integer AS exited
    FROM tp_third_parties t WHERE t.workspace_id = ?${own.sql}`).get(now, actor.ws.id, ...own.params);
  return { rows: rows.map(r => ({ ...r, due: placement.isDue(r, now) })), filters, counts, today: now, upcomingDays: UPCOMING_DAYS };
}

async function getThirdParty(db, actor, id, { forUpdate = false } = {}) {
  requirePermission(actor, 'tp.view');
  const tpId = Number(id);
  if (!Number.isSafeInteger(tpId) || tpId < 1) throw notFound('third party');
  const row = await db.prepare(`SELECT ${THIRD_PARTY_COLUMNS} FROM tp_third_parties
    WHERE workspace_id = ? AND id = ?${forUpdate ? ' FOR UPDATE' : ''}`).get(actor.ws.id, tpId);
  if (!row) throw notFound('third party');
  if (actor.user && !(await require('./scope').canSee(db, actor.user, actor.ws.id, row.id))) throw notFound('third party');
  return row;
}

async function listServices(db, actor, thirdPartyId) {
  requirePermission(actor, 'tp.view');
  return await db.prepare(`SELECT ${SERVICE_COLUMNS} FROM tp_services
    WHERE workspace_id = ? AND third_party_id = ? ORDER BY id`).all(actor.ws.id, thirdPartyId);
}

async function getService(db, actor, thirdPartyId, serviceId, { forUpdate = false } = {}) {
  requirePermission(actor, 'tp.view');
  const sid = Number(serviceId);
  if (!Number.isSafeInteger(sid) || sid < 1) throw notFound('service');
  const row = await db.prepare(`SELECT ${SERVICE_COLUMNS} FROM tp_services
    WHERE workspace_id = ? AND third_party_id = ? AND id = ?${forUpdate ? ' FOR UPDATE' : ''}`).get(actor.ws.id, thirdPartyId, sid);
  if (!row) throw notFound('service');
  return row;
}

async function recentEvents(db, actor, thirdPartyId, limit = 20) {
  requirePermission(actor, 'tp.view');
  return await db.prepare(`SELECT e.id, e.chain_seq, e.action, e.before_state, e.after_state, e.created_at,
      u.name AS actor_name
    FROM tp_events e LEFT JOIN users u ON u.id = e.actor_user_id
    WHERE e.workspace_id = ? AND e.chain_type = 'third_party' AND e.chain_id = ?
    ORDER BY e.chain_seq DESC LIMIT ?`).all(actor.ws.id, thirdPartyId, limit);
}

async function sameNamed(db, workspaceId, name, exceptId = null) {
  if (!name) return [];
  return await db.prepare(`SELECT id, name, status FROM tp_third_parties
    WHERE workspace_id = ? AND lower(btrim(name)) = lower(btrim(?)) AND id IS DISTINCT FROM ?::bigint ORDER BY id`)
    .all(workspaceId, name, exceptId);
}

const PLACEMENT_INPUTS = ['status', 'client_label', 'last_assessment_date', 'client_designated_critical'];

async function placed(db, actor, values, existing = null, context = null) {
  const keep = existing ? { current_tier: existing.current_tier, tier_source: existing.tier_source, next_due_date: existing.next_due_date } : null;
  if (existing && existing.tier_source === 'assessed') return keep;
  if (existing && !context && PLACEMENT_INPUTS.every(k => (values[k] ?? null) === (existing[k] ?? null))) return keep;
  const settings = context ? context.settings : await clientSettings.get(db, actor.ws.id);
  const intervals = context ? context.intervals : (await clientSettings.intervals(db, actor.ws, settings)).effective;
  const p = placement.provisionalPlacement({
    status: values.status,
    clientLabel: values.client_label,
    lastAssessmentDate: values.last_assessment_date,
    designatedCritical: values.client_designated_critical,
    labelMap: settings.label_tier_map,
    intervals,
    today: today(actor),
  });
  let nextDue = p.nextDueDate;
  if (existing && existing.next_due_date && (!nextDue || nextDue > existing.next_due_date) && values.status === 'in_use'
      && await require('./reassessment').hasOpenTrigger(db, actor.ws.id, existing)) nextDue = existing.next_due_date;
  return { current_tier: p.tier, tier_source: p.tierSource, next_due_date: nextDue };
}

const ADD_FORM_WORDS = Object.freeze([
  [/^Name is required\.$/, 'Give their name.'],
  [/^Status is required\.$/, 'Say whether the client uses them yet.'],
  [/^Status must be .*$/, 'Choose Not in use yet or Already in use.'],
  [/^Service description is required\.$/, 'Say what they do.'],
  [/^Contract end cannot be before contract start\.$/, 'The contract cannot end before it starts.'],
  [/^Contact email is not a valid email address\.$/, 'Their email is not a valid email address.'],
  [/^Last assessment date cannot be in the future\.$/, 'The last assessed date cannot be in the future.'],
]);
const ADD_FORM_LABELS = Object.freeze([
  ['Service description', 'What they do'], ['Data access', 'Data they handle'], ['Hosting countries', 'Where it is hosted'],
  ['Contract start', 'Contract starts'], ['Contract end', 'Contract ends'], ['Country', 'Head office country'],
  ['Primary contact', 'Contact at the supplier'], ['Contact email', 'Their email'], ["Client's criticality label", "The client's own label"],
  ['Last assessment date', 'Last assessed'],
]);

function addFormMessage(message) {
  const text = String(message || '');
  for (const [pattern, words] of ADD_FORM_WORDS) if (pattern.test(text)) return words;
  for (const [from, to] of ADD_FORM_LABELS) if (text.startsWith(`${from} `)) return `${to}${text.slice(from.length)}`;
  return text;
}

function inputErrors(errors) {
  return new TprmError(400, errors.join(' '), { errors });
}

async function createThirdParty(db, actor, input, { confirmDuplicate = false, firstService = null } = {}) {
  requirePermission(actor, 'tp.manage');
  const { values, errors } = validateThirdParty(input, { today: today(actor) });
  const service = firstService ? validateService(firstService) : null;
  if (service) errors.push(...service.errors);
  if (errors.length) throw inputErrors(errors);
  const duplicates = await sameNamed(db, actor.ws.id, values.name);
  if (duplicates.length && !confirmDuplicate) return { needsConfirmation: true, duplicates, values };
  await assertClientOwner(db, actor.ws.id, values.client_owner_user_id);
  const outer = db.inTransaction;
  const made = await db.transaction(async () => {
    const tier = await placed(db, actor, values);
    const row = { ...values, ...tier };
    const info = await db.prepare(`INSERT INTO tp_third_parties
      (workspace_id, name, legal_name, registration_number, website, category, country,
       primary_contact_name, primary_contact_email, status, client_label, last_assessment_date,
       client_designated_critical, current_tier, tier_source, next_due_date, created_by, business_unit, service_volume, client_owner_user_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::date, ?, ?, ?, ?::date, ?, ?, ?, ?)`).run(
      actor.ws.id, row.name, row.legal_name, row.registration_number, row.website, row.category, row.country,
      row.primary_contact_name, row.primary_contact_email, row.status, row.client_label, row.last_assessment_date,
      row.client_designated_critical, row.current_tier, row.tier_source, row.next_due_date, actor.user.id,
      row.business_unit, row.service_volume, row.client_owner_user_id);
    const id = Number(info.lastInsertRowid);
    await events.appendEvent(db, {
      workspaceId: actor.ws.id, thirdPartyId: id, actorId: actor.user.id,
      action: 'third_party.created', after: pick(row, THIRD_PARTY_FIELDS),
    });
    const added = service ? await insertService(db, actor, id, service.values) : null;
    const contact = row.primary_contact_email ? await require('./vendor-people').firmAdd(db, actor, id,
      { name: row.primary_contact_name || row.primary_contact_email, email: row.primary_contact_email, role: 'main' }) : null;
    return { thirdParty: await getThirdParty(db, actor, id), service: added, contact, duplicates };
  })();
  if (!outer) await require('./own-email-send').onEvent(db, 'third_party_added', { workspaceId: actor.ws.id, thirdPartyId: Number(made.thirdParty.id) });
  return made;
}

async function updateThirdParty(db, actor, id, input, { confirmDuplicate = false } = {}) {
  requirePermission(actor, 'tp.manage');
  const rowVersion = Number(input.row_version);
  const { values, errors } = validateThirdParty(input, { today: today(actor) });
  if (errors.length) throw inputErrors(errors);
  await assertClientOwner(db, actor.ws.id, values.client_owner_user_id);
  return await db.transaction(async () => {
    const existing = await getThirdParty(db, actor, id, { forUpdate: true });
    if (!Number.isInteger(rowVersion) || rowVersion !== existing.row_version) throw conflict('third party');
    const duplicates = values.name.trim().toLowerCase() === existing.name.trim().toLowerCase()
      ? [] : await sameNamed(db, actor.ws.id, values.name, existing.id);
    if (duplicates.length && !confirmDuplicate) return { needsConfirmation: true, duplicates, values };
    const exiting = values.status === 'exited' && existing.status !== 'exited';
    const planningExit = values.status === 'exiting';
    const exit = exiting ? await exitDetails(db, actor, existing, input)
      : planningExit ? await planExitDetails(actor, existing, input)
      : values.status === 'exited' ? { exit_date: existing.exit_date, exit_reason: existing.exit_reason } : { exit_date: null, exit_reason: null };
    const row = { ...values, ...(await placed(db, actor, values, existing)), exit_date: exit.exit_date, exit_reason: exit.exit_reason };
    const change = diff(existing, row, [...THIRD_PARTY_FIELDS, 'exit_date', 'exit_reason']);
    if (!change.changed) return { thirdParty: existing, duplicates, unchanged: true };
    const res = await db.prepare(`UPDATE tp_third_parties SET
        name = ?, legal_name = ?, registration_number = ?, website = ?, category = ?, country = ?,
        primary_contact_name = ?, primary_contact_email = ?, status = ?, client_label = ?,
        last_assessment_date = ?::date, client_designated_critical = ?, current_tier = ?, tier_source = ?,
        next_due_date = ?::date, business_unit = ?, service_volume = ?, client_owner_user_id = ?, exit_date = ?::date, exit_reason = ?,
        updated_at = now(), row_version = row_version + 1
      WHERE workspace_id = ? AND id = ? AND row_version = ?`).run(
      row.name, row.legal_name, row.registration_number, row.website, row.category, row.country,
      row.primary_contact_name, row.primary_contact_email, row.status, row.client_label,
      row.last_assessment_date, row.client_designated_critical, row.current_tier, row.tier_source,
      row.next_due_date, row.business_unit, row.service_volume, row.client_owner_user_id, row.exit_date, row.exit_reason,
      actor.ws.id, existing.id, rowVersion);
    if (res.changes !== 1) throw conflict('third party');
    await events.appendEvent(db, {
      workspaceId: actor.ws.id, thirdPartyId: existing.id, actorId: actor.user.id,
      action: 'third_party.updated', before: change.before, after: change.after,
    });
    let cancelled = null;
    if (exiting && exit.open) {
      cancelled = await require('./assessments').cancel(db, actor, existing.id, exit.open.id,
        { reason: `The third party exited: ${exit.exit_reason}`, row_version: exit.open.row_version });
    }
    return { thirdParty: await getThirdParty(db, actor, existing.id), duplicates, cancelledAssessment: cancelled };
  })();
}

async function planExitDetails(actor, existing, input) {
  const errors = [];
  const rawDate = input.exit_date != null ? input.exit_date : existing.exit_date;
  const exitDate = ymd(rawDate, 'Planned exit date', errors, { notAfter: placement.addMonths(today(actor), 60) });
  const rawReason = input.exit_reason != null ? input.exit_reason : existing.exit_reason;
  const reason = text(rawReason, { max: EXIT_REASON_MAX, label: 'The reason for the exit' }, errors);
  if (errors.length) throw inputErrors(errors);
  return { exit_date: exitDate, exit_reason: reason };
}

async function exitDetails(db, actor, existing, input) {
  const errors = [];
  const exitDate = ymd(input.exit_date, 'Exit date', errors, { notAfter: placement.addMonths(today(actor), 60) });
  const reason = text(input.exit_reason, { max: EXIT_REASON_MAX, label: 'The reason for the exit' }, errors);
  if (!exitDate && !errors.length) errors.push('Give the exit date: the day the client stopped, or will stop, using this third party.');
  if (!reason) errors.push('Say why the client is leaving this third party.');
  if (errors.length) throw inputErrors(errors);
  const assessments = require('./assessments');
  const found = await assessments.openAssessment(db, actor.ws.id, existing.id);
  const open = found ? await db.prepare('SELECT id, status, row_version FROM tp_assessments WHERE workspace_id = ? AND id = ?').get(actor.ws.id, found.id) : null;
  if (open && !(await assessments.canCancel(db, actor, open))) {
    throw inputErrors(['Its open assessment has an issued recommendation waiting for the client\'s decision, so it cannot be cancelled. '
      + 'Ask the client to record the decision first, then mark the third party exited.']);
  }
  return { exit_date: exitDate, exit_reason: reason, open };
}

const CLIENT_DETAIL_FIELDS = ['client_owner_user_id', 'business_unit', 'service_volume'];

async function setClientDetails(db, ws, user, thirdPartyId, input = {}) {
  const errors = [];
  const values = {
    client_owner_user_id: ownerId(input.client_owner_user_id, errors),
    business_unit: text(input.business_unit, { max: 100, label: 'Business unit' }, errors),
    service_volume: text(input.service_volume, { max: 200, label: 'Volume' }, errors),
  };
  if (errors.length) throw inputErrors(errors);
  await assertClientOwner(db, ws.id, values.client_owner_user_id);
  const rowVersion = Number(input.row_version);
  return await db.transaction(async () => {
    const existing = await db.prepare(`SELECT ${THIRD_PARTY_COLUMNS} FROM tp_third_parties WHERE workspace_id = ? AND id = ? FOR UPDATE`)
      .get(ws.id, Number(thirdPartyId) || 0);
    if (!existing) throw new TprmError(404, 'This third party does not exist, or it is not available to your account.');
    if (!Number.isInteger(rowVersion) || rowVersion !== existing.row_version) throw conflict('third party');
    const change = diff(existing, values, CLIENT_DETAIL_FIELDS);
    if (!change.changed) return { unchanged: true, thirdPartyId: existing.id };
    await db.prepare(`UPDATE tp_third_parties SET client_owner_user_id = ?, business_unit = ?, service_volume = ?, updated_at = now(),
        row_version = row_version + 1 WHERE workspace_id = ? AND id = ?`).run(values.client_owner_user_id, values.business_unit, values.service_volume, ws.id, existing.id);
    await events.appendEvent(db, { workspaceId: ws.id, thirdPartyId: existing.id, actorId: user.id,
      action: 'third_party.client_details_changed', before: change.before, after: change.after });
    return { thirdPartyId: existing.id };
  })();
}

const PLACEMENT_FIELDS = ['current_tier', 'tier_source', 'next_due_date'];

async function recalculateProvisional(db, actor, { actorId = actor.user && actor.user.id } = {}) {
  if (!db.inTransaction) throw new Error('recalculateProvisional must run inside a transaction');
  const settings = await clientSettings.get(db, actor.ws.id);
  const context = { settings, intervals: (await clientSettings.intervals(db, actor.ws, settings)).effective };
  const rows = await db.prepare(`SELECT ${THIRD_PARTY_COLUMNS} FROM tp_third_parties
    WHERE workspace_id = ? AND (tier_source IS NULL OR tier_source = 'provisional_from_client_label')
    ORDER BY id FOR UPDATE`).all(actor.ws.id);
  let changed = 0;
  for (const existing of rows) {
    const next = await placed(db, actor, existing, existing, context);
    const change = diff(existing, next, PLACEMENT_FIELDS);
    if (!change.changed) continue;
    await db.prepare(`UPDATE tp_third_parties SET current_tier = ?, tier_source = ?, next_due_date = ?::date,
        updated_at = now(), row_version = row_version + 1
      WHERE workspace_id = ? AND id = ? AND tier_source IS NOT DISTINCT FROM ?`)
      .run(next.current_tier, next.tier_source, next.next_due_date, actor.ws.id, existing.id, existing.tier_source);
    await events.appendEvent(db, {
      workspaceId: actor.ws.id, thirdPartyId: existing.id, actorId,
      action: 'third_party.placement_recalculated',
      before: { ...change.before, reason: 'client_settings_changed' }, after: change.after,
    });
    changed += 1;
  }
  return changed;
}

async function withCurrency(db, actor, values) {
  if (values.annual_spend == null) return { ...values, spend_currency: null };
  return values.spend_currency ? values : { ...values, spend_currency: await defaultCurrency(db, actor.ws.firm_id) };
}

async function insertService(db, actor, thirdPartyId, raw, extra = {}) {
  if (!db.inTransaction) throw new Error('insertService must run inside a transaction');
  const values = await withCurrency(db, actor, raw);
  const info = await db.prepare(`INSERT INTO tp_services
    (workspace_id, third_party_id, description, data_access, hosting_countries, contract_start, contract_end,
     notice_period_days, annual_spend, spend_currency, sole_source, created_by)
    VALUES (?, ?, ?, ?, ?, ?::date, ?::date, ?, ?, ?, ?, ?)`).run(
    actor.ws.id, thirdPartyId, values.description, values.data_access, values.hosting_countries, values.contract_start,
    values.contract_end, values.notice_period_days, values.annual_spend, values.spend_currency, values.sole_source, actor.user.id);
  const serviceId = Number(info.lastInsertRowid);
  await events.appendEvent(db, {
    workspaceId: actor.ws.id, thirdPartyId, actorId: actor.user.id,
    action: 'service.added', after: { service_id: serviceId, ...pick(values, SERVICE_FIELDS), ...extra },
  });
  return await getService(db, actor, thirdPartyId, serviceId);
}

const sameServiceText = (a, b) => String(a || '').trim().replace(/\s+/g, ' ').toLowerCase() === String(b || '').trim().replace(/\s+/g, ' ').toLowerCase();
const sameService = (a, b) => sameServiceText(a.description, b.description)
  && (a.contract_start || null) === (b.contract_start || null) && (a.contract_end || null) === (b.contract_end || null);

async function fillServiceDates(db, actor, thirdPartyId, serviceId, dates, extra = {}) {
  if (!db.inTransaction) throw new Error('fillServiceDates must run inside a transaction');
  const existing = await getService(db, actor, thirdPartyId, serviceId, { forUpdate: true });
  const next = { ...existing };
  for (const f of ['contract_start', 'contract_end']) if (dates[f] && !existing[f]) next[f] = dates[f];
  if (next.contract_start && next.contract_end && next.contract_end < next.contract_start) return null;
  const change = diff(existing, next, ['contract_start', 'contract_end']);
  if (!change.changed) return null;
  await db.prepare(`UPDATE tp_services SET contract_start = ?::date, contract_end = ?::date, updated_at = now(), row_version = row_version + 1
    WHERE workspace_id = ? AND third_party_id = ? AND id = ?`).run(next.contract_start, next.contract_end, actor.ws.id, thirdPartyId, existing.id);
  await events.appendEvent(db, {
    workspaceId: actor.ws.id, thirdPartyId, actorId: actor.user.id,
    action: 'service.updated',
    before: { service_id: existing.id, description: existing.description, ...change.before },
    after: { service_id: existing.id, ...change.after, ...extra },
  });
  return await getService(db, actor, thirdPartyId, existing.id);
}

async function addService(db, actor, thirdPartyId, input) {
  requirePermission(actor, 'tp.manage');
  const { values, errors } = validateService(input);
  if (errors.length) throw inputErrors(errors);
  return await db.transaction(async () => {
    const tp = await getThirdParty(db, actor, thirdPartyId, { forUpdate: true });
    return await insertService(db, actor, tp.id, values);
  })();
}

async function updateService(db, actor, thirdPartyId, serviceId, input) {
  requirePermission(actor, 'tp.manage');
  const rowVersion = Number(input.row_version);
  const { values: raw, errors } = validateService(input);
  if (errors.length) throw inputErrors(errors);
  return await db.transaction(async () => {
    const tp = await getThirdParty(db, actor, thirdPartyId);
    const existing = await getService(db, actor, tp.id, serviceId, { forUpdate: true });
    if (!Number.isInteger(rowVersion) || rowVersion !== existing.row_version) throw conflict('service');
    if (!Object.prototype.hasOwnProperty.call(input, 'annual_spend')) {
      raw.annual_spend = existing.annual_spend;
      raw.spend_currency = existing.spend_currency || null;
    }
    const spendKept = existing.spend_currency == null && raw.annual_spend != null && existing.annual_spend != null
      && Number(raw.annual_spend) === Number(existing.annual_spend);
    const values = spendKept ? { ...raw, spend_currency: null } : await withCurrency(db, actor, raw);
    const change = diff(existing, values, SERVICE_FIELDS);
    if (!change.changed) return existing;
    const res = await db.prepare(`UPDATE tp_services SET description = ?, data_access = ?, hosting_countries = ?,
        contract_start = ?::date, contract_end = ?::date, notice_period_days = ?, annual_spend = ?, spend_currency = ?, sole_source = ?,
        updated_at = now(), row_version = row_version + 1
      WHERE workspace_id = ? AND third_party_id = ? AND id = ? AND row_version = ?`).run(
      values.description, values.data_access, values.hosting_countries, values.contract_start, values.contract_end,
      values.notice_period_days, values.annual_spend, values.spend_currency, values.sole_source, actor.ws.id, tp.id, existing.id, rowVersion);
    if (res.changes !== 1) throw conflict('service');
    await events.appendEvent(db, {
      workspaceId: actor.ws.id, thirdPartyId: tp.id, actorId: actor.user.id,
      action: 'service.updated', before: { service_id: existing.id, ...change.before }, after: { service_id: existing.id, ...change.after },
    });
    return await getService(db, actor, tp.id, existing.id);
  })();
}

async function removeService(db, actor, thirdPartyId, serviceId, input) {
  requirePermission(actor, 'tp.manage');
  const rowVersion = Number(input.row_version);
  return await db.transaction(async () => {
    const tp = await getThirdParty(db, actor, thirdPartyId);
    const existing = await getService(db, actor, tp.id, serviceId, { forUpdate: true });
    if (!Number.isInteger(rowVersion) || rowVersion !== existing.row_version) throw conflict('service');
    const res = await db.prepare('DELETE FROM tp_services WHERE workspace_id = ? AND third_party_id = ? AND id = ? AND row_version = ?')
      .run(actor.ws.id, tp.id, existing.id, rowVersion);
    if (res.changes !== 1) throw conflict('service');
    await events.appendEvent(db, {
      workspaceId: actor.ws.id, thirdPartyId: tp.id, actorId: actor.user.id,
      action: 'service.removed', before: { service_id: existing.id, ...pick(existing, SERVICE_FIELDS) },
    });
    await require('./exit-plans').syncThirdParty(db, actor, tp.id, 'service_removed');
    return existing;
  })();
}

async function completeExit(db, actor, id, input = {}) {
  requirePermission(actor, 'tp.manage');
  const rowVersion = Number(input.row_version);
  const endDate = today(actor);
  return await db.transaction(async () => {
    const existing = await getThirdParty(db, actor, id, { forUpdate: true });
    if (existing.status === 'exited') return { thirdParty: existing, unchanged: true };
    if (existing.status !== 'exiting') throw new TprmError(409, 'Only a third party that is exiting can be marked ended here.');
    if (input.row_version != null && input.row_version !== '' && (!Number.isInteger(rowVersion) || rowVersion !== existing.row_version)) {
      throw conflict('third party');
    }
    const reason = (input.reason && String(input.reason).trim().slice(0, EXIT_REASON_MAX))
      || existing.exit_reason || 'Exit completed.';
    const res = await db.prepare(`UPDATE tp_third_parties SET status = 'exited', next_due_date = NULL,
        exit_date = ?::date, exit_reason = ?, updated_at = now(), row_version = row_version + 1
      WHERE workspace_id = ? AND id = ? AND row_version = ?`)
      .run(endDate, reason, actor.ws.id, existing.id, existing.row_version);
    if (res.changes !== 1) throw conflict('third party');
    await events.appendEvent(db, {
      workspaceId: actor.ws.id, thirdPartyId: existing.id, actorId: actor.user.id,
      action: 'third_party.updated',
      before: { status: existing.status, exit_date: existing.exit_date, exit_reason: existing.exit_reason },
      after: { status: 'exited', exit_date: endDate, exit_reason: reason },
    });
    const assessments = require('./assessments');
    const found = await assessments.openAssessment(db, actor.ws.id, existing.id);
    if (found) {
      const open = await db.prepare('SELECT id, status, row_version FROM tp_assessments WHERE workspace_id = ? AND id = ?').get(actor.ws.id, found.id);
      if (open && await assessments.canCancel(db, actor, open)) {
        await assessments.cancel(db, actor, existing.id, open.id, { reason: `The third party exited: ${reason}`, row_version: open.row_version });
      }
    }
    return { thirdParty: await getThirdParty(db, actor, existing.id), unchanged: false };
  })();
}

async function completeDueExits(db, { now = new Date() } = {}) {
  const dates = require('../dates');
  const workspaces = await db.prepare(`SELECT DISTINCT w.id, w.client_name, w.firm_id, w.timezone
    FROM tp_third_parties t
    JOIN workspaces w ON w.id = t.workspace_id
    WHERE t.status = 'exiting' AND t.exit_date IS NOT NULL`).all();
  let ended = 0;
  for (const ws of workspaces) {
    const day = dates.ymdInZone(now, dates.workspaceTimeZone(ws));
    const due = await db.prepare(`SELECT id, status, exit_date::text AS exit_date, exit_reason, row_version
      FROM tp_third_parties WHERE workspace_id = ? AND status = 'exiting' AND exit_date IS NOT NULL AND exit_date <= ?::date`).all(ws.id, day);
    for (const row of due) {
      await db.transaction(async () => {
        const res = await db.prepare(`UPDATE tp_third_parties SET status = 'exited', next_due_date = NULL, updated_at = now(), row_version = row_version + 1
          WHERE workspace_id = ? AND id = ? AND status = 'exiting' AND row_version = ?`).run(ws.id, row.id, row.row_version);
        if (res.changes !== 1) return;
        await events.appendEvent(db, {
          workspaceId: ws.id, thirdPartyId: row.id, actorId: null,
          action: 'third_party.updated',
          before: { status: 'exiting', exit_date: row.exit_date },
          after: { status: 'exited', exit_date: row.exit_date, exit_reason: row.exit_reason || 'Planned exit date reached.' },
        });
        ended += 1;
      })();
    }
  }
  return ended;
}

function canDeleteOrMerge(actor, tp) {
  if (!actor || !actor.user || !tp || !access.can(actor.user, actor.perms, 'tp.manage')) return false;
  if (access.isManager(actor.user)) return true;
  if (tp.team_owner_id != null) return Number(tp.team_owner_id) === Number(actor.user.id);
  if (tp.created_by != null) return Number(tp.created_by) === Number(actor.user.id);
  return true;
}

async function hasAssessments(db, workspaceId, thirdPartyId) {
  const row = await db.prepare('SELECT COUNT(*)::integer AS c FROM tp_assessments WHERE workspace_id = ? AND third_party_id = ?')
    .get(workspaceId, thirdPartyId);
  return Number(row && row.c) > 0;
}

async function deleteThirdParty(db, actor, id, input = {}) {
  requirePermission(actor, 'tp.manage');
  const reason = (input.reason && String(input.reason).trim().slice(0, 1000)) || null;
  const rowVersion = input.row_version != null && input.row_version !== '' ? Number(input.row_version) : null;
  return await db.transaction(async () => {
    const existing = await getThirdParty(db, actor, id, { forUpdate: true });
    if (!canDeleteOrMerge(actor, existing)) {
      throw new TprmError(403, 'Only the lead or a manager can delete a third party.');
    }
    if (rowVersion != null && (!Number.isInteger(rowVersion) || rowVersion !== existing.row_version)) {
      throw conflict('third party');
    }
    if (await hasAssessments(db, actor.ws.id, existing.id)) {
      throw new TprmError(409, 'This third party already has a review started, so it cannot be deleted. Mark it exited or merge it instead.');
    }
    await events.appendEvent(db, {
      workspaceId: actor.ws.id, thirdPartyId: existing.id, actorId: actor.user.id,
      action: 'third_party.deleted',
      before: pick(existing, THIRD_PARTY_FIELDS),
      after: { deleted: true, name: existing.name, ...(reason ? { reason } : {}) },
    });
    await db.prepare("SELECT set_config('tprm.allow_third_party_delete', '1', true)").get();
    await db.prepare('DELETE FROM tp_trigger_events WHERE workspace_id = ? AND third_party_id = ?').run(actor.ws.id, existing.id);
    const res = await db.prepare('DELETE FROM tp_third_parties WHERE workspace_id = ? AND id = ?').run(actor.ws.id, existing.id);
    if (res.changes !== 1) throw conflict('third party');
    return { deleted: existing };
  })();
}

async function mergeThirdParties(db, actor, sourceId, targetId, input = {}) {
  requirePermission(actor, 'tp.manage');
  const srcNum = Number(sourceId);
  const dstNum = Number(targetId);
  if (!Number.isSafeInteger(srcNum) || srcNum < 1 || !Number.isSafeInteger(dstNum) || dstNum < 1) {
    throw inputErrors(['Choose the third party to merge into.']);
  }
  if (srcNum === dstNum) throw inputErrors(['Choose a different third party to merge into.']);
  const reason = (input.reason && String(input.reason).trim().slice(0, 1000)) || 'Merged duplicate record.';
  return await db.transaction(async () => {
    const firstId = Math.min(srcNum, dstNum);
    const secondId = Math.max(srcNum, dstNum);
    await getThirdParty(db, actor, firstId, { forUpdate: true });
    await getThirdParty(db, actor, secondId, { forUpdate: true });
    const source = await getThirdParty(db, actor, srcNum, { forUpdate: true });
    const target = await getThirdParty(db, actor, dstNum, { forUpdate: true });
    if (!canDeleteOrMerge(actor, source) && !canDeleteOrMerge(actor, target)) {
      throw new TprmError(403, 'Only the lead or a manager can merge third parties.');
    }
    if (await hasAssessments(db, actor.ws.id, source.id)) {
      throw new TprmError(409, 'This third party already has a review. Open the duplicate record and merge it into this one instead so the review history stays intact.');
    }

    const { labels } = await mergeFacts(db, actor, source, target);
    const services = await db.prepare(`SELECT id, third_party_id, description, contract_start::text AS contract_start, contract_end::text AS contract_end
      FROM tp_services WHERE workspace_id = ? AND third_party_id IN (?, ?) ORDER BY id`).all(actor.ws.id, target.id, source.id);
    const kept = services.filter(s => Number(s.third_party_id) === Number(target.id));
    const moveIds = [];
    let identical = 0;
    for (const s of services.filter(x => Number(x.third_party_id) === Number(source.id))) {
      if (kept.some(k => sameService(k, s))) { identical += 1; continue; }
      kept.push(s);
      moveIds.push(Number(s.id));
    }
    const moved = {
      services: moveIds.length ? (await db.prepare(`UPDATE tp_services SET third_party_id = ?, updated_at = now()
        WHERE workspace_id = ? AND third_party_id = ? AND id IN (${moveIds.map(() => '?').join(', ')})`)
        .run(target.id, actor.ws.id, source.id, ...moveIds)).changes : 0,
      identical_services: identical,
      documents: (await db.prepare('UPDATE tp_party_documents SET third_party_id = ?, updated_at = now() WHERE workspace_id = ? AND third_party_id = ?')
        .run(target.id, actor.ws.id, source.id)).changes,
      subprocessors: (await db.prepare('UPDATE tp_subprocessors SET third_party_id = ?, updated_at = now() WHERE workspace_id = ? AND third_party_id = ?')
        .run(target.id, actor.ws.id, source.id)).changes,
      triggers: (await db.prepare('UPDATE tp_trigger_events SET third_party_id = ? WHERE workspace_id = ? AND third_party_id = ?')
        .run(target.id, actor.ws.id, source.id)).changes,
      requests: (await db.prepare('UPDATE tp_client_requests SET third_party_id = ?, updated_at = now() WHERE workspace_id = ? AND third_party_id = ?')
        .run(target.id, actor.ws.id, source.id)).changes,
      people: 0,
    };

    const targetPeople = await db.prepare(`SELECT lower(email) AS email, role FROM tp_vendor_people
      WHERE workspace_id = ? AND third_party_id = ? AND status = 'active'`).all(actor.ws.id, target.id);
    const existingEmails = new Set(targetPeople.map(p => p.email));
    let targetHasMain = targetPeople.some(p => p.role === 'main');
    const sourcePeople = await db.prepare(`SELECT id, email, role FROM tp_vendor_people
      WHERE workspace_id = ? AND third_party_id = ? AND status = 'active' ORDER BY id`).all(actor.ws.id, source.id);
    for (const p of sourcePeople) {
      const key = String(p.email || '').toLowerCase();
      if (existingEmails.has(key)) continue;
      const newRole = p.role === 'main' && targetHasMain ? 'colleague' : p.role;
      if (newRole === 'main') targetHasMain = true;
      await db.prepare('UPDATE tp_vendor_people SET third_party_id = ?, role = ?, updated_at = now() WHERE workspace_id = ? AND id = ?')
        .run(target.id, newRole, actor.ws.id, p.id);
      existingEmails.add(key);
      moved.people += 1;
    }

    const fillable = ['legal_name', 'registration_number', 'website', 'category', 'country',
      'primary_contact_name', 'primary_contact_email', 'client_label', 'business_unit', 'service_volume',
      'team_owner_id', 'client_owner_user_id'];
    const filled = {};
    const sets = [];
    const vals = [];
    for (const f of fillable) {
      if ((target[f] == null || target[f] === '') && source[f] != null && source[f] !== '') {
        filled[f] = source[f];
        sets.push(`${f} = ?`);
        vals.push(source[f]);
      }
    }
    if (sets.length) {
      await db.prepare(`UPDATE tp_third_parties SET ${sets.join(', ')}, updated_at = now(), row_version = row_version + 1
        WHERE workspace_id = ? AND id = ?`).run(...vals, actor.ws.id, target.id);
    }

    await events.appendEvent(db, {
      workspaceId: actor.ws.id, thirdPartyId: target.id, actorId: actor.user.id,
      action: 'third_party.merged',
      before: { merged_from_id: Number(source.id), merged_from_name: source.name },
      after: { merged_from_id: Number(source.id), merged_from_name: source.name, moved, filled, reason },
    });
    await events.appendEvent(db, {
      workspaceId: actor.ws.id, thirdPartyId: source.id, actorId: actor.user.id,
      action: 'third_party.merged_away',
      before: pick(source, THIRD_PARTY_FIELDS),
      after: { merged_into_id: Number(target.id), merged_into_name: target.name, reason },
    });
    await db.prepare("SELECT set_config('tprm.allow_third_party_delete', '1', true)").get();
    await db.prepare('DELETE FROM tp_third_parties WHERE workspace_id = ? AND id = ?').run(actor.ws.id, source.id);
    return { target: await getThirdParty(db, actor, target.id), source, moved, filled, labels };
  })();
}

function clipName(name, max = 50) {
  const t = String(name || '').trim();
  return t.length <= max ? t : `${t.slice(0, max - 3).trim()}...`;
}

async function openReviewIds(db, workspaceId, ids) {
  const rows = await db.prepare(`SELECT DISTINCT third_party_id FROM tp_assessments
    WHERE workspace_id = ? AND third_party_id IN (${ids.map(() => '?').join(', ')}) AND status NOT IN ('completed', 'cancelled')`).all(workspaceId, ...ids);
  return new Set(rows.map(r => Number(r.third_party_id)));
}

const ORDINALS = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'];

async function zoneFor(db, actor) {
  const format = require('./format');
  const firm = actor.ws.firm_id ? await db.prepare('SELECT timezone FROM firms WHERE id = ?').get(Number(actor.ws.firm_id)) : null;
  return format.zoneOf(actor.ws, firm);
}

function addedOrder(t, group) {
  const sorted = [...group].sort((x, y) => (new Date(x.created_at) - new Date(y.created_at)) || (Number(x.id) - Number(y.id)));
  const i = sorted.findIndex(x => Number(x.id) === Number(t.id));
  return `added ${ORDINALS[i] || `${i + 1}th`}`;
}

const nameKey = name => String(name || '').trim().replace(/\s+/g, ' ').toLowerCase();

function addedWords(t, all, tz) {
  const format = require('./format');
  const dayOf = r => format.day(r.created_at, tz);
  const timeOf = r => format.time(r.created_at, tz);
  const twins = all.filter(r => nameKey(r.name) === nameKey(t.name) && dayOf(r) === dayOf(t));
  if (twins.length < 2) return `added ${dayOf(t)}`;
  const sameTime = twins.filter(r => timeOf(r) === timeOf(t));
  return `added ${dayOf(t)} at ${timeOf(t)}${sameTime.length > 1 ? `, ${addedOrder(t, sameTime)}` : ''}`;
}

function sameMoment(t, all, tz) {
  const format = require('./format');
  const at = r => `${format.day(r.created_at, tz)} ${format.time(r.created_at, tz)}`;
  return all.filter(r => nameKey(r.name) === nameKey(t.name) && at(r) === at(t));
}

async function sameNameRows(db, workspaceId, names) {
  const keys = [...new Set(names.map(nameKey))];
  return await db.prepare(`SELECT id, name, created_at FROM tp_third_parties WHERE workspace_id = ?
    AND lower(regexp_replace(btrim(name), '\\s+', ' ', 'g')) IN (${keys.map(() => '?').join(', ')})`).all(workspaceId, ...keys);
}

async function mergeFacts(db, actor, source, target) {
  const format = require('./format');
  const tz = await zoneFor(db, actor);
  const ids = [Number(source.id), Number(target.id)];
  const open = await openReviewIds(db, actor.ws.id, ids);
  const counts = new Map((await db.prepare(`SELECT third_party_id, COUNT(*)::integer AS n FROM tp_services
    WHERE workspace_id = ? AND third_party_id IN (?, ?) GROUP BY third_party_id`).all(actor.ws.id, ...ids)).map(r => [Number(r.third_party_id), r.n]));
  const status = t => placement.STATUS_LABELS[t.status] || t.status;
  const kin = sameServiceText(source.name, target.name) ? await sameNameRows(db, actor.ws.id, [source.name]) : [source, target];
  const facts = t => {
    const n = counts.get(Number(t.id)) || 0;
    return [`added ${format.day(t.created_at, tz)}`, status(t).toLowerCase(), open.has(Number(t.id)) ? 'open review' : 'no open review',
      `added at ${format.time(t.created_at, tz)}`, `${n} service${n === 1 ? '' : 's'}`, addedOrder(t, sameMoment(t, kin, tz))];
  };
  const a = facts(source);
  const b = facts(target);
  const pick = [0];
  for (let i = 1; i < a.length; i += 1) {
    if (pick.some(j => a[j] !== b[j])) break;
    if (a[i] !== b[i]) pick.push(i);
  }
  const twins = sameServiceText(source.name, target.name);
  const label = (t, f) => (twins ? `${clipName(t.name)} (${pick.map(j => f[j]).join(', ')})` : clipName(t.name));
  const describe = t => `${clipName(t.name)} (${status(t)}, ${twins ? addedWords(t, kin, tz) : `added ${format.day(t.created_at, tz)}`}, ${open.has(Number(t.id)) ? 'open review' : 'no open review'})`;
  return { labels: { source: label(source, a), target: label(target, b) }, describe };
}

async function mergeConfirmation(db, actor, sourceId, targetId) {
  const srcNum = Number(sourceId);
  const dstNum = Number(targetId);
  if (!Number.isSafeInteger(srcNum) || srcNum < 1 || !Number.isSafeInteger(dstNum) || dstNum < 1 || srcNum === dstNum) return null;
  const source = await getThirdParty(db, actor, srcNum);
  const target = await getThirdParty(db, actor, dstNum);
  if (!canDeleteOrMerge(actor, source) && !canDeleteOrMerge(actor, target)) return null;
  const { labels, describe } = await mergeFacts(db, actor, source, target);
  return {
    title: `Merge ${labels.source} into ${labels.target}?`,
    body: `This record: ${describe(source)}. It merges into: ${describe(target)}. Its services, contacts and documents move into the record it merges into, services identical to ones already there are left out, and this record is removed. This cannot be undone.`,
    action: 'Merge third parties',
  };
}

async function deleteConfirmation(db, actor, id) {
  if (!access.can(actor.user, actor.perms, 'tp.manage')) return null;
  const tp = await getThirdParty(db, actor, id);
  if (!canDeleteOrMerge(actor, tp) || await hasAssessments(db, actor.ws.id, tp.id)) return null;
  const tz = await zoneFor(db, actor);
  const others = await sameNameRows(db, actor.ws.id, [tp.name]);
  const status = placement.STATUS_LABELS[tp.status] || tp.status;
  return {
    title: `Delete ${clipName(tp.name)}?`,
    body: `This record: ${clipName(tp.name)} (${status}, ${addedWords(tp, others.length ? others : [tp], tz)}). It is removed with its services and contacts, and the deletion is recorded in audit history. This cannot be undone.`,
    action: `Delete ${clipName(tp.name)}`,
  };
}

async function exitConfirmation(db, actor, id) {
  if (!access.can(actor.user, actor.perms, 'tp.manage')) return null;
  const tp = await getThirdParty(db, actor, id);
  if (tp.status !== 'exiting') return null;
  return {
    title: `Mark ${clipName(tp.name)} as ended?`,
    body: 'This marks the third party as ended now and closes their supplier portal access immediately.',
    action: 'Mark ended',
  };
}

async function mergeCandidates(db, actor, excludeId) {
  requirePermission(actor, 'tp.manage');
  const rows = await db.prepare(`SELECT t.id, t.name, t.status, t.created_at,
      EXISTS (SELECT 1 FROM tp_assessments a WHERE a.workspace_id = t.workspace_id AND a.third_party_id = t.id
        AND a.status NOT IN ('completed', 'cancelled')) AS has_open_review
    FROM tp_third_parties t
    WHERE t.workspace_id = ?
    ORDER BY lower(t.name), t.created_at, t.id`).all(actor.ws.id);
  const tz = await zoneFor(db, actor);
  const byName = new Map();
  for (const r of rows) {
    const k = nameKey(r.name);
    if (!byName.has(k)) byName.set(k, []);
    byName.get(k).push(r);
  }
  return rows.filter(r => Number(r.id) !== (Number(excludeId) || 0)).map(r => ({
    id: Number(r.id),
    name: r.name,
    status: r.status,
    created_at: r.created_at,
    added: r.created_at ? addedWords(r, byName.get(nameKey(r.name)), tz) : '',
    has_open_review: !!r.has_open_review,
  }));
}

module.exports = {
  TprmError, requirePermission, today,
  THIRD_PARTY_FIELDS, THIRD_PARTY_COLUMNS, pick,
  validateThirdParty, validateService, defaultCurrency, parseStatus, normaliseFilters,
  listThirdParties, getThirdParty, listServices, getService, recentEvents, sameNamed,
  clientPeople, assertClientOwner, setClientDetails, addFormMessage, createThirdParty, updateThirdParty,
  canDeleteOrMerge, hasAssessments, deleteThirdParty, mergeThirdParties, mergeCandidates, mergeConfirmation, deleteConfirmation, exitConfirmation,
  sameServiceText, sameService, fillServiceDates,
  completeExit, completeDueExits, recalculateProvisional, insertService, addService, updateService, removeService,
};
