'use strict';

const fs = require('fs');
const crypto = require('crypto');
const access = require('./access');
const scope = require('./scope');

const ROOT = 'third-party-risk';

const TABLES = Object.freeze({
  ...require('./rulebooks').HANDOVER_TABLES,
  ...require('./ai-review').HANDOVER_TABLES,
  ...require('./contract-review').HANDOVER_TABLES,
  tp_client_settings: { label: 'Third-party risk settings for this client', sql: 'SELECT * FROM tp_client_settings WHERE workspace_id = ? ORDER BY workspace_id' },
  tp_third_parties: { label: 'Third parties (suppliers)', sql: 'SELECT * FROM tp_third_parties WHERE workspace_id = ? ORDER BY id' },
  tp_services: { label: 'Services', sql: 'SELECT * FROM tp_services WHERE workspace_id = ? ORDER BY id' },
  tp_vendor_people: { label: 'Supplier contacts', sql: 'SELECT * FROM tp_vendor_people WHERE workspace_id = ? ORDER BY id' },
  tp_subprocessors: { label: 'Subprocessors', sql: 'SELECT * FROM tp_subprocessors WHERE workspace_id = ? ORDER BY id' },
  tp_exit_plans: { label: 'Exit plans', sql: 'SELECT * FROM tp_exit_plans WHERE workspace_id = ? ORDER BY id' },
  tp_trigger_events: { label: 'Reassessment trigger events', sql: 'SELECT * FROM tp_trigger_events WHERE workspace_id = ? ORDER BY id' },
  tp_client_requests: { label: 'Client requests for new suppliers and reassessments', sql: 'SELECT * FROM tp_client_requests WHERE workspace_id = ? ORDER BY id' },
  tp_import_batches: { label: 'Register imports', sql: 'SELECT * FROM tp_import_batches WHERE workspace_id = ? ORDER BY id' },
  tp_assessments: { label: 'Assessments', sql: 'SELECT * FROM tp_assessments WHERE workspace_id = ? ORDER BY id' },
  tp_questionnaires: { label: 'Questionnaires', sql: 'SELECT * FROM tp_questionnaires WHERE workspace_id = ? ORDER BY id' },
  tp_vendor_requests: { label: 'Questionnaire links sent to suppliers (link secrets removed)', sql: 'SELECT * FROM tp_vendor_requests WHERE workspace_id = ? ORDER BY id' },
  tp_vendor_assignments: { label: 'Questionnaire sections assigned to supplier contacts', sql: 'SELECT * FROM tp_vendor_assignments WHERE workspace_id = ? ORDER BY id' },
  tp_answers: { label: 'Questionnaire answers', sql: 'SELECT * FROM tp_answers WHERE workspace_id = ? ORDER BY id' },
  tp_answer_comments: { label: 'Comments on answers', sql: 'SELECT * FROM tp_answer_comments WHERE workspace_id = ? ORDER BY id' },
  tp_answer_evidence: { label: 'Evidence linked to answers', sql: 'SELECT * FROM tp_answer_evidence WHERE workspace_id = ? ORDER BY answer_id, evidence_id' },
  tp_clarifications: { label: 'Clarifications', sql: 'SELECT * FROM tp_clarifications WHERE workspace_id = ? ORDER BY id' },
  tp_clarification_drafts: { label: 'Clarification drafts', sql: 'SELECT * FROM tp_clarification_drafts WHERE workspace_id = ? ORDER BY id' },
  tp_evidence: { label: 'Evidence and certificates', sql: 'SELECT * FROM tp_evidence WHERE workspace_id = ? ORDER BY id' },
  tp_assurance_reports: { label: 'Assurance reports and certificates', sql: 'SELECT * FROM tp_assurance_reports WHERE workspace_id = ? ORDER BY id' },
  tp_party_documents: { label: 'Supplier documents', sql: 'SELECT * FROM tp_party_documents WHERE workspace_id = ? ORDER BY id' },
  tp_findings: { label: 'Findings', sql: 'SELECT * FROM tp_findings WHERE workspace_id = ? ORDER BY id' },
  tp_finding_comments: { label: 'Comments on findings', sql: 'SELECT * FROM tp_finding_comments WHERE workspace_id = ? ORDER BY id' },
  tp_finding_evidence: { label: 'Evidence linked to findings', sql: 'SELECT * FROM tp_finding_evidence WHERE workspace_id = ? ORDER BY finding_id, evidence_id' },
  tp_issues: { label: 'Issues shared with suppliers', sql: 'SELECT * FROM tp_issues WHERE workspace_id = ? ORDER BY id' },
  tp_issue_messages: { label: 'Issue messages', sql: 'SELECT * FROM tp_issue_messages WHERE workspace_id = ? ORDER BY id' },
  tp_recommendations: { label: 'Recommendations', sql: 'SELECT * FROM tp_recommendations WHERE workspace_id = ? ORDER BY id' },
  tp_recommendation_snapshots: { label: 'Issued recommendation snapshots', sql: 'SELECT * FROM tp_recommendation_snapshots WHERE workspace_id = ? ORDER BY id' },
  tp_exit_plan_overrides: { label: 'Exit plan conditions removed from recommendations', sql: 'SELECT * FROM tp_exit_plan_overrides WHERE workspace_id = ? ORDER BY id' },
  tp_conditions: { label: 'Conditions', sql: 'SELECT * FROM tp_conditions WHERE workspace_id = ? ORDER BY id' },
  tp_condition_links: { label: 'Condition links sent to suppliers (link secrets removed)', sql: 'SELECT * FROM tp_condition_links WHERE workspace_id = ? ORDER BY id' },
  tp_condition_proofs: { label: 'Evidence submitted against conditions', sql: 'SELECT * FROM tp_condition_proofs WHERE workspace_id = ? ORDER BY id' },
  tp_condition_proof_files: { label: 'Files attached to condition evidence', sql: 'SELECT * FROM tp_condition_proof_files WHERE workspace_id = ? ORDER BY id' },
  tp_client_decisions: { label: 'Client decisions', sql: 'SELECT * FROM tp_client_decisions WHERE workspace_id = ? ORDER BY id' },
  tp_recommendation_revisions: { label: 'Recommendations revised after the client decided', sql: 'SELECT * FROM tp_recommendation_revisions WHERE workspace_id = ? ORDER BY id' },
  tp_events: { label: 'Third-party risk history (hash chained)', sql: 'SELECT * FROM tp_events WHERE workspace_id = ? ORDER BY id' },
  tp_question_bank_versions: {
    label: 'Question bank versions the questionnaires were built from',
    sql: `SELECT v.* FROM tp_question_bank_versions v WHERE v.id IN (SELECT q.bank_version_id FROM tp_questionnaires q WHERE q.workspace_id = ?) ORDER BY v.id`,
  },
  tp_criticality_models: {
    label: 'Criticality model versions used for scoping',
    sql: `SELECT m.* FROM tp_criticality_models m WHERE m.id IN (
      SELECT a.criticality_model_id FROM tp_assessments a WHERE a.workspace_id = ?
      UNION SELECT r.criticality_model_id FROM tp_client_requests r WHERE r.workspace_id = ?) ORDER BY m.id`,
    params: 2,
  },
});

const EXCLUDED = Object.freeze({
  tp_vendor_sessions: 'supplier sign-in sessions',
  tp_vendor_codes: 'one-time supplier sign-in codes',
  tp_vendor_sign_in_links: 'supplier sign-in links',
  tp_email_file_links: 'download links for files the firm attached to its emails',
});

const SECRET_COLUMNS = new Set(['token_hash', 'token_sealed', 'code_hash']);

const FILE_SOURCES = Object.freeze([
  { table: 'tp_evidence', folder: 'evidence', label: 'evidence and certificate files', sql: 'SELECT id, original_name, stored_path, sha256 FROM tp_evidence WHERE workspace_id = ? ORDER BY id' },
  { table: 'tp_condition_proof_files', folder: 'condition-proofs', label: 'condition evidence files', sql: 'SELECT id, original_name, stored_path, sha256 FROM tp_condition_proof_files WHERE workspace_id = ? ORDER BY id' },
  { table: 'tp_party_documents', folder: 'supplier-documents', label: 'supplier documents', sql: 'SELECT id, original_name, stored_path, sha256 FROM tp_party_documents WHERE workspace_id = ? AND deleted_at IS NULL ORDER BY id' },
]);

function safeName(name) {
  const clean = String(name || 'file').replace(/[^\w.\- ]+/g, '_').replace(/^[.\s]+/, '') || 'file';
  if (clean.length <= 120) return clean;
  const dot = clean.lastIndexOf('.');
  const ext = dot > 0 && clean.length - dot <= 12 ? clean.slice(dot) : '';
  return clean.slice(0, 120 - ext.length) + ext;
}

function withoutSecrets(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) if (!SECRET_COLUMNS.has(k)) out[k] = v;
  return out;
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(file).on('error', reject).on('data', chunk => hash.update(chunk)).on('end', () => resolve(hash.digest('hex')));
  });
}

async function hasRecords(db, workspaceId) {
  const row = await db.prepare(`SELECT EXISTS (SELECT 1 FROM tp_client_settings WHERE workspace_id = ?)
    OR EXISTS (SELECT 1 FROM tp_third_parties WHERE workspace_id = ?) OR EXISTS (SELECT 1 FROM tp_client_requests WHERE workspace_id = ?) AS present`)
    .get(workspaceId, workspaceId, workspaceId);
  return !!(row && row.present);
}

async function denied(db, user, ws, perms) {
  if (!access.isFirmUser(user) || Number(user.firm_id) !== Number(ws.firm_id)) return 'only the firm running this client can export its third-party risk records';
  if (!access.can(user, perms, 'tp.view')) return 'your role cannot view third-party risk records';
  if (await scope.restricted(db, user)) return 'you can only see the third parties you work on, so a full export needs a manager';
  return null;
}

async function collect(db, { user, ws, perms, resolveUploadPath }) {
  const workspaceId = Number(ws.id);
  const result = { present: false, included: false, reason: null, entries: [], files: [], tables: [], failures: [], excluded: EXCLUDED, secretColumns: [...SECRET_COLUMNS] };
  if (!(await hasRecords(db, workspaceId))) return result;
  result.present = true;
  result.reason = await denied(db, user, ws, perms);
  if (result.reason) return result;
  result.included = true;
  for (const [table, def] of Object.entries(TABLES)) {
    const name = `${ROOT}/data/${table}.json`;
    try {
      const rows = (await db.prepare(def.sql).all(...Array(def.params || 1).fill(workspaceId))).map(withoutSecrets);
      result.entries.push({ name, content: JSON.stringify(rows, null, 2) });
      result.tables.push({ file: name, label: def.label, rows: rows.length });
    } catch (_) {
      result.failures.push(`${name} (${def.label}) could not be exported`);
    }
  }
  for (const source of FILE_SOURCES) {
    let rows = [];
    try {
      rows = await db.prepare(source.sql).all(workspaceId);
    } catch (_) {
      result.failures.push(`The ${source.label} could not be listed`);
      continue;
    }
    for (const row of rows) {
      const name = `${ROOT}/files/${source.folder}/${row.id}_${safeName(row.original_name)}`;
      const path = await resolveUploadPath(row.stored_path, ws.firm_id, workspaceId).catch(() => null);
      if (!path || !fs.existsSync(path)) {
        result.failures.push(`${source.table} ${row.id}: the file ${safeName(row.original_name)} is missing from storage`);
        continue;
      }
      const sha256 = await sha256File(path).catch(() => null);
      if (!sha256) {
        result.failures.push(`${source.table} ${row.id}: the file ${safeName(row.original_name)} could not be read`);
        continue;
      }
      if (row.sha256 && row.sha256 !== sha256) result.failures.push(`${source.table} ${row.id}: the stored file does not match its recorded SHA-256`);
      result.files.push({ name, path, sha256, table: source.table, id: Number(row.id) });
    }
  }
  return result;
}

function readme(result) {
  if (!result.present) return ['Third-party risk: this client has no third-party risk records, so none are included.'];
  if (!result.included) return [`Third-party risk: NOT INCLUDED. This client has third-party risk records, but ${result.reason}.`];
  const lines = ['Third-party risk records for this client (third-party-risk/):'];
  for (const t of result.tables) lines.push(`    ${t.file} - ${t.label} (${t.rows} row${t.rows === 1 ? '' : 's'})`);
  lines.push(`    ${ROOT}/files/ - ${result.files.length} file${result.files.length === 1 ? '' : 's'}: evidence and certificates, condition evidence files and supplier documents`);
  lines.push('  Not included from third-party risk:');
  for (const [table, why] of Object.entries(result.excluded)) lines.push(`    ${table} - ${why}`);
  lines.push(`    the ${result.secretColumns.join(', ')} columns of questionnaire and condition links, so no exported link can be opened`);
  lines.push('    files of supplier documents that were deleted');
  lines.push('    firm-wide settings: question templates, rulebooks, marking guides, email wording, letterhead and portal look');
  return lines;
}

module.exports = { TABLES, EXCLUDED, SECRET_COLUMNS, collect, readme };
