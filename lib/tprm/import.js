'use strict';

const crypto = require('crypto');
const xlsxReader = require('../xlsx-reader');
const events = require('./events');
const placement = require('./placement');
const register = require('./register');
const clientSettings = require('./client-settings');
const team = require('./team');
const format = require('./format');
const { TprmError } = require('./errors');

const MAX_ROWS = 2000;
const STATUS_WORDS = Object.freeze({ in_use: 'In use', proposed: 'Not in use yet', exiting: 'Exiting', exited: 'Ended' });

const COLUMNS = [
  { key: 'name', label: 'name', title: 'Name', required: true, hint: 'The third party\'s name. Exact and likely duplicates are flagged in the preview.', synonyms: ['third party', 'third party name', 'vendor', 'vendor name', 'vendor supplier name', 'supplier', 'supplier name', 'company', 'company name', 'organisation', 'organization'] },
  { key: 'status', label: 'status', title: 'Status', hint: 'in use, not in use yet, or ended (proposed, in_use and exited also work). Without a status column every row is set to In use, and you can change that in the preview.', synonyms: ['relationship status', 'use status'] },
  { key: 'last_assessment_date', label: 'last_assessment_date', title: 'Last assessed date', hint: 'Day the last assessment ended, not in the future. Sets the next review date.', synonyms: ['last assessment', 'last assessed', 'last review date', 'last assessed date'] },
  { key: 'client_label', label: 'client_label', title: 'Client criticality label', hint: 'The client\'s own name for how critical it is, for example "Tier 1". Matched to a criticality in Client settings.', synonyms: ['client criticality', 'criticality', 'client rating', 'label', 'tier', 'risk rating'] },
  { key: 'legal_name', label: 'legal_name', title: 'Legal name', hint: 'Registered legal name.', synonyms: ['registered name'] },
  { key: 'registration_number', label: 'registration_number', title: 'Registration number', hint: 'Company or tax registration number.', synonyms: ['registration no', 'company number', 'reg no'] },
  { key: 'website', label: 'website', title: 'Website', hint: '', synonyms: ['url', 'web site', 'domain'] },
  { key: 'category', label: 'category', title: 'Category', hint: 'For example "Cloud hosting" or "Payroll".', synonyms: ['type', 'service category'] },
  { key: 'country', label: 'country', title: 'Country', hint: 'Country of the third party\'s head office.', synonyms: ['head office country', 'location'] },
  { key: 'primary_contact_name', label: 'primary_contact_name', title: 'Contact name', hint: 'Can hold a name, an email, or both ("Name, email").', synonyms: ['contact', 'contact name', 'primary contact', 'contact person', 'contact details', 'vendor contact', 'supplier contact'] },
  { key: 'primary_contact_email', label: 'primary_contact_email', title: 'Contact email', hint: '', synonyms: ['contact email', 'email', 'email address', 'email id', 'e mail id', 'e mail', 'vendor email', 'supplier email'] },
  { key: 'contract_start', label: 'contract_start', title: 'Contract start date', hint: 'Contract start date on the first service.', synonyms: ['contract start', 'contract start date', 'start date'] },
  { key: 'contract_end', label: 'contract_end', title: 'Contract end date', hint: 'Contract end date on the first service ("ongoing" or "n/a" leaves it open).', synonyms: ['contract end', 'contract end date', 'contract expiry', 'expiry', 'expiry date', 'end date', 'renewal date'] },
  { key: 'service_description', label: 'service_description', title: 'Service description', hint: 'What they do for this client. Creates their first service.', synonyms: ['nature of service', 'service', 'services', 'what they provide', 'what they do', 'what they do for us', 'service provided', 'description', 'scope'] },
];

const COLUMN_GROUPS = Object.freeze([
  { keys: ['name'] }, { keys: ['status'] }, { keys: ['service_description'] }, { keys: ['contract_end'] }, { keys: ['last_assessment_date'] }, { keys: ['client_label'] },
  { keys: ['legal_name', 'registration_number', 'website', 'category', 'country'], hint: 'As on their records.' },
  { keys: ['primary_contact_name', 'primary_contact_email'], hint: 'Who receives the questionnaire link.' },
].map(g => {
  const cols = g.keys.map(k => COLUMNS.find(c => c.key === k));
  return { labels: cols.map(c => c.label), titles: cols.map(c => c.title), required: cols.every(c => c.required), hint: g.hint || cols[0].hint };
}));

const normHeader = h => String(h || '').trim().toLowerCase().replace(/[_\-/]+/g, ' ').replace(/\s+/g, ' ');

function canonicalText(raw) {
  let text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw == null ? '' : raw);
  return text.replace(/\r\n?/g, '\n').replace(/^[\ufeff\n]+/, '').replace(/\s+$/, '');
}

const encodeText = text => Buffer.from(String(text || ''), 'utf8').toString('base64url');

function decodeText(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]*$/.test(value)) return '';
  return Buffer.from(value, 'base64url').toString('utf8');
}

const sha256 = text => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

function template() {
  return COLUMNS.map(c => c.label).join(',') + '\r\n';
}

function isZipBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
}

function csvCell(val) {
  const s = val == null ? '' : String(val);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function extractTabularText(rawInput, filename = '') {
  if (Buffer.isBuffer(rawInput) && (isZipBuffer(rawInput) || /\.xlsx$/i.test(String(filename || '')))) {
    try {
      const sheet = xlsxReader.readSheet(rawInput);
      const lines = (sheet.rows || []).map(row => (Array.isArray(row) ? row.map(csvCell).join(',') : ''));
      while (lines.length && !lines[lines.length - 1].replace(/,/g, '').trim()) lines.pop();
      return lines.join('\n');
    } catch (err) {
      throw new TprmError(400, `Could not read Excel workbook: ${err && err.message ? err.message : 'invalid .xlsx file'}`);
    }
  }
  return canonicalText(rawInput);
}

function detectDelimiter(text) {
  const sampleLines = String(text || '').split('\n').filter(l => l.trim()).slice(0, 20);
  const commaRows = sampleLines.filter(l => l.includes(',')).length;
  if (commaRows > 0) return ',';
  const pipeRows = sampleLines.filter(l => l.split('|').length >= 2).length;
  if (pipeRows >= 2) return '|';
  const tabRows = sampleLines.filter(l => l.split('\t').length >= 2).length;
  if (tabRows >= 2) return '\t';
  return ',';
}

function parseGrid(text) {
  const cleaned = String(text || '').replace(/^\ufeff+/, '');
  if (!cleaned.trim()) return [];
  const delimiter = detectDelimiter(cleaned);
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let lineNum = 1;
  let rowStartLine = 1;

  for (let i = 0; i < cleaned.length; i += 1) {
    const c = cleaned[i];
    if (inQuotes) {
      if (c === '"') {
        if (cleaned[i + 1] === '"') { field += '"'; i += 1; }
        else inQuotes = false;
      } else {
        if (c === '\n') lineNum += 1;
        field += c;
      }
      continue;
    }
    if (c === '"' && delimiter === ',' && field === '') { inQuotes = true; continue; }
    if (c === delimiter) { row.push(field); field = ''; continue; }
    if (c === '\r' || c === '\n') {
      if (c === '\r' && cleaned[i + 1] === '\n') i += 1;
      row.push(field);
      rows.push({ line: rowStartLine, cells: row });
      row = [];
      field = '';
      lineNum += 1;
      rowStartLine = lineNum;
      continue;
    }
    field += c;
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push({ line: rowStartLine, cells: row });
  }
  return rows.map(r => ({ line: r.line, cells: r.cells.map(v => String(v == null ? '' : v)) }));
}

const KNOWN_SYNONYMS = (() => {
  const byName = new Map();
  for (const c of COLUMNS) {
    byName.set(normHeader(c.label), c.key);
    for (const s of c.synonyms) byName.set(normHeader(s), c.key);
  }
  return byName;
})();

function nonBlankCells(cells) {
  return (cells || []).map(c => String(c || '').trim()).filter(Boolean);
}

function detectHeaderRow(grid) {
  const nonEmpty = grid.filter(r => nonBlankCells(r.cells).length > 0);
  if (!nonEmpty.length) return null;
  const candidates = nonEmpty.slice(0, 25);
  let best = candidates[0];
  let bestScore = -1;
  for (let idx = 0; idx < candidates.length; idx += 1) {
    const r = candidates[idx];
    const trimmed = r.cells.map(c => c.trim());
    const filled = trimmed.filter(Boolean);
    if (!filled.length) continue;
    let matches = 0;
    const seenKeys = new Set();
    for (const cell of filled) {
      const k = KNOWN_SYNONYMS.get(normHeader(cell));
      if (k && !seenKeys.has(k)) { seenKeys.add(k); matches += 1; }
    }
    let score = matches * 10 + (filled.length >= 2 ? 2 : 0) + (seenKeys.has('name') ? 4 : 0);
    if (idx === 0 && matches >= 1 && filled.length >= 2) score += 3;
    if (filled.length === 1 && candidates.length > 1) score -= 5;
    if (score > bestScore) { bestScore = score; best = r; }
  }
  return best;
}

const MONTHS = Object.freeze({
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
  may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8,
  sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
});

const ONGOING_DATE = /^(ongoing|rolling|perpetual|evergreen|no\s*end\s*date|indefinite|open\s*ended|until\s+further\s+notice)$/i;
const PLACEHOLDER_DATE = /^(n\/a|na|none|nil|tbc|tbd|not\s+applicable|not\s+known|unknown|-+)$/i;
const pad2 = n => String(n).padStart(2, '0');

function parseFlexibleDate(raw, { allowOngoing = false } = {}) {
  const s = raw == null ? '' : String(raw).trim();
  if (!s) return { value: '', empty: true };
  if (allowOngoing && ONGOING_DATE.test(s)) return { value: '', ongoing: true, raw: s };
  if (PLACEHOLDER_DATE.test(s)) return { value: '', placeholder: true, raw: s };
  if (placement.isYmd(s)) return { value: s };

  let m = s.match(/^(\d{4})[/.](\d{1,2})[/.](\d{1,2})$/);
  if (m) {
    const candidate = `${m[1]}-${pad2(m[2])}-${pad2(m[3])}`;
    if (placement.isYmd(candidate)) return { value: candidate };
  }

  m = s.match(/^(\d{1,2})[\s/-]+([A-Za-z]{3,9})[\s,/-]+(\d{4})$/);
  if (m && MONTHS[m[2].toLowerCase()]) {
    const candidate = `${m[3]}-${pad2(MONTHS[m[2].toLowerCase()])}-${pad2(m[1])}`;
    if (placement.isYmd(candidate)) return { value: candidate };
  }

  m = s.match(/^([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})$/);
  if (m && MONTHS[m[1].toLowerCase()]) {
    const candidate = `${m[3]}-${pad2(MONTHS[m[1].toLowerCase()])}-${pad2(m[2])}`;
    if (placement.isYmd(candidate)) return { value: candidate };
  }

  m = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    const y = Number(m[3]);
    if (a > 12 && b >= 1 && b <= 12) {
      const candidate = `${y}-${pad2(b)}-${pad2(a)}`;
      if (placement.isYmd(candidate)) return { value: candidate };
    }
    if (b > 12 && a >= 1 && a <= 12) {
      const candidate = `${y}-${pad2(a)}-${pad2(b)}`;
      if (placement.isYmd(candidate)) return { value: candidate };
    }
    return { value: s, ambiguous: true };
  }

  if (/^\d{5}$/.test(s)) {
    const serial = Number(s);
    if (serial >= 25000 && serial <= 75000) {
      const d = new Date(Date.UTC(1899, 11, 30) + serial * 86400000);
      const candidate = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
      if (placement.isYmd(candidate)) return { value: candidate };
    }
  }
  return { value: s };
}

const CONTACT_PLACEHOLDER = /^(\(?contact\s+not\s+known\)?|not\s+known|unknown|n\/a|na|none|tbc|tbd|-)$/i;
const EMAIL_IN_TEXT = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

function cleanContactFields(nameRaw, emailRaw) {
  let name = nameRaw == null ? '' : String(nameRaw).trim();
  let email = emailRaw == null ? '' : String(emailRaw).trim();
  if (CONTACT_PLACEHOLDER.test(name)) name = '';
  if (CONTACT_PLACEHOLDER.test(email)) email = '';

  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    const found = email.match(EMAIL_IN_TEXT);
    if (found) {
      const leftover = email.replace(found[0], '').replace(/[<>,;()]+/g, ' ').replace(/\s+/g, ' ').trim();
      email = found[0];
      if (!name && leftover && !CONTACT_PLACEHOLDER.test(leftover)) name = leftover;
    }
  }
  if (name) {
    const found = name.match(EMAIL_IN_TEXT);
    if (found) {
      if (!email) email = found[0];
      name = name.replace(found[0], '').replace(/[<>,;()]+/g, ' ').replace(/\s+/g, ' ').trim();
      if (CONTACT_PLACEHOLDER.test(name)) name = '';
    }
  }
  return { primary_contact_name: name, primary_contact_email: email };
}

function contactName(values, existing = null) {
  const own = String(values.primary_contact_name || '').trim();
  if (own && !EMAIL_IN_TEXT.test(own)) return own;
  const email = String(values.primary_contact_email || '').trim().toLowerCase();
  const kept = existing ? String(existing.primary_contact_name || '').trim() : '';
  const keptEmail = existing ? String(existing.primary_contact_email || '').trim().toLowerCase() : '';
  if (kept && !EMAIL_IN_TEXT.test(kept) && (!keptEmail || keptEmail === email)) return kept;
  return `${String(values.name || (existing && existing.name) || 'Supplier').trim().slice(0, 190)} team`;
}

const DATE_WORDS = Object.freeze({
  last_assessment_date: { label: 'Last assessment date', words: 'last assessed date' },
  contract_start: { label: 'Contract start date', words: 'contract start date' },
  contract_end: { label: 'Contract end date', words: 'contract end date' },
});

function dateFlag(field, raw, kind) {
  const w = DATE_WORDS[field];
  const message = kind === 'open'
    ? `${w.label} "${raw}" was read as no end date; imported without a ${w.words}.`
    : `${w.label} "${raw}" could not be read as a full day; imported without a ${w.words}.`;
  return { field, raw: String(raw).slice(0, 200), kind, message };
}

function servicePlan(existing, service, hasText) {
  if (!existing || !existing.length) return { action: 'first', kept: [] };
  const match = existing.find(s => register.sameServiceText(s.description, service.description))
    || (!hasText && existing.length === 1 ? existing[0] : null);
  if (!match) return { action: hasText ? 'add' : 'none', kept: [], unmatched: !hasText };
  const fill = {};
  const kept = [];
  for (const f of ['contract_start', 'contract_end']) {
    if (!service[f]) continue;
    if (!match[f]) fill[f] = service[f];
    else if (match[f] !== service[f]) kept.push({ field: f, value: match[f], line: match.filledBy && match.filledBy[f] ? match.filledBy[f] : null });
  }
  const start = fill.contract_start || match.contract_start;
  const end = fill.contract_end || match.contract_end;
  if (start && end && end < start) return { action: 'none', serviceId: Number(match.id), match, fill: {}, kept, clash: true, description: match.description };
  return { action: Object.keys(fill).length ? 'dates' : 'none', serviceId: Number(match.id), match, fill, kept, description: match.description };
}

const FILL_FIELDS = Object.freeze(['legal_name', 'registration_number', 'website', 'category', 'country', 'primary_contact_name', 'primary_contact_email', 'client_label']);
const FIELD_WORDS = Object.freeze({
  legal_name: 'legal name', registration_number: 'registration number', website: 'website', category: 'category', country: 'country',
  primary_contact_name: 'contact name', primary_contact_email: 'contact email', client_label: 'client criticality label',
});

function updatePatch(existing, v, leadId) {
  const patch = {};
  for (const f of FILL_FIELDS) {
    if (v[f] && (!existing[f] || f === 'primary_contact_name' || f === 'primary_contact_email')) patch[f] = v[f];
  }
  if (leadId && !existing.team_owner_id) patch.team_owner_id = leadId;
  return patch;
}

const listWords = items => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);

function changeWords(existing, patch, plan, service, lead) {
  const out = [];
  for (const f of FILL_FIELDS) {
    if (!(f in patch) || String(patch[f]) === String(existing[f] || '')) continue;
    out.push(existing[f] ? `changes the ${FIELD_WORDS[f]} to "${patch[f]}"` : `adds the ${FIELD_WORDS[f]} "${patch[f]}"`);
  }
  if ('team_owner_id' in patch && lead) out.push(`sets the lead to ${lead.name}`);
  if (plan && plan.action === 'first') out.push(`adds "${service.description}" as its first service`);
  if (plan && plan.action === 'add') out.push(`adds "${service.description}" as a new service, as it does not match a service already on the record`);
  if (plan && plan.action === 'dates') {
    for (const f of ['contract_start', 'contract_end']) {
      if (plan.fill[f]) out.push(`sets the ${DATE_WORDS[f].words} of "${plan.description}" to ${format.day(plan.fill[f])}`);
    }
  }
  return out;
}

const SUFFIX_RE = /\b(pvt|private|ltd|limited|llp|llc|inc|incorporated|corp|corporation|co|company|plc|gmbh|sa|ag|bv|nv|pty|services|solutions|hosting|group|technologies|tech)\b/g;

function looseVendorKey(name) {
  const base = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  if (!base) return '';
  const stripped = base.replace(SUFFIX_RE, ' ').replace(/\s+/g, ' ').trim();
  return stripped || base;
}

function isLikelyDuplicate(nameA, nameB) {
  const exactA = String(nameA || '').trim().toLowerCase();
  const exactB = String(nameB || '').trim().toLowerCase();
  if (!exactA || !exactB) return null;
  if (exactA === exactB) return 'exact';
  const normA = exactA.replace(/[^a-z0-9]+/g, ' ').trim();
  const normB = exactB.replace(/[^a-z0-9]+/g, ' ').trim();
  if (normA && normA === normB) return 'similar';
  const looseA = looseVendorKey(nameA);
  const looseB = looseVendorKey(nameB);
  if (!looseA || !looseB) return null;
  if (looseA === looseB) return 'similar';
  const wordsA = looseA.split(' ').filter(Boolean);
  const wordsB = looseB.split(' ').filter(Boolean);
  const shorter = wordsA.length <= wordsB.length ? looseA : looseB;
  const longer = wordsA.length <= wordsB.length ? looseB : looseA;
  if (shorter.split(' ').length >= 2 && longer.startsWith(`${shorter} `)) return 'similar';
  return null;
}

function mapColumns(headers, overrides = null) {
  const columnMap = [];
  const usedKeys = new Map();
  const unknown = [];
  const errors = [];
  const hasOverrides = overrides && typeof overrides === 'object' && Object.keys(overrides).length > 0;

  headers.forEach((h, idx) => {
    const label = String(h == null ? '' : h).trim();
    let key = '';
    if (hasOverrides && Object.prototype.hasOwnProperty.call(overrides, String(idx))) {
      const chosen = String(overrides[String(idx)] || '').trim();
      key = COLUMNS.some(c => c.key === chosen) ? chosen : '';
    } else if (!hasOverrides) {
      key = KNOWN_SYNONYMS.get(normHeader(label)) || '';
    }
    if (!key) {
      if (label) unknown.push(label);
      columnMap.push({ index: idx, header: label || `Column ${idx + 1}`, key: '' });
      return;
    }
    if (usedKeys.has(key)) {
      errors.push(`Two columns map to "${key}" ("${usedKeys.get(key)}" and "${label || `Column ${idx + 1}`}"). Keep one.`);
      columnMap.push({ index: idx, header: label || `Column ${idx + 1}`, key: '' });
      return;
    }
    usedKeys.set(key, label || `Column ${idx + 1}`);
    columnMap.push({ index: idx, header: label || `Column ${idx + 1}`, key });
  });
  return { columnMap, usedKeys, unknown, errors };
}

function normaliseOptions(raw = {}) {
  const opts = {};
  const headerRow = Number(raw.header_row || raw.headerRow);
  if (Number.isSafeInteger(headerRow) && headerRow >= 1) opts.headerRow = headerRow;
  const defaultStatus = register.parseStatus(raw.default_status || raw.defaultStatus);
  if (defaultStatus) opts.defaultStatus = defaultStatus;
  const leadId = Number(raw.lead_id || raw.leadId);
  if (Number.isSafeInteger(leadId) && leadId >= 1) opts.leadId = leadId;
  const rawSkip = raw.skip_lines || raw.skipLines;
  if (rawSkip) {
    const arr = Array.isArray(rawSkip) ? rawSkip : String(rawSkip).split(',');
    const nums = [...new Set(arr.map(Number).filter(n => Number.isSafeInteger(n) && n >= 1))].sort((a, b) => a - b);
    if (nums.length) opts.skipLines = nums;
  }
  const rawMap = raw.columnMap || raw.col;
  if (rawMap && typeof rawMap === 'object') {
    const clean = {};
    for (const [k, v] of Object.entries(rawMap)) {
      if (/^\d+$/.test(String(k))) clean[String(k)] = String(v == null ? '' : v).trim();
    }
    if (Object.keys(clean).length) opts.columnMap = clean;
  }
  const rawDup = raw.dupActions || raw.dup_action;
  if (rawDup && typeof rawDup === 'object') {
    const clean = {};
    for (const [k, v] of Object.entries(rawDup)) {
      const lineKey = String(k).replace(/^row_/, '');
      const act = String(v || '').trim().toLowerCase();
      if (/^\d+$/.test(lineKey) && ['skip', 'update', 'import'].includes(act)) clean[lineKey] = act;
    }
    if (Object.keys(clean).length) opts.dupActions = clean;
  }
  return opts;
}

function hasCustomOptions(opts) {
  return !!(opts && (opts.headerRow || opts.defaultStatus || opts.leadId || (opts.skipLines && opts.skipLines.length) || opts.columnMap || opts.dupActions));
}

async function analyse(db, actor, rawInput, rawOptions = {}) {
  const opts = normaliseOptions(rawOptions);
  const text = canonicalText(rawInput);
  const hash = sha256(text);
  const fileErrors = [];
  const grid = parseGrid(text);
  const nonEmptyGrid = grid.filter(r => nonBlankCells(r.cells).length > 0);
  if (!nonEmptyGrid.length) {
    fileErrors.push('The file is empty. Download the template, add one row per third party and upload it again.');
  }

  let headerEntry = null;
  if (nonEmptyGrid.length) {
    headerEntry = opts.headerRow
      ? (grid.find(r => r.line === opts.headerRow) || detectHeaderRow(grid))
      : detectHeaderRow(grid);
  }

  const headers = headerEntry ? headerEntry.cells.map(c => c.trim()) : [];
  const headerLine = headerEntry ? headerEntry.line : 1;
  const dataEntries = headerEntry
    ? grid.filter(r => r.line > headerLine && nonBlankCells(r.cells).length > 0)
    : [];

  const { columnMap, usedKeys, unknown, errors: mapErrors } = mapColumns(headers, opts.columnMap || null);
  fileErrors.push(...mapErrors);
  const statusColumnMissing = headers.length > 0 && !usedKeys.has('status');
  const defaultStatus = opts.defaultStatus || 'in_use';
  if (headers.length) {
    if (!usedKeys.has('name')) fileErrors.push('The file has no "name" column.');
    if (!dataEntries.length) fileErrors.push('The file has a header row but no third parties.');
  }
  if (dataEntries.length > MAX_ROWS) {
    fileErrors.push(`The file has ${dataEntries.length} rows; import at most ${MAX_ROWS} at a time.`);
  }

  const todayYmd = register.today(actor);
  const settings = await clientSettings.get(db, actor.ws.id);
  const intervals = (await clientSettings.intervals(db, actor.ws, settings)).effective;
  const existingRows = await db.prepare(`SELECT id, name, status, current_tier, tier_source, client_label, team_owner_id,
      last_assessment_date::text AS last_assessment_date, next_due_date::text AS next_due_date,
      legal_name, registration_number, website, category, country, primary_contact_name, primary_contact_email
    FROM tp_third_parties WHERE workspace_id = ? ORDER BY id`).all(actor.ws.id);
  const openReviews = new Set((await db.prepare(`SELECT DISTINCT third_party_id FROM tp_assessments
    WHERE workspace_id = ? AND status NOT IN ('completed', 'cancelled')`).all(actor.ws.id)).map(r => Number(r.third_party_id)));
  const servicesOf = new Map();
  for (const s of await db.prepare(`SELECT id, third_party_id, description, contract_start::text AS contract_start, contract_end::text AS contract_end
    FROM tp_services WHERE workspace_id = ? ORDER BY id`).all(actor.ws.id)) {
    const key = Number(s.third_party_id);
    if (!servicesOf.has(key)) servicesOf.set(key, []);
    servicesOf.get(key).push(s);
  }
  const leadCandidates = await team.candidates(db, actor.ws);
  const selectedLead = opts.leadId ? leadCandidates.find(c => Number(c.id) === opts.leadId) || null : null;
  if (opts.leadId && !selectedLead) fileErrors.push('Choose the lead from the people at your firm who work on this client.');

  const simulated = new Map();
  const simFor = id => {
    if (!simulated.has(id)) {
      const rec = existingRows.find(r => Number(r.id) === id);
      simulated.set(id, { record: { ...rec }, services: (servicesOf.get(id) || []).map(x => ({ ...x })), lines: [] });
    }
    return simulated.get(id);
  };
  const skipSet = new Set(opts.skipLines || []);
  const seenInFile = [];

  const rows = fileErrors.length ? [] : dataEntries.map(entry => {
    const skipped = skipSet.has(entry.line);
    const input = {};
    for (const col of columnMap) {
      if (col.key) input[col.key] = entry.cells[col.index] !== undefined ? entry.cells[col.index] : '';
    }
    const blankStatus = !statusColumnMissing && !String(input.status || '').trim();
    if (!String(input.status || '').trim() && defaultStatus) input.status = defaultStatus;

    const contact = cleanContactFields(input.primary_contact_name, input.primary_contact_email);
    input.primary_contact_name = contact.primary_contact_name;
    input.primary_contact_email = contact.primary_contact_email;

    const warnings = [];
    const dateFlags = [];
    const flagDate = (field, raw, kind) => {
      const flag = dateFlag(field, raw, kind);
      dateFlags.push(flag);
      warnings.push(flag.message);
    };
    const rawLast = String(input.last_assessment_date == null ? '' : input.last_assessment_date).trim();
    const lastDate = parseFlexibleDate(rawLast);
    if (rawLast && (lastDate.placeholder || (!placement.isYmd(lastDate.value) && /^[A-Za-z]{3,9}[\s/-]+\d{4}$/.test(rawLast)))) {
      input.last_assessment_date = '';
      flagDate('last_assessment_date', rawLast, 'unread');
    } else {
      input.last_assessment_date = lastDate.value;
    }
    const rawStart = String(input.contract_start == null ? '' : input.contract_start).trim();
    const startDate = parseFlexibleDate(rawStart);
    let cleanStart = startDate.value;
    if (rawStart && (startDate.placeholder || startDate.ambiguous || (cleanStart && !placement.isYmd(cleanStart)))) {
      cleanStart = '';
      flagDate('contract_start', rawStart, 'unread');
    }
    const rawEnd = String(input.contract_end == null ? '' : input.contract_end).trim();
    const endDate = parseFlexibleDate(rawEnd, { allowOngoing: true });
    let cleanEnd = endDate.value;
    if (rawEnd && endDate.ongoing) {
      flagDate('contract_end', rawEnd, 'open');
    } else if (rawEnd && (endDate.placeholder || endDate.ambiguous || (cleanEnd && !placement.isYmd(cleanEnd)))) {
      cleanEnd = '';
      flagDate('contract_end', rawEnd, 'unread');
    }

    const { values, errors } = register.validateThirdParty(input, { today: todayYmd });

    let service = null;
    const hasServiceText = input.service_description != null && String(input.service_description).trim() !== '';
    const hasContractDate = Boolean(cleanStart || cleanEnd);
    if (hasServiceText || hasContractDate) {
      const checked = register.validateService({
        description: hasServiceText ? input.service_description : (values.category || 'Primary service'),
        contract_start: cleanStart,
        contract_end: cleanEnd,
      });
      errors.push(...checked.errors);
      service = checked.values;
    }

    values.client_designated_critical = placement.tierForLabel(settings.label_tier_map, values.client_label) === 'critical';
    let duplicate = false;
    let duplicateMatch = null;
    let dupAction = null;
    let effectiveSkipped = skipped;
    let place = null;
    if (!errors.length && !skipped) {
      place = placement.provisionalPlacement({
        status: values.status, clientLabel: values.client_label, lastAssessmentDate: values.last_assessment_date,
        designatedCritical: values.client_designated_critical, labelMap: settings.label_tier_map, intervals, today: todayYmd,
      });
      const regMatch = existingRows.find(r => isLikelyDuplicate(values.name, r.name));
      const fileMatch = !regMatch ? seenInFile.find(r => isLikelyDuplicate(values.name, r.name)) : null;
      if (regMatch) {
        duplicate = true;
        duplicateMatch = { source: 'register', id: Number(regMatch.id), name: regMatch.name };
        const kind = isLikelyDuplicate(values.name, regMatch.name);
        warnings.push(kind === 'exact'
          ? 'A third party with this name is already in the register.'
          : `Likely duplicate of "${regMatch.name}" already in the register.`);
      } else if (fileMatch) {
        duplicate = true;
        duplicateMatch = { source: 'file', line: fileMatch.line, name: fileMatch.name };
        const kind = isLikelyDuplicate(values.name, fileMatch.name);
        warnings.push(kind === 'exact'
          ? `Same name as row ${fileMatch.line} of this file.`
          : `Likely duplicate of "${fileMatch.name}" on row ${fileMatch.line} of this file.`);
      } else {
        seenInFile.push({ line: entry.line, name: values.name });
      }
      if (duplicate) {
        const chosen = opts.dupActions && opts.dupActions[String(entry.line)];
        dupAction = chosen && (chosen !== 'update' || duplicateMatch.source === 'register') ? chosen : 'skip';
        if (dupAction === 'skip') effectiveSkipped = true;
      }
      if (dupAction !== 'update' && !effectiveSkipped) {
        if (place.labelUnmapped) warnings.push(`Criticality not set: the label "${values.client_label}" is not matched to a criticality in Client settings.`);
        else if (place.tierNeeded) warnings.push('Criticality not set: no client label.');
      }
    }
    if (blankStatus && dupAction !== 'update' && !effectiveSkipped) warnings.unshift(`Status is blank, so it is set to ${STATUS_WORDS[defaultStatus]}, the default status.`);
    let plan = service ? { action: 'first', kept: [] } : null;
    let existing = null;
    let changes = null;
    let contractEndSaved = service && service.contract_end && dupAction !== 'update' ? service.contract_end : null;
    if (dupAction === 'update') {
      const targetKey = Number(duplicateMatch.id);
      const sim = simFor(targetKey);
      if (sim.lines.length) {
        const rowsWord = sim.lines.length === 1 ? `Row ${sim.lines[0]}` : `Rows ${listWords(sim.lines.map(String))}`;
        warnings.push(`${rowsWord} of this file also ${sim.lines.length === 1 ? 'updates' : 'update'} ${sim.record.name}. This row is applied after ${sim.lines.length === 1 ? 'it' : 'them'}, and the changes listed here are what is left for it to change.`);
      }
      const rec = sim.record;
      existing = {
        status: rec.status, tier: rec.current_tier || null, tierSource: rec.tier_source || null, clientLabel: rec.client_label || '',
        lastAssessmentDate: rec.last_assessment_date || null, nextDueDate: rec.next_due_date || null, inProgress: openReviews.has(targetKey),
      };
      if (!statusColumnMissing && !blankStatus && values.status && values.status !== rec.status) {
        warnings.push(`The file says ${STATUS_WORDS[values.status] || values.status}, but updating does not change the status, so it stays ${STATUS_WORDS[rec.status] || rec.status}.`);
      }
      if (service) {
        plan = servicePlan(sim.services, service, hasServiceText);
        if (plan.action === 'first' || plan.action === 'add') {
          sim.services.push({ id: null, ...service, addedBy: entry.line });
          if (service.contract_end) contractEndSaved = service.contract_end;
        } else if (plan.action === 'dates') {
          for (const [f, val] of Object.entries(plan.fill)) {
            plan.match[f] = val;
            plan.match.filledBy = { ...(plan.match.filledBy || {}), [f]: entry.line };
          }
          if (plan.fill.contract_end) contractEndSaved = plan.fill.contract_end;
        }
        for (const k of plan.kept) {
          warnings.push(`The existing service already has a ${DATE_WORDS[k.field].words} of ${format.day(k.value)}${k.line ? ` (from row ${k.line} of this file)` : ''}, so the date in the file is not used.`);
        }
        if (plan.clash) warnings.push('The contract dates in the file do not fit the dates on the existing service, so they are not used.');
        if (plan.unmatched && (service.contract_start || service.contract_end)) {
          warnings.push(`${rec.name} has more than one service and this row does not name one, so its contract dates are not used.`);
        }
      }
      const patch = updatePatch(rec, values, opts.leadId && selectedLead ? Number(selectedLead.id) : null);
      changes = changeWords(rec, patch, plan, service, selectedLead);
      Object.assign(rec, patch);
      sim.lines.push(entry.line);
    }
    return {
      line: entry.line, values, service, serviceHasText: hasServiceText, servicePlan: plan, dateFlags, errors: effectiveSkipped ? [] : errors, warnings,
      duplicate, duplicateMatch, dupAction, skipped: effectiveSkipped, placement: place, existing, changes, contractEndSaved,
    };
  });

  const activeRows = rows.filter(r => !r.skipped);
  const invalid = activeRows.filter(r => r.errors.length).length;
  const toUpdate = activeRows.filter(r => r.dupAction === 'update').length;
  const toCreate = activeRows.length - toUpdate;
  return {
    hash,
    text,
    rows,
    headerLine,
    skippedTitleRows: headerLine - 1,
    headers,
    columnMap,
    options: opts,
    leadCandidates,
    selectedLead,
    statusColumnMissing,
    defaultStatus,
    fileErrors,
    unknownColumns: unknown,
    summary: {
      total: activeRows.length,
      toCreate,
      toUpdate,
      skipped: rows.filter(r => r.skipped).length,
      invalid,
      warnings: rows.filter(r => r.warnings.length).length,
      duplicates: rows.filter(r => r.duplicate).length,
      duplicatesSkipped: rows.filter(r => r.duplicate && r.dupAction === 'skip').length,
      tierNeeded: activeRows.filter(r => !r.existing && r.placement && r.placement.tierNeeded).length,
      services: activeRows.filter(r => r.servicePlan && r.servicePlan.action === 'first').length,
      servicesAdded: activeRows.filter(r => r.servicePlan && r.servicePlan.action === 'add').length,
      contractEnds: activeRows.filter(r => r.contractEndSaved).length,
      dueNow: activeRows.filter(r => !r.existing && r.placement && r.placement.nextDueDate && r.placement.nextDueDate <= todayYmd).length,
    },
    ok: !fileErrors.length && activeRows.length > 0 && invalid === 0,
    today: todayYmd,
  };
}

const sameEmail = (name, email) => String(name || '').trim().toLowerCase() === String(email || '').trim().toLowerCase();

async function noteDateFlags(db, actor, thirdPartyId, row, batchId) {
  for (const flag of row.dateFlags || []) {
    await events.appendEvent(db, {
      workspaceId: actor.ws.id, thirdPartyId, actorId: actor.user.id,
      action: 'third_party.import_date_unread',
      after: { field: flag.field, value: flag.raw, kind: flag.kind, import_batch_id: batchId, file_line: row.line },
    });
  }
}

async function committedBatchFor(db, workspaceId, hash) {
  return await db.prepare(`SELECT id, committed_at, imported_count FROM tp_import_batches
    WHERE workspace_id = ? AND file_sha256 = ? AND status = 'committed'`).get(workspaceId, hash);
}

async function preview(db, actor, rawInput, filename, rawOptions = {}) {
  register.requirePermission(actor, 'tp.manage');
  const text = extractTabularText(rawInput, filename);
  const analysis = await analyse(db, actor, text, rawOptions);
  const alreadyImported = analysis.text ? await committedBatchFor(db, actor.ws.id, analysis.hash) : null;
  let batch = null;
  const optsToStore = hasCustomOptions(analysis.options) ? analysis.options : null;
  if (analysis.ok && !alreadyImported) {
    const info = await db.prepare(`INSERT INTO tp_import_batches (workspace_id, file_sha256, filename, row_count, previewed_by, options_json)
      VALUES (?, ?, ?, ?, ?, ?::jsonb)`).run(
      actor.ws.id, analysis.hash, String(filename || 'upload.csv').slice(0, 200), analysis.summary.total, actor.user.id,
      optsToStore ? JSON.stringify(optsToStore) : null);
    batch = { id: Number(info.lastInsertRowid), file_sha256: analysis.hash };
  }
  return { analysis, batch, alreadyImported, csvField: analysis.text ? encodeText(analysis.text) : '' };
}

async function commit(db, actor, batchId, rawText) {
  register.requirePermission(actor, 'tp.manage');
  const id = Number(batchId);
  if (!Number.isSafeInteger(id) || id < 1) throw new TprmError(404, 'This import preview does not exist. Upload the file again.');
  return await db.transaction(async () => {
    const batch = await db.prepare(`SELECT id, file_sha256, status, imported_count, options_json FROM tp_import_batches
      WHERE workspace_id = ? AND id = ? FOR UPDATE`).get(actor.ws.id, id);
    if (!batch) throw new TprmError(404, 'This import preview does not exist. Upload the file again.');
    if (batch.status === 'committed') return { imported: 0, alreadyImported: true, batchId: batch.id, previous: batch.imported_count };
    const text = canonicalText(rawText);
    if (sha256(text) !== batch.file_sha256) {
      throw new TprmError(409, 'The file changed after it was previewed, so nothing was imported. Upload the file again to preview the current version.');
    }
    await db.lockChain(`tp_import:${actor.ws.id}:${batch.file_sha256}`);
    const earlier = await committedBatchFor(db, actor.ws.id, batch.file_sha256);
    if (earlier) return { imported: 0, alreadyImported: true, batchId: earlier.id, previous: earlier.imported_count };

    const storedOptions = batch.options_json && typeof batch.options_json === 'object' ? batch.options_json : {};
    const analysis = await analyse(db, actor, text, storedOptions);
    if (!analysis.ok) {
      const bad = analysis.rows.filter(r => !r.skipped && r.errors.length).map(r => r.line);
      throw new TprmError(400, analysis.fileErrors.length
        ? `Nothing was imported: ${analysis.fileErrors.join(' ')}`
        : `Nothing was imported: row${bad.length === 1 ? '' : 's'} ${bad.slice(0, 10).join(', ')}${bad.length > 10 ? '...' : ''} ${bad.length === 1 ? 'has' : 'have'} errors. Fix the file and upload it again.`);
    }
    const leadId = analysis.selectedLead ? Number(analysis.selectedLead.id) : null;
    const toProcess = analysis.rows.filter(r => !r.skipped);
    let createdCount = 0;
    let updatedCount = 0;
    let firstServices = 0;
    for (const row of toProcess) {
      const v = row.values;
      const p = row.placement;
      if (row.dupAction === 'update' && row.duplicateMatch && row.duplicateMatch.source === 'register') {
        const targetId = Number(row.duplicateMatch.id);
        const existing = await db.prepare('SELECT * FROM tp_third_parties WHERE workspace_id = ? AND id = ? FOR UPDATE').get(actor.ws.id, targetId);
        if (existing) {
          const patch = updatePatch(existing, v, leadId);
          const keys = Object.keys(patch);
          if (keys.length) {
            await db.prepare(`UPDATE tp_third_parties SET ${keys.map(k => `${k} = ?`).join(', ')}, updated_at = now(), row_version = row_version + 1
              WHERE workspace_id = ? AND id = ?`).run(...keys.map(k => patch[k]), actor.ws.id, targetId);
          }
          const current = row.service ? await db.prepare(`SELECT id, description, contract_start::text AS contract_start, contract_end::text AS contract_end
            FROM tp_services WHERE workspace_id = ? AND third_party_id = ? ORDER BY id`).all(actor.ws.id, targetId) : [];
          const plan = row.service ? servicePlan(current, row.service, row.serviceHasText) : null;
          if (row.service && plan && (plan.action === 'first' || plan.action === 'add')) {
            await register.insertService(db, actor, targetId, row.service, { import_batch_id: batch.id, file_line: row.line });
            if (plan.action === 'first') firstServices += 1;
          } else if (plan && plan.action === 'dates') {
            await register.fillServiceDates(db, actor, targetId, plan.serviceId, plan.fill, { import_batch_id: batch.id, file_line: row.line });
          }
          if (v.primary_contact_email) {
            const vendorPeople = require('./vendor-people');
            const person = await db.prepare(`SELECT id, name, email, job_title, phone FROM tp_vendor_people
              WHERE workspace_id = ? AND third_party_id = ? AND lower(email) = ? AND status = 'active' LIMIT 1`)
              .get(actor.ws.id, targetId, String(v.primary_contact_email).toLowerCase());
            if (!person) {
              await vendorPeople.firmAdd(db, actor, targetId,
                { name: contactName(v, existing), email: v.primary_contact_email, role: 'main' });
            } else if (v.primary_contact_name && sameEmail(person.name, person.email)) {
              await vendorPeople.firmUpdate(db, actor, targetId, person.id,
                { name: contactName(v, existing), email: person.email, job_title: person.job_title || '', phone: person.phone || '' });
            }
          }
          await events.appendEvent(db, {
            workspaceId: actor.ws.id, thirdPartyId: targetId, actorId: actor.user.id,
            action: 'third_party.updated', after: { ...patch, import_batch_id: batch.id, file_line: row.line },
          });
          await noteDateFlags(db, actor, targetId, row, batch.id);
          updatedCount += 1;
          continue;
        }
      }
      const info = await db.prepare(`INSERT INTO tp_third_parties
        (workspace_id, name, legal_name, registration_number, website, category, country,
         primary_contact_name, primary_contact_email, status, client_label, last_assessment_date,
         client_designated_critical, current_tier, tier_source, next_due_date, team_owner_id, import_batch_id, created_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::date, ?, ?, ?, ?::date, ?, ?, ?)`).run(
        actor.ws.id, v.name, v.legal_name, v.registration_number, v.website, v.category, v.country,
        v.primary_contact_name, v.primary_contact_email, v.status, v.client_label, v.last_assessment_date,
        v.client_designated_critical, p.tier, p.tierSource, p.nextDueDate, leadId, batch.id, actor.user.id);
      const after = register.pick({ ...v, current_tier: p.tier, tier_source: p.tierSource, next_due_date: p.nextDueDate }, register.THIRD_PARTY_FIELDS);
      const thirdPartyId = Number(info.lastInsertRowid);
      await events.appendEvent(db, {
        workspaceId: actor.ws.id, thirdPartyId, actorId: actor.user.id,
        action: 'third_party.imported', after: { ...after, ...(leadId ? { team_owner_id: leadId } : {}), import_batch_id: batch.id, file_line: row.line },
      });
      if (row.service) {
        await register.insertService(db, actor, thirdPartyId, row.service, { import_batch_id: batch.id, file_line: row.line });
        firstServices += 1;
      }
      if (v.primary_contact_email) {
        await require('./vendor-people').firmAdd(db, actor, thirdPartyId,
          { name: contactName(v), email: v.primary_contact_email, role: 'main' });
      }
      await noteDateFlags(db, actor, thirdPartyId, row, batch.id);
      createdCount += 1;
    }
    const done = await db.prepare(`UPDATE tp_import_batches SET status = 'committed', committed_by = ?, committed_at = now(),
        imported_count = ? WHERE workspace_id = ? AND id = ? AND status = 'previewed'`)
      .run(actor.user.id, createdCount + updatedCount, actor.ws.id, batch.id);
    if (done.changes !== 1) throw new TprmError(409, 'This import was committed by someone else at the same time. Nothing more was imported.');
    return { imported: createdCount, updated: updatedCount, services: firstServices, alreadyImported: false, batchId: batch.id };
  })();
}

module.exports = {
  COLUMNS, COLUMN_GROUPS, MAX_ROWS, canonicalText, encodeText, decodeText, sha256, template,
  extractTabularText, parseGrid, parseFlexibleDate, cleanContactFields, contactName, isLikelyDuplicate,
  analyse, preview, commit,
};
